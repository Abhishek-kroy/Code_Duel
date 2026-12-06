const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const path = require('path');
const fs = require('fs');

const execFileAsync = promisify(execFile);

/**
 * services/dockerManager.js
 *
 * Production-grade per-submission Docker sandbox manager for CodeDuel.
 *
 * Security & Architecture Principles:
 * 1. One Ephemeral Container per Submission (`codeduel-sub-<uuid>`):
 *    - Created once during compile, reused across all test cases of THAT submission,
 *      then destroyed immediately in `finally`.
 *    - Eliminates cross-submission file/process snooping and shared PID/RAM contention.
 * 2. Strict Cgroup, Mount & Capability Hardening:
 *    - --network none                     : Total network air-gap.
 *    - --memory 256m --memory-swap 256m   : Hard RAM ceiling, swap disabled.
 *    - --cpus 1.0                         : Throttles CPU pegging.
 *    - --pids-limit 32                    : Fork-bomb protection per submission.
 *    - --read-only                        : Immutable container root filesystem.
 *    - --tmpfs /tmp:rw,noexec,nosuid,...  : RAM-only scratch /tmp that cannot execute binaries.
 *    - --cap-drop=ALL + no-new-privileges : Zero Linux capabilities / privilege escalation.
 *    - -v <submissionDir>:/work:rw        : Mounts ONLY that submission's UUID folder.
 * 3. Direct argv execution (`docker exec` without `sh -c`) + async cleanup (no event-loop blocking).
 */

const CONTAINER_IMAGES = {
  cpp:    process.env.DOCKER_CPP_IMAGE    || 'gcc:13',
  c:      process.env.DOCKER_C_IMAGE      || 'gcc:13',
  python: process.env.DOCKER_PYTHON_IMAGE || 'python:3.11-slim',
  java:   process.env.DOCKER_JAVA_IMAGE   || 'eclipse-temurin:21-jdk-jammy',
};

let cachedDockerAvailable = null;
let lastDockerCheckTime = 0;
let pendingDockerCheck = null;
const DOCKER_CHECK_TTL_MS = 60000;

/**
 * Asynchronously checks if the Docker CLI and daemon are operational (cached for 60s,
 * with single-flight deduplication so concurrent callers share one check without blocking Node).
 * @returns {Promise<boolean>}
 */
async function isDockerAvailable() {
  const now = Date.now();
  if (cachedDockerAvailable !== null && (now - lastDockerCheckTime) < DOCKER_CHECK_TTL_MS) {
    return cachedDockerAvailable;
  }

  if (pendingDockerCheck) {
    return pendingDockerCheck;
  }

  pendingDockerCheck = (async () => {
    try {
      await execFileAsync('docker', ['info', '--format', '{{.ServerVersion}}'], {
        timeout: 3000,
      });
      cachedDockerAvailable = true;
    } catch (_) {
      cachedDockerAvailable = false;
    } finally {
      lastDockerCheckTime = Date.now();
      pendingDockerCheck = null;
    }
    return cachedDockerAvailable;
  })();

  return pendingDockerCheck;
}

/**
 * Asynchronously determines whether Docker mode or host process fallback should be used.
 * Set REQUIRE_DOCKER=true (or SANDBOX_MODE=docker + REQUIRE_DOCKER=true) in production
 * so untrusted code never falls back to host execution.
 *
 * @returns {Promise<'docker' | 'process'>}
 */
async function getEffectiveSandboxMode() {
  const configuredMode = (process.env.SANDBOX_MODE || '').toLowerCase().trim();
  const requireDocker = process.env.REQUIRE_DOCKER === 'true';

  if (configuredMode === 'process') {
    if (requireDocker) {
      throw new Error('[dockerManager] Conflict: REQUIRE_DOCKER=true cannot be combined with SANDBOX_MODE=process.');
    }
    return 'process';
  }

  const dockerUp = await isDockerAvailable();
  if (dockerUp) {
    return 'docker';
  }

  if (requireDocker) {
    throw new Error('[dockerManager] REQUIRE_DOCKER=true but Docker daemon is not running or unreachable.');
  }

  if (configuredMode === 'docker') {
    console.warn('[dockerManager] ⚠️ SANDBOX_MODE=docker specified, but Docker daemon is unreachable. Falling back to host process sandbox.');
  }
  return 'process';
}

/**
 * Resolves the host temporary directory.
 * @returns {string}
 */
function getHostTempRoot() {
  const hostDir = path.resolve(__dirname, '..', 'temp');
  if (!fs.existsSync(hostDir)) {
    fs.mkdirSync(hostDir, { recursive: true });
  }
  return hostDir;
}

/**
 * Converts a host path inside a submissionDir into `/work/<relativePath>` inside the container.
 * @param {string} hostPath
 * @param {string} submissionDir
 * @returns {string}
 */
function toContainerWorkPath(hostPath, submissionDir) {
  if (!submissionDir) return hostPath;
  const rel = path.relative(submissionDir, hostPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return hostPath;
  }
  return '/work/' + rel.replace(/\\/g, '/');
}

/**
 * Spawns an isolated, hardened ephemeral container scoped to a single submission.
 *
 * @param {{ language: string, submissionId: string, submissionDir: string }} opts
 * @returns {Promise<{ ok: boolean, containerName: string, error?: string }>}
 */
async function createSubmissionContainer({ language, submissionId, submissionDir }) {
  const langKey = (language || '').toLowerCase().trim();
  const image = CONTAINER_IMAGES[langKey];
  if (!image) {
    return { ok: false, containerName: '', error: `Unsupported container language: "${language}"` };
  }

  const containerName = `codeduel-sub-${submissionId}`;
  const memLimit = process.env.DOCKER_MEM_LIMIT || (langKey === 'java' ? '512m' : '256m');
  const cpuLimit = process.env.DOCKER_CPU_LIMIT || '1.0';
  const pidsLimit = process.env.DOCKER_PIDS_LIMIT || '32';
  const maxLifetimeSec = String(Number(process.env.DOCKER_SUBMISSION_TTL_SEC) || 60);
  const mountSource = path.resolve(submissionDir).replace(/\\/g, '/');

  const runArgs = [
    'run', '-d', '--rm',
    '--name', containerName,
    '--network', 'none',
    '--memory', memLimit,
    '--memory-swap', memLimit,
    '--cpus', cpuLimit,
    '--pids-limit', pidsLimit,
    '--read-only',
    '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '-v', `${mountSource}:/work:rw`,
    '-w', '/work',
  ];

  // Match host UID/GID on Linux so files created inside /work are not owned by root
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.env.SANDBOX_USE_HOST_UID !== 'false') {
    runArgs.push('--user', `${process.getuid()}:${process.getgid()}`);
  }

  // Failsafe sleep ensures container self-terminates even if Node crashes mid-judge
  runArgs.push(image, 'sleep', maxLifetimeSec);

  try {
    await execFileAsync('docker', runArgs, { timeout: 15000 });
    return { ok: true, containerName };
  } catch (err) {
    const errMsg = err.stderr || err.message || 'Unknown docker run error';
    console.error(`[dockerManager] ❌ Failed to spawn container "${containerName}":`, errMsg);
    return { ok: false, containerName, error: errMsg };
  }
}

/**
 * Asynchronously force-removes a per-submission container (terminates all processes inside it).
 * Safe and idempotent if the container already exited and auto-removed via `--rm`.
 *
 * @param {string|null|undefined} containerName
 */
async function destroySubmissionContainer(containerName) {
  if (!containerName) return;
  try {
    await execFileAsync('docker', ['rm', '-f', containerName], { timeout: 5000 });
  } catch (_) {
    // Ignore "No such container" when --rm already cleaned it up
  }
}

/**
 * Low-level async runner inside a submission container using direct argv (no shell interpolation).
 */
function execInContainer({
  containerName,
  command,
  args = [],
  input = null,
  timeoutMs = 2000,
  maxOutputBytes = 1024 * 1024,
}) {
  return new Promise((resolve) => {
    const execArgs = ['exec'];
    if (input !== null) execArgs.push('-i');
    execArgs.push(containerName, command, ...args);

    const child = spawn('docker', execArgs, {
      stdio: [input !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    let stdoutData = '';
    let stderrData = '';
    let totalBytes = 0;
    let outputCapExceeded = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
      // Destroy container immediately so runaway processes/forks inside it cannot linger
      destroySubmissionContainer(containerName);
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxOutputBytes) {
        outputCapExceeded = true;
        child.kill('SIGKILL');
        destroySubmissionContainer(containerName);
        return;
      }
      stdoutData += chunk.toString();
    });

    child.stderr.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxOutputBytes) {
        outputCapExceeded = true;
        child.kill('SIGKILL');
        destroySubmissionContainer(containerName);
        return;
      }
      stderrData += chunk.toString();
    });

    child.on('error', (err) => {
      stderrData += `\nProcess error: ${err.message}`;
    });

    if (input !== null && child.stdin) {
      try {
        if (input) child.stdin.write(input);
        child.stdin.end();
      } catch (err) {
        console.warn('[dockerManager] Stdin write error:', err.message);
      }
    }

    child.on('close', (exitCode) => {
      clearTimeout(timer);
      resolve({
        exitCode,
        stdoutData,
        stderrData,
        timedOut,
        outputCapExceeded,
      });
    });
  });
}

/**
 * Compiles source code inside the submission's isolated Docker container with a strict timeout.
 *
 * @param {{ containerName: string, command: string, args?: string[], timeoutMs?: number, maxOutputBytes?: number }} opts
 * @returns {Promise<{ success: boolean, verdict?: string, output?: string }>}
 */
async function compileInContainer({
  containerName,
  command,
  args = [],
  timeoutMs = Number(process.env.COMPILE_TIMEOUT_MS) || 10000,
  maxOutputBytes = 64 * 1024,
}) {
  const res = await execInContainer({
    containerName,
    command,
    args,
    input: null,
    timeoutMs,
    maxOutputBytes,
  });

  if (res.timedOut) {
    return {
      success: false,
      verdict: 'Compile Error',
      output: `Compilation timed out after ${timeoutMs}ms`,
    };
  }

  if (res.outputCapExceeded) {
    return {
      success: false,
      verdict: 'Compile Error',
      output: (res.stderrData || res.stdoutData || 'Compiler output exceeded limit').slice(0, maxOutputBytes),
    };
  }

  if (res.exitCode !== 0) {
    return {
      success: false,
      verdict: 'Compile Error',
      output: res.stderrData || res.stdoutData || `Compiler exited with code ${res.exitCode}`,
    };
  }

  return {
    success: true,
    output: res.stdoutData,
  };
}

/**
 * Runs a compiled binary or script inside the submission's isolated Docker container.
 *
 * @param {{ containerName: string, command: string, args?: string[], input?: string, timeLimitMs?: number, maxOutputBytes?: number }} opts
 * @returns {Promise<{ success: boolean, verdict?: string, output?: string }>}
 */
async function runInContainer({
  containerName,
  command,
  args = [],
  input = '',
  timeLimitMs = 2000,
  maxOutputBytes = 1024 * 1024,
}) {
  const res = await execInContainer({
    containerName,
    command,
    args,
    input,
    timeoutMs: timeLimitMs,
    maxOutputBytes,
  });

  if (res.outputCapExceeded) {
    return {
      success: false,
      verdict: 'Output Limit Exceeded',
      output: 'Standard output exceeded 1MB limit',
    };
  }

  if (res.timedOut) {
    return {
      success: false,
      verdict: 'Time Limit Exceeded',
    };
  }

  if (res.exitCode !== 0) {
    return {
      success: false,
      verdict: 'Runtime Error',
      output: res.stderrData || `Exited with code ${res.exitCode}`,
    };
  }

  return {
    success: true,
    output: res.stdoutData,
  };
}

module.exports = {
  isDockerAvailable,
  getEffectiveSandboxMode,
  getHostTempRoot,
  toContainerWorkPath,
  createSubmissionContainer,
  destroySubmissionContainer,
  compileInContainer,
  runInContainer,
  CONTAINER_IMAGES,
};
