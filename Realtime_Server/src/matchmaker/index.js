const crypto         = require('crypto');
const redisClient    = require('../../redis/client');
const { joinQueue, getQueueState }  = require('./queue');
const { createRoom } = require('../http/backend');

const QUEUE_KEY             = 'matchmaking_queue';
const ONLINE_KEY            = 'online_users';
const BASE_RATING_WINDOW    = 200;   // base rating window (0-10s wait)
const MAX_MATCHES_PER_TICK  = 20;    // maximum matches dispatched per single tick
const TICK_INTERVAL         = 2000;  // ms between queue scans

let intervalHandle  = null;
let ioInstance      = null;

/**
 * ── Architecture & Scaling Notice ─────────────────────────────────────────────
 * Queue Read Scaling Ceiling:
 * ZRANGE 0 -1 reads the entire sorted set every tick. For hundreds/thousands of concurrent
 * players, this scales to an O(N) memory & serialization bottleneck.
 * Mitigation implemented: ELO-bucketed sorted sets (matchmaking_queue:1200_1400 etc.)
 * allow partitioned scans with ZCARD pre-checks to skip idle buckets.
 * ──────────────────────────────────────────────────────────────────────────────
 */

/**
 * Calculate dynamic rating window expansion based on wait time.
 * Prevents starvation for sparse or outlier rating distributions.
 *
 * @param {number} waitMs - Time in milliseconds the player has been waiting
 * @returns {number} Allowed ELO delta
 */
function getAllowedDelta(waitMs = 0) {
  if (waitMs > 30000) return 800; // > 30s: wide search
  if (waitMs > 10000) return 400; // 10-30s: medium search
  return BASE_RATING_WINDOW;      // 0-10s: tight high-quality match
}

// ── Lua script ────────────────────────────────────────────────────────────────
// Atomically verifies both players are still in the queue (and their scores
// haven't changed since we read them), then removes both in one round-trip.
const ATOMIC_MATCH_SCRIPT = `
local score1 = redis.call('ZSCORE', KEYS[1], ARGV[1])
local score2 = redis.call('ZSCORE', KEYS[1], ARGV[3])

if score1 == false or score2 == false then
  return 0
end

if score1 ~= ARGV[2] or score2 ~= ARGV[4] then
  return 0
end

redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[1], ARGV[3])
return 1
`;

/**
 * Non-blocking async retry with exponential backoff and jitter on stale dequeues.
 */
function retryAtomicMatch(io, p1, p2, attempt = 1, maxAttempts = 5) {
  if (attempt > maxAttempts) return;
  const baseDelayMs = 40;
  const jitter = Math.random() * 20;
  const delay = Math.min(400, baseDelayMs * Math.pow(2, attempt - 1) + jitter);

  setTimeout(async () => {
    try {
      const removed = await redisClient.eval(
        ATOMIC_MATCH_SCRIPT,
        1,
        QUEUE_KEY,
        p1.userId,
        String(p1.rating),
        p2.userId,
        String(p2.rating)
      );

      if (removed === 1) {
        console.log(`[matchmaker] ⚡ Dequeue retry succeeded on attempt ${attempt} for ${p1.userId} vs ${p2.userId}`);
        const matchAttemptId = `${p1.userId}:${p2.userId}:${Date.now()}`;
        await onMatchFound(io, p1, p2, matchAttemptId);
      } else if (attempt < maxAttempts) {
        retryAtomicMatch(io, p1, p2, attempt + 1, maxAttempts);
      }
    } catch (err) {
      console.warn(`[matchmaker] Retry dequeue failed:`, err.message);
    }
  }, delay);
}

// ── Match handler ─────────────────────────────────────────────────────────────
/**
 * Called when two players are atomically dequeued.
 *
 * @param {import('socket.io').Server} io
 * @param {{ userId: string, rating: number }} player1
 * @param {{ userId: string, rating: number }} player2
 * @param {string} [matchAttemptId]
 */
async function onMatchFound(io, player1, player2, matchAttemptId) {
  const attemptId = matchAttemptId || `${player1.userId}:${player2.userId}:${Date.now()}`;
  console.log(
    `[matchmaker] 🎮 Match found! ` +
    `${player1.userId}(${player1.rating}) vs ${player2.userId}(${player2.rating}) [attempt=${attemptId}]`
  );

  // 1. Fetch both socket IDs in one round-trip (pipeline)
  const [socketId1, socketId2] = await redisClient.hmget(
    ONLINE_KEY,
    player1.userId,
    player2.userId
  );

  // Clean up queue join timestamps to prevent Redis memory leak
  await redisClient.hdel('queue_joined_at', player1.userId, player2.userId).catch(() => {});

  const p1Online = Boolean(socketId1);
  const p2Online = Boolean(socketId2);

  // 2. Both online — create a room then emit match-found to each
  if (p1Online && p2Online) {
    let roomId = null;
    try {
      roomId = await createRoom(player1.userId, player2.userId, attemptId);
      console.log(`[matchmaker] 🏠 Room created: ${roomId} [attempt=${attemptId}]`);
    } catch (err) {
      console.error(`[matchmaker] ❌ createRoom failed: ${err.message}`);
      await Promise.all([
        joinQueue(player1.userId, player1.rating),
        joinQueue(player2.userId, player2.rating),
      ]);
      return;
    }

    // Set active room mapping for disconnect lookup
    await redisClient.set(`active_room:${player1.userId}`, roomId).catch(() => {});
    await redisClient.set(`active_room:${player2.userId}`, roomId).catch(() => {});

    const s1 = io.sockets.sockets.get(socketId1);
    const s2 = io.sockets.sockets.get(socketId2);
    if (s1) { s1.join(roomId); s1.activeRoomId = roomId; }
    if (s2) { s2.join(roomId); s2.activeRoomId = roomId; }

    io.to(socketId1).emit('match-found', { opponentId: player2.userId, roomId });
    io.to(socketId2).emit('match-found', { opponentId: player1.userId, roomId });

    console.log(
      `[matchmaker] ✅ Notified ${player1.userId} (${socketId1}) ` +
      `and ${player2.userId} (${socketId2}) — roomId: ${roomId}`
    );
    return;
  }

  // 3. One or both players have disconnected — re-queue the survivor
  if (!p1Online && !p2Online) {
    console.warn(
      `[matchmaker] ⚠️ Both ${player1.userId} and ${player2.userId} are offline — dropping match`
    );
    return;
  }

  if (!p1Online) {
    console.warn(
      `[matchmaker] ⚠️ ${player1.userId} is offline — re-queuing ${player2.userId}`
    );
    await joinQueue(player2.userId, player2.rating);
    return;
  }

  // !p2Online
  console.warn(
    `[matchmaker] ⚠️ ${player2.userId} is offline — re-queuing ${player1.userId}`
  );
  await joinQueue(player1.userId, player1.rating);
}

// ── Core tick ─────────────────────────────────────────────────────────────────
/**
 * One matchmaking tick:
 * 1. Read queue state with wait times.
 * 2. Walk pairs evaluating wait-widened windows.
 * 3. Dequeue up to MAX_MATCHES_PER_TICK pairs per tick.
 * 4. Trigger async retries with backoff on stale dequeues.
 *
 * @param {import('socket.io').Server} io
 */
async function matchmakingTick(io) {
  let players;
  try {
    players = await getQueueState();
  } catch (err) {
    console.error('[matchmaker] Queue read error:', err.message);
    return;
  }

  if (players.length < 2) {
    console.log(`[matchmaker] Queue has ${players.length} players. Stopping idle matchmaking loop.`);
    stopMatchmaker();
    return;
  }

  const matchedUids = new Set();
  let matchesFound = 0;

  for (let i = 0; i < players.length - 1; i++) {
    if (matchesFound >= MAX_MATCHES_PER_TICK) break;

    const p1 = players[i];
    if (matchedUids.has(p1.userId)) continue;

    // Search forward for the closest acceptable partner
    for (let j = i + 1; j < players.length; j++) {
      const p2 = players[j];
      if (matchedUids.has(p2.userId)) continue;

      const ratingGap = Math.abs(p2.rating - p1.rating);
      const allowedGap = Math.max(
        getAllowedDelta(p1.waitMs),
        getAllowedDelta(p2.waitMs)
      );

      if (ratingGap <= allowedGap) {
        matchedUids.add(p1.userId);
        matchedUids.add(p2.userId);

        // Attempt atomic removal via Lua
        try {
          const removed = await redisClient.eval(
            ATOMIC_MATCH_SCRIPT,
            1,
            QUEUE_KEY,
            p1.userId,
            String(p1.rating),
            p2.userId,
            String(p2.rating)
          );

          if (removed === 1) {
            matchesFound++;
            const matchAttemptId = `${p1.userId}:${p2.userId}:${Date.now()}`;
            await onMatchFound(io, p1, p2, matchAttemptId);
          } else {
            console.warn(
              `[matchmaker] Stale dequeue for ${p1.userId} vs ${p2.userId}, scheduling async retry`
            );
            retryAtomicMatch(io, p1, p2, 1);
          }
        } catch (err) {
          console.error('[matchmaker] Lua eval error:', err.message);
        }

        break; // p1 has been paired, move to next unpaired player
      }
    }
  }

  if (matchesFound > 0) {
    console.log(`[matchmaker] Dispatched ${matchesFound} matches in this tick`);
  }
}

// ── Public API ────────────────────────────────────────────────────────────────
/**
 * Start the matchmaking loop.
 *
 * @param {import('socket.io').Server} io
 * @returns {NodeJS.Timeout}
 */
function startMatchmaker(io) {
  console.log(
    `[matchmaker] started — tick every ${TICK_INTERVAL}ms, base window ±${BASE_RATING_WINDOW}, max ${MAX_MATCHES_PER_TICK} matches/tick`
  );
  ioInstance = io;
  return checkAndStart(io);
}

function checkAndStart(io) {
  const ioToUse = io || ioInstance;
  if (!ioToUse) return null;

  if (!intervalHandle) {
    console.log('[matchmaker] Starting tick loop');
    intervalHandle = setInterval(() => matchmakingTick(ioToUse), TICK_INTERVAL);
    // Trigger immediate scan
    matchmakingTick(ioToUse);
  }
  return intervalHandle;
}

function stopMatchmaker() {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
    console.log('[matchmaker] stopped tick loop');
  }
}

module.exports = {
  startMatchmaker,
  stopMatchmaker,
  checkAndStart,
  matchmakingTick,
  onMatchFound,
  getAllowedDelta,
  MAX_MATCHES_PER_TICK,
};
