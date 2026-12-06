const path = require('path');
const { compileSubmission, envWithBinDir } = require('./compileHelper');

/**
 * Compiles untrusted C++ submissions in an isolated Docker container (or host fallback).
 */
async function compileCpp(code) {
  const gxxPath = process.env.GXX_PATH || 'g++';

  return compileSubmission({
    language: 'cpp',
    filename: 'main.cpp',
    code,
    dockerCompile: () => ({
      command: 'g++',
      args: ['-O2', '-std=c++17', '/work/main.cpp', '-o', '/work/main'],
    }),
    hostCompile: ({ sourcePath, submissionDir }) => ({
      command: gxxPath,
      args: ['-O2', '-std=c++17', sourcePath, '-o', path.join(submissionDir, process.platform === 'win32' ? 'main.exe' : 'main')],
      env: envWithBinDir(gxxPath),
    }),
    onSuccess: ({ isDocker, submissionDir }) => ({
      exePath: isDocker
        ? '/work/main'
        : path.join(submissionDir, process.platform === 'win32' ? 'main.exe' : 'main'),
    }),
  });
}

module.exports = compileCpp;
