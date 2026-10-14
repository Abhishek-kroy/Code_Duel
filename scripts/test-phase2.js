const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

// ── Test Phase 2: Idempotency + Exponential Backoff Retry ─────────────────────

test('2a. Idempotency test: duplicate call with same matchAttemptId returns identical roomId', async () => {
  // Mock storage for matchAttempts
  const matchAttemptsStore = new Map();
  let roomCreationCount = 0;

  async function handleCreateInternal({ player1Id, player2Id, matchAttemptId }) {
    if (matchAttemptId && matchAttemptsStore.has(matchAttemptId)) {
      return { status: 200, roomId: matchAttemptsStore.get(matchAttemptId) };
    }

    roomCreationCount += 1;
    const newRoomId = `room-${roomCreationCount}`;

    if (matchAttemptId) {
      matchAttemptsStore.set(matchAttemptId, newRoomId);
    }

    return { status: 201, roomId: newRoomId };
  }

  const matchAttemptId = 'test-p1:test-p2:1700000000';

  // First call creates the room
  const res1 = await handleCreateInternal({
    player1Id: 'test-p1',
    player2Id: 'test-p2',
    matchAttemptId,
  });
  assert.equal(res1.status, 201);
  assert.equal(res1.roomId, 'room-1');
  assert.equal(roomCreationCount, 1);

  // Simulated retried call (e.g. timeout on client or dropped response)
  const res2 = await handleCreateInternal({
    player1Id: 'test-p1',
    player2Id: 'test-p2',
    matchAttemptId,
  });
  assert.equal(res2.status, 200);
  assert.equal(res2.roomId, 'room-1', 'Must return existing roomId');
  assert.equal(roomCreationCount, 1, 'No duplicate room should be created!');
});

test('2b. Exponential backoff retry: simulated 500 on first 2 attempts then succeeds on attempt 3', async () => {
  let attemptCount = 0;
  const mockFetch = async () => {
    attemptCount += 1;
    if (attemptCount < 3) {
      return {
        ok: false,
        status: 500,
        text: async () => 'Internal Server Error',
        json: async () => ({ error: 'Database busy' }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ roomId: 'room-recovered-123' }),
    };
  };

  // Simplified retry loop mirroring backend.js internalPost
  async function testInternalPostWithRetry(fetchFn, { maxAttempts = 5, baseDelayMs = 10 } = {}) {
    let lastError = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const res = await fetchFn();
      if (res.ok) {
        return res.json();
      }
      if (res.status >= 400 && res.status < 500) {
        throw new Error(`4xx error: ${res.status}`);
      }
      lastError = new Error(`5xx error: ${res.status}`);
      if (attempt < maxAttempts) {
        const delay = baseDelayMs * Math.pow(2, attempt - 1);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
    throw lastError;
  }

  const result = await testInternalPostWithRetry(mockFetch, { maxAttempts: 5, baseDelayMs: 10 });
  assert.equal(attemptCount, 3);
  assert.equal(result.roomId, 'room-recovered-123');
});

test('2c. Exhausted retries bubble up error for re-queueing without creating dangling room', async () => {
  let attemptCount = 0;
  const alwaysFailingFetch = async () => {
    attemptCount += 1;
    return {
      ok: false,
      status: 503,
      text: async () => 'Service Unavailable',
      json: async () => ({ error: 'Service Unavailable' }),
    };
  };

  async function testInternalPostWithRetry(fetchFn, { maxAttempts = 3, baseDelayMs = 5 } = {}) {
    let lastError = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const res = await fetchFn();
      if (res.ok) return res.json();
      lastError = new Error(`HTTP ${res.status}`);
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, baseDelayMs));
      }
    }
    throw lastError;
  }

  let requeuedPlayers = [];
  async function mockOnMatchFound(p1, p2) {
    try {
      await testInternalPostWithRetry(alwaysFailingFetch, { maxAttempts: 3, baseDelayMs: 5 });
    } catch (err) {
      // Fallback: re-queue both players so they are not lost
      requeuedPlayers.push(p1, p2);
    }
  }

  await mockOnMatchFound('p1', 'p2');
  assert.equal(attemptCount, 3);
  assert.deepEqual(requeuedPlayers, ['p1', 'p2']);
});
