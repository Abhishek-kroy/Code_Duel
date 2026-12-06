# Real-Time Server (`Realtime_Server`)

This document contains the complete source code and architectural documentation for the Node.js / Socket.IO real-time server (`Realtime_Server`), including WebSocket event lifecycle, user presence in Redis, ranked matchmaking engine, BullMQ workers (ELO calculation, result streaming, and disconnect timeouts), inter-service HTTP clients, and React frontend Socket.IO interactions.

## 1. Real-Time Server Overview and Entry Point

The `Realtime_Server` service runs on port **3001** and manages high-concurrency real-time WebSocket connections and asynchronous background jobs. Key responsibilities include:

- Socket.IO server handling player registrations and real-time room communication.
- Tracking user online status and socket mapping via Redis `online_users` hash.
- Ranked matchmaking queue in Redis Sorted Sets (`matchmaking_queue`) with dynamic ELO search expansion.
- Dynamic room creation orchestration with `Code_Duel_B` using resilient HTTP retries.
- BullMQ worker pipelines for atomic ELO rating calculation and compiler result broadcasting.
- Disconnect and reconnect grace engine (30s countdown before match forfeit).

### File: `Realtime_Server/package.json`

```json
{
  "name": "realtime_server",
  "version": "1.0.0",
  "main": "src/index.js",
  "scripts": {
    "start": "node src/index.js",
    "dev": "node --watch src/index.js",
    "test": "echo \"Error: no test specified\" && exit 1"
  },
  "keywords": [],
  "author": "",
  "license": "ISC",
  "description": "",
  "dependencies": {
    "bullmq": "^5.78.0",
    "dotenv": "^17.4.2",
    "express": "^5.2.1",
    "ioredis": "^5.11.1",
    "socket.io": "^4.8.3"
  },
  "devDependencies": {
    "socket.io-client": "^4.8.3"
  }
}
```

### File: `Realtime_Server/docker-compose.yml`

```yaml
version: '3.8'

services:
  redis:
    image: redis:7-alpine
    container_name: realtime_redis
    ports:
      - '6379:6379'
    restart: unless-stopped
    healthcheck:
      test: ['CMD', 'redis-cli', 'ping']
      interval: 10s
      timeout: 5s
      retries: 5
```

### File: `Realtime_Server/src/index.js`

```javascript
require('dotenv').config();
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const redisClient = require('../redis/client');
const { registerSocketHandlers } = require('./socket');
const { startMatchmaker, stopMatchmaker } = require('./matchmaker');
const { startResultWorker } = require('./queue/resultWorker');
const { eloWorker }         = require('./queue/eloWorker');
const { startDisconnectWorker } = require('./queue/disconnectWorker');

const app = express();
const server = http.createServer(app);

const PORT = process.env.PORT || 3001;

const configuredOrigins = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(",")
  : [];
const corsOrigins = [
  "http://localhost:5173",
  "http://localhost:3000",
  "https://code-duel-f.vercel.app",
  "https://cod3duel.netlify.app",
  ...configuredOrigins
];

const corsOptions = {
  origin: corsOrigins,
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
  credentials: true,
};

const io = new Server(server, {
  cors: corsOptions,
});

// ── Health check ──────────────────────────────────────────────────────────────
app.get('/health', async (_req, res) => {
  const health = {
    status: 'UP',
    timestamp: new Date().toISOString(),
    uptime: Math.floor(process.uptime()),
    services: {},
  };

  // Redis ping
  try {
    const pong = await redisClient.ping();
    health.services.redis = pong === 'PONG' ? 'CONNECTED' : 'DEGRADED';
  } catch (err) {
    health.services.redis = 'ERROR';
    health.status = 'DEGRADED';
  }

  const statusCode = health.status === 'UP' ? 200 : 503;
  res.status(statusCode).json(health);
});

// ── Socket.IO ─────────────────────────────────────────────────────────────────
registerSocketHandlers(io);

// ── Internal HTTP endpoints ────────────────────────────────────────────────────
app.use(require('express').json());

const { createInternalAuthMiddleware } = require('./middlewares/internalAuth');
const internalAuth = createInternalAuthMiddleware({ redisClient });

/**
 * POST /internal/match-result
 *
 * Called by the backend (Code_Duel_B /api/matches/complete) to enqueue
 * a BullMQ ELO-update job after a match completes.
 *
 * Body: { roomId, matchId, isDraw, matchType, winnerId, loserId, winnerRating, loserRating }
 */
const { addMatchResultJob, addSubmissionJob } = require('./queue/producer');

/**
 * POST /api/submissions/queue
 *
 * Endpoint allowing frontend or services to enqueue a code submission
 * into the BullMQ "submissions" queue. The Compiler Server processes it
 * and routes the result back via the "results" BullMQ queue to resultWorker.
 */
app.post('/api/submissions/queue', async (req, res) => {
  const {
    jobId,
    userId,
    roomId,
    language = 'cpp',
    code,
    problemId,
    matchType = 'public',
    submitCount = 1,
  } = req.body;

  if (!userId || !roomId || !problemId || !code) {
    return res.status(400).json({
      error: 'userId, roomId, problemId, and code are required to enqueue a submission',
    });
  }

  const id = jobId || `sub_${roomId}_${userId}_${Date.now()}`;

  try {
    await addSubmissionJob({
      jobId: id,
      userId,
      roomId,
      language,
      code,
      problemId,
      matchType,
      submitCount,
    });
    console.log(`[POST /api/submissions/queue] Enqueued submission: jobId=${id} userId=${userId}`);
    return res.status(200).json({ success: true, jobId: id });
  } catch (err) {
    console.error('[POST /api/submissions/queue] Queue error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

app.post('/internal/match-result', internalAuth, async (req, res) => {
  const {
    roomId, matchId, isDraw = false, matchType = 'public',
    winnerId, loserId, winnerRating, loserRating,
  } = req.body;

  if (!roomId || !winnerId || !loserId || winnerRating == null || loserRating == null) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  try {
    await addMatchResultJob({ roomId, matchId, isDraw, matchType, winnerId, loserId, winnerRating, loserRating });
    console.log(`[internal/match-result] Enqueued ELO job for roomId=${roomId} isDraw=${isDraw}`);
    return res.status(200).json({ success: true });
  } catch (err) {
    console.error('[internal/match-result] Error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});


// ── Boot ──────────────────────────────────────────────────────────────────────
async function start() {
  const matchmakerHandle = startMatchmaker(io);
  const resultWorker     = startResultWorker(io);
  const disconnectWorker = startDisconnectWorker(io);
  // eloWorker auto-starts on require; grab reference for clean shutdown
  const _eloWorker       = eloWorker;

  server.listen(PORT, () => {
    console.log(`Realtime server listening on port ${PORT}`);
  });

  // ── Graceful shutdown ────────────────────────────────────────────────────
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;   // prevent double-invoke from --watch
    shuttingDown = true;

    console.log(`\n[server] ${signal} received — shutting down gracefully`);

    // Hard kill-switch: if clean shutdown takes > 5s, force exit.
    // This prevents hanging forever when BullMQ blocking connections
    // or lingering Socket.IO connections stall the event loop.
    const forceExit = setTimeout(() => {
      console.error('[server] force exit after 5s timeout');
      process.exit(1);
    }, 5000);
    forceExit.unref(); // don't let this timeout keep the process alive on its own

    // 1. Stop matchmaker loop
    stopMatchmaker();

    // 2. Disconnect all Socket.IO clients — this unblocks server.close()
    await io.close();

    // 3. Close BullMQ workers (releases blocking Redis connections)
    await Promise.allSettled([
      resultWorker.close(),
      disconnectWorker.close(),
      _eloWorker.close(),
    ]);

    // 4. Stop accepting HTTP connections and wait for in-flight requests
    server.close(async () => {
      // 5. Disconnect shared ioredis client
      await redisClient.quit().catch(() => {});
      console.log('[server] clean exit');
      clearTimeout(forceExit);
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT',  () => shutdown('SIGINT'));
}

start();
```

## 2. Socket.IO Initialization and Configuration

Socket.IO is initialized on the HTTP server in `Realtime_Server/src/index.js`. It is configured with CORS origin policies supporting local development and deployed frontend URLs, credentials support, and WebSocket/polling transports.

## 3. Socket Event Handlers

All WebSocket event listeners and emitters are registered in `Realtime_Server/src/socket/index.js`:
- `register`: Associates socket ID with Firebase `userId` and tracks online presence in Redis.
- `join-queue` / `leave-queue`: Enters and exits the matchmaking pool.
- `send-challenge` / `decline-challenge`: Direct 1v1 challenges between mutual friends.
- `submit-code`: Forwards code submissions to BullMQ `submissions` queue.
- `code-change` / `test-results-update`: Live opponent progress synchronization in duels.
- `disconnect`: Delegates to `disconnectHandler.js` for grace period evaluation.

### File: `Realtime_Server/src/socket/index.js`

```javascript
const redisClient = require('../../redis/client');
const { joinQueue, leaveQueue } = require('../matchmaker/queue');
const { checkAndStart } = require('../matchmaker');
const { handleSocketDisconnect } = require('./disconnectHandler');
const { internalPost } = require('../http/backend');
const { addSubmissionJob } = require('../queue/producer');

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

      const userId = socket.userId || socketToUser.get(socket.id) || payload.userId;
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
      socketQueueHistory.delete(socket.id);

      console.log(`[socket] client disconnected: ${socket.id} (userId=${userId ?? 'unregistered'}) — ${reason}`);
    });
  });
}

module.exports = { registerSocketHandlers };
```

## 4. User Authentication and Socket Authorization

Client sockets identify via the `register` event passing the user's verified `uid`. Inter-service endpoints on `Realtime_Server` (e.g., `POST /internal/match-result`) are secured via the shared `internalAuth` middleware:

### File: `Realtime_Server/src/middlewares/internalAuth.js`

```javascript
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
```

## 5. Presence Management

User presence is tracked in Redis via the `online_users` hash (`HSET online_users <userId> <socketId>`). When a socket disconnects during an active duel, the server initiates a 30-second grace period rather than an instant forfeit:

### File: `Realtime_Server/src/socket/disconnectHandler.js`

```javascript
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
```

## 6. Redis Integration and Socket.IO Adapter

The Redis connection is configured in `Realtime_Server/redis/client.js` using `ioredis`. It automatically parses cloud connection URLs (supporting Upstash TLS `rediss://`) and falls back to local Redis:

### File: `Realtime_Server/redis/client.js`

```javascript
const Redis = require('ioredis');
require('dotenv').config();

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';

// Upstash (and any rediss:// endpoint) requires TLS
const tlsOptions = redisUrl.startsWith('rediss://') ? { tls: {} } : {};

const client = new Redis(redisUrl, {
  retryStrategy(times) {
    const delay = Math.min(times * 100, 3000);
    return delay;
  },
  maxRetriesPerRequest: null,
  ...tlsOptions,
});

client.on('connect', () => {
  console.log('Redis connected');
});

client.on('error', (err) => {
  console.error('Redis error:', err.message);
});

client.on('reconnecting', () => {
  console.warn('Redis reconnecting...');
});

module.exports = client;
```

## 7. Matchmaking Implementation

Ranked public matchmaking is built on three components:
1. **Queue Store (`src/matchmaker/queue.js`)**: Redis Sorted Set (`matchmaking_queue`) storing players sorted by ELO rating, with secondary timestamp hashes (`matchmaking_timestamps`).
2. **Tick Engine (`src/matchmaker/index.js`)**: Runs every 1 second. Evaluates waiting players and dynamically expands acceptable ELO difference (initial: ±100, expanding by 50 per tick up to maximum cap). Uses an atomic Lua script for concurrency-safe pair extraction.
3. **ELO Rating Mathematics (`src/elo/index.js`)**: Standard logistic distribution ELO formula calculating expected win probabilities and rating adjustments.

### File: `Realtime_Server/src/matchmaker/queue.js`

```javascript
const redisClient = require('../../redis/client');

const QUEUE_KEY = 'matchmaking_queue';
const JOINED_AT_KEY = 'queue_joined_at';

// ELO rating bands for bucketing
const BUCKET_DEFINITIONS = [
  { id: '0_1200',    min: 0,    max: 1200 },
  { id: '1200_1400', min: 1200, max: 1400 },
  { id: '1400_1600', min: 1400, max: 1600 },
  { id: '1600_1800', min: 1600, max: 1800 },
  { id: '1800_2000', min: 1800, max: 2000 },
  { id: '2000_plus', min: 2000, max: Infinity },
];

function getBucketForRating(rating) {
  return (
    BUCKET_DEFINITIONS.find((b) => rating >= b.min && rating < b.max) ||
    BUCKET_DEFINITIONS[BUCKET_DEFINITIONS.length - 1]
  );
}

/**
 * Add a player to the matchmaking queue.
 *
 * @param {string} userId
 * @param {number} rating
 * @returns {Promise<number>}
 */
async function joinQueue(userId, rating) {
  if (!userId || typeof userId !== 'string') {
    throw new TypeError('joinQueue: userId must be a non-empty string');
  }
  const score = Number(rating);
  if (!Number.isFinite(score)) {
    throw new TypeError('joinQueue: rating must be a finite number');
  }

  const now = Date.now();
  const bucket = getBucketForRating(score);

  // Maintain main sorted set, bucket sorted set, and join timestamp
  const [result] = await Promise.all([
    redisClient.zadd(QUEUE_KEY, score, userId),
    redisClient.zadd(`matchmaking_queue:${bucket.id}`, score, userId).catch(() => {}),
    redisClient.hset(JOINED_AT_KEY, userId, String(now)).catch(() => {}),
  ]);

  console.log(`[queue] joined: userId=${userId} rating=${score} bucket=${bucket.id}`);
  return result;
}

/**
 * Remove a player from the matchmaking queue.
 *
 * @param {string} userId
 * @returns {Promise<number>}
 */
async function leaveQueue(userId) {
  if (!userId || typeof userId !== 'string') {
    throw new TypeError('leaveQueue: userId must be a non-empty string');
  }

  // Remove from main queue, join timestamp, and all bucket sets
  const [result] = await Promise.all([
    redisClient.zrem(QUEUE_KEY, userId),
    redisClient.hdel(JOINED_AT_KEY, userId).catch(() => {}),
    ...BUCKET_DEFINITIONS.map((b) =>
      redisClient.zrem(`matchmaking_queue:${b.id}`, userId).catch(() => {})
    ),
  ]);

  console.log(`[queue] left: userId=${userId}`);
  return result;
}

/**
 * Return every player currently in the queue with their rating and wait time.
 *
 * Scaling limit notice:
 * ZRANGE 0 -1 reads the entire sorted set. For large queues, bucketed sorted sets
 * (matchmaking_queue:1200_1400) allow partitioning checks with ZCARD pre-checks.
 *
 * @returns {Promise<Array<{ userId: string, rating: number, joinedAt: number, waitMs: number }>>}
 */
async function getQueueState() {
  const [raw, joinedAtMap] = await Promise.all([
    redisClient.zrange(QUEUE_KEY, 0, -1, 'WITHSCORES'),
    redisClient.hgetall(JOINED_AT_KEY).catch(() => ({})),
  ]);

  const now = Date.now();
  const players = [];

  for (let i = 0; i < raw.length; i += 2) {
    const uid = raw[i];
    const rating = Number(raw[i + 1]);
    const joinedAt = joinedAtMap[uid] ? Number(joinedAtMap[uid]) : now;
    players.push({
      userId: uid,
      rating,
      joinedAt,
      waitMs: Math.max(0, now - joinedAt),
    });
  }

  return players;
}

module.exports = {
  joinQueue,
  leaveQueue,
  getQueueState,
  getBucketForRating,
  BUCKET_DEFINITIONS,
};
```

### File: `Realtime_Server/src/matchmaker/index.js`

```javascript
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
```

### File: `Realtime_Server/src/elo/index.js`

```javascript
/**
 * Standard ELO rating calculation.
 *
 * Expected score formula:  E = 1 / (1 + 10^((opponentRating - playerRating) / 400))
 * New rating formula:      R' = R + K * (actual - expected)
 *
 * @param {number} winnerRating  - current ELO of the winner
 * @param {number} loserRating   - current ELO of the loser
 * @param {number} kFactor       - sensitivity constant (default 32)
 * @returns {{
 *   newWinnerRating: number,
 *   newLoserRating:  number,
 *   winnerDelta:     number,
 *   loserDelta:      number,
 * }}
 */
function calculateElo(winnerRating, loserRating, kFactor = 32) {
  // Expected scores (probability of winning)
  const expectedWinner = 1 / (1 + Math.pow(10, (loserRating - winnerRating) / 400));
  const expectedLoser  = 1 / (1 + Math.pow(10, (winnerRating - loserRating) / 400));

  // Actual scores: winner = 1, loser = 0
  const winnerDelta = Math.round(kFactor * (1 - expectedWinner));
  const loserDelta  = Math.round(kFactor * (0 - expectedLoser));   // always negative

  const newWinnerRating = winnerRating + winnerDelta;
  const newLoserRating  = Math.max(0, loserRating + loserDelta);   // floor at 0

  return { newWinnerRating, newLoserRating, winnerDelta, loserDelta };
}

module.exports = { calculateElo };
```

## 8. BullMQ Queues and Workers

The server runs multiple BullMQ queues and workers for asynchronous, resilient job execution:
- **Producer (`src/queue/producer.js`)**: Enqueues jobs to `match-results` and `submissions` queues.
- **ELO Worker (`src/queue/eloWorker.js`)**: Consumes `match-results`, computes ELO updates, and updates the backend API.
- **Result Worker (`src/queue/resultWorker.js`)**: Consumes `results` from the Compiler Server and emits `submission-result` directly to client sockets.
- **Disconnect Queue & Worker (`src/queue/disconnectQueue.js` & `src/queue/disconnectWorker.js`)**: Handles 30-second delayed jobs for player disconnect timeouts.

### File: `Realtime_Server/src/queue/producer.js`

```javascript
const { Queue } = require('bullmq');

// Supports both plain redis:// (local) and Upstash rediss:// (TLS, cloud).
// BullMQ manages its own internal Redis connections; we pass options rather
// than a shared ioredis instance so it can control blocking reads itself.
const redisUrl = process.env.REDIS_URL || '';
let connection;
if (redisUrl.startsWith('rediss://') || redisUrl.startsWith('redis://')) {
  const parsed = new URL(redisUrl);
  connection = {
    host:     parsed.hostname,
    port:     Number(parsed.port) || (redisUrl.startsWith('rediss://') ? 6380 : 6379),
    password: parsed.password || undefined,
    username: parsed.username || undefined,
    tls:      redisUrl.startsWith('rediss://') ? {} : undefined,
  };
} else {
  // Legacy fallback: plain host + port env vars
  connection = {
    host: process.env.REDIS_HOST || 'localhost',
    port: Number(process.env.REDIS_PORT) || 6379,
  };
}

// ── Submissions queue ─────────────────────────────────────────────────────────
const submissionsQueue = new Queue('submissions', {
  connection,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 1000 },
    removeOnComplete: { count: 500 },
    removeOnFail:     { count: 200 },
  },
});

submissionsQueue.on('error', (err) => {
  console.error('[producer] submissions queue error:', err.message);
});

/**
 * Add a code submission job to the "submissions" BullMQ queue.
 *
 * @param {{
 *   jobId:     string,
 *   userId:    string,
 *   roomId:    string,
 *   language:  string,
 *   code:      string,
 *   problemId: string,
 * }} payload
 * @returns {Promise<import('bullmq').Job>}
 */
async function addSubmissionJob(payload) {
  const { jobId, userId, roomId, language, code, problemId } = payload;

  if (!jobId || !userId || !roomId || !language || !code || !problemId) {
    throw new TypeError(
      'addSubmissionJob: payload is missing required fields ' +
      '(jobId, userId, roomId, language, code, problemId)'
    );
  }

  const job = await submissionsQueue.add(
    'submit',           // job name (used for filtering/monitoring)
    payload,
    { jobId }           // use caller-supplied jobId as BullMQ job ID
  );

  console.log(
    `[producer] ✅ Queued submission — jobId=${jobId} userId=${userId} ` +
    `roomId=${roomId} language=${language}`
  );

  return job;
}

// ── Match-results queue ───────────────────────────────────────────────────────
const matchResultsQueue = new Queue('match-results', {
  connection,
  defaultJobOptions: {
    attempts: 5,                                    // ELO update must succeed
    backoff: { type: 'exponential', delay: 2000 },
    removeOnComplete: { count: 200 },
    removeOnFail:     { count: 100 },
  },
});

matchResultsQueue.on('error', (err) => {
  console.error('[producer] match-results queue error:', err.message);
});

/**
 * Push a match-result job so the ELO worker can update both players' ratings.
 *
 * @param {{
 *   roomId:       string,
 *   matchId?:     string,
 *   winnerId:     string,
 *   loserId:      string,
 *   winnerRating: number,
 *   loserRating:  number,
 *   isDraw:       boolean,
 *   matchType:    'public' | 'private',
 * }} payload
 * @returns {Promise<import('bullmq').Job>}
 */
async function addMatchResultJob(payload) {
  const { roomId, winnerId, loserId, winnerRating, loserRating } = payload;

  if (!roomId || !winnerId || !loserId ||
      winnerRating == null || loserRating == null) {
    throw new TypeError(
      'addMatchResultJob: payload is missing required fields ' +
      '(roomId, winnerId, loserId, winnerRating, loserRating)'
    );
  }

  const job = await matchResultsQueue.add('elo-update', payload, {
    jobId: `elo-${roomId}`,   // idempotent — one ELO update per room
  });

  console.log(
    `[producer] ✅ Queued match-result — roomId=${roomId} isDraw=${payload.isDraw ?? false} ` +
    `winner=${winnerId}(${winnerRating}) loser=${loserId}(${loserRating})`
  );

  return job;
}

module.exports = { addSubmissionJob, submissionsQueue, addMatchResultJob, matchResultsQueue };
```

### File: `Realtime_Server/src/queue/eloWorker.js`

```javascript
const { Worker, Queue } = require('bullmq');
const { calculateElo }  = require('../elo');
const { updateRatings } = require('../http/backend');

const connection = (() => {
  const url = process.env.REDIS_URL || '';
  if (url.startsWith('rediss://') || url.startsWith('redis://')) {
    const parsed = new URL(url);
    return {
      host:     parsed.hostname,
      port:     Number(parsed.port) || (url.startsWith('rediss://') ? 6380 : 6379),
      password: parsed.password || undefined,
      username: parsed.username || undefined,
      tls:      url.startsWith('rediss://') ? {} : undefined,
    };
  }
  return { host: process.env.REDIS_HOST || 'localhost', port: Number(process.env.REDIS_PORT) || 6379 };
})();

// ── ELO worker ────────────────────────────────────────────────────────────────
/**
 * Listens on "match-results" queue.
 *
 * Expected job.data shape:
 * {
 *   roomId:       string,
 *   matchId?:     string,
 *   winnerId:     string,
 *   loserId:      string,
 *   winnerRating: number,
 *   loserRating:  number,
 *   isDraw:       boolean,       // true → both get 0 delta, matchesTied++ 
 *   matchType:    'public' | 'private',
 * }
 */
const eloWorker = new Worker(
  'match-results',
  async (job) => {
    const {
      roomId,
      matchId,
      winnerId,
      loserId,
      winnerRating,
      loserRating,
      isDraw    = false,
      matchType = 'public',
    } = job.data;

    console.log(
      `\n[eloWorker] 🏆 Processing match-result — roomId=${roomId} ` +
      `isDraw=${isDraw} matchType=${matchType} ` +
      `winner=${winnerId}(${winnerRating}) loser=${loserId}(${loserRating})`
    );

    if (isDraw) {
      // Tie: no rating change — both players stay at their current rating
      console.log(`[eloWorker] 🤝 Draw detected — no rating change`);

      await updateRatings({
        roomId,
        matchId,
        isDraw:          true,
        matchType,
        winnerId,
        loserId,
        newWinnerRating: winnerRating,
        newLoserRating:  loserRating,
        winnerDelta:     0,
        loserDelta:      0,
      });

      console.log(`[eloWorker] ✅ Tie recorded for roomId=${roomId}`);
      return;
    }

    // Private matches: only update match counters, never touch rating
    if (matchType === 'private') {
      console.log(`[eloWorker] 🔒 Private match — skipping ELO calculation, counters only`);

      await updateRatings({
        roomId,
        matchId,
        isDraw:          false,
        matchType,
        winnerId,
        loserId,
        newWinnerRating: winnerRating,  // unchanged
        newLoserRating:  loserRating,   // unchanged
        winnerDelta:     0,
        loserDelta:      0,
      });

      console.log(`[eloWorker] ✅ Private match counters updated for roomId=${roomId}`);
      return;
    }

    // Public matches only — Calculate new ratings
    const { newWinnerRating, newLoserRating, winnerDelta, loserDelta } =
      calculateElo(winnerRating, loserRating);

    console.log(
      `[eloWorker] 📊 ELO delta — ` +
      `${winnerId}: ${winnerRating} → ${newWinnerRating} (${winnerDelta > 0 ? '+' : ''}${winnerDelta}) | ` +
      `${loserId}: ${loserRating} → ${newLoserRating} (${loserDelta})`
    );

    // Persist to backend
    await updateRatings({
      roomId,
      matchId,
      isDraw:   false,
      matchType,
      winnerId,
      loserId,
      newWinnerRating,
      newLoserRating,
      winnerDelta,
      loserDelta,
    });

    console.log(`[eloWorker] ✅ Ratings updated for roomId=${roomId}`);
  },
  {
    connection,
    concurrency: 5,
  }
);

eloWorker.on('failed', (job, err) => {
  console.error(`[eloWorker] ❌ Job ${job?.id} failed: ${err.message}`);
});

eloWorker.on('error', (err) => {
  console.error('[eloWorker] Worker error:', err.message);
});

console.log('[eloWorker] 🚀 Listening on "match-results" queue');

module.exports = { eloWorker };
```

### File: `Realtime_Server/src/queue/resultWorker.js`

```javascript
const { Worker } = require('bullmq');
const redisClient = require('../../redis/client');

const ONLINE_KEY = 'online_users';

// Separate connection options for the worker (BullMQ manages its own pool)
const connection = (() => {
  const url = process.env.REDIS_URL || '';
  if (url.startsWith('rediss://') || url.startsWith('redis://')) {
    const parsed = new URL(url);
    return {
      host:     parsed.hostname,
      port:     Number(parsed.port) || (url.startsWith('rediss://') ? 6380 : 6379),
      password: parsed.password || undefined,
      username: parsed.username || undefined,
      tls:      url.startsWith('rediss://') ? {} : undefined,
    };
  }
  return { host: process.env.REDIS_HOST || 'localhost', port: Number(process.env.REDIS_PORT) || 6379 };
})();

/**
 * Start the BullMQ worker that listens on the "results" queue.
 * When a result job arrives it looks up the player's current socket ID
 * from Redis "online_users" and emits the result directly to their socket.
 *
 * Expected job data shape:
 * {
 *   jobId:         string,
 *   userId:        string,
 *   roomId:        string,
 *   status:        'accepted' | 'wrong_answer' | 'runtime_error' | 'tle' | …,
 *   testsPassed:   number,
 *   totalTests:    number,
 *   executionTime: number,   // ms
 * }
 *
 * @param {import('socket.io').Server} io
 * @returns {import('bullmq').Worker}
 */
function startResultWorker(io) {
  const worker = new Worker(
    'results',
    async (job) => {
      const {
        jobId,
        userId,
        roomId,
        status,
        testsPassed,
        totalTests,
        executionTime,
      } = job.data;

      console.log(
        `[resultWorker] 📦 Result received — jobId=${jobId} ` +
        `userId=${userId} status=${status}`
      );

      // Assemble normalized result payload with detailed fields
      const testsPassedCount = job.data.testsPassed ?? job.data.passed ?? 0;
      const totalTestsCount  = job.data.totalTests ?? job.data.total ?? 0;
      const verdict = job.data.verdict || (
        status === 'accepted' ? 'Accepted' :
        status === 'tle' ? 'Time Limit Exceeded' :
        status === 'compile_error' ? 'Compile Error' :
        status === 'runtime_error' ? 'Runtime Error' :
        status === 'ole' ? 'Output Limit Exceeded' :
        'Wrong Answer'
      );
      const isSuccess = job.data.success ?? (status === 'accepted' || (testsPassedCount === totalTestsCount && totalTestsCount > 0));

      const resultPayload = {
        jobId,
        userId,
        roomId,
        problemId:     job.data.problemId,
        status,
        verdict,
        compileError:  job.data.compileError || null,
        success:       Boolean(isSuccess),
        testsPassed:   testsPassedCount,
        totalTests:    totalTestsCount,
        passed:        testsPassedCount,
        total:         totalTestsCount,
        executionTime: executionTime || 0,
        code:          job.data.code,
        language:      job.data.language,
        matchType:     job.data.matchType || 'public',
        submitCount:   job.data.submitCount || 1,
      };

      // Look up the player's current socket ID
      const socketId = await redisClient.hget(ONLINE_KEY, userId);

      // Emit to user room (guarantees delivery across reconnects) and specific socketId
      if (socketId) {
        io.to(socketId).emit('submission-result', resultPayload);
      }
      if (userId) {
        io.to(userId).emit('submission-result', resultPayload);
      }

      console.log(
        `[resultWorker] ✅ Emitted submission-result to ` +
        `userId=${userId} (socketId=${socketId || 'offline'}) — jobId=${jobId} verdict=${verdict}`
      );
    },
    {
      connection,
      concurrency: 10,  // process up to 10 result jobs in parallel
    }
  );

  worker.on('failed', (job, err) => {
    console.error(
      `[resultWorker] ❌ Job ${job?.id} failed: ${err.message}`
    );
  });

  worker.on('error', (err) => {
    console.error('[resultWorker] Worker error:', err.message);
  });

  console.log('[resultWorker] 🚀 Listening on "results" queue');
  return worker;
}

module.exports = { startResultWorker };
```

### File: `Realtime_Server/src/queue/disconnectQueue.js`

```javascript
const { Queue } = require('bullmq');

const connection = (() => {
  const url = process.env.REDIS_URL || '';
  if (url.startsWith('rediss://') || url.startsWith('redis://')) {
    const parsed = new URL(url);
    return {
      host: parsed.hostname,
      port: Number(parsed.port) || (url.startsWith('rediss://') ? 6380 : 6379),
      password: parsed.password || undefined,
      username: parsed.username || undefined,
      tls: url.startsWith('rediss://') ? {} : undefined,
    };
  }
  return {
    host: process.env.REDIS_HOST || 'localhost',
    port: Number(process.env.REDIS_PORT) || 6379,
  };
})();

const disconnectTimeoutQueue = new Queue('disconnect-timeout', {
  connection,
  defaultJobOptions: {
    removeOnComplete: { count: 500 },
    removeOnFail: { count: 200 },
  },
});

disconnectTimeoutQueue.on('error', (err) => {
  console.error('[disconnectQueue] Queue error:', err.message);
});

/**
 * Enqueue a delayed disconnect timeout check.
 *
 * @param {{ roomId: string, userId: string }} payload
 * @param {number} delayMs - Delay in ms (default: 30000ms / 30s)
 */
async function addDisconnectTimeoutJob({ roomId, userId }, delayMs = 30000) {
  const jobId = `disconnect-${roomId}-${userId}-${Date.now()}`;
  await disconnectTimeoutQueue.add(
    'timeout',
    { roomId, userId },
    {
      delay: delayMs,
      jobId,
    }
  );
  console.log(`[disconnectQueue] ⏱️ Enqueued disconnect timeout job for roomId=${roomId} userId=${userId} delay=${delayMs}ms`);
}

module.exports = {
  disconnectTimeoutQueue,
  addDisconnectTimeoutJob,
};
```

### File: `Realtime_Server/src/queue/disconnectWorker.js`

```javascript
const { Worker } = require('bullmq');
const redisClient = require('../../redis/client');
const { internalPost } = require('../http/backend');

const connection = (() => {
  const url = process.env.REDIS_URL || '';
  if (url.startsWith('rediss://') || url.startsWith('redis://')) {
    const parsed = new URL(url);
    return {
      host: parsed.hostname,
      port: Number(parsed.port) || (url.startsWith('rediss://') ? 6380 : 6379),
      password: parsed.password || undefined,
      username: parsed.username || undefined,
      tls: url.startsWith('rediss://') ? {} : undefined,
    };
  }
  return {
    host: process.env.REDIS_HOST || 'localhost',
    port: Number(process.env.REDIS_PORT) || 6379,
  };
})();

/**
 * Start the BullMQ worker for the disconnect-timeout queue.
 *
 * @param {import('socket.io').Server} io
 * @returns {import('bullmq').Worker}
 */
function startDisconnectWorker(io) {
  const worker = new Worker(
    'disconnect-timeout',
    async (job) => {
      const { roomId, userId } = job.data;
      console.log(`[disconnectWorker] ⏱️ Processing disconnect timeout for roomId=${roomId} userId=${userId}`);

      try {
        const result = await internalPost(`/internal/rooms/${roomId}/disconnect-timeout`, {
          userId,
        });

        if (result.noop) {
          console.log(`[disconnectWorker] Disconnect timeout was a no-op (reason: ${result.reason})`);
          return;
        }

        if (result.completed) {
          console.log(
            `[disconnectWorker] Match ended by disconnect for roomId=${roomId}: ` +
            `winner=${result.winnerId || 'none'} bothDisconnected=${Boolean(result.bothDisconnected)}`
          );

          // Emit match resolution to room
          if (io) {
            io.to(roomId).emit('match-ended-disconnect', {
              roomId,
              matchId: result.matchId,
              winnerId: result.winnerId || null,
              bothDisconnected: Boolean(result.bothDisconnected),
              reason: result.bothDisconnected ? 'both_disconnected' : 'opponent_disconnected',
            });
          }

          // Clean up Redis active room keys
          await redisClient.del(`active_room:${userId}`).catch(() => {});
          if (result.winnerId) {
            await redisClient.del(`active_room:${result.winnerId}`).catch(() => {});
          }
        }
      } catch (err) {
        console.error(`[disconnectWorker] ❌ Failed to process disconnect timeout for roomId=${roomId}:`, err.message);
        throw err;
      }
    },
    {
      connection,
      concurrency: 5,
    }
  );

  worker.on('error', (err) => {
    console.error('[disconnectWorker] Worker error:', err.message);
  });

  worker.on('failed', (job, err) => {
    console.error(`[disconnectWorker] Job ${job?.id} failed:`, err.message);
  });

  console.log('[disconnectWorker] 🚀 Listening on "disconnect-timeout" queue');
  return worker;
}

module.exports = { startDisconnectWorker };
```

## 9. Communication with the Backend and Compiler Server

Inter-service communication is handled via HTTP with cryptographic signatures and resilient exponential backoff:
- **Backend Client (`src/http/backend.js`)**: Handles room creation (`/api/rooms/create-internal`), rating updates (`/api/users/update-ratings-internal`), and disconnect notifications with exponential backoff and jitter.
- **Submission Queue Endpoint (`POST /api/submissions/queue` in `src/index.js`)**: Accepts code submissions and places them on the BullMQ queue for the Compiler Server.

### File: `Realtime_Server/src/http/backend.js`

```javascript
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
 * @returns {Promise<string>} roomId returned by the backend
 */
async function createRoom(player1Id, player2Id, matchAttemptId) {
  const attemptId = matchAttemptId || crypto.randomUUID();
  const data = await internalPost(CREATE_ROOM_PATH, {
    player1Id,
    player2Id,
    matchAttemptId: attemptId,
  });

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
```

## 10. Relevant Frontend Socket.IO Client Code and Event Handlers

The React frontend communicates with `Realtime_Server` using the `socket.io-client` library. Extracted below are the verbatim socket listeners, emitters, and connection hooks:

### File: `Code_Duel_F/src/hooks/useSocket.js`

```javascript
import { useEffect, useRef, useCallback } from 'react';
import { io } from 'socket.io-client';

const REALTIME_URL = import.meta.env.VITE_REALTIME_URL || 'http://localhost:3001';

/**
 * Creates and manages a Socket.IO connection to the Realtime Server.
 * Automatically registers the user's UID on connect.
 *
 * @param {string|null} userId  - Firebase Auth UID, or null if not signed in
 * @returns {{ socket: Socket|null, emit: Function }}
 */
export function useSocket(userId) {
  const socketRef = useRef(null);

  useEffect(() => {
    if (!userId) return;

    const socket = io(REALTIME_URL, {
      transports: ['websocket'],
      autoConnect: true,
    });

    socketRef.current = socket;

    socket.on('connect', () => {
      console.log('[socket] connected', socket.id);
      socket.emit('register', userId);
    });

    socket.on('disconnect', (reason) => {
      console.log('[socket] disconnected:', reason);
    });

    socket.on('connect_error', (err) => {
      console.error('[socket] connection error:', err.message);
    });

    return () => {
      socket.disconnect();
      socketRef.current = null;
    };
  }, [userId]);

  const emit = useCallback((event, data) => {
    socketRef.current?.emit(event, data);
  }, []);

  return { socketRef, emit };
}
```

### File: `Code_Duel_F/src/pages/MatchmakingPage.jsx`

**Matchmaking Socket Lifecycle & Queue Events (join-queue, leave-queue, match-found)**

```jsx
  // ── Socket lifecycle ─────────────────────────────────────────────────────
  useEffect(() => {
    if (!user) return;

    const socket = io(REALTIME_URL, { transports: ['websocket'] });
    socketRef.current = socket;

    socket.on('connect', () => {
      setConnected(true);
      socket.emit('register', user.uid);
      console.log('[matchmaking] socket connected, registered', user.uid);
    });

    socket.on('disconnect', () => {
      setConnected(false);
      // If we were in queue and got disconnected, go back to idle
      setPhase(p => (p === PHASE.QUEUED ? PHASE.IDLE : p));
    });

    socket.on('connect_error', (err) => {
      setConnected(false);
      setPhase(PHASE.ERROR);
      setErrorMsg(`Cannot reach Realtime Server: ${err.message}`);
    });

    // ── Match found! ──────────────────────────────────────────────────────
    socket.on('match-found', ({ opponentId, roomId }) => {
      console.log('[matchmaking] match-found!', { opponentId, roomId });
      setMatchInfo({ opponentId, roomId });
      setPhase(PHASE.MATCHED);

      // Navigate to the duel room after a short celebration delay
      setTimeout(() => {
        navigate(`/duel/${roomId}`, {
          state: { fromMatchmaking: true, opponentId },
        });
      }, 2200);
    });

    return () => {
      socket.off('match-found');
      socket.disconnect();
      socketRef.current = null;
    };
  }, [user, navigate]);

  // ── Handlers ─────────────────────────────────────────────────────────────
  const handleJoinQueue = () => {
    if (!socketRef.current?.connected) {
      setPhase(PHASE.ERROR);
      setErrorMsg('Not connected to Realtime Server. Is it running on port 3001?');
      return;
    }
    if (!rating) {
      setPhase(PHASE.ERROR);
      setErrorMsg('Could not load your rating. Try refreshing.');
      return;
    }

    setPhase(PHASE.QUEUED);
    socketRef.current.emit('join-queue', { userId: user.uid, rating });
    console.log('[matchmaking] joined queue with rating', rating);
  };

  const handleLeaveQueue = () => {
    socketRef.current?.emit('leave-queue', { userId: user.uid });
    setPhase(PHASE.IDLE);
    console.log('[matchmaking] left queue');
  };
```

### File: `Code_Duel_F/src/pages/ClashNowPage.jsx`

**Real-time Challenges & Direct Duels (send-challenge, challenge-received, decline-challenge)**

```jsx
  // ─── Socket Lifecycle ───────────────────────────────────────────────────────
  useEffect(() => {
    if (!user) return;

    const socket = io(REALTIME_URL, {
      transports: ['websocket'],
      reconnectionAttempts: 5
    });
    socketRef.current = socket;

    socket.on('connect', () => {
      setConnected(true);
      socket.emit('register', user.uid);
    });

    socket.on('disconnect', () => {
      setConnected(false);
      setMmPhase(p => p === PHASE.QUEUED ? PHASE.IDLE : p);
    });

    socket.on('connect_error', err => {
      setConnected(false);
      setMmPhase(PHASE.ERROR);
      setMmError(`Socket connection error: ${err.message}`);
    });

    socket.on('queue-stats', ({ size }) => setQueueSize(size));

    socket.on('match-found', ({ opponentId, roomId }) => {
      setMatchInfo({ opponentId, roomId });
      setMmPhase(PHASE.MATCHED);
      setTimeout(() => {
        navigate(`/duel/${roomId}`, { state: { fromMatchmaking: true, opponentId } });
      }, 2200);
    });

    // Listen for incoming challenge
    socket.on('challenge-received', (data) => {
      setIncomingChallenge(data);
    });

    // Listen for challenge declined notification
    socket.on('challenge-declined', ({ byDisplayName }) => {
      showToast('error', `${byDisplayName} declined your challenge.`);
    });

    return () => {
      socket.disconnect();
      socketRef.current = null;
    };
  }, [user, navigate]);
```

### File: `Code_Duel_F/src/pages/FriendsPage.jsx`

**Mutual Friend Challenge Events via WebSocket**

```jsx
  // ─── Socket for challenge events ───────────────────────────────────────────
  useEffect(() => {
    if (!user) return;

    const socket = io(REALTIME_URL, {
      transports: ['websocket'],
      reconnectionAttempts: 5
    });
    socketRef.current = socket;

    socket.on('connect', () => {
      socket.emit('register', user.uid);
    });

    socket.on('challenge-received', (data) => {
      setIncomingChallenge(data);
    });

    socket.on('challenge-declined', ({ byDisplayName }) => {
      showToast('error', `${byDisplayName} declined your challenge.`);
    });

    return () => {
      socket.disconnect();
      socketRef.current = null;
    };
  }, [user]);
```

### File: `Code_Duel_F/src/pages/DuelPage.jsx`

**In-Duel Submission Queue Dispatch & Result Stream Listener (submit-code, submission-result)**

```jsx
      setIsRunning(false);
      setSubmitError(err.message || 'Submission error occurred on Realtime Server');
    };

    socket.on('submission-result', handleSubmissionResult);
    socket.on('submission-error', handleSubmissionError);

    return () => {
      socket.off('submission-result', handleSubmissionResult);
      socket.off('submission-error', handleSubmissionError);
    };
  }, [user, roomId, problem, code, lang, room, matchType, API_BASE, socketRef]);

  // Submit handler: queues code to BullMQ via Realtime Server
  const handleSubmit = useCallback(async () => {
    if (!problem || !user) return;
    setIsRunning(true);
    setConsoleOpen(true);
    setConsoleTab('tests');
    setSubmitError(null);
    setCompileError(null);
    setRunVerdict(null);
    setIsCustomRun(false);

    // Increment submit count for this player
    submitCountRef.current += 1;
    const currentSubmitCount = submitCountRef.current;
    const jobId = `sub_${roomId || 'duel'}_${user.uid}_${Date.now()}`;

    activeSubmissionRef.current = {
      jobId,
      code,
      lang,
      currentSubmitCount,
    };

    // Safety timeout: 30s cap if BullMQ worker is delayed or disconnected
    if (submissionTimeoutRef.current) clearTimeout(submissionTimeoutRef.current);
    submissionTimeoutRef.current = setTimeout(() => {
      setIsRunning(false);
      setSubmitError('Submission timed out waiting for BullMQ compiler worker. Please try again.');
    }, 30000);

    const payload = {
      jobId,
      userId: user.uid,
      roomId,
      problemId: problem.id,
      code,
      language: lang,
      matchType,
      submitCount: currentSubmitCount,
    };

    try {
      if (socketRef.current && socketRef.current.connected) {
        console.log('[DuelPage] 📤 Emitting submit-code to BullMQ via Realtime Server:', payload);
        socketRef.current.emit('submit-code', payload);
      } else {
        // Fallback: enqueue via Realtime Server HTTP endpoint
        console.log('[DuelPage] 📤 Enqueueing submission to BullMQ via Realtime HTTP:', payload);
        const res = await fetch(`${REALTIME_URL}/api/submissions/queue`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });

        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.error || `Realtime server error ${res.status}`);
        }
      }
    } catch (err) {
      if (submissionTimeoutRef.current) clearTimeout(submissionTimeoutRef.current);
      setIsRunning(false);
      setSubmitError(err.message || 'Failed to submit code to BullMQ queue.');
    }
  }, [problem, code, lang, roomId, user, matchType, socketRef, REALTIME_URL]);
```

