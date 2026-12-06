const { Worker } = require('bullmq');
const { db } = require('../config/firebase');
const { FieldValue } = require('firebase-admin/firestore');

const redisUrl = process.env.REDIS_URL || '';
let connection;
if (redisUrl.startsWith('rediss://') || redisUrl.startsWith('redis://')) {
  const parsed = new URL(redisUrl);
  connection = {
    host:     parsed.hostname,
    port:     Number(parsed.port) || (redisUrl.startsWith('rediss://') ? 6380 : 6379),
    password: parsed.password || undefined,
    username: parsed.username || undefined,
    tls:      redisUrl.startsWith('rediss://') ? {} : undefined,
  };
} else {
  connection = {
    host: process.env.REDIS_HOST || '127.0.0.1',
    port: Number(process.env.REDIS_PORT) || 6379,
  };
}

function submissionsColl(uid, matchType) {
  const subColl = matchType === 'private' ? 'privateSubmissions' : 'publicSubmissions';
  return db.collection('users').doc(uid).collection(subColl);
}

/**
 * Starts the BullMQ worker that listens on the "submissions-persist" queue.
 * Compiler Server pushes completed submission details here.
 * This worker authoritatively persists code, verdict, and execution metrics into Firestore.
 */
function startSubmissionWorker() {
  const worker = new Worker(
    'submissions-persist',
    async (job) => {
      const {
        userId,
        problemId,
        roomId,
        matchId,
        matchType = 'public',
        code = '',
        language = 'cpp',
        verdict = 'Unknown',
        status = null,
        passed = 0,
        total = 0,
        submitCount = 1,
        executionTime = null,
        compileError = null,
      } = job.data;

      if (!userId || !problemId) {
        console.warn(`[submissionWorker] ⚠️ Job ${job.id} skipped — missing userId or problemId`);
        return;
      }

      console.log(
        `[submissionWorker] 💾 Persisting submission for user=${userId} ` +
        `problem=${problemId} (${matchType}) verdict=${verdict} passed=${passed}/${total}`
      );

      const record = {
        userId,
        problemId,
        roomId:        roomId || matchId || null,
        matchId:       matchId || roomId || null,
        matchType:     matchType === 'private' ? 'private' : 'public',
        code:          code || '',
        language:      language || 'cpp',
        verdict,
        status:        status || verdict,
        passed:        Number(passed) || 0,
        total:         Number(total) || 0,
        submitCount:   Number(submitCount) || 1,
        executionTime: executionTime != null ? Number(executionTime) : null,
        compileError:  compileError || null,
        submittedAt:   FieldValue.serverTimestamp(),
      };

      // 1. Write to user subcollection
      const docRef = await submissionsColl(userId, record.matchType).add(record);

      // 2. Mirror to global submissions collection
      try {
        await db.collection('submissions').add(record);
      } catch (globalErr) {
        console.warn(`[submissionWorker] Warning mirroring to global submissions: ${globalErr.message}`);
      }

      console.log(`[submissionWorker] ✅ Submission saved: docId=${docRef.id} userId=${userId}`);
    },
    {
      connection,
      concurrency: 5,
    }
  );

  worker.on('failed', (job, err) => {
    console.error(`[submissionWorker] ❌ Job ${job?.id} failed: ${err.message}`);
  });

  worker.on('error', (err) => {
    console.error('[submissionWorker] Worker connection error:', err.message);
  });

  console.log('[submissionWorker] 🚀 Listening on "submissions-persist" queue (concurrency=5)');
  return worker;
}

module.exports = { startSubmissionWorker };

