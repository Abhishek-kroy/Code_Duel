const crypto = require('crypto');

/**
 * Recursively sort object keys to ensure deterministic JSON serialization across services.
 * Handles nested objects, arrays, and primitive values.
 */
function canonicalStringify(obj) {
  if (obj === null || typeof obj !== 'object') {
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return '[' + obj.map((item) => canonicalStringify(item)).join(',') + ']';
  }
  const sortedKeys = Object.keys(obj).sort();
  const keyVals = sortedKeys.map(
    (k) => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`
  );
  return '{' + keyVals.join(',') + '}';
}

/**
 * Generate HMAC-SHA256 headers for internal inter-service HTTP calls.
 *
 * Signed payload format: `${timestamp}.${nonce}.${canonicalStringify(body)}`
 *
 * @param {object} body - Request body object
 * @param {string} [secret] - Shared internal secret (defaults to process.env.INTERNAL_SECRET)
 * @returns {{ 'x-internal-timestamp': string, 'x-internal-nonce': string, 'x-internal-signature': string }}
 */
function generateInternalAuthHeaders(body = {}, secret = process.env.INTERNAL_SECRET) {
  if (!secret || typeof secret !== 'string' || secret.trim() === '') {
    throw new Error('[internalAuth] FATAL: INTERNAL_SECRET is unset or empty during header generation');
  }

  const timestamp = Date.now().toString();
  const nonce = crypto.randomUUID();
  const canonicalBody = canonicalStringify(body || {});
  const signedPayload = `${timestamp}.${nonce}.${canonicalBody}`;

  const signature = crypto
    .createHmac('sha256', secret)
    .update(signedPayload)
    .digest('hex');

  return {
    'x-internal-timestamp': timestamp,
    'x-internal-nonce': nonce,
    'x-internal-signature': signature,
  };
}

/**
 * Factory function to create the internalAuth Express middleware.
 * Supports passing a Redis client for distributed replay protection with local memory fallback.
 *
 * @param {object} [options]
 * @param {object} [options.redisClient] - ioredis client instance (optional)
 * @param {string} [options.secret] - Internal secret override (defaults to process.env.INTERNAL_SECRET)
 * @param {number} [options.windowMs] - Timestamp validity window in ms (default: 60000ms / 60s)
 */
function createInternalAuthMiddleware(options = {}) {
  const secret = options.secret || process.env.INTERNAL_SECRET;

  if (!secret || typeof secret !== 'string' || secret.trim() === '') {
    throw new Error('[internalAuth] FATAL: INTERNAL_SECRET env var is unset or empty at startup');
  }

  const windowMs = options.windowMs || 60 * 1000;
  const redisClient = options.redisClient || null;
  const memoryNonces = new Set();

  return async function internalAuth(req, res, next) {
    const timestamp = req.headers['x-internal-timestamp'];
    const nonce = req.headers['x-internal-nonce'];
    const signature = req.headers['x-internal-signature'];

    // 1. Missing headers check
    if (!timestamp || !nonce || !signature) {
      console.warn('[internalAuth] 401: Missing internal auth headers');
      return res.status(401).json({ error: 'Unauthorized' });
    }

    // 2. Timestamp freshness check (± windowMs)
    const reqTime = Number(timestamp);
    const now = Date.now();
    if (isNaN(reqTime) || Math.abs(now - reqTime) > windowMs) {
      console.warn(`[internalAuth] 401: Timestamp outside allowed window (reqTime=${reqTime}, now=${now})`);
      return res.status(401).json({ error: 'Unauthorized' });
    }

    // 3. Replay attack check using Redis SET NX EX (or in-memory fallback)
    const nonceKey = `nonce:${nonce}`;
    const ttlSeconds = Math.ceil(windowMs / 1000);

    if (redisClient && typeof redisClient.set === 'function') {
      try {
        const acquired = await redisClient.set(nonceKey, '1', 'EX', ttlSeconds, 'NX');
        if (!acquired) {
          console.warn(`[internalAuth] 401: Replay attack detected via Redis for nonce=${nonce}`);
          return res.status(401).json({ error: 'Unauthorized' });
        }
      } catch (redisErr) {
        console.error('[internalAuth] Redis error during nonce check, falling back to memory:', redisErr.message);
        if (memoryNonces.has(nonce)) {
          console.warn(`[internalAuth] 401: Replay detected via memory fallback for nonce=${nonce}`);
          return res.status(401).json({ error: 'Unauthorized' });
        }
        memoryNonces.add(nonce);
        setTimeout(() => memoryNonces.delete(nonce), windowMs);
      }
    } else {
      if (memoryNonces.has(nonce)) {
        console.warn(`[internalAuth] 401: Replay detected via memory store for nonce=${nonce}`);
        return res.status(401).json({ error: 'Unauthorized' });
      }
      memoryNonces.add(nonce);
      setTimeout(() => memoryNonces.delete(nonce), windowMs);
    }

    // 4. HMAC signature recomputation and constant-time comparison
    try {
      const canonicalBody = canonicalStringify(req.body || {});
      const signedPayload = `${timestamp}.${nonce}.${canonicalBody}`;
      const expectedSignature = crypto
        .createHmac('sha256', secret)
        .update(signedPayload)
        .digest('hex');

      const sigBuf = Buffer.from(signature, 'utf8');
      const expBuf = Buffer.from(expectedSignature, 'utf8');

      if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
        console.warn('[internalAuth] 401: Signature mismatch');
        return res.status(401).json({ error: 'Unauthorized' });
      }
    } catch (err) {
      console.error('[internalAuth] 401: Signature verification error:', err.message);
      return res.status(401).json({ error: 'Unauthorized' });
    }

    // Signature and nonce verified
    next();
  };
}

// Default export uses process.env.INTERNAL_SECRET lazily evaluated
let defaultMiddleware = null;
function internalAuth(req, res, next) {
  if (!defaultMiddleware) {
    let redisClient = null;
    try {
      redisClient = require('../../redis/client');
    } catch (_) {}
    defaultMiddleware = createInternalAuthMiddleware({ redisClient });
  }
  return defaultMiddleware(req, res, next);
}

module.exports = {
  canonicalStringify,
  generateInternalAuthHeaders,
  createInternalAuthMiddleware,
  internalAuth,
};
