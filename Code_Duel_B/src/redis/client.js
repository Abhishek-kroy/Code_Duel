let Redis;
try {
  Redis = require('ioredis');
} catch (e) {
  try {
    Redis = require('../../../Realtime_Server/node_modules/ioredis');
  } catch (e2) {
    try {
      Redis = require('../../../Compiler_Server/node_modules/ioredis');
    } catch (e3) {
      Redis = null;
    }
  }
}

require('dotenv').config();

let client = null;

if (Redis) {
  const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
  const tlsOptions = redisUrl.startsWith('rediss://') ? { tls: {} } : {};

  client = new Redis(redisUrl, {
    retryStrategy(times) {
      return Math.min(times * 100, 3000);
    },
    maxRetriesPerRequest: null,
    enableOfflineQueue: true,
    ...tlsOptions,
  });

  client.on('connect', () => {
    console.log('[redis] Code_Duel_B Redis connected');
  });

  client.on('error', (err) => {
    console.error('[redis] Code_Duel_B Redis error:', err.message);
  });
} else {
  console.warn('[redis] ioredis module not found; running without persistent Redis connection');
}

module.exports = client;
