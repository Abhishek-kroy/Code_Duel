const path = require('path');
const { compileSubmission, envWithBinDir } = require('./compileHelper');

/**
 * Compiles untrusted C submissions in an isolated Docker container (or host fallback).
 */
async function compileC(code) {
  const gccPath = process.env.GCC_PATH || 'gcc';

  return compileSubmission({
    language: 'c',
    filename: 'main.c',
    code,
    dockerCompile: () => ({
      command: 'gcc',
      args: ['-O2', '-std=c17', '/work/main.c', '-o', '/work/main'],
    }),
    hostCompile: ({ sourcePath, submissionDir }) => ({
      command: gccPath,
      args: ['-O2', '-std=c17', sourcePath, '-o', path.join(submissionDir, process.platform === 'win32' ? 'main.exe' : 'main')],
      env: envWithBinDir(gccPath),
    }),
    onSuccess: ({ isDocker, submissionDir }) => ({
      exePath: isDocker
        ? '/work/main'
        : path.join(submissionDir, process.platform === 'win32' ? 'main.exe' : 'main'),
    }),
  });
}

module.exports = compileC;
