const redisClient = require('../../redis/client');
const { internalPost } = require('../http/backend');
const { addDisconnectTimeoutJob } = require('../queue/disconnectQueue');

const ONLINE_USERS_KEY = 'online_users';

/**
 * Handles socket disconnect event with grace period.
 *
 * @param {import('socket.io').Socket} socket
 * @param {import('socket.io').Server} io
 * @param {string} [userId]
 */
async function handleSocketDisconnect(socket, io, userId) {
  if (!userId) {
    return;
  }

  try {
    // 1. Guard against stale disconnect event clobbering a newer reconnect
    const currentSocketId = await redisClient.hget(ONLINE_USERS_KEY, userId).catch(() => null);
    if (currentSocketId === socket.id) {
      await redisClient.hdel(ONLINE_USERS_KEY, userId).catch(() => {});
      socket.broadcast.emit('user-presence-changed', { userId, online: false });
      console.log(`[disconnectHandler] Removed ${userId} from ${ONLINE_USERS_KEY}`);
    }

    // 2. Look up active_room:{userId} in Redis, or fallback to socket.activeRoomId
    let roomId = await redisClient.get(`active_room:${userId}`).catch(() => null);
    if (!roomId && socket.activeRoomId) {
      roomId = socket.activeRoomId;
    }

    if (!roomId) {
      // Not in an active room, no disconnect grace handling needed
      return;
    }

    console.log(`[disconnectHandler] ⚠️ Player disconnected from active match: userId=${userId} roomId=${roomId}`);

    // 3. Call Backend directly and synchronously
    let response;
    try {
      response = await internalPost(`/internal/rooms/${roomId}/disconnect`, { userId });
    } catch (err) {
      console.error(`[disconnectHandler] Failed to call backend disconnect for roomId=${roomId}:`, err.message);
      return;
    }

    if (response && response.status === 'DISCONNECT_GRACE') {
      const deadline = response.deadline || (Date.now() + 30000);

      // 4. Emit opponent-disconnected to the other socket
      io.to(roomId).emit('opponent-disconnected', {
        userId,
        roomId,
        deadline,
        bothDisconnected: Boolean(response.bothDisconnected),
      });

      console.log(`[disconnectHandler] 📢 Emitted opponent-disconnected for roomId=${roomId} deadline=${deadline}`);

      // 5. Enqueue BullMQ delayed job (30s)
      await addDisconnectTimeoutJob({ roomId, userId }, 30000);
    }
  } catch (err) {
    console.error(`[disconnectHandler] Unexpected error handling disconnect for ${userId}:`, err.message);
  }
}

module.exports = {
  handleSocketDisconnect,
};
