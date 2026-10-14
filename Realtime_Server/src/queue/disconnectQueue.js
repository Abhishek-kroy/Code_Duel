const { Queue } = require('bullmq');

const connection = (() => {
  const url = process.env.REDIS_URL || '';
  if (url.startsWith('rediss://') || url.startsWith('redis://')) {
    const parsed = new URL(url);
    return {
      host: parsed.hostname,
      port: Number(parsed.port) || (url.startsWith('rediss://') ? 6380 : 6379),
      password: parsed.password || undefined,
      username: parsed.username || undefined,
      tls: url.startsWith('rediss://') ? {} : undefined,
    };
  }
  return {
    host: process.env.REDIS_HOST || 'localhost',
    port: Number(process.env.REDIS_PORT) || 6379,
  };
})();

const disconnectTimeoutQueue = new Queue('disconnect-timeout', {
  connection,
  defaultJobOptions: {
    removeOnComplete: { count: 500 },
    removeOnFail: { count: 200 },
  },
});

disconnectTimeoutQueue.on('error', (err) => {
  console.error('[disconnectQueue] Queue error:', err.message);
});

/**
 * Enqueue a delayed disconnect timeout check.
 *
 * @param {{ roomId: string, userId: string }} payload
 * @param {number} delayMs - Delay in ms (default: 30000ms / 30s)
 */
async function addDisconnectTimeoutJob({ roomId, userId }, delayMs = 30000) {
  const jobId = `disconnect-${roomId}-${userId}-${Date.now()}`;
  await disconnectTimeoutQueue.add(
    'timeout',
    { roomId, userId },
    {
      delay: delayMs,
      jobId,
    }
  );
  console.log(`[disconnectQueue] ⏱️ Enqueued disconnect timeout job for roomId=${roomId} userId=${userId} delay=${delayMs}ms`);
}

module.exports = {
  disconnectTimeoutQueue,
  addDisconnectTimeoutJob,
};
