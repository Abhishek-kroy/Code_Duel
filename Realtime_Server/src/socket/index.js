const redisClient = require('../../redis/client');
const { joinQueue, leaveQueue } = require('../matchmaker/queue');
const { checkAndStart } = require('../matchmaker');
const { handleSocketDisconnect } = require('./disconnectHandler');
const { internalPost } = require('../http/backend');

const ONLINE_USERS_KEY = 'online_users';

// In-memory reverse map: socketId → userId
// Lets disconnect clean up without scanning Redis
const socketToUser = new Map();

/**
 * Register all socket event handlers on the given io instance.
 * @param {import('socket.io').Server} io
 */
function registerSocketHandlers(io) {
  io.on('connection', (socket) => {
    console.log(`[socket] client connected: ${socket.id}`);

    // ── register ────────────────────────────────────────────────────────────
    socket.on('register', async (userId) => {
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

const QUEUE_RATE_LIMIT_WINDOW_MS = Number(process.env.QUEUE_RATE_LIMIT_WINDOW_MS) || 2000;
const QUEUE_RATE_LIMIT_MAX = Number(process.env.QUEUE_RATE_LIMIT_MAX) || 2;
const socketQueueHistory = new Map();

function isSocketQueueRateLimited(socketId) {
  const now = Date.now();
  let timestamps = socketQueueHistory.get(socketId) || [];
  timestamps = timestamps.filter((t) => now - t < QUEUE_RATE_LIMIT_WINDOW_MS);
  if (timestamps.length >= QUEUE_RATE_LIMIT_MAX) {
    socketQueueHistory.set(socketId, timestamps);
    return true;
  }
  timestamps.push(now);
  socketQueueHistory.set(socketId, timestamps);
  return false;
}

    // ── join-queue ───────────────────────────────────────────────────────────
    // Payload: { userId: string, rating: number }
    socket.on('join-queue', async ({ userId, rating } = {}) => {
      if (isSocketQueueRateLimited(socket.id)) {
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
    socket.on('leave-queue', async ({ userId } = {}) => {
      if (isSocketQueueRateLimited(socket.id)) {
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
    // Sends a friend challenge notification to the target user.
    // Payload: { fromUserId, fromDisplayName, fromPhotoURL, toUserId, roomCode, roomId }
    socket.on('send-challenge', async ({ fromUserId, fromDisplayName, fromPhotoURL, toUserId, roomCode, roomId } = {}) => {
      if (!fromUserId || !toUserId || !roomCode || !roomId) {
        socket.emit('challenge-error', { message: 'send-challenge requires fromUserId, toUserId, roomCode, roomId' });
        return;
      }
      try {
        // Emit to the target user's room (they joined a room named after their userId on register)
        io.to(toUserId).emit('challenge-received', {
          fromUserId,
          fromDisplayName: fromDisplayName || 'A friend',
          fromPhotoURL: fromPhotoURL || null,
          roomCode,
          roomId,
        });
        console.log(`[socket] challenge sent: from=${fromUserId} to=${toUserId} roomCode=${roomCode}`);
        socket.emit('challenge-sent', { toUserId, roomCode });
      } catch (err) {
        console.error(`[socket] send-challenge error:`, err.message);
      }
    });

    // ── decline-challenge ────────────────────────────────────────────────────
    // Notifies the challenger that the friend declined.
    // Payload: { fromUserId, toUserId, toDisplayName }
    socket.on('decline-challenge', ({ fromUserId, toUserId, toDisplayName } = {}) => {
      if (!fromUserId || !toUserId) return;
      io.to(fromUserId).emit('challenge-declined', {
        byUserId: toUserId,
        byDisplayName: toDisplayName || 'Your friend',
      });
      console.log(`[socket] challenge declined: by=${toUserId} to=${fromUserId}`);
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
      socketQueueHistory.delete(socket.id);

      console.log(`[socket] client disconnected: ${socket.id} (userId=${userId ?? 'unregistered'}) — ${reason}`);
    });
  });
}

module.exports = { registerSocketHandlers };

