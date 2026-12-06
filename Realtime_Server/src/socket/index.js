const crypto = require('crypto');
const redisClient = require('../../redis/client');
const { joinQueue, leaveQueue } = require('../matchmaker/queue');
const { checkAndStart } = require('../matchmaker');
const { handleSocketDisconnect } = require('./disconnectHandler');
const { internalPost, createRoom } = require('../http/backend');
const { addSubmissionJob } = require('../queue/producer');

const ONLINE_USERS_KEY = 'online_users';
const CHALLENGE_TTL_SECONDS = 120;

// In-memory reverse map: socketId → userId
// Lets disconnect clean up without scanning Redis
const socketToUser = new Map();

const QUEUE_RATE_LIMIT_WINDOW_MS = Number(process.env.QUEUE_RATE_LIMIT_WINDOW_MS) || 2000;
const QUEUE_RATE_LIMIT_MAX = Number(process.env.QUEUE_RATE_LIMIT_MAX) || 2;
const fallbackQueueHistory = new Map();

function checkMemoryQueueRateLimit(key) {
  const now = Date.now();
  let timestamps = fallbackQueueHistory.get(key) || [];
  timestamps = timestamps.filter((t) => now - t < QUEUE_RATE_LIMIT_WINDOW_MS);
  if (timestamps.length >= QUEUE_RATE_LIMIT_MAX) {
    fallbackQueueHistory.set(key, timestamps);
    return true;
  }
  timestamps.push(now);
  fallbackQueueHistory.set(key, timestamps);
  return false;
}

async function isSocketQueueRateLimited(rateKey) {
  const key = `rl:ws:queue:${rateKey}`;
  if (redisClient && typeof redisClient.eval === 'function') {
    try {
      const luaScript = `
        local current = redis.call('INCR', KEYS[1])
        if current == 1 then
          redis.call('PEXPIRE', KEYS[1], ARGV[1])
        end
        return current
      `;
      const current = await redisClient.eval(luaScript, 1, key, QUEUE_RATE_LIMIT_WINDOW_MS);
      return Number(current) > QUEUE_RATE_LIMIT_MAX;
    } catch (err) {
      console.warn('[socket] Redis queue rate-limit error, using fallback:', err.message);
    }
  }
  return checkMemoryQueueRateLimit(rateKey);
}

/**
 * Resolves the authoritative actor UID for a socket event.
 * If Firebase handshake auth verified a UID, never allow impersonating a different UID.
 */
function resolveActorUid(socket, claimedUid) {
  if (socket.authenticatedUserId) {
    if (claimedUid && claimedUid !== socket.authenticatedUserId) {
      return { mismatch: true, uid: null };
    }
    return { mismatch: false, uid: socket.authenticatedUserId };
  }
  return { mismatch: false, uid: socket.userId || socketToUser.get(socket.id) || claimedUid || null };
}

/**
 * Register all socket event handlers on the given io instance.
 * @param {import('socket.io').Server} io
 */
function registerSocketHandlers(io) {
  io.on('connection', (socket) => {
    console.log(`[socket] client connected: ${socket.id} authUid=${socket.authenticatedUserId || 'unverified'}`);

    // ── register ────────────────────────────────────────────────────────────
    socket.on('register', async (claimedUserId) => {
      const { mismatch, uid: userId } = resolveActorUid(socket, claimedUserId);
      if (mismatch) {
        socket.emit('error', { message: 'Unauthorized: userId does not match authenticated token' });
        return;
      }
      if (!userId || typeof userId !== 'string') {
        socket.emit('error', { message: 'register requires a valid userId string' });
        return;
      }

      try {
        // Store userId → socketId in Redis hash
        await redisClient.hset(ONLINE_USERS_KEY, userId, socket.id);

        // Keep reverse map for fast disconnect lookup
        socketToUser.set(socket.id, userId);

        // Join a room named after the userId for targeted emissions later
        socket.join(userId);
        socket.userId = userId;

        console.log(`[socket] registered: userId=${userId} socketId=${socket.id}`);
        socket.emit('registered', { userId, socketId: socket.id });
        socket.broadcast.emit('user-presence-changed', { userId, online: true });

        // Deliver any unexpired pending friend challenges sent while offline / on another page
        const pendingIds = await redisClient.smembers(`pending_challenges_for:${userId}`).catch(() => []);
        for (const cid of pendingIds) {
          const raw = await redisClient.get(`pending_challenge:${cid}`).catch(() => null);
          if (raw) {
            try {
              socket.emit('challenge-received', JSON.parse(raw));
            } catch (_) {}
          } else {
            await redisClient.srem(`pending_challenges_for:${userId}`, cid).catch(() => {});
          }
        }

        // Check for active match reconnect
        const activeRoomId = await redisClient.get(`active_room:${userId}`).catch(() => null);
        if (activeRoomId) {
          socket.activeRoomId = activeRoomId;
          socket.join(activeRoomId);

          try {
            const reconnectRes = await internalPost(`/internal/rooms/${activeRoomId}/reconnect`, { userId });
            if (reconnectRes.reconnected) {
              console.log(`[socket] 🔄 Player ${userId} reconnected to active match room: ${activeRoomId}`);
              socket.emit('match-reconnected', { roomId: activeRoomId, status: reconnectRes.status });
              socket.to(activeRoomId).emit('opponent-reconnected', { userId, roomId: activeRoomId });
            } else if (reconnectRes.completed) {
              console.log(`[socket] Player ${userId} reconnected to already-completed room: ${activeRoomId}`);
              socket.emit('match-already-completed', { roomId: activeRoomId, status: reconnectRes.status });
              await redisClient.del(`active_room:${userId}`).catch(() => {});
            }
          } catch (err) {
            console.error(`[socket] Reconnect check error for ${userId} in ${activeRoomId}:`, err.message);
          }
        }
      } catch (err) {
        console.error(`[socket] register error for ${userId}:`, err.message);
        socket.emit('error', { message: 'Registration failed, please retry' });
      }
    });

    // ── get-online-friends ──────────────────────────────────────────────────
    // Returns which of the requested friend UIDs are currently online in Redis.
    socket.on('get-online-friends', async (payload = {}, callback) => {
      const ids = Array.isArray(payload) ? payload : (payload.friendIds || []);
      const cleanIds = [...new Set(ids.filter((id) => typeof id === 'string' && id.trim()))].slice(0, 200);
      if (cleanIds.length === 0) {
        const empty = { onlineIds: [] };
        socket.emit('online-users-snapshot', empty);
        if (typeof callback === 'function') callback(empty);
        return;
      }

      try {
        const values = await redisClient.hmget(ONLINE_USERS_KEY, ...cleanIds);
        const onlineIds = cleanIds.filter((_, idx) => Boolean(values[idx]));
        const response = { onlineIds };
        socket.emit('online-users-snapshot', response);
        if (typeof callback === 'function') callback(response);
      } catch (err) {
        console.warn('[socket] get-online-friends error:', err.message);
      }
    });

    // ── join-queue ───────────────────────────────────────────────────────────
    // Payload: { userId: string, rating: number }
    socket.on('join-queue', async ({ userId: claimedUid, rating } = {}) => {
      const { mismatch, uid: userId } = resolveActorUid(socket, claimedUid);
      if (mismatch) {
        socket.emit('queue-error', { message: 'Unauthorized: userId mismatch' });
        return;
      }
      if (await isSocketQueueRateLimited(userId || socket.id)) {
        console.warn(`[socket] join-queue rate limit exceeded for socketId=${socket.id} userId=${userId}`);
        socket.emit('queue-error', { message: 'Too many queue operations. Please slow down.' });
        socket.emit('queue-rate-limited', { retryAfterMs: QUEUE_RATE_LIMIT_WINDOW_MS });
        return;
      }
      if (!userId || rating == null) {
        socket.emit('queue-error', { message: 'join-queue requires userId and rating' });
        return;
      }
      try {
        await joinQueue(userId, Number(rating));
        socket.emit('queue-joined', { userId, rating });
        console.log(`[socket] join-queue: userId=${userId} rating=${rating}`);
        checkAndStart(io);
      } catch (err) {
        console.error(`[socket] join-queue error for ${userId}:`, err.message);
        socket.emit('queue-error', { message: err.message });
      }
    });

    // ── leave-queue ──────────────────────────────────────────────────────────
    // Payload: { userId: string }
    socket.on('leave-queue', async ({ userId: claimedUid } = {}) => {
      const { mismatch, uid: userId } = resolveActorUid(socket, claimedUid);
      if (mismatch) {
        socket.emit('queue-error', { message: 'Unauthorized: userId mismatch' });
        return;
      }
      if (await isSocketQueueRateLimited(userId || socket.id)) {
        console.warn(`[socket] leave-queue rate limit exceeded for socketId=${socket.id} userId=${userId}`);
        socket.emit('queue-error', { message: 'Too many queue operations. Please slow down.' });
        socket.emit('queue-rate-limited', { retryAfterMs: QUEUE_RATE_LIMIT_WINDOW_MS });
        return;
      }
      if (!userId) return;
      try {
        await leaveQueue(userId);
        socket.emit('queue-left', { userId });
        console.log(`[socket] leave-queue: userId=${userId}`);
      } catch (err) {
        console.error(`[socket] leave-queue error for ${userId}:`, err.message);
      }
    });

    // ── send-challenge ───────────────────────────────────────────────────────
    // Ephemeral lazy invite (zero DB writes until the friend accepts).
    // Payload: { fromUserId, fromDisplayName, fromPhotoURL, toUserId }
    socket.on('send-challenge', async ({ fromUserId: claimedFromUid, fromDisplayName, fromPhotoURL, toUserId } = {}) => {
      const { mismatch, uid: fromUserId } = resolveActorUid(socket, claimedFromUid);
      if (mismatch) {
        socket.emit('challenge-error', { message: 'Unauthorized: userId mismatch' });
        return;
      }
      if (!fromUserId || !toUserId) {
        socket.emit('challenge-error', { message: 'send-challenge requires fromUserId and toUserId' });
        return;
      }
      if (fromUserId === toUserId) {
        socket.emit('challenge-error', { message: 'Cannot challenge yourself' });
        return;
      }
      try {
        const challengeId = crypto.randomUUID();
        const invitePayload = {
          challengeId,
          fromUserId,
          fromDisplayName: fromDisplayName || 'A friend',
          fromPhotoURL: fromPhotoURL || null,
          toUserId,
          createdAt: Date.now(),
        };

        await Promise.all([
          redisClient.set(`pending_challenge:${challengeId}`, JSON.stringify(invitePayload), 'EX', CHALLENGE_TTL_SECONDS),
          redisClient.sadd(`pending_challenges_for:${toUserId}`, challengeId),
          redisClient.expire(`pending_challenges_for:${toUserId}`, CHALLENGE_TTL_SECONDS),
        ]).catch(() => {});

        const targetSocketId = await redisClient.hget(ONLINE_USERS_KEY, toUserId).catch(() => null);

        io.to(toUserId).emit('challenge-received', invitePayload);
        console.log(`[socket] lazy challenge sent: id=${challengeId} from=${fromUserId} to=${toUserId} online=${Boolean(targetSocketId)}`);
        socket.emit('challenge-sent', {
          challengeId,
          toUserId,
          delivered: Boolean(targetSocketId),
        });
      } catch (err) {
        console.error(`[socket] send-challenge error:`, err.message);
        socket.emit('challenge-error', { message: 'Failed to send challenge' });
      }
    });

    // ── accept-challenge ─────────────────────────────────────────────────────
    // Lazily creates the Firestore waiting room ONLY once the friend accepts.
    // Payload: { challengeId, fromUserId, toUserId }
    socket.on('accept-challenge', async ({ challengeId, fromUserId, toUserId } = {}) => {
      const { mismatch, uid: accepterId } = resolveActorUid(socket, toUserId);
      if (mismatch) {
        socket.emit('challenge-error', { message: 'Unauthorized: userId mismatch' });
        return;
      }
      if (!challengeId || !fromUserId || !accepterId) {
        socket.emit('challenge-error', { message: 'accept-challenge requires challengeId, fromUserId, and toUserId' });
        return;
      }

      try {
        const challengeKey = `pending_challenge:${challengeId}`;
        const raw = await redisClient.get(challengeKey).catch(() => null);
        if (!raw) {
          socket.emit('challenge-error', { message: 'Challenge expired or already handled.' });
          return;
        }

        // Atomically claim the challenge so double-clicks cannot create duplicate rooms
        const deleted = await redisClient.del(challengeKey).catch(() => 0);
        if (deleted === 0) {
          socket.emit('challenge-error', { message: 'Challenge already accepted or cancelled.' });
          return;
        }
        await redisClient.srem(`pending_challenges_for:${accepterId}`, challengeId).catch(() => {});

        const roomId = await createRoom(fromUserId, accepterId, challengeId, {
          status: 'waiting',
          lazyProblem: true,
        });

        console.log(`[socket] ✅ lazy challenge accepted: id=${challengeId} -> roomId=${roomId}`);
        io.to(fromUserId).emit('challenge-accepted', { challengeId, roomId });
        io.to(accepterId).emit('challenge-accepted', { challengeId, roomId });
      } catch (err) {
        console.error(`[socket] accept-challenge error:`, err.message);
        socket.emit('challenge-error', { message: 'Could not create challenge room: ' + err.message });
      }
    });

    // ── decline-challenge ────────────────────────────────────────────────────
    // Notifies the challenger that the friend declined and cleans up Redis invite.
    // Payload: { challengeId?, fromUserId, toUserId, toDisplayName }
    socket.on('decline-challenge', async ({ challengeId, fromUserId, toUserId: claimedToUid, toDisplayName } = {}) => {
      const { mismatch, uid: toUserId } = resolveActorUid(socket, claimedToUid);
      if (mismatch || !fromUserId || !toUserId) return;
      if (challengeId) {
        await Promise.all([
          redisClient.del(`pending_challenge:${challengeId}`),
          redisClient.srem(`pending_challenges_for:${toUserId}`, challengeId),
        ]).catch(() => {});
      }
      io.to(fromUserId).emit('challenge-declined', {
        challengeId: challengeId || null,
        byUserId: toUserId,
        byDisplayName: toDisplayName || 'Your friend',
      });
      console.log(`[socket] challenge declined: by=${toUserId} to=${fromUserId}`);
    });

    // ── submit-code ──────────────────────────────────────────────────────────
    // Submits player's code to the BullMQ "submissions" queue for Compiler Server processing.
    // Payload: { jobId, userId, roomId, problemId, code, language, matchType, submitCount }
    socket.on('submit-code', async (payload = {}) => {
      const {
        roomId,
        problemId,
        code,
        language = 'cpp',
        matchType = 'public',
        submitCount = 1,
      } = payload;

      const { mismatch, uid: userId } = resolveActorUid(socket, payload.userId);
      if (mismatch) {
        socket.emit('submission-error', {
          jobId: payload.jobId || null,
          message: 'Unauthorized: userId mismatch',
        });
        return;
      }
      const jobId = payload.jobId || `sub_${roomId}_${userId}_${Date.now()}`;

      if (!userId || !roomId || !problemId || !code) {
        console.warn(`[socket] submit-code missing required fields from socket=${socket.id}`);
        socket.emit('submission-error', {
          jobId,
          message: 'userId, roomId, problemId, and code are required for submission',
        });
        return;
      }

      try {
        await addSubmissionJob({
          jobId,
          userId,
          roomId,
          language,
          code,
          problemId,
          matchType,
          submitCount,
        });

        console.log(
          `[socket] 📤 Enqueued submission job to BullMQ: ` +
          `jobId=${jobId} userId=${userId} roomId=${roomId} lang=${language}`
        );

        socket.emit('submission-queued', {
          jobId,
          roomId,
          problemId,
        });
      } catch (err) {
        console.error(`[socket] ❌ Error enqueuing submission for ${userId}:`, err.message);
        socket.emit('submission-error', {
          jobId,
          message: 'Failed to queue submission: ' + err.message,
        });
      }
    });

    // ── disconnect ──────────────────────────────────────────────────────────
    socket.on('disconnect', async (reason) => {
      const userId = socketToUser.get(socket.id) || socket.userId;

      if (userId) {
        try {
          // Auto-remove from queue on disconnect so they don't stay as phantom players
          await leaveQueue(userId).catch(() => {});

          // Trigger disconnect grace handler
          await handleSocketDisconnect(socket, io, userId);
        } catch (err) {
          console.error(`[socket] disconnect cleanup error for ${userId}:`, err.message);
        }

        socketToUser.delete(socket.id);
      }
      fallbackQueueHistory.delete(userId || socket.id);
      fallbackQueueHistory.delete(socket.id);

      console.log(`[socket] client disconnected: ${socket.id} (userId=${userId ?? 'unregistered'}) — ${reason}`);
    });
  });
}

module.exports = { registerSocketHandlers };

