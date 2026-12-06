require('dotenv').config();
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const redisClient = require('../redis/client');
const { registerSocketHandlers } = require('./socket');
const { createSocketAuthMiddleware } = require('./middlewares/socketAuth');
const { startMatchmaker, stopMatchmaker } = require('./matchmaker');
const { startResultWorker } = require('./queue/resultWorker');
const { eloWorker }         = require('./queue/eloWorker');
const { startDisconnectWorker } = require('./queue/disconnectWorker');

const HEALTH_TIMEOUT_MS = Number(process.env.HEALTH_CHECK_TIMEOUT_MS) || 2000;

function withTimeout(promise, ms, label) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

const app = express();
app.set('trust proxy', 1);
const server = http.createServer(app);

const PORT = process.env.PORT || 3001;

const configuredOrigins = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean)
  : [];
const corsOrigins = [
  'http://localhost:5173',
  'http://localhost:3000',
  'https://code-duel-f.vercel.app',
  'https://cod3duel.netlify.app',
  ...configuredOrigins,
];

const corsOptions = {
  origin: corsOrigins,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: true,
};

const io = new Server(server, {
  cors: corsOptions,
  maxHttpBufferSize: Number(process.env.SOCKET_MAX_HTTP_BUFFER_BYTES) || 128 * 1024,
  pingInterval: 25_000,
  pingTimeout: 20_000,
});

// Optional multi-instance horizontal scaling via @socket.io/redis-adapter
let adapterPubClient = null;
let adapterSubClient = null;
if (process.env.ENABLE_REDIS_ADAPTER === 'true') {
  try {
    const { createAdapter } = require('@socket.io/redis-adapter');
    adapterPubClient = redisClient.duplicate();
    adapterSubClient = redisClient.duplicate();
    io.adapter(createAdapter(adapterPubClient, adapterSubClient));
    console.log('[socket] Enabled @socket.io/redis-adapter for multi-instance rooms');
  } catch (err) {
    console.warn('[socket] ENABLE_REDIS_ADAPTER=true but @socket.io/redis-adapter unavailable:', err.message);
  }
}

// ── Health check ──────────────────────────────────────────────────────────────
app.get('/health', async (_req, res) => {
  const health = {
    status: 'UP',
    timestamp: new Date().toISOString(),
    uptime: Math.floor(process.uptime()),
    services: {},
  };

  // Redis ping raced against short timeout
  try {
    const pong = await withTimeout(redisClient.ping(), HEALTH_TIMEOUT_MS, 'Redis ping');
    health.services.redis = pong === 'PONG' ? 'CONNECTED' : 'DEGRADED';
    if (pong !== 'PONG') health.status = 'DEGRADED';
  } catch (err) {
    health.services.redis = err.message.includes('timed out') ? 'TIMEOUT' : 'ERROR';
    health.status = 'DEGRADED';
  }

  const statusCode = health.status === 'UP' ? 200 : 503;
  res.status(statusCode).json(health);
});

// ── Socket.IO (Handshake JWT Auth + Handlers) ─────────────────────────────────
io.use(createSocketAuthMiddleware());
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
      // 5. Disconnect Redis clients
      await Promise.allSettled([
        redisClient.quit(),
        adapterPubClient ? adapterPubClient.quit() : Promise.resolve(),
        adapterSubClient ? adapterSubClient.quit() : Promise.resolve(),
      ]);
      console.log('[server] clean exit');
      clearTimeout(forceExit);
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT',  () => shutdown('SIGINT'));
}

start();
