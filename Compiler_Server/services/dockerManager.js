const { spawn, spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');

/**
 * services/dockerManager.js
 *
 * Production-grade Docker container sandbox manager for CodeDuel.
 *
 * Architecture Principles:
 * 1. Persistent, Pre-Warmed Container Pool per Language:
 *    - Eliminates the 500ms-1500ms startup penalty of per-run `docker run --rm`.
 *    - Commands execute via low-latency (~20ms) `docker exec`.
 * 2. Strict Cgroup & Namespace Hardening:
 *    - --network none       : Total network air-gap. No internet, LAN, or host socket access.
 *    - --memory 512m        : Hard memory ceiling (host RAM protection).
 *    - --memory-swap 512m   : Swap disabled so OOM is triggered promptly instead of thrashing.
 *    - --cpus 1.5           : Throttles CPU pegging attacks.
 *    - --pids-limit 64      : Immunity against fork bombs.
 * 3. Mount Isolation & Submission Atomicity:
 *    - ONLY the host's scratch `temp/` folder is mounted into the container at `/temp`.
 *    - Server source code, `.env`, Firebase keys, and cloud credentials are NEVER mounted.
 *    - Each submission resides in an isolated UUID directory `/temp/<submissionId>`.
 * 4. Self-Healing Watchdog (Auto-Restart):
 *    - Probes `docker inspect` before execution.
 *    - Automatically restarts stopped containers or spins up new ones if terminated.
 */

const CONTAINER_CONFIGS = {
  cpp: {
    containerName: process.env.DOCKER_CPP_CONTAINER || 'codeduel-sandbox-cpp',
    image: process.env.DOCKER_CPP_IMAGE || 'gcc:13',
  },
  c: {
    containerName: process.env.DOCKER_C_CONTAINER || 'codeduel-sandbox-c',
    image: process.env.DOCKER_C_IMAGE || 'gcc:13',
  },
  python: {
    containerName: process.env.DOCKER_PYTHON_CONTAINER || 'codeduel-sandbox-python',
    image: process.env.DOCKER_PYTHON_IMAGE || 'python:3.11-slim',
  },
  java: {
    containerName: process.env.DOCKER_JAVA_CONTAINER || 'codeduel-sandbox-java',
    image: process.env.DOCKER_JAVA_IMAGE || 'eclipse-temurin:21-jdk-jammy',
  },
};

let cachedDockerAvailable = null;
let lastDockerCheckTime = 0;
const DOCKER_CHECK_TTL_MS = 60000; // Cache Docker availability for 60 seconds

/**
 * Checks if the Docker CLI and daemon are operational.
 * @returns {boolean}
 */
function isDockerAvailable() {
  const now = Date.now();
  if (cachedDockerAvailable !== null && (now - lastDockerCheckTime) < DOCKER_CHECK_TTL_MS) {
    return cachedDockerAvailable;
  }

  try {
    const res = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
      timeout: 3000,
      encoding: 'utf8',
    });
    cachedDockerAvailable = res.status === 0;
  } catch (_) {
    cachedDockerAvailable = false;
  }

  lastDockerCheckTime = now;
  return cachedDockerAvailable;
}

/**
 * Determines whether Docker mode should be used.
 * @returns {'docker' | 'process'}
 */
function getEffectiveSandboxMode() {
  const configuredMode = (process.env.SANDBOX_MODE || '').toLowerCase().trim();
  if (configuredMode === 'process') {
    return 'process';
  }

  if (configuredMode === 'docker') {
    if (!isDockerAvailable()) {
      if (process.env.REQUIRE_DOCKER === 'true') {
        throw new Error('[dockerManager] REQUIRE_DOCKER=true but Docker daemon is not running or unreachable.');
      }
      console.warn('[dockerManager] ⚠️ SANDBOX_MODE=docker specified, but Docker daemon is unreachable. Falling back to host process sandbox.');
      return 'process';
    }
    return 'docker';
  }

  // Auto mode: use Docker if available, otherwise host process sandbox
  return isDockerAvailable() ? 'docker' : 'process';
}

/**
 * Resolves the host temporary directory and formats it for Docker mounting.
 * @returns {{ hostDir: string, mountPath: string }}
 */
function getHostTempMount() {
  const hostDir = path.resolve(__dirname, '..', 'temp');
  if (!fs.existsSync(hostDir)) {
    fs.mkdirSync(hostDir, { recursive: true });
  }

  // Normalize path for Docker CLI on Windows/Linux
  let mountPath = hostDir.replace(/\\/g, '/');
  return { hostDir, mountPath };
}

/**
 * Converts a host path under Compiler_Server/temp to the container path (/temp/...).
 * @param {string} hostPath
 * @returns {string}
 */
function toContainerPath(hostPath) {
  const { hostDir } = getHostTempMount();
  const normalizedHostDir = hostDir.replace(/\\/g, '/');
  const normalizedTarget = hostPath.replace(/\\/g, '/');

  if (normalizedTarget.startsWith(normalizedHostDir)) {
    return '/temp' + normalizedTarget.slice(normalizedHostDir.length);
  }
  return normalizedTarget;
}

/**
 * Ensures the dedicated container for the given language is running.
 * Auto-heals: restarts stopped container or spawns a new one if missing.
 *
 * @param {string} language
 * @returns {{ ok: boolean, containerName: string, error?: string }}
 */
function ensureContainerRunning(language) {
  const langKey = (language || '').toLowerCase().trim();
  const config = CONTAINER_CONFIGS[langKey];
  if (!config) {
    throw new Error(`[dockerManager] Unsupported container language: "${language}"`);
  }

  const { containerName, image } = config;
  const memLimit = process.env.DOCKER_MEM_LIMIT || '512m';
  const cpuLimit = process.env.DOCKER_CPU_LIMIT || '1.5';
  const pidsLimit = process.env.DOCKER_PIDS_LIMIT || '64';

  try {
    // 1. Inspect container status
    const inspect = spawnSync('docker', ['inspect', '-f', '{{.State.Running}}', containerName], {
      timeout: 3000,
      encoding: 'utf8',
    });

    if (inspect.status === 0) {
      const isRunning = inspect.stdout.trim() === 'true';
      if (isRunning) {
        return { ok: true, containerName };
      }

      // Container exists but is stopped -> auto-restart it
      console.log(`[dockerManager] 🔄 Container "${containerName}" was stopped. Auto-restarting...`);
      const startRes = spawnSync('docker', ['start', containerName], { timeout: 5000, encoding: 'utf8' });
      if (startRes.status === 0) {
        console.log(`[dockerManager] ✅ Container "${containerName}" restarted successfully.`);
        return { ok: true, containerName };
      }
      console.warn(`[dockerManager] Failed to restart "${containerName}", removing and recreating:`, startRes.stderr);
      spawnSync('docker', ['rm', '-f', containerName], { timeout: 3000 });
    }

    // 2. Container does not exist -> spawn new hardened container
    const { mountPath } = getHostTempMount();
    console.log(`[dockerManager] 🚀 Spawning hardened container "${containerName}" (${image}) with mount "${mountPath}:/temp"...`);

    const runArgs = [
      'run', '-d',
      '--name', containerName,
      '--network', 'none',
      '--memory', memLimit,
      '--memory-swap', memLimit,
      '--cpus', cpuLimit,
      '--pids-limit', pidsLimit,
      '-v', `${mountPath}:/temp`,
      image,
      'tail', '-f', '/dev/null',
    ];

    const runRes = spawnSync('docker', runArgs, { timeout: 15000, encoding: 'utf8' });
    if (runRes.status !== 0) {
      const errMsg = runRes.stderr || runRes.stdout || 'Unknown docker run error';
      console.error(`[dockerManager] ❌ Failed to create container "${containerName}":`, errMsg);
      return { ok: false, containerName, error: errMsg };
    }

    console.log(`[dockerManager] ✅ Container "${containerName}" is ready.`);
    return { ok: true, containerName };

  } catch (err) {
    console.error(`[dockerManager] Error ensuring container for "${language}":`, err.message);
    return { ok: false, containerName, error: err.message };
  }
}

/**
 * Compiles source code inside the isolated Docker container.
 *
 * @param {object} options
 * @param {string} options.language - 'cpp' | 'c' | 'java'
 * @param {string} options.compileCmd - Shell compilation command using container paths (e.g. "g++ -std=c++17 /temp/uuid/main.cpp -o /temp/uuid/main")
 * @returns {Promise<{ success: boolean, verdict?: string, output?: string }>}
 */
async function compileInContainer({ language, compileCmd }) {
  const containerStatus = ensureContainerRunning(language);
  if (!containerStatus.ok) {
    return {
      success: false,
      verdict: 'Compile Error',
      output: `Failed to initialize sandbox container: ${containerStatus.error}`,
    };
  }

  const { containerName } = containerStatus;
  console.log(`🔨 [dockerManager] Compiling inside container "${containerName}": \`${compileCmd}\``);

  return new Promise((resolve) => {
    const child = spawn('docker', ['exec', containerName, 'sh', '-c', compileCmd]);

    let stdoutData = '';
    let stderrData = '';

    child.stdout.on('data', (d) => { stdoutData += d.toString(); });
    child.stderr.on('data', (d) => { stderrData += d.toString(); });

    child.on('close', (exitCode) => {
      if (exitCode !== 0) {
        console.warn(`🔨 [dockerManager] Compilation failed inside container (code ${exitCode})`);
        return resolve({
          success: false,
          verdict: 'Compile Error',
          output: stderrData || stdoutData || `Compiler exited with code ${exitCode}`,
        });
      }

      console.log(`🔨 [dockerManager] Compilation succeeded inside container.`);
      resolve({
        success: true,
        output: stdoutData,
      });
    });

    child.on('error', (err) => {
      resolve({
        success: false,
        verdict: 'Compile Error',
        output: err.message,
      });
    });
  });
}

/**
 * Executes a binary or script inside the isolated Docker container with stdin/stdout piping,
 * output capping, and wall-clock timeout.
 *
 * @param {object} options
 * @param {string} options.language
 * @param {string} options.command - Path to binary inside container (e.g. /temp/uuid/main)
 * @param {Array<string>} [options.args]
 * @param {string} [options.input]
 * @param {number} [options.timeLimitMs]
 * @param {number} [options.maxOutputBytes]
 * @returns {Promise<{ success: boolean, verdict?: string, output?: string }>}
 */
async function runInContainer({
  language,
  command,
  args = [],
  input = '',
  timeLimitMs = 2000,
  maxOutputBytes = 1024 * 1024,
}) {
  const containerStatus = ensureContainerRunning(language);
  if (!containerStatus.ok) {
    return {
      success: false,
      verdict: 'Runtime Error',
      output: `Failed to initialize sandbox container: ${containerStatus.error}`,
    };
  }

  const { containerName } = containerStatus;
  const containerCmd = [command, ...args].join(' ');

  console.log(`🏃 [dockerManager] Executing inside container "${containerName}": "${containerCmd}" (Timeout: ${timeLimitMs}ms)`);

  return new Promise((resolve) => {
    // Execute interactively (-i) so stdin pipe is connected to the process
    const child = spawn('docker', ['exec', '-i', containerName, 'sh', '-c', containerCmd]);

    let stdoutData = '';
    let stderrData = '';
    let totalBytes = 0;
    let outputCapExceeded = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      console.warn(`🏃 [dockerManager] Testcase exceeded ${timeLimitMs}ms limit. Terminating exec process...`);
      child.kill('SIGKILL');
      // Clean up any lingering process inside the container
      try {
        spawnSync('docker', ['exec', containerName, 'pkill', '-f', command], { timeout: 1000 });
      } catch (_) {}
    }, timeLimitMs);

    child.stdout.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxOutputBytes) {
        outputCapExceeded = true;
        console.warn(`🏃 [dockerManager] Output size exceeded ${maxOutputBytes} bytes!`);
        child.kill('SIGKILL');
        try {
          spawnSync('docker', ['exec', containerName, 'pkill', '-f', command], { timeout: 1000 });
        } catch (_) {}
        return;
      }
      stdoutData += chunk.toString();
    });

    child.stderr.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxOutputBytes) {
        outputCapExceeded = true;
        child.kill('SIGKILL');
        return;
      }
      stderrData += chunk.toString();
    });

    child.on('error', (err) => {
      console.error('[dockerManager] Exec spawn error:', err);
      stderrData += `\nProcess error: ${err.message}`;
    });

    try {
      if (input) {
        child.stdin.write(input);
      }
      child.stdin.end();
    } catch (err) {
      console.warn('[dockerManager] Stdin write error:', err.message);
    }

    child.on('close', (exitCode) => {
      clearTimeout(timer);

      if (outputCapExceeded) {
        return resolve({
          success: false,
          verdict: 'Output Limit Exceeded',
          output: 'Standard output exceeded 1MB limit',
        });
      }

      if (timedOut) {
        return resolve({
          success: false,
          verdict: 'Time Limit Exceeded',
        });
      }

      if (exitCode !== 0) {
        return resolve({
          success: false,
          verdict: 'Runtime Error',
          output: stderrData || `Exited with code ${exitCode}`,
        });
      }

      return resolve({
        success: true,
        output: stdoutData,
      });
    });
  });
}

module.exports = {
  isDockerAvailable,
  getEffectiveSandboxMode,
  ensureContainerRunning,
  compileInContainer,
  runInContainer,
  toContainerPath,
  CONTAINER_CONFIGS,
};
