const path = require('path');
const { executeSandboxed } = require('./sandbox');

/**
 * Runs a compiled binary or script uniformly inside the sandbox
 * (per-submission Docker container when `containerName` is set, or host process fallback).
 *
 * @param {string} command
 * @param {Array<string>} args
 * @param {string} language - 'c' | 'cpp' | 'java' | 'python'
 * @param {string} input
 * @param {number} [timeLimit=2000]
 * @param {string|null} [containerName=null]
 */
function runCode(command, args, language, input, timeLimit = 2000, containerName = null) {
  const childEnv = { ...process.env };
  const pathKey = Object.keys(childEnv).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  const pathVal = childEnv[pathKey] || '';

  const pathsToPrepend = [];
  if (language === 'cpp' && process.env.GXX_PATH) {
    pathsToPrepend.push(path.dirname(process.env.GXX_PATH));
  } else if (language === 'c' && process.env.GCC_PATH) {
    pathsToPrepend.push(path.dirname(process.env.GCC_PATH));
  } else if (language === 'java' && process.env.JAVA_PATH && process.env.JAVA_PATH.includes(path.sep)) {
    pathsToPrepend.push(path.dirname(process.env.JAVA_PATH));
  } else if (language === 'python' && process.env.PYTHON_PATH && process.env.PYTHON_PATH.includes(path.sep)) {
    pathsToPrepend.push(path.dirname(process.env.PYTHON_PATH));
  }

  if (pathsToPrepend.length > 0) {
    childEnv[pathKey] = pathsToPrepend.join(path.delimiter) + path.delimiter + pathVal;
  }

  return executeSandboxed({
    command,
    args,
    env: childEnv,
    input,
    timeLimitMs: timeLimit,
    memLimitMb: Number(process.env.SANDBOX_MEM_LIMIT_MB) || 256,
    maxProcs: Number(process.env.SANDBOX_MAX_PROCS) || 32,
    maxOutputBytes: Number(process.env.SANDBOX_MAX_OUTPUT_BYTES) || 1024 * 1024,
    language,
    containerName,
  });
}

module.exports = runCode;
