const express = require('express');
const { db } = require('../services/firebaseAdmin');
const runCode = require('../services/runCode');
const { getLanguageConfig } = require('../services/languageConfig');
const { normalizeOutput, cleanupSubmission } = require('../services/outputUtils');
const { authenticateToken } = require('../services/auth');
const { createRateLimiter } = require('../middlewares/rateLimiter');
const { validateExecutionBody } = require('../middlewares/validateExecution');

const router = express.Router();

// Lightweight semaphore capping parallel HTTP /run executions to protect CPU/RAM
function createConcurrencyLimiter(maxConcurrent) {
  let active = 0;
  const waiting = [];
  return async function withLimit(fn) {
    if (active >= maxConcurrent) {
      await new Promise((resolve) => waiting.push(resolve));
    }
    active++;
    try {
      return await fn();
    } finally {
      active--;
      const next = waiting.shift();
      if (next) next();
    }
  };
}

const runWithExecLimit = createConcurrencyLimiter(Number(process.env.HTTP_EXEC_CONCURRENCY) || 4);

const runRateLimiter = createRateLimiter({
  windowMs: Number(process.env.RATE_LIMIT_RUN_WINDOW_MS) || 2000,
  max: Number(process.env.RATE_LIMIT_RUN_MAX) || 1,
  prefix: 'rl:run:',
  message: 'Run rate limit reached. Please wait before running tests again.',
});

/* ─────────────────────────────────────────
   POST /run
   Runs code against SAMPLE (visible) test cases or customInput.
   Auth runs BEFORE rate limiter so keys bind to req.user.uid.
───────────────────────────────────────── */
router.post(
  '/run',
  authenticateToken,
  runRateLimiter,
  validateExecutionBody({ allowCustomInput: true }),
  async (req, res) => {
    const { problemId, code, language: lang, isCustom, customInput } = req.validatedExec;
    console.log(`\n▶️  [Run Route] problemId="${problemId}" code length=${code.length} isCustom=${isCustom} language=${lang}`);

    let sampleTestCases = [];
    let timeLimit = 2000;

    try {
      if (isCustom) {
        sampleTestCases = [{
          input: String(customInput).replace(/\\n/g, '\n'),
          output: '',
          structuredInput: null,
        }];

        const probSnap = await db.collection('problems').doc(problemId).get();
        if (probSnap.exists) {
          const pd = probSnap.data();
          if (pd.timeLimit != null) {
            timeLimit = pd.timeLimit <= 60 ? pd.timeLimit * 1000 : pd.timeLimit;
          }
        }
      } else {
        const [tcSnap, probSnap] = await Promise.all([
          db.collection('problem_testcases').doc(problemId).get(),
          db.collection('problems').doc(problemId).get(),
        ]);

        if (!tcSnap.exists) {
          return res.status(404).json({
            success: false,
            verdict: 'Not Found',
            message: `No test cases found for problem "${problemId}"`,
          });
        }

        const raw = tcSnap.data().sampleTestCases ?? [];
        sampleTestCases = raw.map((tc) => ({
          input: String(tc.input ?? '').replace(/\\n/g, '\n'),
          output: String(tc.output ?? '').replace(/\\n/g, '\n'),
          structuredInput: tc.structuredInput ?? tc.structured_input ?? null,
        }));

        if (probSnap.exists) {
          const pd = probSnap.data();
          if (pd.timeLimit != null) {
            timeLimit = pd.timeLimit <= 60 ? pd.timeLimit * 1000 : pd.timeLimit;
          }
        }

        if (sampleTestCases.length === 0) {
          return res.status(404).json({
            success: false,
            verdict: 'Not Found',
            message: 'No sample test cases configured for this problem.',
          });
        }
      }
    } catch (err) {
      console.error('[Run Route] Firestore error:', err.message);
      return res.status(500).json({
        success: false,
        verdict: 'Internal Error',
        message: err.message,
      });
    }

    let compileResult;
    const results = [];

    try {
      const execOutcome = await runWithExecLimit(async () => {
        let spawnCmd;
        let spawnArgs;
        try {
          const { compile, command, args } = getLanguageConfig(lang);
          compileResult = await compile(code);
          if (!compileResult.success) {
            return {
              compileErrorResponse: {
                success: false,
                verdict: compileResult.verdict,
                compileError: compileResult.output,
                results: [],
              },
            };
          }
          spawnCmd = command(compileResult);
          spawnArgs = args(compileResult);
        } catch (err) {
          return { badRequest: err.message };
        }

        for (let i = 0; i < sampleTestCases.length; i++) {
          const tc = sampleTestCases[i];
          const start = Date.now();
          const runResult = await runCode(
            spawnCmd,
            spawnArgs,
            lang,
            tc.input,
            timeLimit,
            compileResult.containerName || null
          );
          const elapsed = Date.now() - start;

          const got = runResult.output != null ? normalizeOutput(runResult.output) : '';
          const expected = normalizeOutput(tc.output);
          const passed = isCustom ? runResult.success : (runResult.success && got === expected);

          results.push({
            index: i + 1,
            input: tc.input,
            expected: isCustom ? null : tc.output,
            structuredInput: tc.structuredInput ?? null,
            got: runResult.success ? runResult.output : (runResult.output || ''),
            passed,
            verdict: isCustom
              ? (runResult.success ? 'Finished' : runResult.verdict)
              : (passed ? 'Accepted' : (runResult.success ? 'Wrong Answer' : runResult.verdict)),
            time: `${elapsed}ms`,
            executionTime: elapsed,
            isCustom,
          });

          // On TLE / Runtime Error / OLE, skip remaining cases
          if (!runResult.success) {
            for (let j = i + 1; j < sampleTestCases.length; j++) {
              results.push({
                index: j + 1,
                input: sampleTestCases[j].input,
                expected: sampleTestCases[j].output,
                structuredInput: sampleTestCases[j].structuredInput ?? null,
                got: '',
                passed: false,
                verdict: 'Skipped',
                time: '—',
              });
            }
            break;
          }
        }
        return {};
      });

      if (execOutcome.badRequest) {
        return res.status(400).json({
          success: false,
          verdict: 'Bad Request',
          message: execOutcome.badRequest,
        });
      }
      if (execOutcome.compileErrorResponse) {
        return res.json(execOutcome.compileErrorResponse);
      }
    } catch (err) {
      console.error('[Run Route] Execution error:', err.message);
      return res.status(500).json({
        success: false,
        verdict: 'Internal Error',
        message: err.message,
      });
    } finally {
      await cleanupSubmission(compileResult);
    }

    const allPassed = results.every((r) => r.passed);
    const firstFailed = results.find((r) => !r.passed);

    return res.json({
      success: allPassed,
      verdict: isCustom
        ? (allPassed ? 'Finished' : (firstFailed?.verdict ?? 'Runtime Error'))
        : (allPassed ? 'All Samples Passed' : (firstFailed?.verdict ?? 'Wrong Answer')),
      results,
    });
  }
);

module.exports = router;
