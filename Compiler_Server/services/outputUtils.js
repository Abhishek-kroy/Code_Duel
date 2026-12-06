const fs = require('fs');
const { destroySubmissionContainer } = require('./dockerManager');

/**
 * Normalizes line endings (\r\n -> \n) and trailing spaces per line for judge comparisons.
 * @param {string} value
 * @returns {string}
 */
function normalizeOutput(value) {
  return String(value ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .trim();
}

/**
 * Cleans up a submission's ephemeral Docker container and host temp directory.
 * Safe to call even if compilation failed or container already exited.
 *
 * @param {{ containerName?: string, submissionDir?: string }|null|undefined} compileResult
 */
async function cleanupSubmission(compileResult) {
  if (!compileResult) return;

  if (compileResult.containerName) {
    await destroySubmissionContainer(compileResult.containerName).catch(() => {});
  }

  if (compileResult.submissionDir) {
    await fs.promises.rm(compileResult.submissionDir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { normalizeOutput, cleanupSubmission };
