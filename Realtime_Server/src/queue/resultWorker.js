const { Worker } = require('bullmq');
const redisClient = require('../../redis/client');

const ONLINE_KEY = 'online_users';

// Separate connection options for the worker (BullMQ manages its own pool)
const connection = (() => {
  const url = process.env.REDIS_URL || '';
  if (url.startsWith('rediss://') || url.startsWith('redis://')) {
    const parsed = new URL(url);
    return {
      host:     parsed.hostname,
      port:     Number(parsed.port) || (url.startsWith('rediss://') ? 6380 : 6379),
      password: parsed.password || undefined,
      username: parsed.username || undefined,
      tls:      url.startsWith('rediss://') ? {} : undefined,
    };
  }
  return { host: process.env.REDIS_HOST || 'localhost', port: Number(process.env.REDIS_PORT) || 6379 };
})();

/**
 * Start the BullMQ worker that listens on the "results" queue.
 * When a result job arrives it looks up the player's current socket ID
 * from Redis "online_users" and emits the result directly to their socket.
 *
 * Expected job data shape:
 * {
 *   jobId:         string,
 *   userId:        string,
 *   roomId:        string,
 *   status:        'accepted' | 'wrong_answer' | 'runtime_error' | 'tle' | …,
 *   testsPassed:   number,
 *   totalTests:    number,
 *   executionTime: number,   // ms
 * }
 *
 * @param {import('socket.io').Server} io
 * @returns {import('bullmq').Worker}
 */
function startResultWorker(io) {
  const worker = new Worker(
    'results',
    async (job) => {
      const {
        jobId,
        userId,
        roomId,
        status,
        testsPassed,
        totalTests,
        executionTime,
      } = job.data;

      console.log(
        `[resultWorker] 📦 Result received — jobId=${jobId} ` +
        `userId=${userId} status=${status}`
      );

      // Assemble normalized result payload with detailed fields
      const testsPassedCount = job.data.testsPassed ?? job.data.passed ?? 0;
      const totalTestsCount  = job.data.totalTests ?? job.data.total ?? 0;
      const verdict = job.data.verdict || (
        status === 'accepted' ? 'Accepted' :
        status === 'tle' ? 'Time Limit Exceeded' :
        status === 'compile_error' ? 'Compile Error' :
        status === 'runtime_error' ? 'Runtime Error' :
        status === 'ole' ? 'Output Limit Exceeded' :
        'Wrong Answer'
      );
      const isSuccess = job.data.success ?? (status === 'accepted' || (testsPassedCount === totalTestsCount && totalTestsCount > 0));

      const resultPayload = {
        jobId,
        userId,
        roomId,
        problemId:     job.data.problemId,
        status,
        verdict,
        compileError:  job.data.compileError || null,
        success:       Boolean(isSuccess),
        testsPassed:   testsPassedCount,
        totalTests:    totalTestsCount,
        passed:        testsPassedCount,
        total:         totalTestsCount,
        executionTime: executionTime || 0,
        code:          job.data.code,
        language:      job.data.language,
        matchType:     job.data.matchType || 'public',
        submitCount:   job.data.submitCount || 1,
      };

      // Look up the player's current socket ID
      const socketId = await redisClient.hget(ONLINE_KEY, userId);

      // Emit to user room (guarantees delivery across reconnects) and specific socketId
      if (socketId) {
        io.to(socketId).emit('submission-result', resultPayload);
      }
      if (userId) {
        io.to(userId).emit('submission-result', resultPayload);
      }

      console.log(
        `[resultWorker] ✅ Emitted submission-result to ` +
        `userId=${userId} (socketId=${socketId || 'offline'}) — jobId=${jobId} verdict=${verdict}`
      );
    },
    {
      connection,
      concurrency: 10,  // process up to 10 result jobs in parallel
    }
  );

  worker.on('failed', (job, err) => {
    console.error(
      `[resultWorker] ❌ Job ${job?.id} failed: ${err.message}`
    );
  });

  worker.on('error', (err) => {
    console.error('[resultWorker] Worker error:', err.message);
  });

  console.log('[resultWorker] 🚀 Listening on "results" queue');
  return worker;
}

module.exports = { startResultWorker };
