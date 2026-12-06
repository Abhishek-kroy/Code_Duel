require('dotenv').config();
const { Queue, QueueEvents } = require('bullmq');

// ── BullMQ connection options ─────────────────────────────────────────────────
// Supports both plain redis:// (local) and Upstash rediss:// (TLS, cloud).
// BullMQ manages its own internal Redis connections; we pass options rather
// than a shared ioredis instance so it can control blocking reads itself.
function buildRedisConnection() {
  const redisUrl = process.env.REDIS_URL || '';
  if (redisUrl.startsWith('rediss://') || redisUrl.startsWith('redis://')) {
    const parsed = new URL(redisUrl);
    return {
      host:     parsed.hostname,
      port:     Number(parsed.port) || (redisUrl.startsWith('rediss://') ? 6380 : 6379),
      password: parsed.password || undefined,
      username: parsed.username || undefined,
      tls:      redisUrl.startsWith('rediss://') ? {} : undefined,
    };
  }
  return {
    host: process.env.REDIS_HOST || 'localhost',
    port: Number(process.env.REDIS_PORT) || 6379,
  };
}

const connection = buildRedisConnection();

// ── Queue 0: Submissions queue (FIFO compute queue consumed by worker.js) ─────
const submissionsQueue = new Queue('submissions', {
  connection,
  defaultJobOptions: {
    removeOnComplete: { age: 3600, count: 500 },
    removeOnFail:     { age: 3600, count: 200 },
  },
});

submissionsQueue.on('error', (err) => {
  console.error('[queues] submissions queue error:', err.message);
});

const submissionsQueueEvents = new QueueEvents('submissions', { connection });
submissionsQueueEvents.on('error', (err) => {
  console.error('[queues] submissions queue events error:', err.message);
});

// ── Queue 1: Results queue (UI feedback consumed by Realtime_Server) ──────────
const resultsQueue = new Queue('results', {
  connection,
  defaultJobOptions: {
    removeOnComplete: { count: 500 },
    removeOnFail:     { count: 200 },
  },
});

resultsQueue.on('error', (err) => {
  console.error('[queues] results queue error:', err.message);
});

// ── Queue 2: Submissions persistence queue (DB persistence consumed by Code_Duel_B)
const submissionsPersistQueue = new Queue('submissions-persist', {
  connection,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 1000 },
    removeOnComplete: { count: 500 },
    removeOnFail:     { count: 200 },
  },
});

submissionsPersistQueue.on('error', (err) => {
  console.error('[queues] submissions-persist queue error:', err.message);
});

async function closeQueues() {
  await Promise.allSettled([
    submissionsQueueEvents.close(),
    submissionsQueue.close(),
    resultsQueue.close(),
    submissionsPersistQueue.close(),
  ]);
}

module.exports = {
  connection,
  submissionsQueue,
  submissionsQueueEvents,
  resultsQueue,
  submissionsPersistQueue,
  closeQueues,
};
