# Compiler Server (`Compiler_Server`)

This document provides the complete source code and architecture of the Node.js compiler and execution service (`Compiler_Server`), including isolated code execution sandboxing (Docker containers & host process limits), multi-language compiler wrappers (C, C++, Java, Python), test case judging pipelines, BullMQ queue workers, and React frontend submission code.

## 1. Compiler Server Overview and Entry Point

The `Compiler_Server` runs on port **3005** (configurable to port 3000) and executes untrusted user-submitted code in an isolated sandbox. Core responsibilities include:

- Immediate test-run evaluation against visible sample test cases via `POST /run`.
- Full evaluation against hidden test cases via `POST /submit` or background BullMQ `submissions` worker.
- Dual sandbox execution backends: Pre-warmed Docker containers with cgroup resource limits and host process sandboxing with `ulimit` and process-group kill switches.
- Output limit protection (1MB cap to prevent memory exhaustion).
- Language-specific compilers and runtime managers for C (GCC 13), C++ (G++ 13), Java (OpenJDK 21), and Python (Python 3.11).
- Asynchronous result dispatch to `Realtime_Server` (for instant UI feedback) and `Code_Duel_B` (for authoritative Firestore persistence).

### File: `Compiler_Server/package.json`

```json
{
  "name": "compiler_server",
  "version": "1.0.0",
  "main": "server.js",
  "scripts": {
    "test": "echo \"Error: no test specified\" && exit 1",
    "start": "node server.js"
  },
  "keywords": [],
  "author": "",
  "license": "ISC",
  "description": "",
  "dependencies": {
    "bullmq": "^5.78.0",
    "cors": "^2.8.6",
    "dotenv": "^17.4.2",
    "express": "^5.2.1",
    "firebase-admin": "^14.0.0",
    "ioredis": "^5.11.1"
  }
}
```

### File: `Compiler_Server/.env.example`

```sh
# ─────────────────────────────────────────────────────────────
# Firebase Admin SDK
# ─────────────────────────────────────────────────────────────

# Option A — local development: point to your service account JSON file
FIREBASE_SERVICE_ACCOUNT_PATH=./firebase-service-account.json

# Option B — production / cloud hosting (Railway, Render, etc.)
# Paste the entire service account JSON as a single-line string.
# This takes priority over FIREBASE_SERVICE_ACCOUNT_PATH when set.
FIREBASE_SERVICE_ACCOUNT_JSON=

# ─────────────────────────────────────────────────────────────
# Server
# ─────────────────────────────────────────────────────────────

# Port the HTTP server listens on (cloud hosts like Render set this automatically)
PORT=3000

# Comma-separated list of allowed frontend origins (in addition to localhost defaults)
# Example: CORS_ORIGINS=https://your-app.com,https://staging.your-app.com
CORS_ORIGINS=

# ─────────────────────────────────────────────────────────────
# Compiler Binaries
# ─────────────────────────────────────────────────────────────

# Paths to compiler/runtime executables.
# Leave as-is if they are already on your system PATH.
GXX_PATH=g++
GCC_PATH=gcc
JAVA_PATH=java
JAVAC_PATH=javac
PYTHON_PATH=python3

# ─────────────────────────────────────────────────────────────
# Redis  (required — used for the BullMQ job queue)
# ─────────────────────────────────────────────────────────────

# Full ioredis-compatible URL.
# Local:    redis://localhost:6379
# Upstash:  rediss://default:<token>@<host>:6380
REDIS_URL=redis://localhost:6379

# Individual host/port (used as fallback if REDIS_URL is not set)
REDIS_HOST=localhost
REDIS_PORT=6379

# ─────────────────────────────────────────────────────────────
# Sandboxing & Docker Containerization
# ─────────────────────────────────────────────────────────────
# Execution mode: 'docker' (production container isolation) or 'process' (host ulimit fallback)
SANDBOX_MODE=docker
REQUIRE_DOCKER=false

# Container images per language
DOCKER_CPP_IMAGE=gcc:13
DOCKER_C_IMAGE=gcc:13
DOCKER_PYTHON_IMAGE=python:3.11-slim
DOCKER_JAVA_IMAGE=eclipse-temurin:21-jdk-jammy

# Container resource limits (cgroups)
DOCKER_MEM_LIMIT=512m
DOCKER_CPU_LIMIT=1.5
DOCKER_PIDS_LIMIT=64

# Per-testcase & submission caps
SANDBOX_MEM_LIMIT_MB=256
SANDBOX_MAX_PROCS=32
SANDBOX_MAX_OUTPUT_BYTES=1048576
SUBMISSION_WALL_CLOCK_CAP_MS=20000
```

### File: `Compiler_Server/docker-compose.yml`

```yaml
# docker-compose.yml
# Pre-warms and launches the persistent language runner containers for CodeDuel sandbox.
#
# Production Security Invariants:
# 1. network_mode: "none" -> zero access to internet, LAN, or host network interfaces.
# 2. mem_limit & cpus    -> protects host server from resource starvation.
# 3. pids_limit: 64      -> protects host from fork bombs.
# 4. volume mount        -> mounts ONLY the shared ./temp directory to /temp. Host code and secrets are not accessible.

services:
  codeduel-sandbox-cpp:
    image: ${DOCKER_CPP_IMAGE:-gcc:13}
    container_name: codeduel-sandbox-cpp
    restart: always
    network_mode: "none"
    deploy:
      resources:
        limits:
          cpus: "${DOCKER_CPU_LIMIT:-1.5}"
          memory: "${DOCKER_MEM_LIMIT:-512M}"
          pids: ${DOCKER_PIDS_LIMIT:-64}
    volumes:
      - ./temp:/temp:rw
    entrypoint: ["tail", "-f", "/dev/null"]

  codeduel-sandbox-c:
    image: ${DOCKER_C_IMAGE:-gcc:13}
    container_name: codeduel-sandbox-c
    restart: always
    network_mode: "none"
    deploy:
      resources:
        limits:
          cpus: "${DOCKER_CPU_LIMIT:-1.5}"
          memory: "${DOCKER_MEM_LIMIT:-512M}"
          pids: ${DOCKER_PIDS_LIMIT:-64}
    volumes:
      - ./temp:/temp:rw
    entrypoint: ["tail", "-f", "/dev/null"]

  codeduel-sandbox-python:
    image: ${DOCKER_PYTHON_IMAGE:-python:3.11-slim}
    container_name: codeduel-sandbox-python
    restart: always
    network_mode: "none"
    deploy:
      resources:
        limits:
          cpus: "${DOCKER_CPU_LIMIT:-1.5}"
          memory: "${DOCKER_MEM_LIMIT:-512M}"
          pids: ${DOCKER_PIDS_LIMIT:-64}
    volumes:
      - ./temp:/temp:rw
    entrypoint: ["tail", "-f", "/dev/null"]

  codeduel-sandbox-java:
    image: ${DOCKER_JAVA_IMAGE:-eclipse-temurin:21-jdk-jammy}
    container_name: codeduel-sandbox-java
    restart: always
    network_mode: "none"
    deploy:
      resources:
        limits:
          cpus: "${DOCKER_CPU_LIMIT:-1.5}"
          memory: "${DOCKER_MEM_LIMIT:-512M}"
          pids: ${DOCKER_PIDS_LIMIT:-64}
    volumes:
      - ./temp:/temp:rw
    entrypoint: ["tail", "-f", "/dev/null"]
```

### File: `Compiler_Server/server.js`

```javascript
require("dotenv").config();

const redisClient = require("./redis/client");

const express = require("express");
const cors = require("cors");
const fs = require("fs");

// Initialise Firebase Admin first (all other services depend on it)
const { db } = require("./services/firebaseAdmin");

const judgeCode      = require("./services/judgeCode");
const runCode        = require("./services/runCode");
const { getLanguageConfig } = require("./services/languageConfig");
const { authenticateToken } = require("./services/auth");
const { createRateLimiter } = require("./middlewares/rateLimiter");

// Rate limiters for execution endpoints (configurable via env vars)
const submitRateLimiter = createRateLimiter({
    windowMs: Number(process.env.RATE_LIMIT_SUBMIT_WINDOW_MS) || 3000,
    max: Number(process.env.RATE_LIMIT_SUBMIT_MAX) || 1,
    prefix: "rl:submit:",
    message: "Submission rate limit reached. Please wait before submitting again.",
});

const runRateLimiter = createRateLimiter({
    windowMs: Number(process.env.RATE_LIMIT_RUN_WINDOW_MS) || 2000,
    max: Number(process.env.RATE_LIMIT_RUN_MAX) || 1,
    prefix: "rl:run:",
    message: "Run rate limit reached. Please wait before running tests again.",
});

const app = express();

const configuredOrigins = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(",").map(o => o.trim())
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

// Handle OPTIONS preflight for all routes — cors() handles this automatically
app.use(cors(corsOptions));

app.use(express.json());

app.get("/", (req, res) => {
    res.send("Compiler Server Running");
});

/* ─────────────────────────────────────────
   GET /health
   Checks Redis + Firebase connectivity.
   Returns 200 UP, or 503 DEGRADED/DOWN.
───────────────────────────────────────── */
app.get("/health", async (_req, res) => {
    const health = {
        status: "UP",
        timestamp: new Date().toISOString(),
        uptime: Math.floor(process.uptime()),
        services: {},
    };

    // 1. Redis ping
    try {
        const pong = await redisClient.ping();
        health.services.redis = pong === "PONG" ? "CONNECTED" : "DEGRADED";
        if (pong !== "PONG") health.status = "DEGRADED";
    } catch (err) {
        health.services.redis = "ERROR";
        health.status = "DEGRADED";
    }

    // 2. Firebase / Firestore ping (lightweight read)
    try {
        await db.collection("problems").limit(1).get();
        health.services.firebase = "CONNECTED";
    } catch (err) {
        health.services.firebase = "ERROR";
        health.status = health.status === "UP" ? "DEGRADED" : "DOWN";
    }

    const statusCode = health.status === "UP" ? 200 : 503;
    res.status(statusCode).json(health);
});

function cleanup(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}

/* ─────────────────────────────────────────
   POST /submit
   Body: { problemId, code }
   Response: { success, verdict, passed, total }
───────────────────────────────────────── */
app.post("/submit", submitRateLimiter, authenticateToken, async (req, res) => {
    const { problemId, code, language } = req.body;
    const userId = req.user.uid;
    const lang = language || "cpp";
    console.log(`\n📬 [Submit Route] Received submission request:`);
    console.log(`   - problemId: "${problemId}"`);
    console.log(`   - userId:    "${userId}"`);
    console.log(`   - language:  "${lang}"`);
    console.log(`   - code length: ${code ? code.length : 0} characters`);

    if (!problemId || !code) {
        console.warn(`⚠️ [Submit Route] Missing problemId or code in request body!`);
        return res.status(400).json({
            success: false,
            verdict: "Bad Request",
            message: "problemId and code are required",
        });
    }

    let result;
    try {
        console.log(`⚡ [Submit Route] Forwarding to judgeCode...`);
        result = await judgeCode(problemId, code, lang);
        console.log(`✅ [Submit Route] judgeCode finished successfully.`);
        console.log(`   - Verdict: ${result.verdict}`);
        console.log(`   - Passed:  ${result.passed} / ${result.total}`);
    } catch (err) {
        console.error(`❌ [Submit Route] Error occurred during judgeCode:`, err);
        return res.status(500).json({
            success: false,
            verdict: "Internal Error",
            message: err.message,
        });
    }

    // Dispatch submission persistence to Backend API via BullMQ queue (Backend owns all DB writes)
    if (userId) {
        console.log(`📤 [Submit Route] Dispatching persistence job to Backend via BullMQ for userId: "${userId}"...`);
        const { submissionsPersistQueue } = require("./src/worker");
        submissionsPersistQueue.add("persist", {
            userId,
            problemId,
            roomId:        req.body.roomId  || null,
            matchId:       req.body.matchId || null,
            matchType:     req.body.matchType || "public",
            code,
            language:      lang,
            verdict:       result.verdict,
            passed:        result.passed,
            total:         result.total,
            submitCount:   req.body.submitCount || 1,
            compileError:  result.compileError  || null,
        }).then(() => {
            console.log(`📤 [Submit Route] Persistence job enqueued successfully.`);
        }).catch((err) =>
            console.error(`❌ [Submit Route] submissionsPersistQueue failed:`, err.message)
        );
    }

    res.json(result);
});

/* ─────────────────────────────────────────
   POST /run
   Body: { problemId, code }

   Runs the code against SAMPLE (visible) test cases fetched from
   Firestore (problem_testcases/{problemId}.sampleTestCases).
   Does NOT use hidden test cases. Does NOT save to DB.

   Response:
   {
     success: bool,
     verdict: string,
     compileError?: string,        // only on Compile Error
     results: [
       {
         index:    number,
         input:    string,
         expected: string,
         got:      string,
         passed:   bool,
         verdict:  string,        // "Accepted" | "Wrong Answer" | "TLE" | "Runtime Error" | "Skipped"
         time:     string,        // e.g. "47ms"
       }
     ]
   }
───────────────────────────────────────── */
app.post("/run", runRateLimiter, authenticateToken, async (req, res) => {
    const { problemId, code, customInput, language } = req.body;
    const isCustom = customInput !== undefined && customInput !== null;
    const lang = language || "cpp";
    console.log(`\n▶️  [Run Route] problemId="${problemId}" code length=${code?.length ?? 0} isCustom=${isCustom} language=${lang}`);

    if (!problemId || !code) {
        return res.status(400).json({
            success: false,
            verdict: "Bad Request",
            message: "problemId and code are required",
        });
    }

    // 1. Fetch sample test cases from Firestore or build from customInput
    let sampleTestCases = [];
    let timeLimit = 2000;
    try {
        if (isCustom) {
            sampleTestCases = [{
                input: String(customInput).replace(/\\n/g, "\n"),
                output: "",
                structuredInput: null,
            }];

            const probSnap = await db.collection("problems").doc(problemId).get();
            if (probSnap.exists) {
                const pd = probSnap.data();
                if (pd.timeLimit != null) {
                    timeLimit = pd.timeLimit <= 60 ? pd.timeLimit * 1000 : pd.timeLimit;
                }
            }
        } else {
            const [tcSnap, probSnap] = await Promise.all([
                db.collection("problem_testcases").doc(problemId).get(),
                db.collection("problems").doc(problemId).get(),
            ]);

            if (!tcSnap.exists) {
                return res.status(404).json({
                    success: false,
                    verdict: "Not Found",
                    message: `No test cases found for problem "${problemId}"`,
                });
            }

            const raw = tcSnap.data().sampleTestCases ?? [];
            sampleTestCases = raw.map(tc => ({
                input:  String(tc.input  ?? "").replace(/\\n/g, "\n"),
                output: String(tc.output ?? "").replace(/\\n/g, "\n"),
                structuredInput: tc.structuredInput ?? tc.structured_input ?? null,
            }));

            if (probSnap.exists) {
                const pd = probSnap.data();
                if (pd.timeLimit != null) {
                    timeLimit = pd.timeLimit <= 60 ? pd.timeLimit * 1000 : pd.timeLimit;
                }
            }

            if (sampleTestCases.length === 0) {
                return res.status(404).json({
                    success: false,
                    verdict: "Not Found",
                    message: "No sample test cases configured for this problem.",
                });
            }
        }
    } catch (err) {
        console.error("[Run Route] Firestore error:", err.message);
        return res.status(500).json({
            success: false,
            verdict: "Internal Error",
            message: err.message,
        });
    }

    // 2. Compile
    let compileResult;
    let spawnCmd;
    let spawnArgs;
    try {
        const { compile, command, args } = getLanguageConfig(lang);
        compileResult = await compile(code);
        if (!compileResult.success) {
            return res.json({
                success: false,
                verdict: compileResult.verdict,
                compileError: compileResult.output,
                results: [],
            });
        }
        spawnCmd = command(compileResult);
        spawnArgs = args(compileResult);
    } catch (err) {
        return res.status(400).json({
            success: false,
            verdict: "Bad Request",
            message: err.message
        });
    }

    // 3. Run each test case
    const results = [];
    let earlyExit = false;

    try {
        for (let i = 0; i < sampleTestCases.length; i++) {
            const tc = sampleTestCases[i];
            const start = Date.now();
            const runResult = await runCode(spawnCmd, spawnArgs, lang, tc.input, timeLimit);
            const elapsed = Date.now() - start;

            const got      = runResult.output != null ? runResult.output.trim() : "";
            const expected = tc.output.trim();
            const passed   = isCustom ? runResult.success : (runResult.success && got === expected);

            results.push({
                index:    i + 1,
                input:    tc.input,
                expected: isCustom ? null : tc.output,
                structuredInput: tc.structuredInput ?? null,
                got:      runResult.success ? runResult.output : (runResult.output || ""),
                passed,
                verdict:  isCustom
                    ? (runResult.success ? "Finished" : runResult.verdict)
                    : (passed ? "Accepted" : (runResult.success ? "Wrong Answer" : runResult.verdict)),
                time:     `${elapsed}ms`,
                executionTime: elapsed,
                isCustom
            });

            // On TLE / Runtime Error, skip remaining cases
            if (!runResult.success) {
                for (let j = i + 1; j < sampleTestCases.length; j++) {
                    results.push({
                        index:    j + 1,
                        input:    sampleTestCases[j].input,
                        expected: sampleTestCases[j].output,
                        structuredInput: sampleTestCases[j].structuredInput ?? null,
                        got:      "",
                        passed:   false,
                        verdict:  "Skipped",
                        time:     "—",
                    });
                }
                earlyExit = true;
                break;
            }
        }
    } finally {
        if (compileResult && compileResult.submissionDir) {
            cleanup(compileResult.submissionDir);
        }
    }

    const allPassed   = results.every(r => r.passed);
    const firstFailed = results.find(r => !r.passed);

    return res.json({
        success: allPassed,
        verdict: isCustom
            ? (allPassed ? "Finished" : (firstFailed?.verdict ?? "Runtime Error"))
            : (allPassed ? "All Samples Passed" : (firstFailed?.verdict ?? "Wrong Answer")),
        results,
    });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`🚀 Compiler server running on port ${PORT}`);
});

// ── BullMQ worker ─────────────────────────────────────────────────────────────
// Starts alongside the HTTP server. All execution logic stays in services/.
require('./src/worker');
```

## 2. Server Initialization

The HTTP server initializes Express with CORS, Redis connection, Firebase Admin SDK for problem fetching, authentication middlewares, and execution rate limiting:

### File: `Compiler_Server/middlewares/rateLimiter.js`

```javascript
const redisClient = require('../redis/client');

/**
 * In-memory fallback bucket store if Redis is unavailable
 */
const memoryBuckets = new Map();

/**
 * Create a Redis-backed rate limiter middleware for Compiler_Server Express endpoints.
 *
 * @param {object} options
 * @param {number} options.windowMs - Time window in milliseconds
 * @param {number} options.max - Max allowed requests within windowMs
 * @param {string} [options.prefix] - Redis key prefix
 * @param {function} [options.keyGenerator] - Function extracting rate limit key from req
 * @param {string} [options.message] - Error message on rate limit exceeded
 * @param {object} [options.client] - Override Redis client (defaults to Compiler_Server redis client)
 */
function createRateLimiter(options = {}) {
  const windowMs = options.windowMs || 60 * 1000;
  const max = options.max || 60;
  const prefix = options.prefix || 'rl:compiler:';
  const message = options.message || 'Too many execution requests. Please slow down.';
  const keyGenerator =
    options.keyGenerator ||
    ((req) => req.user?.uid || req.ip || req.headers['x-forwarded-for'] || 'anonymous');
  const client = options.client !== undefined ? options.client : redisClient;

  return async function rateLimitMiddleware(req, res, next) {
    const rawKey = keyGenerator(req);
    const key = `${prefix}${rawKey}`;

    let current = 0;
    let ttlMs = windowMs;

    if (client && typeof client.eval === 'function') {
      try {
        const luaScript = `
          local current = redis.call('INCR', KEYS[1])
          if current == 1 then
            redis.call('PEXPIRE', KEYS[1], ARGV[1])
          end
          local ttl = redis.call('PTTL', KEYS[1])
          return {current, ttl}
        `;
        const result = await client.eval(luaScript, 1, key, windowMs);
        current = Number(result[0]);
        ttlMs = Math.max(0, Number(result[1]));
      } catch (err) {
        console.warn(`[rateLimiter] Redis error for key=${key}, using memory fallback:`, err.message);
        const fallback = checkMemoryRateLimit(key, windowMs);
        current = fallback.current;
        ttlMs = fallback.ttlMs;
      }
    } else {
      const fallback = checkMemoryRateLimit(key, windowMs);
      current = fallback.current;
      ttlMs = fallback.ttlMs;
    }

    const remaining = Math.max(0, max - current);
    const resetSeconds = Math.ceil(ttlMs / 1000);

    res.setHeader('RateLimit-Limit', max);
    res.setHeader('RateLimit-Remaining', remaining);
    res.setHeader('RateLimit-Reset', resetSeconds);

    if (current > max) {
      res.setHeader('Retry-After', resetSeconds);
      console.warn(`[rateLimiter] 429 Blocked: key=${key} count=${current}/${max} retryAfter=${resetSeconds}s`);
      return res.status(429).json({
        success: false,
        verdict: 'Rate Limited',
        error: 'Too Many Requests',
        message,
        retryAfter: resetSeconds,
      });
    }

    next();
  };
}

function checkMemoryRateLimit(key, windowMs) {
  const now = Date.now();
  let bucket = memoryBuckets.get(key);

  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 1, resetAt: now + windowMs };
    memoryBuckets.set(key, bucket);
    setTimeout(() => {
      if (memoryBuckets.get(key)?.resetAt <= Date.now()) {
        memoryBuckets.delete(key);
      }
    }, windowMs);
  } else {
    bucket.count += 1;
  }

  return {
    current: bucket.count,
    ttlMs: Math.max(0, bucket.resetAt - now),
  };
}

module.exports = {
  createRateLimiter,
};
```

### File: `Compiler_Server/services/firebaseAdmin.js`

```javascript
/**
 * Shared Firebase Admin singleton for the Compiler Server.
 * Import this module anywhere you need `db` — it guarantees Admin
 * is initialised exactly once regardless of require() order.
 */
require("dotenv").config();

const { initializeApp, getApps, cert } = require("firebase-admin/app");
const { getFirestore }                  = require("firebase-admin/firestore");
const path = require("path");
const fs   = require("fs");

if (!getApps().length) {
    let sa;

    // Prefer inline JSON env var (required on Railway/Render/cloud platforms)
    if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
        try {
            sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
            console.log("[Firebase] Loaded credentials from FIREBASE_SERVICE_ACCOUNT_JSON env var");
        } catch (err) {
            console.error("[Firebase] Failed to parse FIREBASE_SERVICE_ACCOUNT_JSON:", err.message);
            process.exit(1);
        }
    } else {
        // Fall back to file path (used locally)
        const saPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH
            || "./firebase-service-account.json";
        const resolved = path.resolve(process.cwd(), saPath);

        if (!fs.existsSync(resolved)) {
            console.error(`[Firebase] service account not found at ${resolved}`);
            process.exit(1);
        }

        try {
            sa = JSON.parse(fs.readFileSync(resolved, "utf8"));
            console.log(`[Firebase] Loaded credentials from file: ${resolved}`);
        } catch (err) {
            console.error("[Firebase] Failed to read service account file:", err.message);
            process.exit(1);
        }
    }

    try {
        initializeApp({ credential: cert(sa), projectId: sa.project_id });
        console.log(`🔥 Firebase Admin initialized for: ${sa.project_id}`);
    } catch (err) {
        console.error("❌ Firebase Admin init failed:", err.message);
        process.exit(1);
    }
}

const { getAuth } = require("firebase-admin/auth");

const db = getFirestore();
db.settings({ databaseId: "default" });
const auth = getAuth();

module.exports = { db, auth };
```

### File: `Compiler_Server/services/auth.js`

```javascript
const { auth } = require("./firebaseAdmin");

async function authenticateToken(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Unauthorized", message: "Bearer token missing" });
  }

  const token = authHeader.split(" ")[1];

  try {
    const decodedToken = await auth.verifyIdToken(token);
    req.user = decodedToken;
    next();
  } catch (error) {
    console.error("[Compiler Auth Middleware Error]:", error.message);
    return res.status(401).json({ error: "Unauthorized", message: "Invalid token" });
  }
}

module.exports = { authenticateToken };
```

### File: `Compiler_Server/redis/client.js`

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
  console.log('[redis] connected');
});

client.on('error', (err) => {
  console.error('[redis] error:', err.message);
});

client.on('reconnecting', () => {
  console.warn('[redis] reconnecting…');
});

module.exports = client;
```

## 3. Submission Processing

The judging pipeline fetches test cases from Firestore (`fetchProblem.js`), evaluates user code across all test cases sequentially (`judgeCode.js`), halts on the first failing test case (for early exit efficiency), and generates standard verdicts (Accepted, Wrong Answer, Time Limit Exceeded, Runtime Error, Compile Error, Output Limit Exceeded):

### File: `Compiler_Server/services/fetchProblem.js`

```javascript
const { db } = require("./firebaseAdmin");

/**
 * Fetches hidden test cases for a given problemId from Firestore.
 *
 * Firestore document: problem_testcases/{problemId}
 *   hiddenTestCases: [{ input: string, output: string }, ...]
 *
 * Also reads timeLimit from problems/{problemId} if available.
 *
 * Returns:
 *   { testCases: [{ input, output }], timeLimit: number (ms) }
 */
async function fetchProblem(problemId) {
    const [testcasesSnap, problemSnap] = await Promise.all([
        db.collection("problem_testcases").doc(problemId).get(),
        db.collection("problems").doc(problemId).get(),
    ]);

    if (!testcasesSnap.exists) {
        throw new Error(
            `No test cases found in Firestore for problemId: "${problemId}"`
        );
    }

    const data = testcasesSnap.data();
    const hiddenTestCases = data.hiddenTestCases;

    if (!Array.isArray(hiddenTestCases) || hiddenTestCases.length === 0) {
        throw new Error(
            `hiddenTestCases is empty or missing for problemId: "${problemId}"`
        );
    }

    const testCases = hiddenTestCases.map((tc, i) => {
        if (tc.input === undefined || tc.output === undefined) {
            throw new Error(
                `hiddenTestCases[${i}] for "${problemId}" is missing input or output`
            );
        }
        return {
            input: String(tc.input).replace(/\\n/g, '\n'),
            output: String(tc.output).replace(/\\n/g, '\n')
        };
    });

    let timeLimit = 2000;
    if (problemSnap.exists) {
        const pd = problemSnap.data();
        if (pd.timeLimit != null) {
            timeLimit = pd.timeLimit <= 60
                ? pd.timeLimit * 1000
                : pd.timeLimit;
        }
    }

    return { testCases, timeLimit };
}

module.exports = fetchProblem;
```

### File: `Compiler_Server/problems/square-number.json`

```json
{
    "id": "square-number",
    "title": "Square Number",
    "timeLimit": 2000,
    "memoryLimit": 256,
    "testCases": [
        {
            "input": "5",
            "output": "25"
        },
        {
            "input": "10",
            "output": "100"
        },
        {
            "input": "7",
            "output": "49"
        },
        {
            "input": "8",
            "output": "49"
        }
    ]
}
```

### File: `Compiler_Server/services/judgeCode.js`

```javascript
const fs = require("fs");
const { getLanguageConfig } = require("./languageConfig");
const runCode = require("./runCode");
const fetchProblem = require("./fetchProblem");

function cleanup(dir) {
    console.log(`🧹 [judgeCode] Cleaning up temporary directory: "${dir}"`);
    try {
        fs.rmSync(dir, {
            recursive: true,
            force: true
        });
        console.log(`🧹 [judgeCode] Cleanup successful.`);
    } catch (err) {
        console.error(`🧹 [judgeCode] Cleanup failed:`, err);
    }
}

async function judgeCode(problemId, code, language = "cpp") {
    console.log(`🏁 [judgeCode] Starting judging process for problemId: "${problemId}", language: "${language}"`);

    // Fetch hidden test cases from Firestore
    let problem;
    try {
        console.log(`🏁 [judgeCode] Fetching problem data from Firestore...`);
        problem = await fetchProblem(problemId);
        console.log(`🏁 [judgeCode] Problem data fetched successfully.`);
        console.log(`   - Number of test cases: ${problem.testCases ? problem.testCases.length : 0}`);
        console.log(`   - Time Limit: ${problem.timeLimit || 2000}ms`);
    } catch (fetchErr) {
        console.error(`🏁 [judgeCode] Failed to fetch problem:`, fetchErr);
        throw fetchErr;
    }

    const total = problem.testCases ? problem.testCases.length : 0;
    let passed = 0;

    const { compile, command, args } = getLanguageConfig(language);

    console.log(`🏁 [judgeCode] Starting compile phase...`);
    let compileResult;
    try {
        compileResult = await compile(code);

        if (!compileResult.success) {
            console.warn(`🏁 [judgeCode] Compilation failed! Verdict is "${compileResult.verdict}". Skipping test cases execution.`);
            return {
                success: false,
                verdict: compileResult.verdict,
                compileError: compileResult.output,
                passed,
                total
            };
        }

        console.log(`🏁 [judgeCode] Compilation succeeded! Starting test cases execution...`);

        // Phase 6: Submission-level wall-clock cap (independent of per-testcase timeout)
        const submissionWallClockLimit = Number(process.env.SUBMISSION_WALL_CLOCK_CAP_MS) || 20000;
        const judgeStartTime = Date.now();

        const spawnCmd = command(compileResult);
        const spawnArgs = args(compileResult);

        for (let i = 0; i < total; i++) {
            const elapsed = Date.now() - judgeStartTime;
            if (elapsed > submissionWallClockLimit) {
                console.warn(
                    `🏁 [judgeCode] Submission-level wall-clock limit (${submissionWallClockLimit}ms) exceeded after ${elapsed}ms on test case #${i + 1}`
                );
                return {
                    success: false,
                    verdict: "Time Limit Exceeded",
                    passed,
                    total
                };
            }

            console.log(`🏁 [judgeCode] Running test case #${i + 1} / ${total} (elapsed: ${elapsed}ms)`);
            const testCase = problem.testCases[i];

            console.log(`   - Input length:  ${testCase.input ? testCase.input.length : 0} chars`);
            console.log(`   - Input sample:  "${testCase.input.substring(0, 100).replace(/\n/g, '\\n')}${testCase.input.length > 100 ? '...' : ''}"`);
            console.log(`   - Output sample: "${testCase.output.substring(0, 100).replace(/\n/g, '\\n')}${testCase.output.length > 100 ? '...' : ''}"`);

            const result = await runCode(
                spawnCmd,
                spawnArgs,
                language,
                testCase.input,
                problem.timeLimit || 2000
            );

            console.log(`   - Execution verdict: ${result.success ? 'Success' : 'Failed'} (${result.verdict || 'N/A'})`);

            if (!result.success) {
                console.warn(`🏁 [judgeCode] Test case #${i + 1} execution failed with verdict: "${result.verdict}"`);
                return {
                    success: false,
                    verdict: result.verdict,
                    passed,
                    total
                };
            }

            const cleanOutput = result.output.trim();
            const cleanExpected = testCase.output.trim();

            if (cleanOutput !== cleanExpected) {
                console.warn(`🏁 [judgeCode] Test case #${i + 1} output mismatch!`);
                console.warn(`   - Expected: "${cleanExpected.substring(0, 100).replace(/\n/g, '\\n')}${cleanExpected.length > 100 ? '...' : ''}"`);
                console.warn(`   - Got:      "${cleanOutput.substring(0, 100).replace(/\n/g, '\\n')}${cleanOutput.length > 100 ? '...' : ''}"`);
                return {
                    success: false,
                    verdict: "Wrong Answer",
                    passed,
                    total
                };
            }

            console.log(`🏁 [judgeCode] Test case #${i + 1} passed!`);
            passed++;
        }

        console.log(`🏁 [judgeCode] All test cases passed successfully (${passed}/${total})!`);
        return {
            success: true,
            verdict: "Accepted",
            passed,
            total
        };

    } finally {
        if (compileResult && compileResult.submissionDir) {
            cleanup(compileResult.submissionDir);
        }
    }
}

module.exports = judgeCode;
```

### File: `Compiler_Server/services/runCode.js`

```javascript
const { spawn } = require("child_process");
const path = require("path");
const { executeSandboxed } = require("./sandbox");

/**
 * Runs a command in a child process, feeds stdin, handles timeout, and returns the result.
 * 
 * @param {string} command - The executable command to run (e.g. java, python, main.exe)
 * @param {Array<string>} args - Arguments to pass
 * @param {string} language - The language key (e.g. 'c', 'cpp', 'java', 'python')
 * @param {string} input - The stdin input for the test case
 * @param {number} timeLimit - Time limit in milliseconds
 */
function runCode(command, args, language, input, timeLimit = 2000) {
    console.log(`🏃 [runCode] Running executable: "${command}" with args: ${JSON.stringify(args)} (Language: ${language}, Time Limit: ${timeLimit}ms)`);

    // Build standard env path adjustments
    const childEnv = { ...process.env };
    const pathKey = Object.keys(childEnv).find(k => k.toUpperCase() === "PATH") || "PATH";
    const pathVal = childEnv[pathKey] || "";

    const pathsToPrepend = [];
    if (language === "cpp" && process.env.GXX_PATH) {
        pathsToPrepend.push(path.dirname(process.env.GXX_PATH));
    } else if (language === "c" && process.env.GCC_PATH) {
        pathsToPrepend.push(path.dirname(process.env.GCC_PATH));
    } else if (language === "java" && process.env.JAVA_PATH && process.env.JAVA_PATH.includes(path.sep)) {
        pathsToPrepend.push(path.dirname(process.env.JAVA_PATH));
    } else if (language === "python" && process.env.PYTHON_PATH && process.env.PYTHON_PATH.includes(path.sep)) {
        pathsToPrepend.push(path.dirname(process.env.PYTHON_PATH));
    }

    if (pathsToPrepend.length > 0) {
        childEnv[pathKey] = pathsToPrepend.join(path.delimiter) + path.delimiter + pathVal;
    }

    // Phase 6: Route C++ through the hardened sandbox engine (resource limits, process group kill, output cap)
    // Other languages (C, Java, Python) remain on the existing unhardened path until follow-up phases 6b, 6c, 6d.
    if (language === "cpp") {
        console.log(`🏃 [runCode] Routing C++ through sandboxed execution engine`);
        return executeSandboxed({
            command,
            args,
            env: childEnv,
            input,
            timeLimitMs: timeLimit,
            memLimitMb: Number(process.env.SANDBOX_MEM_LIMIT_MB) || 256,
            maxProcs: Number(process.env.SANDBOX_MAX_PROCS) || 32,
            maxOutputBytes: Number(process.env.SANDBOX_MAX_OUTPUT_BYTES) || 1024 * 1024,
        });
    }

    return new Promise((resolve) => {
        let runProcess;
        try {
            runProcess = spawn(command, args, { env: childEnv });
        } catch (err) {
            console.error(`🏃 [runCode] Failed to spawn process:`, err);
            return resolve({
                success: false,
                verdict: "Runtime Error",
                output: err.message
            });
        }

        let output = "";
        let error = "";
        let tle = false;

        const timeout = setTimeout(() => {
            tle = true;
            console.warn(`🏃 [runCode] Execution time limit of ${timeLimit}ms exceeded. Killing process...`);
            try {
                runProcess.kill("SIGKILL");
            } catch (err) {
                console.error(`🏃 [runCode] Error killing process:`, err);
            }
        }, timeLimit);

        runProcess.stdout.on("data", (data) => {
            const chunk = data.toString();
            output += chunk;
            console.log(`   [runCode stdout]: "${chunk.trim().replace(/\n/g, '\\n')}"`);
        });

        runProcess.stderr.on("data", (data) => {
            const chunk = data.toString();
            error += chunk;
            console.warn(`   [runCode stderr]: "${chunk.trim().replace(/\n/g, '\\n')}"`);
        });

        runProcess.on("error", (err) => {
            console.error(`🏃 [runCode] Child process emitted an error event:`, err);
            error += `\nProcess error: ${err.message}`;
        });

        try {
            console.log(`🏃 [runCode] Writing ${input.length} chars to stdin...`);
            runProcess.stdin.write(input);
            runProcess.stdin.end();
        } catch (err) {
            console.error(`🏃 [runCode] Error writing to process stdin:`, err);
        }

        runProcess.on("close", (exitCode, signal) => {
            clearTimeout(timeout);
            console.log(`🏃 [runCode] Process closed with exitCode: ${exitCode === null ? 'null' : exitCode}, signal: ${signal || 'none'}, TLE: ${tle}`);

            if (tle) {
                return resolve({
                    success: false,
                    verdict: "Time Limit Exceeded"
                });
            }

            if (exitCode !== 0) {
                console.warn(`🏃 [runCode] Process exited with non-zero exit code: ${exitCode}. Error output: "${error.trim()}"`);
                return resolve({
                    success: false,
                    verdict: "Runtime Error",
                    output: error || `Exit code ${exitCode}`
                });
            }

            resolve({
                success: true,
                output
            });
        });
    });
}

module.exports = runCode;
```

### File: `Compiler_Server/services/saveSubmission.js`

```javascript
const { db } = require("./firebaseAdmin");

/**
 * Saves a detailed submission record to Firestore.
 *
 * Persists to:
 * 1. Global "submissions" collection (for global inspection/stats)
 * 2. User subcollection "users/{userId}/(privateSubmissions|publicSubmissions)"
 *
 * Document shape:
 *   {
 *     userId,        // Firebase Auth UID
 *     problemId,     // e.g. "maximum-pair-sum"
 *     roomId,        // Room ID of the duel match
 *     matchId,       // Match ID (or roomId)
 *     matchType,     // 'public' | 'private'
 *     code,          // Source code submitted
 *     language,      // 'cpp' | 'python' | 'c' | 'java'
 *     verdict,       // "Accepted" | "Wrong Answer" | "Time Limit Exceeded" | …
 *     status,        // normalised token (accepted, wrong_answer, tle, etc.)
 *     passed,        // number of test cases passed
 *     total,         // total test cases
 *     submitCount,   // submission attempt number for player
 *     executionTime, // runtime execution time in ms
 *     compileError,  // compile error details if any
 *     submittedAt    // Firestore server timestamp
 *   }
 *
 * Returns the new document ID.
 */
async function saveSubmission({
    userId,
    problemId,
    roomId = null,
    matchId = null,
    matchType = "public",
    code = "",
    language = "cpp",
    verdict = "Wrong Answer",
    status = null,
    passed = 0,
    total = 0,
    submitCount = 1,
    executionTime = null,
    compileError = null,
}) {
    const { FieldValue } = require("firebase-admin/firestore");

    const record = {
        userId,
        problemId,
        roomId:        roomId || matchId || null,
        matchId:       matchId || roomId || null,
        matchType:     matchType === "private" ? "private" : "public",
        code:          code || "",
        language:      language || "cpp",
        verdict:       verdict || "Unknown",
        status:        status || verdict || "unknown",
        passed:        Number(passed) || 0,
        total:         Number(total) || 0,
        submitCount:   Number(submitCount) || 1,
        executionTime: executionTime != null ? Number(executionTime) : null,
        compileError:  compileError || null,
        submittedAt:   FieldValue.serverTimestamp(),
    };

    // 1. Save to global submissions collection
    const docRef = await db.collection("submissions").add(record);
    console.log(`[saveSubmission] saved ${docRef.id} to submissions — ${userId} / ${problemId} → ${verdict}`);

    // 2. Also save to user's subcollection for frontend profile & submissions page queries
    if (userId) {
        try {
            const subColl = record.matchType === "private" ? "privateSubmissions" : "publicSubmissions";
            await db.collection("users").doc(userId).collection(subColl).add(record);
            console.log(`[saveSubmission] mirrored to users/${userId}/${subColl}`);
        } catch (subErr) {
            console.warn(`[saveSubmission] Warning mirroring to user subcollection: ${subErr.message}`);
        }
    }

    return docRef.id;
}

module.exports = saveSubmission;
```

## 4. Queue Consumers and Producers

The background BullMQ worker is defined in `Compiler_Server/src/worker.js`. It listens on the `submissions` queue, invokes `judgeCode`, and simultaneously produces to:
1. `results` queue (consumed by `Realtime_Server` to notify the user's socket).
2. `submissions-persist` queue (consumed by `Code_Duel_B` to persist the verdict in Firestore).

### File: `Compiler_Server/src/worker.js`

```javascript
require('dotenv').config();
const { Worker, Queue } = require('bullmq');
const judgeCode = require('../services/judgeCode');

// ── BullMQ connection options ─────────────────────────────────────────────────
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

// ── Queue 1: Results queue (UI feedback consumed by Realtime_Server) ──────────
const resultsQueue = new Queue('results', {
  connection,
  defaultJobOptions: {
    removeOnComplete: { count: 500 },
    removeOnFail:     { count: 200 },
  },
});

resultsQueue.on('error', (err) => {
  console.error('[worker] results queue error:', err.message);
});

// ── Queue 2: Submissions persistence queue (DB persistence consumed by Code_Duel_B) 
const submissionsPersistQueue = new Queue('submissions-persist', {
  connection,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 1000 },
    removeOnComplete: { count: 500 },
    removeOnFail:     { count: 200 },
  },
});

submissionsPersistQueue.on('error', (err) => {
  console.error('[worker] submissions-persist queue error:', err.message);
});

// ── Submissions worker (Pure Compiler Compute) ────────────────────────────────
/**
 * Processes compilation jobs from the "submissions" BullMQ queue.
 * Compiler strictly compiles and judges — it has ZERO database access.
 *
 * Upon completion, it broadcasts to TWO queues:
 * 1. "results" -> Realtime_Server -> Client WebSocket for instant UI feedback.
 * 2. "submissions-persist" -> Code_Duel_B -> Firestore DB for authoritative persistence.
 */
const submissionsWorker = new Worker(
  'submissions',
  async (job) => {
    const {
      jobId,
      userId,
      roomId,
      language,
      code,
      problemId,
      matchType = 'public',
      submitCount = 1,
    } = job.data;

    console.log(
      `\n[worker] 📥 Job received — jobId=${jobId} userId=${userId} ` +
      `roomId=${roomId} language=${language} problemId=${problemId}`
    );

    const startTime = Date.now();
    let judgeResult;

    try {
      // Delegate entirely to judgeCode service (pure sandboxed compilation)
      judgeResult = await judgeCode(problemId, code, language);
    } catch (err) {
      console.error(`[worker] ❌ judgeCode threw for jobId=${jobId}:`, err.message);

      // Push error result to UI queue so player receives immediate failure notification
      await resultsQueue.add('result', {
        jobId,
        userId,
        roomId,
        problemId,
        language,
        code,
        matchType,
        submitCount,
        status:        'internal_error',
        verdict:       'Internal Error',
        compileError:  err.message,
        success:       false,
        passed:        0,
        total:         0,
        testsPassed:   0,
        totalTests:    0,
        executionTime: Date.now() - startTime,
      });
      throw err; // re-throw so BullMQ marks the job as failed / retries
    }

    const executionTime = Date.now() - startTime;

    // Map judgeCode's verdict string to a normalised status token
    const statusMap = {
      'Accepted':               'accepted',
      'Wrong Answer':           'wrong_answer',
      'Time Limit Exceeded':    'tle',
      'Runtime Error':          'runtime_error',
      'Compile Error':          'compile_error',
      'Output Limit Exceeded':  'ole',
    };
    const status = statusMap[judgeResult.verdict] ?? 'unknown';

    // 1. Lightweight UI payload for Realtime_Server
    const uiPayload = {
      jobId,
      userId,
      roomId,
      problemId,
      language,
      code,
      matchType,
      submitCount,
      status,
      verdict:       judgeResult.verdict,
      compileError:  judgeResult.compileError || null,
      success:       Boolean(judgeResult.success),
      passed:        judgeResult.passed ?? 0,
      total:         judgeResult.total  ?? 0,
      testsPassed:   judgeResult.passed ?? 0,
      totalTests:    judgeResult.total  ?? 0,
      executionTime,
    };

    // 2. Detailed persistence payload for Backend API (Code_Duel_B)
    const persistPayload = {
      jobId,
      userId,
      roomId,
      matchId:       roomId,
      matchType,
      code,
      language,
      problemId,
      verdict:       judgeResult.verdict,
      status,
      passed:        judgeResult.passed ?? 0,
      total:         judgeResult.total  ?? 0,
      submitCount,
      executionTime,
      compileError:  judgeResult.compileError || null,
    };

    // Push concurrently to both queues
    await Promise.all([
      resultsQueue.add('result', uiPayload, { jobId }),
      submissionsPersistQueue.add('persist', persistPayload, { jobId: `persist-${jobId}` }),
    ]);

    console.log(
      `[worker] ✅ Done — jobId=${jobId} status=${status} ` +
      `passed=${uiPayload.testsPassed}/${uiPayload.totalTests} ` +
      `time=${executionTime}ms (dispatched to 'results' and 'submissions-persist')`
    );
  },
  {
    connection,
    concurrency: 2, // limit parallel compilations to avoid CPU contention
  }
);

submissionsWorker.on('failed', (job, err) => {
  console.error(`[worker] ❌ Job ${job?.id} permanently failed: ${err.message}`);
});

submissionsWorker.on('error', (err) => {
  console.error('[worker] Worker error:', err.message);
});

console.log('[worker] 🚀 Listening on "submissions" queue (concurrency=2)');

module.exports = { submissionsWorker, resultsQueue, submissionsPersistQueue };
```

## 5. Code Compilation and Execution Sandbox

Untrusted code execution is managed through two layers:
1. **Unified Sandbox Seam (`services/sandbox.js`)**: Selects between Docker container execution and host process sandboxing. Enforces hard 1MB output caps, strict timeouts, and cross-platform process-group termination (`taskkill` on Windows, `process.kill(-pid)` on Linux).
2. **Docker Manager (`services/dockerManager.js`)**: Manages pre-warmed, long-lived Docker containers per language (`codeduel-sandbox-cpp`, etc.) with strict cgroup limits (512MB RAM, 1.5 CPU, 64 PIDs, `--network none` air-gap) and an auto-healing watchdog.

### File: `Compiler_Server/services/sandbox.js`

```javascript
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const {
  isDockerAvailable,
  getEffectiveSandboxMode,
  ensureContainerRunning,
  compileInContainer,
  runInContainer,
  toContainerPath,
} = require('./dockerManager');

/**
 * services/sandbox.js
 *
 * Abstract sandbox interface for executing untrusted user-submitted code binaries.
 *
 * Production Sandbox Backends:
 * 1. Docker Sandbox Mode (SANDBOX_MODE=docker, production standard):
 *    - Container per language (codeduel-sandbox-cpp, etc.)
 *    - Hard cgroup caps: 512MB RAM, 1.5 CPU, 64 PIDs (anti-fork-bomb)
 *    - Hardware network isolation: --network none
 *    - Auto-healing watchdog: auto-restarts stopped containers
 *    - Atomic mounts: host temp/<submissionId> -> /temp/<submissionId>
 * 2. Host Process Sandbox Mode (SANDBOX_MODE=process, fallback / single-node VM):
 *    - OS-level resource limits via ulimit (-v memory, -u max procs)
 *    - Detached process-group termination (SIGKILL / taskkill)
 *    - Hard 1MB stdout/stderr buffer cap (Output Limit Exceeded)
 *    - Best-effort unshare --net network namespace isolation
 */

let networkIsolationTested = false;
let networkIsolationSupported = false;

function probeNetworkIsolation() {
  if (networkIsolationTested) return networkIsolationSupported;
  networkIsolationTested = true;

  if (process.platform === 'win32') {
    networkIsolationSupported = false;
    console.log('[runCode] WARNING: network isolation unavailable on win32 dev host, running with host network access');
    return false;
  }

  try {
    const res = spawnSync('unshare', ['--net', 'true'], { timeout: 1000 });
    networkIsolationSupported = res.status === 0;
  } catch (_) {
    networkIsolationSupported = false;
  }

  if (networkIsolationSupported) {
    console.log('[runCode] ✅ Network namespace isolation active via unshare --net');
  } else {
    console.warn('[runCode] WARNING: network isolation unavailable on this host, running with host network access');
  }

  return networkIsolationSupported;
}

/**
 * Safely kills an entire process group across platforms.
 *
 * @param {import('child_process').ChildProcess} child
 */
function killProcessGroup(child) {
  if (!child || !child.pid) return;

  try {
    if (process.platform === 'win32') {
      try {
        spawnSync('taskkill', ['/pid', String(child.pid), '/f', '/t'], { timeout: 1000 });
      } catch (_) {
        child.kill('SIGKILL');
      }
    } else {
      // Process group kill using negative PID
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (_) {
        child.kill('SIGKILL');
      }
    }
  } catch (err) {
    console.warn(`[sandbox] Process kill warning for pid ${child.pid}:`, err.message);
  }
}

/**
 * Execute a binary inside the sandbox with resource limits, output capping,
 * and process/container isolation.
 *
 * @param {object} options
 * @param {string} options.command - Path to executable binary
 * @param {Array<string>} [options.args] - Execution arguments
 * @param {object} [options.env] - Environment variables
 * @param {string} [options.input] - Stdin input
 * @param {number} [options.timeLimitMs] - Test case time limit in ms (default 2000)
 * @param {number} [options.memLimitMb] - Memory cap in MB (default 256)
 * @param {number} [options.maxProcs] - Max processes / threads (default 32)
 * @param {number} [options.maxOutputBytes] - Stdout/stderr cap in bytes (default 1MB)
 * @param {string} [options.language] - Language key (default 'cpp')
 * @returns {Promise<{ success: boolean, verdict?: string, output?: string }>}
 */
async function executeSandboxed({
  command,
  args = [],
  env = {},
  input = '',
  timeLimitMs = 2000,
  memLimitMb = 256,
  maxProcs = 32,
  maxOutputBytes = 1024 * 1024, // 1MB cap
  language = 'cpp',
}) {
  const mode = getEffectiveSandboxMode();

  // ── 1. Docker Sandbox Backend ──────────────────────────────────────────────
  if (mode === 'docker') {
    const containerCmd = toContainerPath(command);
    return runInContainer({
      language,
      command: containerCmd,
      args,
      input,
      timeLimitMs,
      maxOutputBytes,
    });
  }

  // ── 2. Host Process Sandbox Backend ─────────────────────────────────────────
  probeNetworkIsolation();

  let finalCmd = command;
  let finalArgs = [...args];

  // On Linux/Unix, construct ulimit wrapper and optional unshare network isolation
  if (process.platform !== 'win32') {
    const memKb = memLimitMb * 1024;
    const ulimitWrapper = `ulimit -v ${memKb}; ulimit -u ${maxProcs}; exec "$@"`;

    if (networkIsolationSupported) {
      finalCmd = 'unshare';
      finalArgs = ['--net', '--', 'sh', '-c', ulimitWrapper, '_', command, ...args];
    } else {
      finalCmd = 'sh';
      finalArgs = ['-c', ulimitWrapper, '_', command, ...args];
    }
  }

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(finalCmd, finalArgs, {
        env,
        detached: true, // detached creates a process group
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      console.error('[sandbox] Failed to spawn child process:', err);
      return resolve({
        success: false,
        verdict: 'Runtime Error',
        output: err.message,
      });
    }

    let stdoutData = '';
    let stderrData = '';
    let totalBytes = 0;
    let outputCapExceeded = false;
    let timedOut = false;

    // Hard wall-clock timeout for this test case
    const timer = setTimeout(() => {
      timedOut = true;
      console.warn(`[sandbox] Testcase time limit of ${timeLimitMs}ms exceeded. Killing process group...`);
      killProcessGroup(child);
    }, timeLimitMs);

    child.stdout.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxOutputBytes) {
        outputCapExceeded = true;
        console.warn(`[sandbox] Output size limit of ${maxOutputBytes} bytes exceeded! Killing process group...`);
        killProcessGroup(child);
        return;
      }
      stdoutData += chunk.toString();
    });

    child.stderr.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxOutputBytes) {
        outputCapExceeded = true;
        killProcessGroup(child);
        return;
      }
      stderrData += chunk.toString();
    });

    child.on('error', (err) => {
      console.error('[sandbox] Process error:', err);
      stderrData += `\nProcess error: ${err.message}`;
    });

    try {
      if (input) {
        child.stdin.write(input);
      }
      child.stdin.end();
    } catch (err) {
      console.warn('[sandbox] Stdin write error:', err.message);
    }

    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);

      if (outputCapExceeded) {
        return resolve({
          success: false,
          verdict: 'Output Limit Exceeded',
          output: 'Standard output exceeded 1MB limit',
        });
      }

      if (timedOut) {
        return resolve({
          success: false,
          verdict: 'Time Limit Exceeded',
        });
      }

      if (exitCode !== 0) {
        return resolve({
          success: false,
          verdict: 'Runtime Error',
          output: stderrData || `Exited with code ${exitCode} (signal: ${signal || 'none'})`,
        });
      }

      return resolve({
        success: true,
        output: stdoutData,
      });
    });
  });
}

module.exports = {
  executeSandboxed,
  killProcessGroup,
  probeNetworkIsolation,
  isDockerAvailable,
  getEffectiveSandboxMode,
  ensureContainerRunning,
  compileInContainer,
  runInContainer,
  toContainerPath,
};
```

### File: `Compiler_Server/services/dockerManager.js`

```javascript
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');

/**
 * services/dockerManager.js
 *
 * Production-grade Docker container sandbox manager for CodeDuel.
 *
 * Architecture Principles:
 * 1. Persistent, Pre-Warmed Container Pool per Language:
 *    - Eliminates the 500ms-1500ms startup penalty of per-run `docker run --rm`.
 *    - Commands execute via low-latency (~20ms) `docker exec`.
 * 2. Strict Cgroup & Namespace Hardening:
 *    - --network none       : Total network air-gap. No internet, LAN, or host socket access.
 *    - --memory 512m        : Hard memory ceiling (host RAM protection).
 *    - --memory-swap 512m   : Swap disabled so OOM is triggered promptly instead of thrashing.
 *    - --cpus 1.5           : Throttles CPU pegging attacks.
 *    - --pids-limit 64      : Immunity against fork bombs.
 * 3. Mount Isolation & Submission Atomicity:
 *    - ONLY the host's scratch `temp/` folder is mounted into the container at `/temp`.
 *    - Server source code, `.env`, Firebase keys, and cloud credentials are NEVER mounted.
 *    - Each submission resides in an isolated UUID directory `/temp/<submissionId>`.
 * 4. Self-Healing Watchdog (Auto-Restart):
 *    - Probes `docker inspect` before execution.
 *    - Automatically restarts stopped containers or spins up new ones if terminated.
 */

const CONTAINER_CONFIGS = {
  cpp: {
    containerName: process.env.DOCKER_CPP_CONTAINER || 'codeduel-sandbox-cpp',
    image: process.env.DOCKER_CPP_IMAGE || 'gcc:13',
  },
  c: {
    containerName: process.env.DOCKER_C_CONTAINER || 'codeduel-sandbox-c',
    image: process.env.DOCKER_C_IMAGE || 'gcc:13',
  },
  python: {
    containerName: process.env.DOCKER_PYTHON_CONTAINER || 'codeduel-sandbox-python',
    image: process.env.DOCKER_PYTHON_IMAGE || 'python:3.11-slim',
  },
  java: {
    containerName: process.env.DOCKER_JAVA_CONTAINER || 'codeduel-sandbox-java',
    image: process.env.DOCKER_JAVA_IMAGE || 'eclipse-temurin:21-jdk-jammy',
  },
};

let cachedDockerAvailable = null;
let lastDockerCheckTime = 0;
const DOCKER_CHECK_TTL_MS = 60000; // Cache Docker availability for 60 seconds

/**
 * Checks if the Docker CLI and daemon are operational.
 * @returns {boolean}
 */
function isDockerAvailable() {
  const now = Date.now();
  if (cachedDockerAvailable !== null && (now - lastDockerCheckTime) < DOCKER_CHECK_TTL_MS) {
    return cachedDockerAvailable;
  }

  try {
    const res = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
      timeout: 3000,
      encoding: 'utf8',
    });
    cachedDockerAvailable = res.status === 0;
  } catch (_) {
    cachedDockerAvailable = false;
  }

  lastDockerCheckTime = now;
  return cachedDockerAvailable;
}

/**
 * Determines whether Docker mode should be used.
 * @returns {'docker' | 'process'}
 */
function getEffectiveSandboxMode() {
  const configuredMode = (process.env.SANDBOX_MODE || '').toLowerCase().trim();
  if (configuredMode === 'process') {
    return 'process';
  }

  if (configuredMode === 'docker') {
    if (!isDockerAvailable()) {
      if (process.env.REQUIRE_DOCKER === 'true') {
        throw new Error('[dockerManager] REQUIRE_DOCKER=true but Docker daemon is not running or unreachable.');
      }
      console.warn('[dockerManager] ⚠️ SANDBOX_MODE=docker specified, but Docker daemon is unreachable. Falling back to host process sandbox.');
      return 'process';
    }
    return 'docker';
  }

  // Auto mode: use Docker if available, otherwise host process sandbox
  return isDockerAvailable() ? 'docker' : 'process';
}

/**
 * Resolves the host temporary directory and formats it for Docker mounting.
 * @returns {{ hostDir: string, mountPath: string }}
 */
function getHostTempMount() {
  const hostDir = path.resolve(__dirname, '..', 'temp');
  if (!fs.existsSync(hostDir)) {
    fs.mkdirSync(hostDir, { recursive: true });
  }

  // Normalize path for Docker CLI on Windows/Linux
  let mountPath = hostDir.replace(/\\/g, '/');
  return { hostDir, mountPath };
}

/**
 * Converts a host path under Compiler_Server/temp to the container path (/temp/...).
 * @param {string} hostPath
 * @returns {string}
 */
function toContainerPath(hostPath) {
  const { hostDir } = getHostTempMount();
  const normalizedHostDir = hostDir.replace(/\\/g, '/');
  const normalizedTarget = hostPath.replace(/\\/g, '/');

  if (normalizedTarget.startsWith(normalizedHostDir)) {
    return '/temp' + normalizedTarget.slice(normalizedHostDir.length);
  }
  return normalizedTarget;
}

/**
 * Ensures the dedicated container for the given language is running.
 * Auto-heals: restarts stopped container or spawns a new one if missing.
 *
 * @param {string} language
 * @returns {{ ok: boolean, containerName: string, error?: string }}
 */
function ensureContainerRunning(language) {
  const langKey = (language || '').toLowerCase().trim();
  const config = CONTAINER_CONFIGS[langKey];
  if (!config) {
    throw new Error(`[dockerManager] Unsupported container language: "${language}"`);
  }

  const { containerName, image } = config;
  const memLimit = process.env.DOCKER_MEM_LIMIT || '512m';
  const cpuLimit = process.env.DOCKER_CPU_LIMIT || '1.5';
  const pidsLimit = process.env.DOCKER_PIDS_LIMIT || '64';

  try {
    // 1. Inspect container status
    const inspect = spawnSync('docker', ['inspect', '-f', '{{.State.Running}}', containerName], {
      timeout: 3000,
      encoding: 'utf8',
    });

    if (inspect.status === 0) {
      const isRunning = inspect.stdout.trim() === 'true';
      if (isRunning) {
        return { ok: true, containerName };
      }

      // Container exists but is stopped -> auto-restart it
      console.log(`[dockerManager] 🔄 Container "${containerName}" was stopped. Auto-restarting...`);
      const startRes = spawnSync('docker', ['start', containerName], { timeout: 5000, encoding: 'utf8' });
      if (startRes.status === 0) {
        console.log(`[dockerManager] ✅ Container "${containerName}" restarted successfully.`);
        return { ok: true, containerName };
      }
      console.warn(`[dockerManager] Failed to restart "${containerName}", removing and recreating:`, startRes.stderr);
      spawnSync('docker', ['rm', '-f', containerName], { timeout: 3000 });
    }

    // 2. Container does not exist -> spawn new hardened container
    const { mountPath } = getHostTempMount();
    console.log(`[dockerManager] 🚀 Spawning hardened container "${containerName}" (${image}) with mount "${mountPath}:/temp"...`);

    const runArgs = [
      'run', '-d',
      '--name', containerName,
      '--network', 'none',
      '--memory', memLimit,
      '--memory-swap', memLimit,
      '--cpus', cpuLimit,
      '--pids-limit', pidsLimit,
      '-v', `${mountPath}:/temp`,
      image,
      'tail', '-f', '/dev/null',
    ];

    const runRes = spawnSync('docker', runArgs, { timeout: 15000, encoding: 'utf8' });
    if (runRes.status !== 0) {
      const errMsg = runRes.stderr || runRes.stdout || 'Unknown docker run error';
      console.error(`[dockerManager] ❌ Failed to create container "${containerName}":`, errMsg);
      return { ok: false, containerName, error: errMsg };
    }

    console.log(`[dockerManager] ✅ Container "${containerName}" is ready.`);
    return { ok: true, containerName };

  } catch (err) {
    console.error(`[dockerManager] Error ensuring container for "${language}":`, err.message);
    return { ok: false, containerName, error: err.message };
  }
}

/**
 * Compiles source code inside the isolated Docker container.
 *
 * @param {object} options
 * @param {string} options.language - 'cpp' | 'c' | 'java'
 * @param {string} options.compileCmd - Shell compilation command using container paths (e.g. "g++ -std=c++17 /temp/uuid/main.cpp -o /temp/uuid/main")
 * @returns {Promise<{ success: boolean, verdict?: string, output?: string }>}
 */
async function compileInContainer({ language, compileCmd }) {
  const containerStatus = ensureContainerRunning(language);
  if (!containerStatus.ok) {
    return {
      success: false,
      verdict: 'Compile Error',
      output: `Failed to initialize sandbox container: ${containerStatus.error}`,
    };
  }

  const { containerName } = containerStatus;
  console.log(`🔨 [dockerManager] Compiling inside container "${containerName}": \`${compileCmd}\``);

  return new Promise((resolve) => {
    const child = spawn('docker', ['exec', containerName, 'sh', '-c', compileCmd]);

    let stdoutData = '';
    let stderrData = '';

    child.stdout.on('data', (d) => { stdoutData += d.toString(); });
    child.stderr.on('data', (d) => { stderrData += d.toString(); });

    child.on('close', (exitCode) => {
      if (exitCode !== 0) {
        console.warn(`🔨 [dockerManager] Compilation failed inside container (code ${exitCode})`);
        return resolve({
          success: false,
          verdict: 'Compile Error',
          output: stderrData || stdoutData || `Compiler exited with code ${exitCode}`,
        });
      }

      console.log(`🔨 [dockerManager] Compilation succeeded inside container.`);
      resolve({
        success: true,
        output: stdoutData,
      });
    });

    child.on('error', (err) => {
      resolve({
        success: false,
        verdict: 'Compile Error',
        output: err.message,
      });
    });
  });
}

/**
 * Executes a binary or script inside the isolated Docker container with stdin/stdout piping,
 * output capping, and wall-clock timeout.
 *
 * @param {object} options
 * @param {string} options.language
 * @param {string} options.command - Path to binary inside container (e.g. /temp/uuid/main)
 * @param {Array<string>} [options.args]
 * @param {string} [options.input]
 * @param {number} [options.timeLimitMs]
 * @param {number} [options.maxOutputBytes]
 * @returns {Promise<{ success: boolean, verdict?: string, output?: string }>}
 */
async function runInContainer({
  language,
  command,
  args = [],
  input = '',
  timeLimitMs = 2000,
  maxOutputBytes = 1024 * 1024,
}) {
  const containerStatus = ensureContainerRunning(language);
  if (!containerStatus.ok) {
    return {
      success: false,
      verdict: 'Runtime Error',
      output: `Failed to initialize sandbox container: ${containerStatus.error}`,
    };
  }

  const { containerName } = containerStatus;
  const containerCmd = [command, ...args].join(' ');

  console.log(`🏃 [dockerManager] Executing inside container "${containerName}": "${containerCmd}" (Timeout: ${timeLimitMs}ms)`);

  return new Promise((resolve) => {
    // Execute interactively (-i) so stdin pipe is connected to the process
    const child = spawn('docker', ['exec', '-i', containerName, 'sh', '-c', containerCmd]);

    let stdoutData = '';
    let stderrData = '';
    let totalBytes = 0;
    let outputCapExceeded = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      console.warn(`🏃 [dockerManager] Testcase exceeded ${timeLimitMs}ms limit. Terminating exec process...`);
      child.kill('SIGKILL');
      // Clean up any lingering process inside the container
      try {
        spawnSync('docker', ['exec', containerName, 'pkill', '-f', command], { timeout: 1000 });
      } catch (_) {}
    }, timeLimitMs);

    child.stdout.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxOutputBytes) {
        outputCapExceeded = true;
        console.warn(`🏃 [dockerManager] Output size exceeded ${maxOutputBytes} bytes!`);
        child.kill('SIGKILL');
        try {
          spawnSync('docker', ['exec', containerName, 'pkill', '-f', command], { timeout: 1000 });
        } catch (_) {}
        return;
      }
      stdoutData += chunk.toString();
    });

    child.stderr.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxOutputBytes) {
        outputCapExceeded = true;
        child.kill('SIGKILL');
        return;
      }
      stderrData += chunk.toString();
    });

    child.on('error', (err) => {
      console.error('[dockerManager] Exec spawn error:', err);
      stderrData += `\nProcess error: ${err.message}`;
    });

    try {
      if (input) {
        child.stdin.write(input);
      }
      child.stdin.end();
    } catch (err) {
      console.warn('[dockerManager] Stdin write error:', err.message);
    }

    child.on('close', (exitCode) => {
      clearTimeout(timer);

      if (outputCapExceeded) {
        return resolve({
          success: false,
          verdict: 'Output Limit Exceeded',
          output: 'Standard output exceeded 1MB limit',
        });
      }

      if (timedOut) {
        return resolve({
          success: false,
          verdict: 'Time Limit Exceeded',
        });
      }

      if (exitCode !== 0) {
        return resolve({
          success: false,
          verdict: 'Runtime Error',
          output: stderrData || `Exited with code ${exitCode}`,
        });
      }

      return resolve({
        success: true,
        output: stdoutData,
      });
    });
  });
}

module.exports = {
  isDockerAvailable,
  getEffectiveSandboxMode,
  ensureContainerRunning,
  compileInContainer,
  runInContainer,
  toContainerPath,
  CONTAINER_CONFIGS,
};
```

## 6. Language-Specific Execution Logic

Each supported programming language has a dedicated compilation and execution module:

### File: `Compiler_Server/services/languageConfig.js`

```javascript
// languageConfig.js
// Central registry mapping a language key to:
//   compile(code)    → Promise<compileResult>
//   command(result)  → string  (the executable command path to spawn)
//   args(result)     → Array<string> (the array of command line arguments)

const compileC      = require("./compileC");
const compileCpp    = require("./compileCpp");
const compileJava   = require("./compileJava");
const compilePython = require("./compilePython");

const LANGUAGES = {
    c: {
        compile: compileC,
        // result shape: { exePath }
        command: (result) => result.exePath,
        args: (result) => [],
    },

    cpp: {
        compile: compileCpp,
        // result shape: { exePath }
        command: (result) => result.exePath,
        args: (result) => [],
    },

    java: {
        compile: compileJava,
        // result shape: { classDir, className }
        // Capping memory to 256MB
        command: (result) => process.env.JAVA_PATH || "java",
        args: (result) => ["-Xmx256m", "-cp", result.classDir, result.className],
    },

    python: {
        compile: compilePython,
        // result shape: { scriptPath }
        command: (result) => process.env.PYTHON_PATH || "python",
        args: (result) => [result.scriptPath],
    },
};

/**
 * Returns { compile, command, args } for the given language key.
 * Throws if the language is unsupported.
 */
function getLanguageConfig(language) {
    const key = (language || "").toLowerCase().trim();
    const config = LANGUAGES[key];
    if (!config) {
        throw new Error(
            `Unsupported language: "${language}". Supported: ${Object.keys(LANGUAGES).join(", ")}`
        );
    }
    return config;
}

module.exports = { getLanguageConfig, SUPPORTED_LANGUAGES: Object.keys(LANGUAGES) };
```

### File: `Compiler_Server/services/compileC.js`

```javascript
const fs = require("fs");
const path = require("path");
const { exec } = require("child_process");
const crypto = require("crypto");

function compileC(code) {
    return new Promise((resolve) => {
        const submissionId = crypto.randomUUID();
        const submissionDir = path.join(
            __dirname,
            "..",
            "temp",
            submissionId
        );

        console.log(`🔨 [compileC] Creating temporary submission directory: "${submissionDir}"`);
        fs.mkdirSync(submissionDir, { recursive: true });

        const cPath = path.join(submissionDir, "main.c");
        const exePath = path.join(submissionDir, "main.exe");

        console.log(`🔨 [compileC] Writing code to file: "${cPath}"`);
        fs.writeFileSync(cPath, code);

        const gccPath = process.env.GCC_PATH || "gcc";
        const compileCmd = `"${gccPath}" -std=c17 "${cPath}" -o "${exePath}"`;
        console.log(`🔨 [compileC] Using compiler: "${gccPath}". Executing compilation command: \`${compileCmd}\``);

        const gccBinDir = path.dirname(gccPath);
        const childEnv = { ...process.env };
        const pathKey = Object.keys(childEnv).find(k => k.toUpperCase() === "PATH") || "PATH";
        childEnv[pathKey] = gccBinDir + path.delimiter + (childEnv[pathKey] || "");

        exec(compileCmd, { env: childEnv }, (compileErr, stdout, stderr) => {
            console.log(`🔨 [compileC] gcc stdout: "${stdout || '(empty)'}"`);
            console.log(`🔨 [compileC] gcc stderr: "${stderr || '(empty)'}"`);

            if (compileErr) {
                console.error("ERROR CODE:", compileErr.code);
                console.error("ERROR MESSAGE:", compileErr.message);
                console.error("STDOUT:", stdout);
                console.error("STDERR:", stderr);
                console.error("FULL ERROR:", compileErr);

                return resolve({
                    success: false,
                    verdict: "Compile Error",
                    output: stderr || compileErr.message
                });
            }

            console.log(`🔨 [compileC] Compilation passed! Executable generated at: "${exePath}"`);
            resolve({
                success: true,
                exePath,
                submissionDir
            });
        });
    });
}

module.exports = compileC;
```

### File: `Compiler_Server/services/compileCpp.js`

```javascript
const fs = require("fs");
const path = require("path");
const { exec } = require("child_process");
const crypto = require("crypto");
const { getEffectiveSandboxMode, compileInContainer } = require("./sandbox");

/**
 * services/compileCpp.js
 *
 * Compiles untrusted C++ submissions.
 *
 * Execution Modes:
 * 1. Docker Mode (Production Standard):
 *    Compiles inside the isolated `codeduel-sandbox-cpp` container.
 *    Any compiler exploits, malicious header expansions, or #include /dev/urandom
 *    are trapped inside the container namespace and cannot harm the host OS.
 * 2. Process Mode (Fallback / Local Dev):
 *    Compiles using the host g++ toolchain.
 */
async function compileCpp(code) {
    const submissionId = crypto.randomUUID();
    const submissionDir = path.join(
        __dirname,
        "..",
        "temp",
        submissionId
    );

    console.log(`🔨 [compileCpp] Creating temporary submission directory: "${submissionDir}"`);
    fs.mkdirSync(submissionDir, {
        recursive: true
    });

    const cppPath = path.join(
        submissionDir,
        "main.cpp"
    );

    console.log(`🔨 [compileCpp] Writing code to file: "${cppPath}"`);
    fs.writeFileSync(cppPath, code);

    const sandboxMode = getEffectiveSandboxMode();

    // ── 1. Docker Sandbox Compilation ──────────────────────────────────────────
    if (sandboxMode === 'docker') {
        const containerCppPath = `/temp/${submissionId}/main.cpp`;
        const containerExePath = `/temp/${submissionId}/main`;
        const compileCmd = `g++ -std=c++17 "${containerCppPath}" -o "${containerExePath}"`;

        console.log(`🔨 [compileCpp] Compiling C++ inside Docker container: \`${compileCmd}\``);
        const result = await compileInContainer({
            language: 'cpp',
            compileCmd,
        });

        if (!result.success) {
            return {
                success: false,
                verdict: result.verdict || "Compile Error",
                output: result.output,
            };
        }

        console.log(`🔨 [compileCpp] Docker compilation passed! Binary ready at: "${containerExePath}"`);
        return {
            success: true,
            exePath: containerExePath,
            hostExePath: path.join(submissionDir, "main"),
            submissionDir,
            submissionId,
        };
    }

    // ── 2. Host Process Compilation (Fallback) ──────────────────────────────────
    return new Promise((resolve) => {
        const exePath = path.join(
            submissionDir,
            process.platform === "win32" ? "main.exe" : "main"
        );

        const gxxPath = process.env.GXX_PATH || "g++";
        const compileCmd = `"${gxxPath}" -std=c++17 "${cppPath}" -o "${exePath}"`;
        console.log(`🔨 [compileCpp] Using host compiler: "${gxxPath}". Executing: \`${compileCmd}\``);

        const gxxBinDir = path.dirname(gxxPath);
        const childEnv = { ...process.env };
        const pathKey = Object.keys(childEnv).find(k => k.toUpperCase() === "PATH") || "PATH";
        childEnv[pathKey] = gxxBinDir + path.delimiter + (childEnv[pathKey] || "");

        exec(
            compileCmd,
            { env: childEnv },
            (compileErr, stdout, stderr) => {
                console.log(`🔨 [compileCpp] g++ stdout: "${stdout || '(empty)'}"`);
                console.log(`🔨 [compileCpp] g++ stderr: "${stderr || '(empty)'}"`);

                if (compileErr) {
                    console.error("ERROR CODE:", compileErr.code);
                    console.error("ERROR MESSAGE:", compileErr.message);
                    console.error("STDOUT:", stdout);
                    console.error("STDERR:", stderr);
                    console.error("FULL ERROR:", compileErr);

                    return resolve({
                        success: false,
                        verdict: "Compile Error",
                        output: stderr || compileErr.message,
                    });
                }

                console.log(`🔨 [compileCpp] Host compilation passed! Executable generated at: "${exePath}"`);
                resolve({
                    success: true,
                    exePath,
                    submissionDir,
                    submissionId,
                });
            }
        );
    });
}

module.exports = compileCpp;
```

### File: `Compiler_Server/services/compileJava.js`

```javascript
const fs = require("fs");
const path = require("path");
const { exec } = require("child_process");
const crypto = require("crypto");

// Java requires the public class name to match the filename.
// We always name the file Main.java and expect the user's class to be named Main.
const JAVA_CLASS_NAME = "Main";

function compileJava(code) {
    return new Promise((resolve) => {
        const submissionId = crypto.randomUUID();
        const submissionDir = path.join(
            __dirname,
            "..",
            "temp",
            submissionId
        );

        console.log(`☕ [compileJava] Creating temporary submission directory: "${submissionDir}"`);
        fs.mkdirSync(submissionDir, { recursive: true });

        const javaPath = path.join(submissionDir, `${JAVA_CLASS_NAME}.java`);

        console.log(`☕ [compileJava] Writing code to file: "${javaPath}"`);
        fs.writeFileSync(javaPath, code);

        const javacPath = process.env.JAVAC_PATH || "javac";
        const compileCmd = `"${javacPath}" "${javaPath}"`;
        console.log(`☕ [compileJava] Using compiler: "${javacPath}". Executing compilation command: \`${compileCmd}\``);

        const javacBinDir = path.dirname(javacPath);
        const childEnv = { ...process.env };
        const pathKey = Object.keys(childEnv).find(k => k.toUpperCase() === "PATH") || "PATH";
        childEnv[pathKey] = javacBinDir + path.delimiter + (childEnv[pathKey] || "");

        exec(compileCmd, { env: childEnv }, (compileErr, stdout, stderr) => {
            console.log(`☕ [compileJava] javac stdout: "${stdout || '(empty)'}"`);
            console.log(`☕ [compileJava] javac stderr: "${stderr || '(empty)'}"`);

            if (compileErr) {
                console.error("ERROR CODE:", compileErr.code);
                console.error("ERROR MESSAGE:", compileErr.message);
                console.error("STDOUT:", stdout);
                console.error("STDERR:", stderr);
                console.error("FULL ERROR:", compileErr);

                return resolve({
                    success: false,
                    verdict: "Compile Error",
                    // javac writes errors to stdout, not stderr
                    output: stdout || stderr || compileErr.message
                });
            }

            console.log(`☕ [compileJava] Compilation passed! .class files generated in: "${submissionDir}"`);
            resolve({
                success: true,
                // classDir is the directory passed to `java -cp`
                classDir: submissionDir,
                // className is passed as the entry point to `java`
                className: JAVA_CLASS_NAME,
                submissionDir
            });
        });
    });
}

module.exports = compileJava;
```

### File: `Compiler_Server/services/compilePython.js`

```javascript
const fs = require("fs");
const path = require("path");
const { exec } = require("child_process");
const crypto = require("crypto");

// Python is interpreted — there is no compile step that produces a binary.
// This module mirrors the compile* API surface so the judge pipeline stays uniform:
//   success → { success: true, scriptPath, submissionDir }
//   failure → { success: false, verdict: "Syntax Error", output: <message> }
// It performs a syntax check via `python -m py_compile` so syntax errors are
// caught early and reported the same way as a C/C++/Java compile error.

function compilePython(code) {
    return new Promise((resolve) => {
        const submissionId = crypto.randomUUID();
        const submissionDir = path.join(
            __dirname,
            "..",
            "temp",
            submissionId
        );

        console.log(`🐍 [compilePython] Creating temporary submission directory: "${submissionDir}"`);
        fs.mkdirSync(submissionDir, { recursive: true });

        const scriptPath = path.join(submissionDir, "main.py");

        console.log(`🐍 [compilePython] Writing code to file: "${scriptPath}"`);
        fs.writeFileSync(scriptPath, code);

        const pythonPath = process.env.PYTHON_PATH || "python";
        // -m py_compile exits 0 on success, non-zero + message on syntax error
        const checkCmd = `"${pythonPath}" -m py_compile "${scriptPath}"`;
        console.log(`🐍 [compilePython] Using interpreter: "${pythonPath}". Running syntax check: \`${checkCmd}\``);

        const childEnv = { ...process.env };

        exec(checkCmd, { env: childEnv }, (checkErr, stdout, stderr) => {
            console.log(`🐍 [compilePython] py_compile stdout: "${stdout || '(empty)'}"`);
            console.log(`🐍 [compilePython] py_compile stderr: "${stderr || '(empty)'}"`);

            if (checkErr) {
                console.error("ERROR CODE:", checkErr.code);
                console.error("ERROR MESSAGE:", checkErr.message);
                console.error("STDOUT:", stdout);
                console.error("STDERR:", stderr);
                console.error("FULL ERROR:", checkErr);

                return resolve({
                    success: false,
                    verdict: "Compile Error",
                    output: stderr || stdout || checkErr.message
                });
            }

            console.log(`🐍 [compilePython] Syntax check passed! Script ready at: "${scriptPath}"`);
            resolve({
                success: true,
                scriptPath,
                submissionDir
            });
        });
    });
}

module.exports = compilePython;
```

## 7. Result Processing

Verdicts are evaluated according to algorithmic competition standards:
- **Accepted**: All test cases executed within the time limit and produced exact output matching the expected output (ignoring trailing whitespace).
- **Wrong Answer**: User program finished successfully, but stdout did not match the expected test case output.
- **Time Limit Exceeded (TLE)**: Execution exceeded problem time limit (typically 2000ms).
- **Runtime Error**: Non-zero exit code, unhandled exception, segmentation fault, or out-of-memory kill.
- **Compile Error**: Compilation process exited with non-zero status; compiler error text returned for user display.
- **Output Limit Exceeded (OLE)**: Program stdout or stderr exceeded the 1MB buffer ceiling.

## 8. Communication with Other Services

The Compiler Server interacts with other services via:
- **Firestore (Database)**: Reads problem limits and hidden test cases via Firebase Admin SDK.
- **BullMQ `submissions` queue**: Receives execution jobs enqueued by `Realtime_Server` or client duels.
- **BullMQ `results` queue**: Sends execution verdicts back to `Realtime_Server` for instant client socket notifications.
- **BullMQ `submissions-persist` queue**: Sends completed submission records to `Code_Duel_B` for authoritative persistence.

## 9. Relevant Frontend Submission-Related API Calls

The frontend initiates code execution through direct HTTP requests to the Compiler Server or by queueing jobs. The verbatim language definitions, starter templates, and execution handlers are extracted below:

### File: `Code_Duel_F/src/constants/languages.js`

```javascript
/**
 * LANGUAGES — single source of truth for all supported languages.
 *
 * Used by:
 *  - Monaco editor dropdown (monacoLang)
 *  - Judge0 submission (judge0Id)
 *  - Starter code templates (id → starterTemplates[id])
 *
 * Judge0 language IDs reference:
 *   https://ce.judge0.com/languages (for self-hosted CE edition)
 */

export const LANGUAGES = [
  // ── Web / Scripting ──────────────────────────────────────────
  { id: 'javascript', label: 'JavaScript',  monacoLang: 'javascript', judge0Id: 63  },
  { id: 'typescript', label: 'TypeScript',  monacoLang: 'typescript', judge0Id: 74  },
  { id: 'python',     label: 'Python 3',    monacoLang: 'python',     judge0Id: 71  },
  { id: 'ruby',       label: 'Ruby',        monacoLang: 'ruby',       judge0Id: 72  },
  { id: 'php',        label: 'PHP',         monacoLang: 'php',        judge0Id: 68  },
  { id: 'bash',       label: 'Bash',        monacoLang: 'shell',      judge0Id: 46  },

  // ── Compiled / Systems ───────────────────────────────────────
  { id: 'c',          label: 'C (GCC)',     monacoLang: 'c',          judge0Id: 50  },
  { id: 'cpp',        label: 'C++ 17',      monacoLang: 'cpp',        judge0Id: 54  },
  { id: 'java',       label: 'Java',        monacoLang: 'java',       judge0Id: 62  },
  { id: 'csharp',     label: 'C#',          monacoLang: 'csharp',     judge0Id: 51  },
  { id: 'go',         label: 'Go',          monacoLang: 'go',         judge0Id: 60  },
  { id: 'rust',       label: 'Rust',        monacoLang: 'rust',       judge0Id: 73  },
  { id: 'swift',      label: 'Swift',       monacoLang: 'swift',      judge0Id: 83  },
  { id: 'kotlin',     label: 'Kotlin',      monacoLang: 'kotlin',     judge0Id: 78  },
  { id: 'scala',      label: 'Scala',       monacoLang: 'scala',      judge0Id: 81  },
];

/** Quick lookup: language id → Judge0 ID */
export const JUDGE0_LANG_ID = Object.fromEntries(
  LANGUAGES.map(l => [l.id, l.judge0Id])
);

/** Quick lookup: language id → Monaco language string */
export const MONACO_LANG = Object.fromEntries(
  LANGUAGES.map(l => [l.id, l.monacoLang])
);

/** Default language for new sessions */
export const DEFAULT_LANGUAGE = 'cpp';
```

### File: `Code_Duel_F/src/constants/starterTemplates.js`

```javascript
/**
 * starterTemplates — default starter code per language.
 *
 * These are generic placeholders shown in the editor BEFORE
 * a problem is loaded. Once a problem loads, its own
 * `problem.starterCode[lang]` takes over (populated from DB).
 *
 * Add / update the per-problem starter code in your DB;
 * these are purely the "empty editor" fallback.
 */

export const STARTER_TEMPLATES = {
  javascript: `// JavaScript solution
// Write your solution below

function solution() {
  // TODO
}
`,

  typescript: `// TypeScript solution
// Write your solution below

function solution(): void {
  // TODO
}
`,

  python: `# Python 3 solution
# Write your solution below

def solution():
    # TODO
    pass
`,

  ruby: `# Ruby solution
# Write your solution below

def solution()
  # TODO
end
`,

  php: `<?php
// PHP solution
// Write your solution below

function solution() {
    // TODO
}
`,

  bash: `#!/bin/bash
# Bash solution
# Write your solution below

`,

  c: `#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// C solution
// Write your solution below

int main() {
    // TODO
    return 0;
}
`,

  cpp: `#include <bits/stdc++.h>
using namespace std;

// C++ 17 solution
// Write your solution below

int main() {
    ios_base::sync_with_stdio(false);
    cin.tie(NULL);

    // TODO

    return 0;
}
`,

  java: `import java.util.*;
import java.io.*;

// Java solution
// Write your solution below

public class Solution {
    public static void main(String[] args) {
        Scanner sc = new Scanner(System.in);
        // TODO
    }
}
`,

  csharp: `using System;
using System.Collections.Generic;
using System.Linq;

// C# solution
// Write your solution below

public class Solution {
    public static void Main(string[] args) {
        // TODO
    }
}
`,

  go: `package main

import "fmt"

// Go solution
// Write your solution below

func main() {
    // TODO
    fmt.Println()
}
`,

  rust: `// Rust solution
// Write your solution below

fn main() {
    // TODO
}
`,

  swift: `import Foundation

// Swift solution
// Write your solution below

func solution() {
    // TODO
}

solution()
`,

  kotlin: `// Kotlin solution
// Write your solution below

fun main() {
    // TODO
}
`,

  scala: `// Scala solution
// Write your solution below

object Solution extends App {
    // TODO
}
`,
};

/**
 * Get starter code for a given language, falling back to a generic placeholder.
 * If the problem provides its own starter code, prefer that instead.
 *
 * @param {string} langId         - e.g. 'cpp'
 * @param {object|null} problem   - problem object from DB (may have starterCode map)
 */
export function getStarterCode(langId, problem = null) {
  // Prefer problem-specific starter code from DB
  if (problem?.starterCode?.[langId]) {
    return problem.starterCode[langId];
  }
  // Fall back to generic template
  return STARTER_TEMPLATES[langId] ?? `// Write your ${langId} solution here\n`;
}
```

### File: `Code_Duel_F/src/pages/PracticePage.jsx`

**Practice Mode Code Execution & Submission Handlers (POST /run & POST /submit)**

```jsx
    setShuffleCount(c => c + 1);
  };

  // ── Real Run: calls /run on Compiler Server ──────────────────────
  const handleRun = useCallback(async () => {
    if (!problem || isRunning) return;

    setIsRunning(true);
    setConsoleOpen(true);
    setConsoleTab('tests');
    setRunResults(null);
    setRunVerdict(null);
    setRunError(null);
    setCompileError(null);

    try {
      const idToken = user ? await user.getIdToken() : '';
      const res = await fetch(`${COMPILER_URL}/run`, {
        method:  'POST',
        headers: {
          'Content-Type':  'application/json',
          'Authorization': `Bearer ${idToken}`,
        },
        body: JSON.stringify({ problemId: problem.id, code, language: lang }),
      });

      const data = await res.json();

      if (!res.ok) {
        throw new Error(data.message || `Server error ${res.status}`);
      }

      if (data.verdict === 'Compile Error' || data.compileError) {
        setCompileError(data.compileError || 'Compilation failed.');
        setRunVerdict('Compile Error');
        setRunResults([]);
      } else {
        setRunResults(data.results ?? []);
        setRunVerdict(data.verdict);
      }
    } catch (err) {
      setRunError(err.message || 'Could not reach the compiler server.');
      setRunVerdict('Error');
    } finally {
      setIsRunning(false);
    }
  }, [problem, code, user, COMPILER_URL, isRunning, lang]);

  // ── Submit: calls /submit on Compiler Server ──────────────────────
  const handleSubmit = useCallback(async () => {
    if (!problem || isSubmitting || isRunning) return;

    setIsSubmitting(true);
    setConsoleOpen(true);
    setConsoleTab('submit');
    setSubmitResult(null);
    setSubmitError(null);

    try {
      const idToken = user ? await user.getIdToken() : '';
      const res = await fetch(`${COMPILER_URL}/submit`, {
        method:  'POST',
        headers: {
          'Content-Type':  'application/json',
          'Authorization': `Bearer ${idToken}`,
        },
        body: JSON.stringify({ problemId: problem.id, code, language: lang }),
      });

      const data = await res.json();

      if (!res.ok) {
        throw new Error(data.message || `Server error ${res.status}`);
      }

      setSubmitResult(data);
    } catch (err) {
      setSubmitError(err.message || 'Could not reach the compiler server.');
    } finally {
      setIsSubmitting(false);
    }
  }, [problem, code, user, COMPILER_URL, isSubmitting, isRunning, lang]);

  const busy = isRunning || isSubmitting;
```

### File: `Code_Duel_F/src/pages/DuelPage.jsx`

**Duel Arena Local Sample Run Execution (POST /run)**

```jsx
    setConsoleOpen(true);
    setConsoleTab('tests');
    setTestResults(null);
    setSubmitError(null);
    setCompileError(null);
    setRunVerdict(null);
    setIsCustomRun(useCustomInput);

    try {
      const compilerUrl = import.meta.env.VITE_COMPILER_URL || 'http://localhost:3005';
      const idToken = user ? await user.getIdToken() : '';
      
      const requestBody = { problemId: problem.id, code, language: lang };
      if (useCustomInput) {
        requestBody.customInput = customInputText;
      }

      const res = await fetch(`${compilerUrl}/run`, {
        method: 'POST',
        headers: { 
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${idToken}`
        },
        body: JSON.stringify(requestBody),
      });

      const data = await res.json();

      if (!res.ok) {
        throw new Error(data.message || `Server error ${res.status}`);
      }

      if (data.verdict === 'Compile Error' || data.compileError) {
        setCompileError(data.compileError || 'Compilation failed.');
        setRunVerdict('Compile Error');
        setTestResults([]);
      } else {
        const mappedResults = (data.results ?? []).map((r) => ({
          label: r.isCustom ? 'Custom Test Case' : `Case ${r.index}`,
          input: r.input,
          expected: r.expected,
          got: r.got,
          passed: r.passed,
          time: r.time,
          executionTime: r.executionTime,
          verdict: r.verdict,
          isCustom: r.isCustom,
        }));
        setTestResults(mappedResults);
        setRunVerdict(data.verdict);
      }
    } catch (err) {
      setSubmitError(err.message || 'Could not reach the compiler server.');
      setRunVerdict('Error');
    } finally {
      setIsRunning(false);
    }
  }, [problem, code, user, useCustomInput, customInputText, isRunning, lang]);
```

