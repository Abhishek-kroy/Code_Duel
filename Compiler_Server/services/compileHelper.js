const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const {
  getEffectiveSandboxMode,
  createSubmissionContainer,
  destroySubmissionContainer,
  compileInContainer,
} = require('./dockerManager');

const DEFAULT_COMPILE_TIMEOUT_MS = Number(process.env.COMPILE_TIMEOUT_MS) || 10000;

/**
 * Shared compiler driver for C, C++, Java, and Python.
 * Handles isolated temp workspace creation, per-submission Docker container
 * setup + compilation (with timeout), and clean host process fallback.
 *
 * @param {object} options
 * @param {string} options.language - 'c' | 'cpp' | 'java' | 'python'
 * @param {string} options.filename - Source file name (e.g. 'main.cpp', 'Main.java')
 * @param {string} options.code - Source code text
 * @param {() => { command: string, args: string[] }} options.dockerCompile
 * @param {(ctx: { sourcePath: string, submissionDir: string }) => { command: string, args: string[], env?: object }} options.hostCompile
 * @param {(ctx: { isDocker: boolean, sourcePath: string, submissionDir: string, containerName?: string, submissionId: string }) => object} options.onSuccess
 * @param {boolean} [options.preferStdoutOnError] - True for javac which logs errors to stdout
 */
async function compileSubmission({
  language,
  filename,
  code,
  dockerCompile,
  hostCompile,
  onSuccess,
  preferStdoutOnError = false,
}) {
  const submissionId = crypto.randomUUID();
  const submissionDir = path.join(__dirname, '..', 'temp', submissionId);

  fs.mkdirSync(submissionDir, { recursive: true });
  const sourcePath = path.join(submissionDir, filename);
  fs.writeFileSync(sourcePath, code);

  const sandboxMode = await getEffectiveSandboxMode();

  // ── 1. Isolated Docker Container Mode ────────────────────────────────────────
  if (sandboxMode === 'docker') {
    const containerRes = await createSubmissionContainer({
      language,
      submissionId,
      submissionDir,
    });

    if (!containerRes.ok) {
      return {
        success: false,
        verdict: 'Compile Error',
        output: `Failed to initialize sandbox container: ${containerRes.error}`,
        submissionDir,
      };
    }

    const { containerName } = containerRes;
    const { command, args } = dockerCompile();
    const compileResult = await compileInContainer({
      containerName,
      command,
      args,
      timeoutMs: DEFAULT_COMPILE_TIMEOUT_MS,
    });

    if (!compileResult.success) {
      await destroySubmissionContainer(containerName);
      return {
        success: false,
        verdict: compileResult.verdict || 'Compile Error',
        output: compileResult.output,
        submissionDir,
      };
    }

    return {
      success: true,
      submissionDir,
      submissionId,
      containerName,
      ...onSuccess({ isDocker: true, sourcePath, submissionDir, containerName, submissionId }),
    };
  }

  // ── 2. Host Process Mode (Local Dev Fallback) ────────────────────────────────
  const { command, args, env } = hostCompile({ sourcePath, submissionDir });

  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        env: env || process.env,
        timeout: DEFAULT_COMPILE_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
      },
      (compileErr, stdout, stderr) => {
        if (compileErr) {
          const msg = compileErr.killed
            ? `Compilation timed out after ${DEFAULT_COMPILE_TIMEOUT_MS}ms`
            : preferStdoutOnError
              ? (stdout || stderr || compileErr.message)
              : (stderr || stdout || compileErr.message);

          return resolve({
            success: false,
            verdict: 'Compile Error',
            output: msg,
            submissionDir,
          });
        }

        resolve({
          success: true,
          submissionDir,
          submissionId,
          ...onSuccess({ isDocker: false, sourcePath, submissionDir, submissionId }),
        });
      }
    );
  });
}

/**
 * Prepends a binary's directory to PATH cleanly across Windows/POSIX.
 */
function envWithBinDir(binPath) {
  const binDir = path.dirname(binPath);
  const childEnv = { ...process.env };
  const pathKey = Object.keys(childEnv).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  if (binDir && binDir !== '.') {
    childEnv[pathKey] = binDir + path.delimiter + (childEnv[pathKey] || '');
  }
  return childEnv;
}

module.exports = { compileSubmission, envWithBinDir };
