const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

// ── Test 1a: HMAC Inter-Service Authentication ─────────────────────────────────
const {
  canonicalStringify,
  generateInternalAuthHeaders,
  createInternalAuthMiddleware,
} = require('../Code_Duel_B/src/middlewares/internalAuth');

const TEST_SECRET = 'test-secret-key-123456789012345678901234567890';

test('1a. canonicalStringify produces deterministic output regardless of key order', () => {
  const obj1 = { z: 1, a: 2, m: { y: 10, b: 20 } };
  const obj2 = { a: 2, m: { b: 20, y: 10 }, z: 1 };
  assert.equal(canonicalStringify(obj1), canonicalStringify(obj2));
  assert.equal(canonicalStringify(obj1), '{"a":2,"m":{"b":20,"y":10},"z":1}');
});

test('1a. Missing or empty INTERNAL_SECRET fails loudly at startup', () => {
  assert.throws(
    () => {
      createInternalAuthMiddleware({ secret: '' });
    },
    /FATAL: INTERNAL_SECRET/
  );
});

test('1a. Valid HMAC signature is accepted by internalAuth middleware', async () => {
  const middleware = createInternalAuthMiddleware({ secret: TEST_SECRET, windowMs: 60000 });
  const body = { roomId: 'room-123', winnerId: 'user-a' };
  const headers = generateInternalAuthHeaders(body, TEST_SECRET);

  let nextCalled = false;
  const req = { headers, body };
  const res = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
  };

  await middleware(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, true);
  assert.equal(res.statusCode, 200);
});

test('1a. Tampered body is rejected with 401 and signature mismatch', async () => {
  const middleware = createInternalAuthMiddleware({ secret: TEST_SECRET, windowMs: 60000 });
  const originalBody = { roomId: 'room-123', winnerId: 'user-a' };
  const headers = generateInternalAuthHeaders(originalBody, TEST_SECRET);

  let nextCalled = false;
  // Attacker modifies the body in flight
  const req = { headers, body: { roomId: 'room-123', winnerId: 'user-hacker' } };
  const res = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
  };

  await middleware(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.error, 'Unauthorized');
});

test('1a. Stale timestamp outside window is rejected with 401', async () => {
  const middleware = createInternalAuthMiddleware({ secret: TEST_SECRET, windowMs: 1000 });
  const body = { action: 'ping' };
  const timestamp = (Date.now() - 5000).toString(); // 5 seconds ago, window is 1s
  const nonce = crypto.randomUUID();
  const canonicalBody = canonicalStringify(body);
  const signature = crypto
    .createHmac('sha256', TEST_SECRET)
    .update(`${timestamp}.${nonce}.${canonicalBody}`)
    .digest('hex');

  const req = {
    headers: {
      'x-internal-timestamp': timestamp,
      'x-internal-nonce': nonce,
      'x-internal-signature': signature,
    },
    body,
  };
  const res = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
  };

  let nextCalled = false;
  await middleware(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
});

test('1a. Replayed nonce within window is rejected with 401', async () => {
  const middleware = createInternalAuthMiddleware({ secret: TEST_SECRET, windowMs: 60000 });
  const body = { amount: 100 };
  const headers = generateInternalAuthHeaders(body, TEST_SECRET);

  const req1 = { headers, body };
  const res1 = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
  };
  let nextCalled1 = false;
  await middleware(req1, res1, () => {
    nextCalled1 = true;
  });
  assert.equal(nextCalled1, true);

  // Attempt replay of same nonce and signature
  const req2 = { headers, body };
  const res2 = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
  };
  let nextCalled2 = false;
  await middleware(req2, res2, () => {
    nextCalled2 = true;
  });

  assert.equal(nextCalled2, false);
  assert.equal(res2.statusCode, 401);
});

// ── Test 1b: Server-Side Match Outcome Verification ───────────────────────────
test('1b. Server-side outcome validation rejects forged win when room doc shows loss', () => {
  // Simulate the verification logic from matches.js router.post("/complete")
  function verifyMatchOutcome({ roomData, winnerId, loserId, isDraw }) {
    const participants = roomData.participants || {};
    if (!isDraw) {
      const winnerP = participants[winnerId] || {};
      const loserP = participants[loserId] || {};

      const winnerSolved = Boolean(winnerP.solved);
      const loserSolved = Boolean(loserP.solved);
      const winnerScore = Number(winnerP.score ?? winnerP.testCasesPassed ?? 0);
      const loserScore = Number(loserP.score ?? loserP.testCasesPassed ?? 0);
      const loserSurrendered = Boolean(loserP.surrendered);

      let isOutcomeConsistent = false;
      if (loserSurrendered) {
        isOutcomeConsistent = true;
      } else if (winnerSolved && !loserSolved) {
        isOutcomeConsistent = true;
      } else if (winnerSolved && loserSolved) {
        isOutcomeConsistent = true;
      } else if (!winnerSolved && !loserSolved) {
        isOutcomeConsistent = winnerScore > loserScore;
      }

      return isOutcomeConsistent;
    }
    return false;
  }

  // Hacker claims win, but room document shows opponent solved and hacker didn't
  const roomData = {
    status: 'active',
    participants: {
      'user-hacker': { score: 1, testCasesPassed: 1, solved: false },
      'user-victim': { score: 5, testCasesPassed: 5, solved: true },
    },
  };

  const isLegit = verifyMatchOutcome({
    roomData,
    winnerId: 'user-hacker',
    loserId: 'user-victim',
    isDraw: false,
  });

  assert.equal(isLegit, false, 'Forged win must be rejected!');

  // Real win where winner solved and loser didn't
  const legitWin = verifyMatchOutcome({
    roomData,
    winnerId: 'user-victim',
    loserId: 'user-hacker',
    isDraw: false,
  });

  assert.equal(legitWin, true, 'Legitimate win must pass!');
});

// ── Test 1c: Rate Limiter Middleware ──────────────────────────────────────────
const { createRateLimiter } = require('../Code_Duel_B/src/middlewares/rateLimiter');

test('1c. Rate limiter allows requests up to limit and blocks subsequent with 429', async () => {
  const limiter = createRateLimiter({
    windowMs: 1000,
    max: 2,
    keyGenerator: () => 'test-ip-1',
    client: null, // Test in-memory fallback
  });

  const makeReq = () => {
    const headers = {};
    const res = {
      statusCode: 200,
      headers,
      setHeader(k, v) {
        headers[k] = v;
      },
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(d) {
        this.data = d;
        return this;
      },
    };
    return res;
  };

  let next1 = false,
    next2 = false,
    next3 = false;

  const res1 = makeReq();
  await limiter({}, res1, () => {
    next1 = true;
  });
  assert.equal(next1, true);
  assert.equal(res1.statusCode, 200);
  assert.equal(res1.headers['RateLimit-Remaining'], 1);

  const res2 = makeReq();
  await limiter({}, res2, () => {
    next2 = true;
  });
  assert.equal(next2, true);
  assert.equal(res2.statusCode, 200);
  assert.equal(res2.headers['RateLimit-Remaining'], 0);

  // Third request exceeds limit of 2
  const res3 = makeReq();
  await limiter({}, res3, () => {
    next3 = true;
  });
  assert.equal(next3, false);
  assert.equal(res3.statusCode, 429);
  assert.equal(res3.data.error, 'Too Many Requests');
  assert.ok(res3.headers['Retry-After'] >= 1);
});
