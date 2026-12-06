require('dotenv').config();
const { Worker } = require('bullmq');
const judgeCode = require('../services/judgeCode');
const { getEffectiveSandboxMode } = require('../services/dockerManager');
const {
  connection,
  resultsQueue,
  submissionsPersistQueue,
} = require('./queues');

// Fail fast on startup if REQUIRE_DOCKER=true and Docker daemon is unavailable
getEffectiveSandboxMode()
  .then((mode) => console.log(`[worker] Sandbox mode initialized: ${mode}`))
  .catch((err) => {
    console.error('[worker] FATAL:', err.message);
    process.exit(1);
  });

// ── Submissions worker (Pure Compiler Compute) ────────────────────────────────
/**
 * Processes compilation jobs from the "submissions" BullMQ queue.
 * Compiler strictly compiles and judges — it has ZERO database access.
 *
 * Upon completion, it broadcasts to TWO queues:
 * 1. "results" -> Realtime_Server -> Client WebSocket for instant UI feedback.
 * 2. "submissions-persist" -> Code_Duel_B -> Firestore DB for authoritative persistence.
 */
const submissionsWorker = new Worker(
  'submissions',
  async (job) => {
    const {
      jobId = job.id,
      userId,
      roomId = null,
      matchId = null,
      language = 'cpp',
      code,
      problemId,
      matchType = 'public',
      submitCount = 1,
    } = job.data;

    console.log(
      `\n[worker] 📥 Job received — jobId=${jobId} userId=${userId} ` +
      `roomId=${roomId} language=${language} problemId=${problemId}`
    );

    const startTime = Date.now();
    let judgeResult;

    try {
      // Delegate entirely to judgeCode service (pure sandboxed compilation)
      judgeResult = await judgeCode(problemId, code, language);
    } catch (err) {
      console.error(`[worker] ❌ judgeCode threw for jobId=${jobId}:`, err.message);

      // Push error result to UI queue so duel player receives immediate failure notification
      if (roomId) {
        try {
          await resultsQueue.add('result', {
            jobId,
            userId,
            roomId,
            problemId,
            language,
            code,
            matchType,
            submitCount,
            status:        'internal_error',
            verdict:       'Internal Error',
            compileError:  err.message,
            success:       false,
            passed:        0,
            total:         0,
            testsPassed:   0,
            totalTests:    0,
            executionTime: Date.now() - startTime,
          });
        } catch (queueErr) {
          console.error(`[worker] Failed to enqueue internal_error to resultsQueue:`, queueErr.message);
        }
      }
      throw err; // re-throw so BullMQ marks the job as failed / retries
    }

    const executionTime = Date.now() - startTime;

    // Map judgeCode's verdict string to a normalised status token
    const statusMap = {
      'Accepted':               'accepted',
      'Wrong Answer':           'wrong_answer',
      'Time Limit Exceeded':    'tle',
      'Runtime Error':          'runtime_error',
      'Compile Error':          'compile_error',
      'Output Limit Exceeded':  'ole',
    };
    const status = statusMap[judgeResult.verdict] ?? 'unknown';

    // 1. Lightweight UI payload for Realtime_Server & HTTP job result
    const uiPayload = {
      jobId,
      userId,
      roomId,
      problemId,
      language,
      code,
      matchType,
      submitCount,
      status,
      verdict:       judgeResult.verdict,
      compileError:  judgeResult.compileError || null,
      success:       Boolean(judgeResult.success),
      passed:        judgeResult.passed ?? 0,
      total:         judgeResult.total  ?? 0,
      testsPassed:   judgeResult.passed ?? 0,
      totalTests:    judgeResult.total  ?? 0,
      executionTime,
    };

    // 2. Detailed persistence payload for Backend API (Code_Duel_B)
    const persistPayload = {
      jobId,
      userId,
      roomId,
      matchId:       matchId || roomId,
      matchType,
      code,
      language,
      problemId,
      verdict:       judgeResult.verdict,
      status,
      passed:        judgeResult.passed ?? 0,
      total:         judgeResult.total  ?? 0,
      submitCount,
      executionTime,
      compileError:  judgeResult.compileError || null,
    };

    let persisted = true;
    const queueTasks = [];

    if (roomId) {
      queueTasks.push(
        resultsQueue.add('result', uiPayload, { jobId }).catch((err) => {
          console.error(`[worker] resultsQueue.add failed for jobId=${jobId}:`, err.message);
        })
      );
    }

    if (userId) {
      queueTasks.push(
        submissionsPersistQueue
          .add('persist', persistPayload, { jobId: `persist-${jobId}` })
          .catch((err) => {
            persisted = false;
            console.error(`[worker] submissionsPersistQueue.add failed for jobId=${jobId}:`, err.message);
          })
      );
    } else {
      persisted = false;
    }

    await Promise.all(queueTasks);

    const returnValue = {
      ...uiPayload,
      persisted,
      ...(persisted ? {} : { warning: 'Submission judged, but queuing history persistence failed.' }),
    };

    console.log(
      `[worker] ✅ Done — jobId=${jobId} status=${status} ` +
      `passed=${uiPayload.testsPassed}/${uiPayload.totalTests} ` +
      `time=${executionTime}ms persisted=${persisted}`
    );

    return returnValue;
  },
  {
    connection,
    concurrency: Number(process.env.WORKER_CONCURRENCY) || 2, // limit parallel compilations to avoid CPU contention
  }
);

submissionsWorker.on('failed', (job, err) => {
  console.error(`[worker] ❌ Job ${job?.id} permanently failed: ${err.message}`);
});

submissionsWorker.on('error', (err) => {
  console.error('[worker] Worker error:', err.message);
});

async function closeWorker() {
  await submissionsWorker.close();
}

console.log(`[worker] 🚀 Listening on "submissions" queue (concurrency=${Number(process.env.WORKER_CONCURRENCY) || 2})`);

module.exports = { submissionsWorker, resultsQueue, submissionsPersistQueue, closeWorker };
