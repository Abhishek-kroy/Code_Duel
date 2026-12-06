const { spawn, spawnSync } = require('child_process');
const {
  isDockerAvailable,
  getEffectiveSandboxMode,
  createSubmissionContainer,
  destroySubmissionContainer,
  compileInContainer,
  runInContainer,
  toContainerWorkPath,
} = require('./dockerManager');

/**
 * services/sandbox.js
 *
 * Abstract sandbox interface for executing untrusted user-submitted code binaries.
 *
 * Production Sandbox Backends:
 * 1. Docker Sandbox Mode (SANDBOX_MODE=docker, production standard):
 *    - Container per language (codeduel-sandbox-cpp, etc.)
 *    - Hard cgroup caps: 512MB RAM, 1.5 CPU, 64 PIDs (anti-fork-bomb)
 *    - Hardware network isolation: --network none
 *    - Auto-healing watchdog: auto-restarts stopped containers
 *    - Atomic mounts: host temp/<submissionId> -> /temp/<submissionId>
 * 2. Host Process Sandbox Mode (SANDBOX_MODE=process, fallback / single-node VM):
 *    - OS-level resource limits via ulimit (-v memory, -u max procs)
 *    - Detached process-group termination (SIGKILL / taskkill)
 *    - Hard 1MB stdout/stderr buffer cap (Output Limit Exceeded)
 *    - Best-effort unshare --net network namespace isolation
 */

let networkIsolationTested = false;
let networkIsolationSupported = false;

function probeNetworkIsolation() {
  if (networkIsolationTested) return networkIsolationSupported;
  networkIsolationTested = true;

  if (process.platform === 'win32') {
    networkIsolationSupported = false;
    console.log('[runCode] WARNING: network isolation unavailable on win32 dev host, running with host network access');
    return false;
  }

  try {
    const res = spawnSync('unshare', ['--net', 'true'], { timeout: 1000 });
    networkIsolationSupported = res.status === 0;
  } catch (_) {
    networkIsolationSupported = false;
  }

  if (networkIsolationSupported) {
    console.log('[runCode] ✅ Network namespace isolation active via unshare --net');
  } else {
    console.warn('[runCode] WARNING: network isolation unavailable on this host, running with host network access');
  }

  return networkIsolationSupported;
}

/**
 * Safely kills an entire process group across platforms.
 *
 * @param {import('child_process').ChildProcess} child
 */
function killProcessGroup(child) {
  if (!child || !child.pid) return;

  try {
    if (process.platform === 'win32') {
      try {
        spawnSync('taskkill', ['/pid', String(child.pid), '/f', '/t'], { timeout: 1000 });
      } catch (_) {
        child.kill('SIGKILL');
      }
    } else {
      // Process group kill using negative PID
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (_) {
        child.kill('SIGKILL');
      }
    }
  } catch (err) {
    console.warn(`[sandbox] Process kill warning for pid ${child.pid}:`, err.message);
  }
}

/**
 * Execute a binary inside the sandbox with resource limits, output capping,
 * and process/container isolation.
 *
 * @param {object} options
 * @param {string} options.command - Path to executable binary
 * @param {Array<string>} [options.args] - Execution arguments
 * @param {object} [options.env] - Environment variables
 * @param {string} [options.input] - Stdin input
 * @param {number} [options.timeLimitMs] - Test case time limit in ms (default 2000)
 * @param {number} [options.memLimitMb] - Memory cap in MB (default 256)
 * @param {number} [options.maxProcs] - Max processes / threads (default 32)
 * @param {number} [options.maxOutputBytes] - Stdout/stderr cap in bytes (default 1MB)
 * @param {string} [options.language] - Language key (default 'cpp')
 * @returns {Promise<{ success: boolean, verdict?: string, output?: string }>}
 */
async function executeSandboxed({
  command,
  args = [],
  env = {},
  input = '',
  timeLimitMs = 2000,
  memLimitMb = 256,
  maxProcs = 32,
  maxOutputBytes = 1024 * 1024, // 1MB cap
  language = 'cpp',
  containerName = null,
}) {
  // ── 1. Per-Submission Docker Sandbox Backend ─────────────────────────────────
  if (containerName) {
    return runInContainer({
      containerName,
      command,
      args,
      input,
      timeLimitMs,
      maxOutputBytes,
    });
  }

  // ── 2. Host Process Sandbox Backend (Fallback) ───────────────────────────────
  probeNetworkIsolation();

  let finalCmd = command;
  let finalArgs = [...args];

  // On Linux/Unix, construct ulimit wrapper (skip ulimit -v for JVM since -Xmx256m handles heap)
  if (process.platform !== 'win32') {
    const memKb = memLimitMb * 1024;
    const ulimitParts = language === 'java'
      ? [`ulimit -u ${maxProcs}`]
      : [`ulimit -v ${memKb}`, `ulimit -u ${maxProcs}`];
    const ulimitWrapper = `${ulimitParts.join('; ')}; exec "$@"`;

    if (networkIsolationSupported) {
      finalCmd = 'unshare';
      finalArgs = ['--net', '--', 'sh', '-c', ulimitWrapper, '_', command, ...args];
    } else {
      finalCmd = 'sh';
      finalArgs = ['-c', ulimitWrapper, '_', command, ...args];
    }
  }

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(finalCmd, finalArgs, {
        env,
        detached: true, // detached creates a process group
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      console.error('[sandbox] Failed to spawn child process:', err);
      return resolve({
        success: false,
        verdict: 'Runtime Error',
        output: err.message,
      });
    }

    let stdoutData = '';
    let stderrData = '';
    let totalBytes = 0;
    let outputCapExceeded = false;
    let timedOut = false;

    // Hard wall-clock timeout for this test case
    const timer = setTimeout(() => {
      timedOut = true;
      console.warn(`[sandbox] Testcase time limit of ${timeLimitMs}ms exceeded. Killing process group...`);
      killProcessGroup(child);
    }, timeLimitMs);

    child.stdout.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxOutputBytes) {
        outputCapExceeded = true;
        console.warn(`[sandbox] Output size limit of ${maxOutputBytes} bytes exceeded! Killing process group...`);
        killProcessGroup(child);
        return;
      }
      stdoutData += chunk.toString();
    });

    child.stderr.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxOutputBytes) {
        outputCapExceeded = true;
        killProcessGroup(child);
        return;
      }
      stderrData += chunk.toString();
    });

    child.on('error', (err) => {
      console.error('[sandbox] Process error:', err);
      stderrData += `\nProcess error: ${err.message}`;
    });

    try {
      if (input) {
        child.stdin.write(input);
      }
      child.stdin.end();
    } catch (err) {
      console.warn('[sandbox] Stdin write error:', err.message);
    }

    child.on('close', (exitCode, signal) => {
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
          output: stderrData || `Exited with code ${exitCode} (signal: ${signal || 'none'})`,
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
  executeSandboxed,
  killProcessGroup,
  probeNetworkIsolation,
  isDockerAvailable,
  getEffectiveSandboxMode,
  createSubmissionContainer,
  destroySubmissionContainer,
  compileInContainer,
  runInContainer,
  toContainerWorkPath,
};
