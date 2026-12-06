const { getLanguageConfig } = require('./languageConfig');
const runCode = require('./runCode');
const fetchProblem = require('./fetchProblem');
const { normalizeOutput, cleanupSubmission } = require('./outputUtils');

async function judgeCode(problemId, code, language = 'cpp') {
  console.log(`🏁 [judgeCode] Judging problemId="${problemId}", language="${language}"`);

  const problem = await fetchProblem(problemId);
  const total = problem.testCases ? problem.testCases.length : 0;
  let passed = 0;

  const { compile, command, args } = getLanguageConfig(language);

  let compileResult;
  try {
    compileResult = await compile(code);

    if (!compileResult.success) {
      return {
        success: false,
        verdict: compileResult.verdict,
        compileError: compileResult.output,
        passed,
        total,
      };
    }

    const submissionWallClockLimit = Number(process.env.SUBMISSION_WALL_CLOCK_CAP_MS) || 20000;
    const judgeStartTime = Date.now();

    const spawnCmd = command(compileResult);
    const spawnArgs = args(compileResult);

    for (let i = 0; i < total; i++) {
      const elapsed = Date.now() - judgeStartTime;
      if (elapsed > submissionWallClockLimit) {
        console.warn(`🏁 [judgeCode] Submission wall-clock limit (${submissionWallClockLimit}ms) exceeded`);
        return {
          success: false,
          verdict: 'Time Limit Exceeded',
          passed,
          total,
        };
      }

      const testCase = problem.testCases[i];
      const result = await runCode(
        spawnCmd,
        spawnArgs,
        language,
        testCase.input,
        problem.timeLimit || 2000,
        compileResult.containerName || null
      );

      if (!result.success) {
        return {
          success: false,
          verdict: result.verdict,
          passed,
          total,
        };
      }

      const cleanOutput = normalizeOutput(result.output);
      const cleanExpected = normalizeOutput(testCase.output);

      if (cleanOutput !== cleanExpected) {
        return {
          success: false,
          verdict: 'Wrong Answer',
          passed,
          total,
        };
      }

      passed++;
    }

    return {
      success: true,
      verdict: 'Accepted',
      passed,
      total,
    };
  } finally {
    await cleanupSubmission(compileResult);
  }
}

module.exports = judgeCode;
