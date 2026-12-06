require("dotenv").config();

const express = require("express");
const cors = require("cors");

const redisClient = require("./redis/client");
// Initialise Firebase Admin early so route handlers and services share the instance
const { db } = require("./services/firebaseAdmin");
const { getEffectiveSandboxMode } = require("./services/dockerManager");
const { closeQueues } = require("./src/queues");

const submitRouter = require("./routes/submit");
const runRouter    = require("./routes/run");

const HEALTH_TIMEOUT_MS   = Number(process.env.HEALTH_CHECK_TIMEOUT_MS)   || 2000;
const SHUTDOWN_TIMEOUT_MS = Number(process.env.GRACEFUL_SHUTDOWN_TIMEOUT_MS) || 10_000;

function withTimeout(promise, ms, label) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

const app = express();

// Trust the first reverse-proxy hop (e.g. Render / Nginx / Cloudflare) so req.ip
// reflects the real client IP rather than the proxy's address.
app.set("trust proxy", 1);

const configuredOrigins = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean)
  : [];

const corsOrigins = [
  "http://localhost:5173",
  "http://localhost:5174",
  "http://localhost:5175",
  "http://localhost:3001",
  "https://code-duel-f.vercel.app",
  "https://cod3duel.netlify.app",
  ...configuredOrigins,
];

const corsOptions = {
  origin: corsOrigins,
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
  credentials: true,
};

app.use(cors(corsOptions));
app.use(express.json({ limit: "64kb" }));

app.get("/", (_req, res) => {
  res.send("Compiler Server Running");
});

/* ─────────────────────────────────────────
   GET /health
   Checks Redis (timeout-guarded) + Firebase + Sandbox mode.
   Returns 200 UP, or 503 DEGRADED/DOWN.
───────────────────────────────────────── */
app.get("/health", async (_req, res) => {
  const health = {
    status: "UP",
    timestamp: new Date().toISOString(),
    uptime: Math.floor(process.uptime()),
    services: {},
  };

  // 1. Redis ping raced against a short timeout so /health never hangs
  try {
    const pong = await withTimeout(redisClient.ping(), HEALTH_TIMEOUT_MS, "Redis ping");
    health.services.redis = pong === "PONG" ? "CONNECTED" : "DEGRADED";
    if (pong !== "PONG") health.status = "DEGRADED";
  } catch (err) {
    health.services.redis = err.message.includes("timed out") ? "TIMEOUT" : "ERROR";
    health.status = "DEGRADED";
  }

  // 2. Firebase / Firestore lightweight connectivity check
  try {
    await withTimeout(db.collection("problems").limit(1).get(), HEALTH_TIMEOUT_MS + 1000, "Firestore ping");
    health.services.firebase = "CONNECTED";
  } catch (err) {
    health.services.firebase = "ERROR";
    health.status = health.status === "UP" ? "DEGRADED" : "DOWN";
  }

  // 3. Sandbox mode check
  try {
    health.services.sandboxMode = await getEffectiveSandboxMode();
  } catch (err) {
    health.services.sandboxMode = "ERROR";
    health.status = "DOWN";
  }

  const statusCode = health.status === "UP" ? 200 : 503;
  res.status(statusCode).json(health);
});

// Execution routes
app.use(submitRouter);
app.use(runRouter);

// Return structured JSON on body-parser limit/syntax errors and unexpected errors
app.use((err, _req, res, _next) => {
  if (err?.type === "entity.too.large") {
    return res.status(413).json({
      success: false,
      verdict: "Payload Too Large",
      message: "Request body exceeds the 64kb limit.",
    });
  }
  if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
    return res.status(400).json({
      success: false,
      verdict: "Bad Request",
      message: "Malformed JSON request body.",
    });
  }
  console.error("❌ [Server] Unhandled error:", err);
  return res.status(500).json({
    success: false,
    verdict: "Internal Error",
    message: "Internal server error",
  });
});

// ── Server & BullMQ Worker Lifecycle ──────────────────────────────────────────
const PORT = process.env.PORT || 3000;
const server = process.env.DISABLE_LISTEN === "true"
  ? null
  : app.listen(PORT, () => {
      console.log(`🚀 Compiler server running on port ${PORT}`);
    });

const workerModule = process.env.RUN_WORKER !== "false" ? require("./src/worker") : null;

let shuttingDown = false;
async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n🛑 [Server] Received ${signal}. Starting graceful shutdown...`);

  const forceTimer = setTimeout(() => {
    console.error(`⚠️ [Server] Graceful shutdown exceeded ${SHUTDOWN_TIMEOUT_MS}ms; forcing exit.`);
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceTimer.unref();

  if (server) {
    try {
      await new Promise((resolve) => server.close(resolve));
      console.log("   - HTTP server closed.");
    } catch (err) {
      console.error("   - Error closing HTTP server:", err.message);
    }
  }

  await Promise.allSettled([
    workerModule?.closeWorker ? workerModule.closeWorker() : Promise.resolve(),
    closeQueues(),
    redisClient.status !== "end" ? redisClient.quit() : Promise.resolve(),
  ]);

  console.log("✅ [Server] Worker, BullMQ queues, and Redis closed. Exiting.");
  process.exit(0);
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

module.exports = { app, server };
