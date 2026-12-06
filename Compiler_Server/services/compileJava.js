const { compileSubmission, envWithBinDir } = require('./compileHelper');

// Java requires the public class name to match the filename.
const JAVA_CLASS_NAME = 'Main';

/**
 * Compiles untrusted Java submissions in an isolated Docker container (or host fallback).
 */
async function compileJava(code) {
  const javacPath = process.env.JAVAC_PATH || 'javac';

  return compileSubmission({
    language: 'java',
    filename: `${JAVA_CLASS_NAME}.java`,
    code,
    preferStdoutOnError: true,
    dockerCompile: () => ({
      command: 'javac',
      args: [`/work/${JAVA_CLASS_NAME}.java`],
    }),
    hostCompile: ({ sourcePath }) => ({
      command: javacPath,
      args: [sourcePath],
      env: envWithBinDir(javacPath),
    }),
    onSuccess: ({ isDocker, submissionDir }) => ({
      classDir: isDocker ? '/work' : submissionDir,
      className: JAVA_CLASS_NAME,
    }),
  });
}

module.exports = compileJava;
