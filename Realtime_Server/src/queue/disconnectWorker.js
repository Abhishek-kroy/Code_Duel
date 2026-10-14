const { Worker } = require('bullmq');
const redisClient = require('../../redis/client');
const { internalPost } = require('../http/backend');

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

/**
 * Start the BullMQ worker for the disconnect-timeout queue.
 *
 * @param {import('socket.io').Server} io
 * @returns {import('bullmq').Worker}
 */
function startDisconnectWorker(io) {
  const worker = new Worker(
    'disconnect-timeout',
    async (job) => {
      const { roomId, userId } = job.data;
      console.log(`[disconnectWorker] ⏱️ Processing disconnect timeout for roomId=${roomId} userId=${userId}`);

      try {
        const result = await internalPost(`/internal/rooms/${roomId}/disconnect-timeout`, {
          userId,
        });

        if (result.noop) {
          console.log(`[disconnectWorker] Disconnect timeout was a no-op (reason: ${result.reason})`);
          return;
        }

        if (result.completed) {
          console.log(
            `[disconnectWorker] Match ended by disconnect for roomId=${roomId}: ` +
            `winner=${result.winnerId || 'none'} bothDisconnected=${Boolean(result.bothDisconnected)}`
          );

          // Emit match resolution to room
          if (io) {
            io.to(roomId).emit('match-ended-disconnect', {
              roomId,
              matchId: result.matchId,
              winnerId: result.winnerId || null,
              bothDisconnected: Boolean(result.bothDisconnected),
              reason: result.bothDisconnected ? 'both_disconnected' : 'opponent_disconnected',
            });
          }

          // Clean up Redis active room keys
          await redisClient.del(`active_room:${userId}`).catch(() => {});
          if (result.winnerId) {
            await redisClient.del(`active_room:${result.winnerId}`).catch(() => {});
          }
        }
      } catch (err) {
        console.error(`[disconnectWorker] ❌ Failed to process disconnect timeout for roomId=${roomId}:`, err.message);
        throw err;
      }
    },
    {
      connection,
      concurrency: 5,
    }
  );

  worker.on('error', (err) => {
    console.error('[disconnectWorker] Worker error:', err.message);
  });

  worker.on('failed', (job, err) => {
    console.error(`[disconnectWorker] Job ${job?.id} failed:`, err.message);
  });

  console.log('[disconnectWorker] 🚀 Listening on "disconnect-timeout" queue');
  return worker;
}

module.exports = { startDisconnectWorker };
