const redisClient = require('../redis/client');

/**
 * In-memory fallback bucket store if Redis is unavailable
 */
const memoryBuckets = new Map();

/**
 * Create a Redis-backed rate limiter middleware for Express.
 *
 * @param {object} options
 * @param {number} options.windowMs - Time window in milliseconds
 * @param {number} options.max - Max allowed requests within windowMs
 * @param {string} [options.prefix] - Redis key prefix
 * @param {function} [options.keyGenerator] - Function extracting rate limit key from req
 * @param {string} [options.message] - Error message on rate limit exceeded
 * @param {object} [options.client] - Override Redis client (defaults to Code_Duel_B redis client)
 */
function createRateLimiter(options = {}) {
  const windowMs = options.windowMs || 60 * 1000;
  const max = options.max || 60;
  const prefix = options.prefix || 'rl:';
  const message = options.message || 'Too many requests. Please try again later.';
  const keyGenerator =
    options.keyGenerator ||
    ((req) => req.user?.uid || req.ip || req.headers['x-forwarded-for'] || 'anonymous');
  const client = options.client !== undefined ? options.client : redisClient;

  return async function rateLimitMiddleware(req, res, next) {
    const rawKey = keyGenerator(req);
    const key = `${prefix}${rawKey}`;

    let current = 0;
    let ttlMs = windowMs;

    if (client && typeof client.eval === 'function') {
      try {
        // Atomic INCR with PEXPIRE on first touch
        const luaScript = `
          local current = redis.call('INCR', KEYS[1])
          if current == 1 then
            redis.call('PEXPIRE', KEYS[1], ARGV[1])
          end
          local ttl = redis.call('PTTL', KEYS[1])
          return {current, ttl}
        `;
        const result = await client.eval(luaScript, 1, key, windowMs);
        current = Number(result[0]);
        ttlMs = Math.max(0, Number(result[1]));
      } catch (err) {
        console.warn(`[rateLimiter] Redis error for key=${key}, falling back to memory:`, err.message);
        const fallback = checkMemoryRateLimit(key, windowMs);
        current = fallback.current;
        ttlMs = fallback.ttlMs;
      }
    } else {
      const fallback = checkMemoryRateLimit(key, windowMs);
      current = fallback.current;
      ttlMs = fallback.ttlMs;
    }

    const remaining = Math.max(0, max - current);
    const resetSeconds = Math.ceil(ttlMs / 1000);

    res.setHeader('RateLimit-Limit', max);
    res.setHeader('RateLimit-Remaining', remaining);
    res.setHeader('RateLimit-Reset', resetSeconds);

    if (current > max) {
      res.setHeader('Retry-After', resetSeconds);
      console.warn(`[rateLimiter] 429 Blocked: key=${key} count=${current}/${max} retryAfter=${resetSeconds}s`);
      return res.status(429).json({
        error: 'Too Many Requests',
        message,
        retryAfter: resetSeconds,
      });
    }

    next();
  };
}

function checkMemoryRateLimit(key, windowMs) {
  const now = Date.now();
  let bucket = memoryBuckets.get(key);

  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 1, resetAt: now + windowMs };
    memoryBuckets.set(key, bucket);
    // Periodically clean memory to avoid leaks
    setTimeout(() => {
      if (memoryBuckets.get(key)?.resetAt <= Date.now()) {
        memoryBuckets.delete(key);
      }
    }, windowMs);
  } else {
    bucket.count += 1;
  }

  return {
    current: bucket.count,
    ttlMs: Math.max(0, bucket.resetAt - now),
  };
}

module.exports = {
  createRateLimiter,
};
