const crypto = require('crypto');
const BACKEND_URL = process.env.BACKEND_URL || 'http://localhost:4000';

const CREATE_ROOM_PATH   = '/api/rooms/create-internal';
const UPDATE_RATINGS_PATH = '/api/users/update-ratings-internal';

const { generateInternalAuthHeaders } = require('../middlewares/internalAuth');

// ── Shared helper with exponential backoff + jitter ──────────────────────────
async function internalPost(path, body, options = {}) {
  const url = `${BACKEND_URL}${path}`;
  const maxAttempts = options.maxAttempts || 5;
  const baseDelayMs = options.baseDelayMs || 200;
  const maxDelayMs  = options.maxDelayMs  || 3000;

  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // Generate fresh HMAC headers per attempt so timestamp/nonce remain within valid replay window
    const authHeaders = generateInternalAuthHeaders(body);
    let res;

    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders,
        },
        body: JSON.stringify(body),
      });
    } catch (networkErr) {
      lastError = new Error(`[backend] Network error calling ${url}: ${networkErr.message}`);
      console.warn(`[backend] Attempt ${attempt}/${maxAttempts} network failure: ${networkErr.message}`);

      if (attempt < maxAttempts) {
        const jitter = Math.random() * 100;
        const delay = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1) + jitter);
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }
      throw lastError;
    }

    if (res.ok) {
      return res.json();
    }

    // Capture error body for diagnostic logging
    let detail = '';
    try {
      const b = await res.json();
      detail = b.message || JSON.stringify(b);
    } catch {
      detail = await res.text().catch(() => '');
    }

    lastError = new Error(`[backend] POST ${path} failed — HTTP ${res.status}: ${detail}`);

    // If HTTP 4xx, validation/auth error — do NOT retry
    if (res.status >= 400 && res.status < 500) {
      console.error(`[backend] Client error HTTP ${res.status} on ${path} (non-retryable): ${detail}`);
      throw lastError;
    }

    // HTTP 5xx: server error — retry with exponential backoff + jitter
    console.warn(`[backend] Attempt ${attempt}/${maxAttempts} failed with HTTP ${res.status}: ${detail}`);
    if (attempt < maxAttempts) {
      const jitter = Math.random() * 100;
      const delay = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1) + jitter);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  throw lastError;
}

// ── createRoom ────────────────────────────────────────────────────────────────
/**
 * Ask the backend to create a new game room for two matched players.
 * Supports idempotency key (matchAttemptId) for safe retry.
 *
 * @param {string} player1Id
 * @param {string} player2Id
 * @param {string} [matchAttemptId]
 * @param {{ status?: 'active'|'waiting', lazyProblem?: boolean }} [options]
 * @returns {Promise<string>} roomId returned by the backend
 */
async function createRoom(player1Id, player2Id, matchAttemptId, options = {}) {
  const attemptId = matchAttemptId || crypto.randomUUID();
  const payload = {
    player1Id,
    player2Id,
    matchAttemptId: attemptId,
  };
  if (options.status) payload.status = options.status;
  if (options.lazyProblem !== undefined) payload.lazyProblem = options.lazyProblem;

  const data = await internalPost(CREATE_ROOM_PATH, payload);

  if (!data.roomId) {
    throw new Error(
      `[backend] createRoom response missing roomId: ${JSON.stringify(data)}`
    );
  }

  return data.roomId;
}

// ── updateRatings ─────────────────────────────────────────────────────────────
/**
 * Ask the backend to persist new ELO ratings for both players in Firestore.
 *
 * @param {{
 *   roomId:          string,
 *   matchId?:        string,
 *   winnerId:        string,
 *   loserId:         string,
 *   newWinnerRating: number,
 *   newLoserRating:  number,
 *   winnerDelta:     number,
 *   loserDelta:      number,
 *   isDraw:          boolean,
 *   matchType:       'public' | 'private',
 * }} payload
 * @returns {Promise<void>}
 */
async function updateRatings(payload) {
  await internalPost(UPDATE_RATINGS_PATH, payload);
}

module.exports = { createRoom, updateRatings, internalPost };
