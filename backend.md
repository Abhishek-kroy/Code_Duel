# Backend Service (`Code_Duel_B`)

This document provides the authoritative source code and architectural documentation for the main Node.js / Express backend service (`Code_Duel_B`), including its database models, REST routes, authentication middlewares, background room sweeper, Redis queue integration, inter-service contracts, and the corresponding React frontend API interactions.

## 1. Backend Overview and Entry Point

The `Code_Duel_B` service is an Express 5 REST API running on port **4000**. It serves as the primary system of record for CodeDuel, interacting directly with Google Cloud Firestore and Redis. Its responsibilities include:

- Authenticating users via Firebase Admin SDK ID token verification.
- Initializing and managing user profiles, statistics, ratings, and social friend graphs.
- Providing problem metadata and public sample test cases to clients.
- Managing multiplayer rooms (lobbies, joins, automated cleanup).
- Handling match completion orchestration and dispatching ELO calculations to `Realtime_Server`.
- Persisting authoritative code submissions via a BullMQ worker.

### File: `Code_Duel_B/package.json`

```json
{
  "name": "code_duel_b",
  "version": "1.0.0",
  "main": "index.js",
  "scripts": {
    "start": "node src/server.js",
    "dev": "node --watch src/server.js",
    "seed": "node script.js",
    "seed:force": "node script.js --force",
    "test": "echo \"Error: no test specified\" && exit 1"
  },
  "keywords": [],
  "author": "",
  "license": "ISC",
  "description": "",
  "dependencies": {
    "axios": "^1.17.0",
    "bullmq": "^5.78.0",
    "cors": "^2.8.6",
    "dotenv": "^17.4.2",
    "express": "^5.2.1",
    "firebase-admin": "^13.10.0",
    "ioredis": "^5.10.1",
    "socket.io": "^4.8.3",
    "zod": "^4.4.3"
  }
}
```

### File: `Code_Duel_B/.env.example`

```sh
# ──────────────────────────────────────────
# Firebase Admin SDK
# ──────────────────────────────────────────
# Path to your Firebase service account JSON key
# Download from: Firebase Console → Project Settings → Service Accounts
FIREBASE_SERVICE_ACCOUNT_PATH=./firebase-service-account.json

# ──────────────────────────────────────────
# Judge0 (self-hosted)
# ──────────────────────────────────────────
# Your Judge0 VM's base URL (no trailing slash)
JUDGE0_URL=http://YOUR_JUDGE0_VM_IP:2358

# Secret to authenticate backend → Judge0 (if you set X-Auth-Token in Judge0 config)
JUDGE0_AUTH_TOKEN=

# ──────────────────────────────────────────
# Server
# ──────────────────────────────────────────
PORT=4000

# CORS — frontend origin(s), comma-separated
CORS_ORIGINS=http://localhost:5173

# ──────────────────────────────────────────
# Matchmaking
# ──────────────────────────────────────────
# Base rating range for initial match (±)
QUEUE_BASE_RANGE=150

# How much to expand range every 30s of waiting (±)
QUEUE_RANGE_EXPANSION=50

# Max range cap
QUEUE_MAX_RANGE=500

# Duel duration in seconds (default 30 min)
DUEL_DURATION_SEC=1800

# ──────────────────────────────────────────
# Redis / BullMQ (Submissions persistence worker)
# ──────────────────────────────────────────
REDIS_URL=redis://127.0.0.1:6379
REDIS_HOST=127.0.0.1
REDIS_PORT=6379
```

### File: `Code_Duel_B/src/server.js`

```javascript
const app = require("./app");
const http = require("http");

const PORT = process.env.PORT || 4000;
const server = http.createServer(app);

const { startRoomSweeper } = require("./jobs/roomSweeper");
const { startSubmissionWorker } = require("./queue/submissionWorker");

let submissionWorker;

server.listen(PORT, () => {
  console.log(`🚀 Server running in ${process.env.NODE_ENV || "development"} mode`);
  console.log(`🚀 Listening on port ${PORT}`);
  console.log(`🏥 Health check URL: http://localhost:${PORT}/health`);

  // Start background room sweeper job
  startRoomSweeper();

  // Start BullMQ background worker for persisting code submissions to Firestore
  submissionWorker = startSubmissionWorker();
});

// Graceful shutdown
const shutdown = async (signal) => {
  console.log(`[Code_Duel_B] ${signal} received — shutting down gracefully`);
  if (submissionWorker) {
    await submissionWorker.close().catch(() => {});
  }
  server.close(() => {
    process.exit(0);
  });
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT",  () => shutdown("SIGINT"));
```

## 2. Server and Express Configuration

The Express application is configured in `Code_Duel_B/src/app.js`. It sets up strict CORS rules for local and cloud frontend origins, JSON body parsing, timestamped request logging, health checks with Firestore ping validation, and mounts all modular sub-routers.

### File: `Code_Duel_B/src/app.js`

```javascript
require("dotenv").config();
const express = require("express");
const cors = require("cors");
const pkg = require("../package.json");

// Initializing Firebase Admin SDK early
const { db } = require("./config/firebase");

const app = express();

// Configure CORS
const configuredOrigins = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(",")
  : [];
const corsOrigins = [
  "http://localhost:5173",
  "https://code-duel-f.vercel.app",
  "https://cod3duel.netlify.app",
  ...configuredOrigins
];

const corsOptions = {
  origin: corsOrigins,
  credentials: true,
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
};

// Handle OPTIONS preflight for all routes — cors() handles this automatically
app.use(cors(corsOptions));

// Body Parser
app.use(express.json());

// Basic Logger
app.use((req, res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
  next();
});

// Health check endpoint verifying Firebase connectivity
const buildHealthPayload = (status, extra = {}) => ({
  service: "Code_Duel_B",
  version: pkg.version,
  status,
  firebase: extra.firebase ?? "UNKNOWN",
  timestamp: new Date().toISOString(),
  ...extra,
});

app.get("/health", async (req, res) => {
  try {
    // Simple doc read to verify Firestore connectivity
    // (listCollections() requires elevated IAM and often fails with NOT_FOUND)
    await db.collection("problem_testcases").limit(1).get();
    res.status(200).json(buildHealthPayload("UP", { firebase: "CONNECTED" }));
  } catch (error) {
    console.error("Health check Firestore error:", error.message);
    res.status(500).json(
      buildHealthPayload("DOWN", {
        firebase: "ERROR",
        error: error.message,
      })
    );
  }
});

app.get("/api/health", async (req, res) => {
  res.redirect(307, "/health");
});

// ── API Routes ──
const problemsRouter     = require("./routes/problems");
const usersRouter        = require("./routes/users");
const submissionsRouter  = require("./routes/submissions");
const roomsRouter        = require("./routes/rooms");
const matchesRouter      = require("./routes/matches");
const internalRoomsRouter = require("./routes/internalRooms");

app.use("/api/problems",     problemsRouter);
app.use("/api/users",        usersRouter);
app.use("/api/submissions",  submissionsRouter);
app.use("/api/rooms",        roomsRouter);
app.use("/api/matches",      matchesRouter);
app.use("/internal/rooms",   internalRoomsRouter);

// Fallback Route
app.use((req, res) => {
  res.status(404).json({ error: "Route not found" });
});

module.exports = app;
```

## 3. Database Connection and Models

The backend connects to Google Cloud Firestore via the Firebase Admin SDK in `src/config/firebase.js`. To prevent multi-database routing failures (`NOT_FOUND`), it explicitly targets databaseId `'default'`. Document schemas include `users`, `problems`, `problem_testcases`, `rooms`, `matches`, and `submissions`.

### File: `Code_Duel_B/src/config/firebase.js`

```javascript
const admin = require("firebase-admin");
const path = require("path");
const fs = require("fs");

let serviceAccount;

// Prefer inline JSON env var (required on Railway/Render/cloud platforms)
if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
  try {
    serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    console.log("[Firebase Init]: Loaded credentials from FIREBASE_SERVICE_ACCOUNT_JSON env var");
  } catch (e) {
    console.error("[Firebase Init Error]: Failed to parse FIREBASE_SERVICE_ACCOUNT_JSON:", e.message);
    process.exit(1);
  }
} else {
  // Fall back to file path (used locally)
  const serviceAccountPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH || "./firebase-service-account.json";
  const resolvedPath = path.resolve(process.cwd(), serviceAccountPath);

  if (!fs.existsSync(resolvedPath)) {
    console.error(`[Firebase Init Error]: Service account JSON not found at ${resolvedPath}`);
    process.exit(1);
  }

  try {
    serviceAccount = JSON.parse(fs.readFileSync(resolvedPath, "utf8"));
    console.log(`[Firebase Init]: Loaded credentials from file: ${resolvedPath}`);
  } catch (e) {
    console.error("[Firebase Init Error]: Failed to read service account file:", e.message);
    process.exit(1);
  }
}

try {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    projectId: serviceAccount.project_id,
  });
  console.log(`🔥 Firebase Admin SDK initialized for project: ${serviceAccount.project_id}`);
} catch (error) {
  console.error("❌ Failed to initialize Firebase Admin SDK:", error);
  process.exit(1);
}

const db = admin.firestore();
// Explicitly target the default database to avoid NOT_FOUND on multi-db projects
db.settings({ databaseId: 'default' });
const auth = admin.auth();

console.log("📦 Firestore connected to database: default");

module.exports = {
  admin,
  db,
  auth
};
```

### File: `Code_Duel_B/questions.sample.json`

```json
[
  {
    "name": "Maximum Subarray Sum",
    "difficulty": "Easy",
    "rating": 1100,
    "description": "Given an array of N integers, find the maximum possible sum of a contiguous subarray.",
    "constraints": {
      "n": "1 <= N <= 100000",
      "arr[i]": "-1000000000 <= arr[i] <= 1000000000"
    },
    "inputFormat": [
      "First line contains N",
      "Second line contains N space-separated integers"
    ],
    "outputFormat": [
      "Print the maximum subarray sum"
    ],
    "sampleTestCases": [
      {
        "structuredInput": {
          "n": 5,
          "arr": [1, 2, 3, -2, 5]
        },
        "input": "5\n1 2 3 -2 5",
        "output": "9",
        "explanation": "The subarray [1, 2, 3, -2, 5] has sum 9, which is the maximum. Kadane's algorithm picks all elements since the total is optimal."
      },
      {
        "structuredInput": {
          "n": 4,
          "arr": [-2, -3, -1, -4]
        },
        "input": "4\n-2 -3 -1 -4",
        "output": "-1",
        "explanation": "All elements are negative. The maximum subarray sum is the least-negative element, which is -1 (single element subarray)."
      }
    ],
    "hiddenTestCases": [
      { "input": "1\n5", "output": "5" },
      { "input": "1\n-10", "output": "-10" }
    ]
  }
]
```

### File: `firestore.rules`

```javascript
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {

    // ── Users ──
    match /users/{userId} {
      allow read: if request.auth != null;
      allow write: if request.auth != null && request.auth.uid == userId;
    }

    // ── Problems ──
    match /problems/{problemId} {
      allow read: if request.auth != null;
      allow write: if false; // admin-only via backend SDK
    }

    // ── Problem Test Cases ──
    match /problem_testcases/{problemId} {
      allow read: if false; // backend only
      allow write: if false;
    }

    // ── Rooms (lobbies + active matches) ──
    match /rooms/{roomId} {
      allow read: if request.auth != null;
      // Create: any authenticated user
      allow create: if request.auth != null;
      // Update: only current participants or joining players
      // PRODUCTION TODO (Durable match-integrity fix):
      // Restrict client updates so clients cannot mutate score, testCasesPassed, solved, progress.
      // Once the backend/BullMQ pipeline writes authoritative test verdicts into room docs,
      // activate the field restriction:
      // !request.resource.data.diff(resource.data).affectedKeys().hasAny([
      //   'participants.' + request.auth.uid + '.score',
      //   'participants.' + request.auth.uid + '.testCasesPassed',
      //   'participants.' + request.auth.uid + '.solved',
      //   'participants.' + request.auth.uid + '.progress'
      // ]);
      allow update: if request.auth != null &&
        (resource.data.participants[request.auth.uid] != null ||
         request.resource.data.participants[request.auth.uid] != null);
      // Delete: only the creator (for lobby cleanup)
      allow delete: if request.auth != null &&
        request.auth.uid == resource.data.creatorId;
    }

    // ── Matches (permanent completed match records) ──
    match /matches/{matchId} {
      // Read: only participants of the match
      allow read: if request.auth != null &&
        request.auth.uid in resource.data.participantIds;
      // Create: any authenticated user (client writes on match completion)
      allow create: if request.auth != null &&
        request.auth.uid in request.resource.data.participantIds;
      // No updates or deletes from client
      allow update, delete: if false;
    }

    // ── Submissions ──
    match /submissions/{submissionId} {
      allow read: if request.auth != null &&
        request.auth.uid == resource.data.userId;
      allow write: if false; // backend only
    }
  }
}
```

## 4. Middleware

The backend utilizes three key middlewares:
1. **Client Authentication (`src/middlewares/auth.js`)**: Decodes Firebase JWT Bearer tokens and attaches user details to `req.user`.
2. **Cryptographic Inter-Service Security (`src/middlewares/internalAuth.js`)**: Enforces HMAC-SHA256 request signing with timestamp validity windows and distributed nonce replay protection via Redis.
3. **Distributed Rate Limiting (`src/middlewares/rateLimiter.js`)**: Implements Redis-backed token bucket sliding-window rate limiting with atomic Lua scripts and in-memory fallbacks.

### File: `Code_Duel_B/src/middlewares/auth.js`

```javascript
const { auth } = require("../config/firebase");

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
    console.error("[Auth Middleware Error]:", error.message);
    return res.status(401).json({ error: "Unauthorized", message: "Invalid token" });
  }
}

module.exports = { authenticateToken };
```

### File: `Code_Duel_B/src/middlewares/internalAuth.js`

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
      redisClient = require('../redis/client');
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

### File: `Code_Duel_B/src/middlewares/rateLimiter.js`

```javascript
const redisClient = require('../redis/client');

/**
 * In-memory fallback bucket store if Redis is unavailable
 */
const memoryBuckets = new Map();

/**
 * Create a Redis-backed rate limiter middleware for Express.
 *
 * @param {object} options
 * @param {number} options.windowMs - Time window in milliseconds
 * @param {number} options.max - Max allowed requests within windowMs
 * @param {string} [options.prefix] - Redis key prefix
 * @param {function} [options.keyGenerator] - Function extracting rate limit key from req
 * @param {string} [options.message] - Error message on rate limit exceeded
 * @param {object} [options.client] - Override Redis client (defaults to Code_Duel_B redis client)
 */
function createRateLimiter(options = {}) {
  const windowMs = options.windowMs || 60 * 1000;
  const max = options.max || 60;
  const prefix = options.prefix || 'rl:';
  const message = options.message || 'Too many requests. Please try again later.';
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
        // Atomic INCR with PEXPIRE on first touch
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
        console.warn(`[rateLimiter] Redis error for key=${key}, falling back to memory:`, err.message);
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
    // Periodically clean memory to avoid leaks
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

## 5. Routes and Controllers

All core REST endpoints are registered under modular Express routers:

### File: `Code_Duel_B/src/routes/problems.js`

```javascript
const express = require("express");
const router = express.Router();
const { db } = require("../config/firebase");

/**
 * Shared helper — reads both Firestore collections and merges them.
 *
 * - problems/{problemId}          → metadata (title, difficulty, etc.)
 * - problem_testcases/{problemId} → sampleTestCases (hiddenTestCases excluded)
 *
 * If the problems doc is missing, we still return testcases + empty metadata
 * so the UI doesn't completely break while the problems collection is being
 * populated.
 *
 * Returns null only when NEITHER collection has a doc for this problemId.
 */
async function buildProblemResponse(problemId) {
  const [problemSnap, testcasesSnap] = await Promise.all([
    db.collection("problems").doc(problemId).get(),
    db.collection("problem_testcases").doc(problemId).get(),
  ]);

  // Neither doc exists — nothing to return
  if (!problemSnap.exists && !testcasesSnap.exists) {
    console.warn(`[buildProblemResponse] No data found for problemId: ${problemId}`);
    return null;
  }

  const problemData = problemSnap.exists ? problemSnap.data() : {};

  // Normalize sampleTestCases
  const rawCases = testcasesSnap.exists
    ? testcasesSnap.data().sampleTestCases ?? []
    : [];
  const sampleTestCases = rawCases.map((tc) => ({
    input: tc.input ?? "",
    output: tc.output ?? "",
    structuredInput: tc.structuredInput ?? tc.structured_input ?? null,
    explanation: tc.explanation ?? tc.explaination ?? "",
  }));

  // Normalize difficulty to Title Case ("easy" → "Easy")
  const rawDifficulty = problemData.difficulty ?? "Easy";
  const difficulty =
    rawDifficulty.charAt(0).toUpperCase() + rawDifficulty.slice(1).toLowerCase();

  if (!problemSnap.exists) {
    console.warn(`[buildProblemResponse] problems/${problemId} not found — returning testcases only`);
  }

  return {
    id: problemId,
    title: problemData.title ?? problemId,
    difficulty,                                    // already Title-Cased above
    rating: problemData.rating ?? 0,
    topic: problemData.topic ?? "",
    description: problemData.description ?? "",
    constraints: problemData.constraints ?? {},
    inputFormat: problemData.inputFormat ?? [],
    outputFormat: problemData.outputFormat ?? [],
    sampleTestCases,
  };
}

/**
 * GET /api/problems/all
 *
 * Returns a lightweight list of all problems (id, title, difficulty, topic, rating)
 * from the problems collection for the Practice page problem picker.
 */
router.get("/all", async (req, res) => {
  try {
    const snap = await db.collection("problems").get();
    if (snap.empty) {
      return res.status(200).json([]);
    }
    const problems = snap.docs.map((doc) => {
      const data = doc.data();
      const rawDifficulty = data.difficulty ?? "Easy";
      const difficulty =
        rawDifficulty.charAt(0).toUpperCase() + rawDifficulty.slice(1).toLowerCase();
      return {
        id: doc.id,
        title: data.title ?? doc.id,
        difficulty,
        topic: data.topic ?? "",
        rating: data.rating ?? 0,
      };
    });
    // Sort: Easy → Medium → Hard, then by title
    const diffOrder = { Easy: 0, Medium: 1, Hard: 2 };
    problems.sort((a, b) => {
      const dA = diffOrder[a.difficulty] ?? 99;
      const dB = diffOrder[b.difficulty] ?? 99;
      if (dA !== dB) return dA - dB;
      return a.title.localeCompare(b.title);
    });
    return res.status(200).json(problems);
  } catch (error) {
    console.error("[GET /api/problems/all] Error:", error.message);
    return res.status(500).json({ error: "Internal server error", message: error.message });
  }
});

/**
 * GET /api/problems/random
 *
 * Lists problem IDs from problem_testcases (the guaranteed-to-exist collection),
 * picks one at random, then fetches and merges full data.
 * hiddenTestCases are NEVER returned.
 */
router.get("/random", async (req, res) => {
  try {
    console.log("[/random] listing documents from problem_testcases...");
    const docRefs = await db.collection("problem_testcases").listDocuments();
    console.log("[/random] found", docRefs.length, "problem(s):", docRefs.map(r => r.id));

    if (docRefs.length === 0) {
      return res.status(404).json({ error: "No problems found in the database" });
    }

    const randomRef = docRefs[Math.floor(Math.random() * docRefs.length)];
    const randomId = randomRef.id;
    console.log("[/random] selected:", randomId);

    const problem = await buildProblemResponse(randomId);
    console.log("[/random] built response:", problem ? `✓ ${problem.id}` : "null");

    if (!problem) {
      return res.status(404).json({ error: "Problem data not found", problemId: randomId });
    }

    return res.status(200).json(problem);
  } catch (error) {
    console.error("[GET /api/problems/random] Error:", error.message);
    return res.status(500).json({ error: "Internal server error", message: error.message });
  }
});

/**
 * GET /api/problems/:problemId
 *
 * Reads from:
 *   - problems/{problemId}          → metadata, description, constraints, etc.
 *   - problem_testcases/{problemId} → sampleTestCases (public), hiddenTestCases (NOT returned)
 */
router.get("/:problemId", async (req, res) => {
  const { problemId } = req.params;

  try {
    const problem = await buildProblemResponse(problemId);

    if (!problem) {
      return res.status(404).json({ error: "Problem not found", problemId });
    }

    return res.status(200).json(problem);
  } catch (error) {
    console.error(`[GET /api/problems/${problemId}] Error:`, error.message);
    return res.status(500).json({ error: "Internal server error", message: error.message });
  }
});

module.exports = router;
```

### File: `Code_Duel_B/src/routes/users.js`

```javascript
const express = require("express");
const router  = express.Router();
const { db }  = require("../config/firebase");
const { FieldValue } = require("firebase-admin/firestore");
const { authenticateToken } = require("../middlewares/auth");
const { createRateLimiter } = require("../middlewares/rateLimiter");

// Auth-sensitive rate limiters
const initRateLimiter = createRateLimiter({
  windowMs: Number(process.env.RATE_LIMIT_INIT_WINDOW_MS) || 60 * 1000,
  max: Number(process.env.RATE_LIMIT_INIT_MAX) || 20,
  prefix: "rl:init:",
  message: "Too many initialization requests. Please try again later.",
});

const friendRequestRateLimiter = createRateLimiter({
  windowMs: Number(process.env.RATE_LIMIT_FRIENDS_WINDOW_MS) || 60 * 1000,
  max: Number(process.env.RATE_LIMIT_FRIENDS_MAX) || 30,
  prefix: "rl:friends:",
  message: "Too many friend requests. Please try again later.",
});

/**
 * POST /api/users/init
 *
 * Called by the frontend immediately after Firebase Auth sign-in.
 * Creates the user document only if it doesn't already exist,
 * so repeat logins never overwrite the rating or stats.
 *
 * Expects Bearer ID token in Authorization header.
 * Body: { displayName, photoURL }
 */
router.post("/init", initRateLimiter, authenticateToken, async (req, res) => {
    const { uid, email } = req.user;
    const { displayName, photoURL, username: rawUsername } = req.body;

    if (!uid || !email) {
        return res.status(400).json({ error: "uid and email are required in token" });
    }

    // Generate a username from displayName/email if not supplied
    function generateUsername(base) {
        return (base || email.split("@")[0])
            .toLowerCase()
            .replace(/[^a-z0-9_]/g, '_')
            .replace(/__+/g, '_')
            .slice(0, 20);
    }

    try {
        const ref  = db.collection("users").doc(uid);
        const snap = await ref.get();

        if (snap.exists) {
            const existing = snap.data();
            // Backfill username for old accounts that don't have one
            if (!existing.username) {
                const autoUsername = generateUsername(existing.displayName || existing.email);
                // Best-effort backfill (no uniqueness check for migration)
                await ref.update({ username: autoUsername }).catch(() => {});
            }
            return res.status(200).json({ created: false, user: existing });
        }

        // Determine final username, ensure uniqueness
        let username = rawUsername
            ? rawUsername.toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 20)
            : generateUsername(displayName || email.split("@")[0]);

        // Check uniqueness
        const usernameSnap = await db.collection("users").where("username", "==", username).limit(1).get();
        if (!usernameSnap.empty) {
            if (rawUsername) {
                // User explicitly chose this username — reject so they can pick another
                return res.status(409).json({ error: "Username already taken. Please choose a different one." });
            }
            // Auto-generated username — append a suffix to avoid blocking sign-in
            username = `${username.slice(0, 16)}_${Math.random().toString(36).slice(2, 6)}`;
        }

        const newUser = {
            uid,
            displayName: displayName || email.split("@")[0],
            username,
            email,
            photoURL:    photoURL || null,
            createdAt:   FieldValue.serverTimestamp(),
            rating:      1000,

            // ── Public match stats ──
            matchesPlayedPublic: 0,
            matchesWonPublic:    0,
            matchesLostPublic:   0,
            matchesTiedPublic:   0,

            // ── Private match stats ──
            matchesPlayedPrivate: 0,
            matchesWonPrivate:    0,
            matchesLostPrivate:   0,
            matchesTiedPrivate:   0,
        };

        await ref.set(newUser);
        console.log(`[users/init] Created user document for ${uid} (username: ${username})`);

        return res.status(201).json({ created: true, user: newUser });
    } catch (err) {
        console.error("[POST /api/users/init] Error:", err.message);
        return res.status(500).json({ error: "Internal server error", message: err.message });
    }
});

/**
 * GET /api/users/check-username/:username
 * Public endpoint — returns { available: true/false }.
 * Used by the signup form to validate before creating the Firebase account.
 */
router.get("/check-username/:username", async (req, res) => {
    const { username } = req.params;
    const clean = username.toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (!clean || clean.length < 3 || clean.length > 20) {
        return res.status(400).json({ available: false, error: "Invalid username format" });
    }
    try {
        const snap = await db.collection("users").where("username", "==", clean).limit(1).get();
        return res.status(200).json({ available: snap.empty });
    } catch (err) {
        console.error(`[GET /api/users/check-username/${username}] Error:`, err.message);
        return res.status(500).json({ error: "Internal server error" });
    }
});


/**
 * GET /api/users/by-username/:username
 * Resolves a username string to the full user profile.
 */
router.get("/by-username/:username", async (req, res) => {
    const { username } = req.params;
    try {
        const snap = await db.collection("users")
            .where("username", "==", username.toLowerCase())
            .limit(1)
            .get();
        if (snap.empty) return res.status(404).json({ error: "User not found" });
        return res.status(200).json(snap.docs[0].data());
    } catch (err) {
        console.error(`[GET /api/users/by-username/${username}] Error:`, err.message);
        return res.status(500).json({ error: "Internal server error", message: err.message });
    }
});

/**
 * PATCH /api/users/profile
 *
 * Lets the authenticated user update their own displayName and/or username.
 * Body: { displayName?, username? }
 */
router.patch("/profile", authenticateToken, async (req, res) => {
    const { uid } = req.user;
    const { displayName, username: rawUsername } = req.body;

    if (displayName === undefined && rawUsername === undefined) {
        return res.status(400).json({ error: "Provide displayName and/or username to update" });
    }

    const updates = {};

    if (displayName !== undefined) {
        const name = displayName.trim();
        if (!name || name.length > 50) {
            return res.status(400).json({ error: "Display name must be 1–50 characters" });
        }
        updates.displayName = name;
    }

    if (rawUsername !== undefined) {
        const username = rawUsername.toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 20);
        if (!username || username.length < 3) {
            return res.status(400).json({ error: "Username must be 3–20 chars (a-z, 0-9, _)" });
        }
        const mySnap = await db.collection("users").doc(uid).get();
        const currentUsername = mySnap.exists ? mySnap.data().username : null;

        if (username !== currentUsername) {
            const taken = await db.collection("users").where("username", "==", username).limit(1).get();
            if (!taken.empty) {
                return res.status(409).json({ error: "Username already taken. Please choose a different one." });
            }
        }
        updates.username = username;
    }

    try {
        await db.collection("users").doc(uid).update(updates);
        console.log(`[PATCH /api/users/profile] uid=${uid} updated:`, Object.keys(updates).join(', '));
        return res.status(200).json({ success: true, updated: updates });
    } catch (err) {
        console.error("[PATCH /api/users/profile] Error:", err.message);
        return res.status(500).json({ error: "Internal server error", message: err.message });
    }
});

/**
 * GET /api/users/leaderboard
 * Returns top 20 users sorted by ELO rating descending.
 */
router.get("/leaderboard", async (req, res) => {
    try {
        const snap = await db.collection("users")
            .orderBy("rating", "desc")
            .limit(20)
            .get();
        
        const leaderboard = snap.docs.map((doc, idx) => {
            const data = doc.data();
            return {
                rank: idx + 1,
                uid: doc.id,
                displayName: data.displayName || data.email?.split("@")[0] || "Anonymous",
                username: data.username || null,
                rating: data.rating ?? 1000,
                photoURL: data.photoURL || null,
                matchesWonPublic: data.matchesWonPublic ?? 0,
                matchesPlayedPublic: data.matchesPlayedPublic ?? 0,
            };
        });
        return res.status(200).json(leaderboard);
    } catch (err) {
        console.error("[GET /api/users/leaderboard] Error:", err.message);
        return res.status(500).json({ error: "Internal server error", message: err.message });
    }
});

/**
 * GET /api/users/friends
 * Returns authenticated user's mutual friends list.
 */
router.get("/friends", authenticateToken, async (req, res) => {
    const { uid } = req.user;
    try {
        const userSnap = await db.collection("users").doc(uid).get();
        if (!userSnap.exists) {
            return res.status(404).json({ error: "User not found" });
        }
        const userData = userSnap.data();
        const friendUids = userData.friends || [];
        
        if (friendUids.length === 0) {
            return res.status(200).json([]);
        }

        // Fetch all friend profiles in parallel
        const docRefs = friendUids.map(fId => db.collection("users").doc(fId));
        const snaps = await db.getAll(...docRefs);
        
        const friendsList = snaps
            .filter(snap => snap.exists)
            .map(snap => {
                const data = snap.data();
                return {
                    uid: snap.id,
                    displayName: data.displayName || data.email?.split("@")[0] || "Anonymous",
                    rating: data.rating ?? 1000,
                    photoURL: data.photoURL || null,
                };
            });
        return res.status(200).json(friendsList);
    } catch (err) {
        console.error("[GET /api/users/friends] Error:", err.message);
        return res.status(500).json({ error: "Internal server error", message: err.message });
    }
});

/**
 * POST /api/users/friends/request
 * Sends a friend request (stored in the target's pendingRequests array).
 * Body: { email }
 */
router.post("/friends/request", friendRequestRateLimiter, authenticateToken, async (req, res) => {
    const { uid } = req.user;
    const { email } = req.body;

    if (!email) return res.status(400).json({ error: "Email is required" });
    if (email.toLowerCase() === req.user.email.toLowerCase())
        return res.status(400).json({ error: "You cannot send a request to yourself" });

    try {
        const querySnap = await db.collection("users")
            .where("email", "==", email.trim().toLowerCase())
            .limit(1).get();

        if (querySnap.empty)
            return res.status(404).json({ error: "No user found with that email" });

        const targetDoc = querySnap.docs[0];
        const targetId  = targetDoc.id;
        const targetData = targetDoc.data();

        const mySnap = await db.collection("users").doc(uid).get();
        const myData = mySnap.data();

        if ((myData.friends || []).includes(targetId))
            return res.status(400).json({ error: "Already friends" });

        if ((targetData.pendingRequests || []).some(r => r.fromUid === uid))
            return res.status(400).json({ error: "Friend request already sent" });

        await targetDoc.ref.update({
            pendingRequests: FieldValue.arrayUnion({
                fromUid:       uid,
                fromName:      myData.displayName || req.user.email.split("@")[0],
                fromEmail:     req.user.email,
                fromPhotoURL:  myData.photoURL || null,
                fromRating:    myData.rating ?? 1000,
                sentAt:        Date.now(),
            })
        });

        return res.status(200).json({ success: true, message: "Friend request sent" });
    } catch (err) {
        console.error("[POST /api/users/friends/request] Error:", err.message);
        return res.status(500).json({ error: "Internal server error", message: err.message });
    }
});

/**
 * GET /api/users/friends/pending
 * Returns the list of inbound pending friend requests for the auth'd user.
 */
router.get("/friends/pending", authenticateToken, async (req, res) => {
    const { uid } = req.user;
    try {
        const snap = await db.collection("users").doc(uid).get();
        if (!snap.exists) return res.status(404).json({ error: "User not found" });
        const pending = snap.data().pendingRequests || [];
        return res.status(200).json(pending);
    } catch (err) {
        console.error("[GET /api/users/friends/pending] Error:", err.message);
        return res.status(500).json({ error: "Internal server error", message: err.message });
    }
});

/**
 * POST /api/users/friends/accept
 * Accepts a pending friend request.
 * Body: { fromUid }
 */
router.post("/friends/accept", friendRequestRateLimiter, authenticateToken, async (req, res) => {
    const { uid } = req.user;
    const { fromUid } = req.body;
    if (!fromUid) return res.status(400).json({ error: "fromUid is required" });

    try {
        const myRef     = db.collection("users").doc(uid);
        const fromRef   = db.collection("users").doc(fromUid);
        const mySnap    = await myRef.get();
        if (!mySnap.exists) return res.status(404).json({ error: "User not found" });

        const pending = mySnap.data().pendingRequests || [];
        const request = pending.find(r => r.fromUid === fromUid);
        if (!request) return res.status(404).json({ error: "Request not found" });

        const batch = db.batch();
        // Remove from pending, add to mutual friends
        batch.update(myRef,  {
            pendingRequests: FieldValue.arrayRemove(request),
            friends:         FieldValue.arrayUnion(fromUid),
        });
        batch.update(fromRef, {
            friends: FieldValue.arrayUnion(uid),
        });
        await batch.commit();

        return res.status(200).json({ success: true });
    } catch (err) {
        console.error("[POST /api/users/friends/accept] Error:", err.message);
        return res.status(500).json({ error: "Internal server error", message: err.message });
    }
});

/**
 * POST /api/users/friends/decline
 * Declines / removes a pending friend request.
 * Body: { fromUid }
 */
router.post("/friends/decline", friendRequestRateLimiter, authenticateToken, async (req, res) => {
    const { uid } = req.user;
    const { fromUid } = req.body;
    if (!fromUid) return res.status(400).json({ error: "fromUid is required" });

    try {
        const myRef  = db.collection("users").doc(uid);
        const mySnap = await myRef.get();
        if (!mySnap.exists) return res.status(404).json({ error: "User not found" });

        const pending = mySnap.data().pendingRequests || [];
        const request = pending.find(r => r.fromUid === fromUid);
        if (!request) return res.status(404).json({ error: "Request not found" });

        await myRef.update({ pendingRequests: FieldValue.arrayRemove(request) });
        return res.status(200).json({ success: true });
    } catch (err) {
        console.error("[POST /api/users/friends/decline] Error:", err.message);
        return res.status(500).json({ error: "Internal server error", message: err.message });
    }
});

/**
 * POST /api/users/friends/add
 * Legacy direct-add (kept for backward compat — now just calls request flow).
 * Adds a mutual friend by searching for their email.
 */
router.post("/friends/add", friendRequestRateLimiter, authenticateToken, async (req, res) => {
    const { uid } = req.user;
    const { email } = req.body;

    if (!email) return res.status(400).json({ error: "Email is required" });
    if (email.toLowerCase() === req.user.email.toLowerCase())
        return res.status(400).json({ error: "You cannot add yourself as a friend" });

    try {
        const querySnap = await db.collection("users")
            .where("email", "==", email.trim().toLowerCase())
            .limit(1).get();

        if (querySnap.empty)
            return res.status(404).json({ error: "User with this email not found" });

        const friendDoc = querySnap.docs[0];
        const friendId  = friendDoc.id;
        const userRef   = db.collection("users").doc(uid);
        const userSnap  = await userRef.get();
        const friends   = userSnap.data().friends || [];

        if (friends.includes(friendId))
            return res.status(400).json({ error: "User is already in your friend list" });

        const batch = db.batch();
        batch.update(userRef,        { friends: FieldValue.arrayUnion(friendId) });
        batch.update(friendDoc.ref,  { friends: FieldValue.arrayUnion(uid) });
        await batch.commit();

        return res.status(200).json({
            success: true,
            friend: {
                uid:         friendId,
                displayName: friendDoc.data().displayName || email.split("@")[0],
                rating:      friendDoc.data().rating ?? 1000,
                photoURL:    friendDoc.data().photoURL || null,
            }
        });
    } catch (err) {
        console.error("[POST /api/users/friends/add] Error:", err.message);
        return res.status(500).json({ error: "Internal server error", message: err.message });
    }
});

/**
 * POST /api/users/friends/remove
 * Removes a mutual friend.
 */
router.post("/friends/remove", friendRequestRateLimiter, authenticateToken, async (req, res) => {
    const { uid } = req.user;
    const { friendId } = req.body;

    if (!friendId) {
        return res.status(400).json({ error: "Friend ID is required" });
    }

    try {
        const userRef = db.collection("users").doc(uid);
        const friendRef = db.collection("users").doc(friendId);

        const batch = db.batch();
        batch.update(userRef, {
            friends: FieldValue.arrayRemove(friendId)
        });
        batch.update(friendRef, {
            friends: FieldValue.arrayRemove(uid)
        });
        await batch.commit();

        return res.status(200).json({ success: true });
    } catch (err) {
        console.error("[POST /api/users/friends/remove] Error:", err.message);
        return res.status(500).json({ error: "Internal server error", message: err.message });
    }
});


/**
 * GET /api/users/:uid
 * Returns the user's profile document.
 * Also accepts a username string as the :uid param (fallback query).
 */
router.get("/:uid", async (req, res) => {
    const { uid } = req.params;
    try {
        // Try direct UID lookup first
        const snap = await db.collection("users").doc(uid).get();
        if (snap.exists) {
            return res.status(200).json(snap.data());
        }
        // Fallback: treat param as username
        const usnap = await db.collection("users")
            .where("username", "==", uid.toLowerCase())
            .limit(1)
            .get();
        if (!usnap.empty) {
            return res.status(200).json(usnap.docs[0].data());
        }
        return res.status(404).json({ error: "User not found" });
    } catch (err) {
        console.error(`[GET /api/users/${uid}] Error:`, err.message);
        return res.status(500).json({ error: "Internal server error", message: err.message });
    }
});

const { internalAuth } = require("../middlewares/internalAuth");

/**
 * POST /api/users/update-ratings-internal
 *
 * Internal-only endpoint called by the ELO worker after a match completes.
 * Atomically updates both players' ratings and match stats in Firestore.
 *
 * Protected by x-internal-secret header (no Firebase Auth).
 *
 * Body: {
 *   roomId, winnerId, loserId,
 *   newWinnerRating, newLoserRating,
 *   winnerDelta, loserDelta,
 *   matchType: 'public' | 'private',
 *   isDraw: boolean,
 * }
 * Returns { success: true }
 */
router.post("/update-ratings-internal", internalAuth, async (req, res) => {
  const {
    winnerId,
    loserId,
    newWinnerRating,
    newLoserRating,
    winnerDelta,
    loserDelta,
    roomId,
    matchType = "public",
    isDraw    = false,
  } = req.body;

  // For a draw, winnerId and loserId represent both participants
  if (!winnerId || !loserId || newWinnerRating == null || newLoserRating == null) {
    return res.status(400).json({
      error: "winnerId, loserId, newWinnerRating, newLoserRating are required",
    });
  }

  const isPublic  = matchType === "public";
  const winnerRef = db.collection("users").doc(winnerId);
  const loserRef  = db.collection("users").doc(loserId);

  try {
    const batch = db.batch();

    if (isDraw) {
      // Tie: both players' ratings unchanged, increment tied counter for both
      const tiedField   = isPublic ? "matchesTiedPublic"   : "matchesTiedPrivate";
      const playedField = isPublic ? "matchesPlayedPublic"  : "matchesPlayedPrivate";

      batch.update(winnerRef, {
        [playedField]:   FieldValue.increment(1),
        [tiedField]:     FieldValue.increment(1),
        lastMatchAt:     FieldValue.serverTimestamp(),
      });
      batch.update(loserRef, {
        [playedField]:   FieldValue.increment(1),
        [tiedField]:     FieldValue.increment(1),
        lastMatchAt:     FieldValue.serverTimestamp(),
      });
    } else {
      // Win/Loss: update per-mode counters; only update ELO rating for PUBLIC matches
      const winnerPlayedField = isPublic ? "matchesPlayedPublic"  : "matchesPlayedPrivate";
      const winnerWonField    = isPublic ? "matchesWonPublic"     : "matchesWonPrivate";
      const loserPlayedField  = isPublic ? "matchesPlayedPublic"  : "matchesPlayedPrivate";
      const loserLostField    = isPublic ? "matchesLostPublic"    : "matchesLostPrivate";

      // Build winner update — rating only changes for public matches
      const winnerUpdate = {
        [winnerPlayedField]: FieldValue.increment(1),
        [winnerWonField]:    FieldValue.increment(1),
        lastMatchAt:         FieldValue.serverTimestamp(),
      };
      if (isPublic) winnerUpdate.rating = newWinnerRating;

      // Build loser update — rating only changes for public matches
      const loserUpdate = {
        [loserPlayedField]:  FieldValue.increment(1),
        [loserLostField]:    FieldValue.increment(1),
        lastMatchAt:         FieldValue.serverTimestamp(),
      };
      if (isPublic) loserUpdate.rating = newLoserRating;

      batch.update(winnerRef, winnerUpdate);
      batch.update(loserRef,  loserUpdate);
    }

    await batch.commit();

    console.log(
      `[POST /api/users/update-ratings-internal] roomId=${roomId} matchType=${matchType} isDraw=${isDraw} — ` +
      (isDraw
        ? `tie between ${winnerId} and ${loserId}`
        : `${winnerId}: +${winnerDelta} → ${newWinnerRating} | ${loserId}: ${loserDelta} → ${newLoserRating}`)
    );

    return res.status(200).json({ success: true });
  } catch (err) {
    console.error("[POST /api/users/update-ratings-internal] Error:", err.message);
    return res.status(500).json({ error: "Internal server error", message: err.message });
  }
});

module.exports = router;
```

### File: `Code_Duel_B/src/routes/rooms.js`

```javascript
const express = require("express");
const router = express.Router();
const { db } = require("../config/firebase");
const { FieldValue } = require("firebase-admin/firestore");
const { authenticateToken } = require("../middlewares/auth");

let redisClient = null;
try {
  redisClient = require("../redis/client");
} catch (_) {}

// Helper to generate a 6-character random mixed-case alphanumeric room code
function generateRoomCode() {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

/**
 * POST /api/rooms/create
 * Creates a new private duel room with a random problem, unique roomCode, ready states, and "waiting" status.
 * Requires Authentication.
 */
router.post("/create", authenticateToken, async (req, res) => {
  const hostId = req.user.uid;
  if (!hostId) {
    return res.status(400).json({ error: "Host ID not found in token" });
  }

  const idempotencyKey = req.body?.idempotencyKey || req.headers["x-idempotency-key"];

  try {
    // Idempotency check for player-initiated private room creation
    if (idempotencyKey) {
      const redisKey = `client_room_attempt:${hostId}:${idempotencyKey}`;
      if (redisClient) {
        const cached = await redisClient.get(redisKey).catch(() => null);
        if (cached) {
          console.log(`[POST /api/rooms/create] Idempotent hit (Redis): key=${redisKey}`);
          return res.status(200).json(JSON.parse(cached));
        }
      }
      const attemptDocId = `${hostId}_${idempotencyKey}`;
      const snap = await db.collection("clientRoomAttempts").doc(attemptDocId).get().catch(() => null);
      if (snap && snap.exists) {
        const data = snap.data();
        if (redisClient) {
          await redisClient.set(redisKey, JSON.stringify({ roomId: data.roomId, roomCode: data.roomCode }), "EX", 300).catch(() => {});
        }
        console.log(`[POST /api/rooms/create] Idempotent hit (Firestore): attempt=${attemptDocId}`);
        return res.status(200).json({ roomId: data.roomId, roomCode: data.roomCode });
      }
    }
    // 1. Pick a random problem from the 'problems' collection
    const docRefs = await db.collection("problems").listDocuments();
    let problemId = "";

    if (docRefs.length > 0) {
      const randomRef = docRefs[Math.floor(Math.random() * docRefs.length)];
      problemId = randomRef.id;
    } else {
      // Fallback: list from problem_testcases in case 'problems' is empty
      const testcaseRefs = await db.collection("problem_testcases").listDocuments();
      if (testcaseRefs.length === 0) {
        return res.status(404).json({ error: "No problems found in the database" });
      }
      const randomRef = testcaseRefs[Math.floor(Math.random() * testcaseRefs.length)];
      problemId = randomRef.id;
    }

    console.log(`[POST /api/rooms/create] Selected random problem ID: ${problemId}`);

    // 2. Generate a unique roomCode
    let roomCode = "";
    let isUnique = false;
    let attempts = 0;

    while (!isUnique && attempts < 10) {
      roomCode = generateRoomCode();
      const querySnap = await db.collection("rooms")
        .where("roomCode", "==", roomCode)
        .limit(1)
        .get();

      if (querySnap.empty) {
        isUnique = true;
      }
      attempts++;
    }

    if (!isUnique) {
      console.error("[POST /api/rooms/create] Collision threshold exceeded generating unique roomCode");
      return res.status(500).json({ error: "Failed to generate a unique room code" });
    }

    // 3. Construct the room document with readiness properties
    const roomDoc = {
      roomCode,
      creatorId: hostId,
      problemId,
      status: "waiting",
      matchId: null,        // populated when match completes
      startedAt: null,
      completedAt: null,
      createdAt: FieldValue.serverTimestamp(),
      participants: {
        [hostId]: {
          userId: hostId,
          ready: false,
          score: 0,
          testCasesPassed: 0,
          progress: 0,
          solved: false,
          bestCode: ""
        }
      }
    };

    const docRef = await db.collection("rooms").add(roomDoc);
    console.log(`[POST /api/rooms/create] Created room document ${docRef.id} with code ${roomCode}`);

    if (idempotencyKey) {
      const payload = { roomId: docRef.id, roomCode };
      if (redisClient) {
        await redisClient.set(`client_room_attempt:${hostId}:${idempotencyKey}`, JSON.stringify(payload), "EX", 300).catch(() => {});
      }
      await db.collection("clientRoomAttempts").doc(`${hostId}_${idempotencyKey}`).set({
        roomId: docRef.id,
        roomCode,
        hostId,
        createdAt: FieldValue.serverTimestamp(),
      }).catch(() => {});
    }

    return res.status(201).json({
      roomId: docRef.id,
      roomCode
    });
  } catch (error) {
    console.error("[POST /api/rooms/create] Error:", error.message);
    return res.status(500).json({ error: "Internal server error", message: error.message });
  }
});

/**
 * POST /api/rooms/join
 * Joins an existing waiting duel room using the 6-character roomCode.
 * Requires Authentication.
 */
router.post("/join", authenticateToken, async (req, res) => {
  const { roomCode } = req.body;
  const guestId = req.user.uid;

  if (!roomCode) {
    return res.status(400).json({ error: "Room code is required" });
  }

  try {
    // 1. Query Firestore for room with roomCode and status "waiting"
    const querySnap = await db.collection("rooms")
      .where("roomCode", "==", roomCode)
      .where("status", "==", "waiting")
      .limit(1)
      .get();

    if (querySnap.empty) {
      // Check if room exists but status is already active/completed
      const codeOnlySnap = await db.collection("rooms")
        .where("roomCode", "==", roomCode)
        .limit(1)
        .get();

      if (codeOnlySnap.empty) {
        return res.status(404).json({ error: "Room not found" });
      } else {
        const existingRoom = codeOnlySnap.docs[0].data();
        if (existingRoom.creatorId === guestId) {
          return res.status(200).json({
            roomId: codeOnlySnap.docs[0].id,
            roomCode
          });
        }
        return res.status(400).json({ error: `Room is already ${existingRoom.status}` });
      }
    }

    const roomDoc = querySnap.docs[0];
    const roomData = roomDoc.data();

    // 2. Check if already in participants list
    if (roomData.participants && roomData.participants[guestId]) {
      return res.status(200).json({
        roomId: roomDoc.id,
        roomCode
      });
    }

    // 3. Update room document in Firestore
    await roomDoc.ref.update({
      [`participants.${guestId}`]: {
        userId: guestId,
        ready: false,
        score: 0,
        testCasesPassed: 0,
        progress: 0,
        solved: false,
        bestCode: ""
      }
    });

    console.log(`[POST /api/rooms/join] Guest ${guestId} joined room ${roomDoc.id} (code ${roomCode})`);

    return res.status(200).json({
      roomId: roomDoc.id,
      roomCode
    });
  } catch (error) {
    console.error("[POST /api/rooms/join] Error:", error.message);
    return res.status(500).json({ error: "Internal server error", message: error.message });
  }
});

const { internalAuth } = require("../middlewares/internalAuth");

/**
 * POST /api/rooms/create-internal
 *
 * Internal-only endpoint called by the Realtime Server when a matchmaker
 * pair is found. Creates a room pre-populated with both players and sets
 * status to "active" so they jump straight into the duel.
 *
 * Protected by x-internal-secret header (no Firebase Auth).
 *
 * Body:   { player1Id, player2Id }
 * Returns { roomId }
 */
router.post("/create-internal", internalAuth, async (req, res) => {
  const { player1Id, player2Id, matchAttemptId } = req.body;

  if (!player1Id || !player2Id) {
    return res.status(400).json({ error: "player1Id and player2Id are required" });
  }

  try {
    // Idempotency check: return existing room if this matchAttemptId was already processed
    if (matchAttemptId) {
      const redisKey = `match_attempt:${matchAttemptId}`;
      if (redisClient) {
        const cachedRoomId = await redisClient.get(redisKey).catch(() => null);
        if (cachedRoomId) {
          console.log(`[POST /api/rooms/create-internal] Idempotent hit (Redis): matchAttemptId=${matchAttemptId} -> roomId=${cachedRoomId}`);
          return res.status(200).json({ roomId: cachedRoomId });
        }
      }

      const attemptSnap = await db.collection("matchAttempts").doc(matchAttemptId).get().catch(() => null);
      if (attemptSnap && attemptSnap.exists) {
        const existingRoomId = attemptSnap.data().roomId;
        if (redisClient) {
          await redisClient.set(redisKey, existingRoomId, "EX", 300).catch(() => {});
        }
        console.log(`[POST /api/rooms/create-internal] Idempotent hit (Firestore): matchAttemptId=${matchAttemptId} -> roomId=${existingRoomId}`);
        return res.status(200).json({ roomId: existingRoomId });
      }
    }
    // 1. Pick a random problem (same logic as /create)
    const docRefs = await db.collection("problems").listDocuments();
    let problemId = "";

    if (docRefs.length > 0) {
      problemId = docRefs[Math.floor(Math.random() * docRefs.length)].id;
    } else {
      const testcaseRefs = await db.collection("problem_testcases").listDocuments();
      if (testcaseRefs.length === 0) {
        return res.status(404).json({ error: "No problems found in the database" });
      }
      problemId = testcaseRefs[Math.floor(Math.random() * testcaseRefs.length)].id;
    }

    // 2. Generate a unique roomCode (same logic as /create)
    let roomCode = "";
    let isUnique = false;
    let attempts = 0;

    while (!isUnique && attempts < 10) {
      roomCode = generateRoomCode();
      const querySnap = await db.collection("rooms")
        .where("roomCode", "==", roomCode)
        .limit(1)
        .get();
      if (querySnap.empty) isUnique = true;
      attempts++;
    }

    if (!isUnique) {
      return res.status(500).json({ error: "Failed to generate a unique room code" });
    }

    // 3. Build participant stubs for both players
    const participantStub = (uid) => ({
      userId: uid,
      ready: true,          // matched players are implicitly ready
      score: 0,
      testCasesPassed: 0,
      progress: 0,
      solved: false,
      bestCode: "",
    });

    const roomDoc = {
      roomCode,
      creatorId: player1Id,   // player1 is the nominal host
      problemId,
      status: "active",       // skips "waiting" — match already confirmed
      matchId: null,
      startedAt: FieldValue.serverTimestamp(),
      completedAt: null,
      createdAt: FieldValue.serverTimestamp(),
      participants: {
        [player1Id]: participantStub(player1Id),
        [player2Id]: participantStub(player2Id),
      },
    };

    const docRef = await db.collection("rooms").add(roomDoc);

    console.log(
      `[POST /api/rooms/create-internal] Created room ${docRef.id} ` +
      `(${roomCode}) for ${player1Id} vs ${player2Id} — problem: ${problemId}`
    );

    // Save idempotency record before returning response
    if (matchAttemptId) {
      const redisKey = `match_attempt:${matchAttemptId}`;
      if (redisClient) {
        await redisClient.set(redisKey, docRef.id, "EX", 300).catch(() => {});
      }
      await db.collection("matchAttempts").doc(matchAttemptId).set({
        roomId: docRef.id,
        player1Id,
        player2Id,
        createdAt: FieldValue.serverTimestamp(),
      }).catch(() => {});
    }

    return res.status(201).json({ roomId: docRef.id });
  } catch (error) {
    console.error("[POST /api/rooms/create-internal] Error:", error.message);
    return res.status(500).json({ error: "Internal server error", message: error.message });
  }
});

module.exports = router;
```

### File: `Code_Duel_B/src/routes/internalRooms.js`

```javascript
const express = require('express');
const router = express.Router();
const { db } = require('../config/firebase');
const { FieldValue, Timestamp } = require('firebase-admin/firestore');
const { internalAuth, generateInternalAuthHeaders } = require('../middlewares/internalAuth');

const REALTIME_URL = process.env.REALTIME_SERVER_URL || 'http://localhost:3001';

/**
 * Enqueue match result to Realtime Server for ELO worker processing.
 */
async function enqueueMatchResult(payload) {
  const authHeaders = generateInternalAuthHeaders(payload);
  const res = await fetch(`${REALTIME_URL}/internal/match-result`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Realtime server rejected match-result: ${res.status} ${text}`);
  }
  return res.json();
}

/**
 * POST /internal/rooms/:roomId/disconnect
 *
 * Called directly and synchronously by Realtime Server on socket disconnect.
 * Body: { userId }
 */
router.post('/:roomId/disconnect', internalAuth, async (req, res) => {
  const { roomId } = req.params;
  const { userId } = req.body;

  if (!roomId || !userId) {
    return res.status(400).json({ error: 'roomId and userId are required' });
  }

  const roomRef = db.collection('rooms').doc(roomId);

  try {
    const result = await db.runTransaction(async (transaction) => {
      const snap = await transaction.get(roomRef);
      if (!snap.exists) {
        return { noop: true, reason: 'Room not found' };
      }

      const data = snap.data();
      const participants = data.participants || {};

      // Idempotent guard: only act on active or DISCONNECT_GRACE rooms
      if (data.status !== 'active' && data.status !== 'DISCONNECT_GRACE') {
        return { noop: true, reason: `Room status is ${data.status}` };
      }

      if (!participants[userId]) {
        return { noop: true, reason: 'User is not a participant' };
      }

      const nowMs = Date.now();
      const deadlineMs = nowMs + 30000;
      const deadlineTimestamp = Timestamp.fromMillis(deadlineMs);

      // If already in DISCONNECT_GRACE and the second user also disconnects
      if (data.status === 'DISCONNECT_GRACE') {
        transaction.update(roomRef, {
          [`participants.${userId}.connectionState`]: 'disconnected',
        });
        return {
          status: 'DISCONNECT_GRACE',
          bothDisconnected: true,
          deadline: data.disconnect?.deadlineMs || deadlineMs,
        };
      }

      // Transition active -> DISCONNECT_GRACE
      transaction.update(roomRef, {
        status: 'DISCONNECT_GRACE',
        [`participants.${userId}.connectionState`]: 'disconnected',
        disconnect: {
          userId,
          deadline: deadlineTimestamp,
          deadlineMs,
        },
      });

      return {
        status: 'DISCONNECT_GRACE',
        userId,
        deadline: deadlineMs,
      };
    });

    console.log(`[disconnect] roomId=${roomId} userId=${userId}:`, result);
    return res.status(200).json(result);
  } catch (err) {
    console.error(`[disconnect] Error for roomId=${roomId}:`, err.message);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * POST /internal/rooms/:roomId/reconnect
 *
 * Called on socket connection if user had an active_room in Redis.
 * Body: { userId }
 */
router.post('/:roomId/reconnect', internalAuth, async (req, res) => {
  const { roomId } = req.params;
  const { userId } = req.body;

  if (!roomId || !userId) {
    return res.status(400).json({ error: 'roomId and userId are required' });
  }

  const roomRef = db.collection('rooms').doc(roomId);

  try {
    const result = await db.runTransaction(async (transaction) => {
      const snap = await transaction.get(roomRef);
      if (!snap.exists) {
        return { error: 'Room not found' };
      }

      const data = snap.data();
      if (data.status === 'completed' || data.status === 'abandoned') {
        return { status: data.status, completed: true };
      }

      const participants = data.participants || {};
      if (!participants[userId]) {
        return { error: 'User is not a participant' };
      }

      if (data.status === 'DISCONNECT_GRACE') {
        // If this user was the disconnected user, resume the match
        if (data.disconnect?.userId === userId) {
          transaction.update(roomRef, {
            status: 'active',
            disconnect: null,
            [`participants.${userId}.connectionState`]: 'connected',
          });
          return { status: 'active', reconnected: true };
        } else {
          // Other user was the disconnected one; mark this one connected
          transaction.update(roomRef, {
            [`participants.${userId}.connectionState`]: 'connected',
          });
          return { status: 'DISCONNECT_GRACE', reconnected: true };
        }
      }

      if (data.status === 'active') {
        transaction.update(roomRef, {
          [`participants.${userId}.connectionState`]: 'connected',
        });
        return { status: 'active', reconnected: true };
      }

      return { status: data.status };
    });

    console.log(`[reconnect] roomId=${roomId} userId=${userId}:`, result);
    return res.status(200).json(result);
  } catch (err) {
    console.error(`[reconnect] Error for roomId=${roomId}:`, err.message);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * POST /internal/rooms/:roomId/disconnect-timeout
 *
 * Called by BullMQ disconnect worker after grace period expires.
 * Idempotently evaluates room state:
 * - If status !== 'DISCONNECT_GRACE' or disconnect.userId !== userId or deadline > now -> no-op.
 * - Otherwise transitions DISCONNECT_GRACE -> COMPLETED, writes match doc, enqueues ELO.
 * Body: { userId }
 */
router.post('/:roomId/disconnect-timeout', internalAuth, async (req, res) => {
  const { roomId } = req.params;
  const { userId } = req.body;

  if (!roomId || !userId) {
    return res.status(400).json({ error: 'roomId and userId are required' });
  }

  const roomRef = db.collection('rooms').doc(roomId);

  try {
    let outcome = null;

    await db.runTransaction(async (transaction) => {
      const snap = await transaction.get(roomRef);
      if (!snap.exists) {
        outcome = { noop: true, reason: 'Room not found' };
        return;
      }

      const data = snap.data();
      if (data.status !== 'DISCONNECT_GRACE') {
        outcome = { noop: true, reason: `Status is ${data.status}` };
        return;
      }

      if (data.disconnect?.userId !== userId) {
        outcome = { noop: true, reason: 'Disconnect userId mismatch' };
        return;
      }

      const deadlineMs =
        data.disconnect.deadlineMs ||
        (data.disconnect.deadline?.toMillis ? data.disconnect.deadline.toMillis() : 0);

      // Grace period deadline check
      if (deadlineMs > Date.now()) {
        outcome = { noop: true, reason: 'Deadline has not passed yet' };
        return;
      }

      const participants = data.participants || {};
      const participantIds = Object.keys(participants);
      const otherParticipantId = participantIds.find((id) => id !== userId);

      // Check if both are disconnected
      const userState = participants[userId]?.connectionState;
      const otherState = otherParticipantId ? participants[otherParticipantId]?.connectionState : null;
      const bothDisconnected = userState === 'disconnected' && otherState === 'disconnected';

      const matchId = `match_${roomId}_${Date.now()}`;
      const completedAt = FieldValue.serverTimestamp();

      if (bothDisconnected || !otherParticipantId) {
        // Both disconnected: no winner
        const matchDoc = {
          roomCode: data.roomCode,
          problemId: data.problemId,
          matchType: data.creatorId === 'matchmaker' ? 'public' : 'private',
          winnerId: null,
          participantIds,
          completionReason: 'both_disconnected',
          startedAt: data.startedAt,
          completedAt,
          participants: Object.values(participants),
        };

        transaction.set(db.collection('matches').doc(matchId), matchDoc);
        transaction.update(roomRef, {
          status: 'completed',
          winnerId: null,
          matchId,
          completedAt,
          completionReason: 'both_disconnected',
        });

        outcome = { completed: true, bothDisconnected: true, matchId };
      } else {
        // Opponent wins by disconnect forfeiture
        const winnerId = otherParticipantId;
        const loserId = userId;

        const matchDoc = {
          roomCode: data.roomCode,
          problemId: data.problemId,
          matchType: data.creatorId === 'matchmaker' ? 'public' : 'private',
          winnerId,
          participantIds,
          completionReason: 'disconnect',
          startedAt: data.startedAt,
          completedAt,
          participants: Object.values(participants),
        };

        transaction.set(db.collection('matches').doc(matchId), matchDoc);
        transaction.update(roomRef, {
          status: 'completed',
          winnerId,
          matchId,
          completedAt,
          completionReason: 'disconnect',
        });

        outcome = {
          completed: true,
          winnerId,
          loserId,
          matchId,
          matchType: data.creatorId === 'matchmaker' ? 'public' : 'private',
        };
      }
    });

    if (outcome && outcome.completed && outcome.winnerId) {
      // Fetch ratings and trigger ELO worker asynchronously
      const [snap1, snap2] = await Promise.all([
        db.collection('users').doc(outcome.winnerId).get(),
        db.collection('users').doc(outcome.loserId).get(),
      ]);

      const winnerRating = snap1.exists ? snap1.data().rating ?? 1000 : 1000;
      const loserRating = snap2.exists ? snap2.data().rating ?? 1000 : 1000;

      enqueueMatchResult({
        roomId,
        matchId: outcome.matchId,
        isDraw: false,
        matchType: outcome.matchType,
        winnerId: outcome.winnerId,
        loserId: outcome.loserId,
        winnerRating,
        loserRating,
      }).catch((err) => {
        console.error('[disconnect-timeout] Failed to enqueue ELO result:', err.message);
      });
    }

    console.log(`[disconnect-timeout] roomId=${roomId} userId=${userId} outcome:`, outcome);
    return res.status(200).json(outcome);
  } catch (err) {
    console.error(`[disconnect-timeout] Error for roomId=${roomId}:`, err.message);
    return res.status(500).json({ error: err.message });
  }
});

module.exports = router;
```

### File: `Code_Duel_B/src/routes/matches.js`

```javascript
const express = require("express");
const router  = express.Router();
const { db }  = require("../config/firebase");
const { authenticateToken } = require("../middlewares/auth");
const { generateInternalAuthHeaders } = require("../middlewares/internalAuth");

const REALTIME_URL = process.env.REALTIME_SERVER_URL || "http://localhost:3001";

/**
 * Push a match-result job to the BullMQ queue via the Realtime Server's
 * internal HTTP endpoint. Authenticated via HMAC-SHA256 signature headers.
 */
async function enqueueMatchResult(payload) {
  const authHeaders = generateInternalAuthHeaders(payload);
  const res = await fetch(`${REALTIME_URL}/internal/match-result`, {
    method:  "POST",
    headers: {
      "Content-Type": "application/json",
      ...authHeaders,
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Realtime server rejected match-result: ${res.status} ${text}`);
  }
  return res.json();
}

/**
 * POST /api/matches/complete
 *
 * Called by the frontend at the end of every match (public or private).
 * Verifies the claimed outcome against authoritative room state, fetches
 * current ELO ratings, and enqueues the ELO update job.
 *
 * Requires Bearer ID token in Authorization header.
 *
 * Body: {
 *   matchId:   string,
 *   roomId:    string,
 *   winnerId:  string | null,   // null → isDraw = true
 *   loserId:   string | null,   // null → isDraw = true
 *   player1Id: string,          // always required
 *   player2Id: string,          // always required
 *   isDraw:    boolean,
 *   matchType: 'public' | 'private',
 * }
 *
 * Returns { success: true }
 */
router.post("/complete", authenticateToken, async (req, res) => {
  const {
    matchId,
    roomId,
    player1Id,
    player2Id,
    winnerId,
    loserId,
    isDraw    = false,
    matchType = "public",
  } = req.body;

  if (!matchId || !roomId || !player1Id || !player2Id) {
    return res.status(400).json({
      error: "matchId, roomId, player1Id, player2Id are required",
    });
  }
  if (!isDraw && (!winnerId || !loserId)) {
    return res.status(400).json({
      error: "winnerId and loserId are required unless isDraw is true",
    });
  }
  if (!["public", "private"].includes(matchType)) {
    return res.status(400).json({ error: "matchType must be 'public' or 'private'" });
  }

  try {
    // 1. Authoritative Room Outcome Verification
    const roomSnap = await db.collection("rooms").doc(roomId).get();
    if (!roomSnap.exists) {
      console.warn(`[POST /api/matches/complete] Room not found: roomId=${roomId}`);
      return res.status(404).json({ error: "Room not found" });
    }

    const roomData = roomSnap.data() || {};
    const participants = roomData.participants || {};

    if (!participants[player1Id] || !participants[player2Id]) {
      console.warn(`[POST /api/matches/complete] Missing participants in room doc: roomId=${roomId}`);
      return res.status(400).json({
        error: "One or both players are not registered participants of this room",
      });
    }

    // PRODUCTION TODO: Durable fix for match-result integrity:
    // Stop letting clients write their own score/testCasesPassed/solved/progress into Firestore directly.
    // Authoritative scores and solved status should only ever be written by a trusted backend process
    // derived from Compiler_Server's judged result (e.g. via BullMQ results queue).
    // Firestore security rules for rooms/{roomId} must restrict client writes so participant score fields
    // are immutable to clients (enforced via request.resource.data.diff(resource.data).affectedKeys()).

    if (!isDraw) {
      if (winnerId !== player1Id && winnerId !== player2Id) {
        return res.status(400).json({ error: "winnerId must be one of the match participants" });
      }
      if (loserId !== player1Id && loserId !== player2Id) {
        return res.status(400).json({ error: "loserId must be one of the match participants" });
      }
      if (winnerId === loserId) {
        return res.status(400).json({ error: "winnerId and loserId cannot be identical" });
      }

      const winnerP = participants[winnerId] || {};
      const loserP  = participants[loserId]  || {};

      const winnerSolved      = Boolean(winnerP.solved);
      const loserSolved       = Boolean(loserP.solved);
      const winnerScore       = Number(winnerP.score ?? winnerP.testCasesPassed ?? 0);
      const loserScore        = Number(loserP.score ?? loserP.testCasesPassed ?? 0);
      const loserSurrendered  = Boolean(loserP.surrendered);

      let isOutcomeConsistent = false;
      if (loserSurrendered) {
        isOutcomeConsistent = true;
      } else if (winnerSolved && !loserSolved) {
        isOutcomeConsistent = true;
      } else if (winnerSolved && loserSolved) {
        // Both solved, winner can win on time or order
        isOutcomeConsistent = true;
      } else if (!winnerSolved && !loserSolved) {
        // Neither solved; win requires higher score
        isOutcomeConsistent = winnerScore > loserScore;
      }

      if (!isOutcomeConsistent) {
        console.warn(
          `[POST /api/matches/complete] 409 Conflict: claimed winner=${winnerId} ` +
          `(solved=${winnerSolved}, score=${winnerScore}) vs loser=${loserId} ` +
          `(solved=${loserSolved}, score=${loserScore}, surrendered=${loserSurrendered}) in room=${roomId}`
        );
        return res.status(409).json({
          error: "Conflict: Claimed match outcome is inconsistent with room results",
        });
      }
    } else {
      // For draw: verify neither participant solved alone and scores match
      const p1 = participants[player1Id] || {};
      const p2 = participants[player2Id] || {};
      const p1Solved = Boolean(p1.solved);
      const p2Solved = Boolean(p2.solved);
      const p1Score  = Number(p1.score ?? p1.testCasesPassed ?? 0);
      const p2Score  = Number(p2.score ?? p2.testCasesPassed ?? 0);
      const p1Surrendered = Boolean(p1.surrendered);
      const p2Surrendered = Boolean(p2.surrendered);

      const isDrawConsistent =
        p1Solved === p2Solved &&
        p1Score === p2Score &&
        !p1Surrendered &&
        !p2Surrendered;

      if (!isDrawConsistent) {
        console.warn(
          `[POST /api/matches/complete] 409 Conflict: claimed draw but room state is unequal in room=${roomId}`
        );
        return res.status(409).json({
          error: "Conflict: Claimed draw is inconsistent with room results",
        });
      }
    }

    // 2. Fetch both players' current ratings in parallel
    const [snap1, snap2] = await Promise.all([
      db.collection("users").doc(player1Id).get(),
      db.collection("users").doc(player2Id).get(),
    ]);

    if (!snap1.exists || !snap2.exists) {
      return res.status(404).json({ error: "One or both player profiles not found" });
    }

    const rating1 = snap1.data().rating ?? 1000;
    const rating2 = snap2.data().rating ?? 1000;

    let jobPayload;

    if (isDraw) {
      jobPayload = {
        roomId,
        matchId,
        isDraw:    true,
        matchType,
        winnerId:  player1Id,
        loserId:   player2Id,
        winnerRating: rating1,
        loserRating:  rating2,
      };
    } else {
      const winnerRating = winnerId === player1Id ? rating1 : rating2;
      const loserRating  = loserId  === player1Id ? rating1 : rating2;

      jobPayload = {
        roomId,
        matchId,
        isDraw:    false,
        matchType,
        winnerId,
        loserId,
        winnerRating,
        loserRating,
      };
    }

    // Fire-and-forget — if realtime server is unreachable, log it but still return 200
    // (the match document in Firestore is already written by DuelPage)
    enqueueMatchResult(jobPayload)
      .then(() => {
        console.log(
          `[POST /api/matches/complete] Enqueued ELO job — ` +
          `matchId=${matchId} isDraw=${isDraw} matchType=${matchType}`
        );
      })
      .catch((err) => {
        console.error("[POST /api/matches/complete] ELO enqueue failed (non-fatal):", err.message);
      });

    return res.status(200).json({ success: true });
  } catch (err) {
    console.error("[POST /api/matches/complete] Error:", err.message);
    return res.status(500).json({ error: "Internal server error", message: err.message });
  }
});

/**
 * GET /api/matches?matchType=public|private&limit=<n>
 *
 * Returns the authenticated user's past matches (newest first).
 * Reads from the Firestore "matches" collection filtered by participantIds.
 */
router.get("/", authenticateToken, async (req, res) => {
  const uid = req.user.uid;
  const { matchType, limit: limitParam } = req.query;
  const limit = Math.min(parseInt(limitParam) || 20, 50);

  try {
    // Only filter by participantIds — avoids needing a composite Firestore index.
    // matchType filtering is done in-memory below.
    const snap = await db.collection("matches")
      .where("participantIds", "array-contains", uid)
      .get();

    let docs = snap.docs.map((d) => {
      const data = d.data();
      return {
        id:               d.id,
        matchType:        data.matchType || "private",
        problemId:        data.problemId,
        winnerId:         data.winnerId,
        participantIds:   data.participantIds,
        completionReason: data.completionReason,
        durationSeconds:  data.durationSeconds,
        ratingDelta:      data.ratingDelta || {},
        participants:     data.participants || [],
        startedAt:        data.startedAt?.toDate?.()?.toISOString()   ?? null,
        completedAt:      data.completedAt?.toDate?.()?.toISOString() ?? null,
      };
    });

    // In-memory matchType filter
    if (matchType && ["public", "private"].includes(matchType)) {
      docs = docs.filter((d) => d.matchType === matchType);
    }

    // Sort newest first
    docs.sort((a, b) => {
      if (!a.completedAt) return 1;
      if (!b.completedAt) return -1;
      return new Date(b.completedAt) - new Date(a.completedAt);
    });

    return res.status(200).json(docs.slice(0, limit));
  } catch (err) {
    console.error("[GET /api/matches] Error:", err.message);
    return res.status(500).json({ error: "Internal server error", message: err.message });
  }
});

module.exports = router;
```

### File: `Code_Duel_B/src/routes/submissions.js`

```javascript
const express = require("express");
const router  = express.Router();
const { db }  = require("../config/firebase");
const { FieldValue } = require("firebase-admin/firestore");
const { authenticateToken } = require("../middlewares/auth");

/**
 * Subcollection helper.
 *
 * Submissions are stored at:
 *   users/{uid}/privateSubmissions/{submissionId}
 *   users/{uid}/publicSubmissions/{submissionId}
 *
 * Each document contains:
 *   { userId, problemId, matchId, matchType, code, language,
 *     verdict, passed, total, submitCount, submittedAt }
 */
function submissionsColl(uid, matchType) {
  const subColl = matchType === "private" ? "privateSubmissions" : "publicSubmissions";
  return db.collection("users").doc(uid).collection(subColl);
}

/**
 * GET /api/submissions?matchType=public|private&limit=<n>
 *
 * Returns the authenticated user's submissions for the given matchType,
 * newest first. Defaults to public if matchType is not provided.
 *
 * Expects Bearer ID token in Authorization header.
 */
router.get("/", authenticateToken, async (req, res) => {
  const userId = req.user.uid;
  const { limit: limitParam, matchType } = req.query;
  const limit = Math.min(parseInt(limitParam) || 50, 100);

  if (matchType && !["public", "private"].includes(matchType)) {
    return res.status(400).json({ error: "matchType must be 'public' or 'private'" });
  }

  function mapDoc(d, fallbackType) {
    const data = d.data();
    return {
      id:            d.id,
      userId:        data.userId,
      problemId:     data.problemId,
      roomId:        data.roomId    || data.matchId || null,
      matchId:       data.matchId   || data.roomId  || null,
      matchType:     data.matchType || fallbackType,
      code:          data.code      || null,
      language:      data.language  || null,
      verdict:       data.verdict,
      status:        data.status    || data.verdict || null,
      passed:        data.passed,
      total:         data.total,
      submitCount:   data.submitCount || 1,
      executionTime: data.executionTime ?? null,
      compileError:  data.compileError ?? null,
      submittedAt:   data.submittedAt?.toDate?.()?.toISOString() ?? null,
    };
  }

  try {
    let docs;

    if (matchType) {
      // Specific type requested
      const snap = await submissionsColl(userId, matchType).get();
      docs = snap.docs.map((d) => mapDoc(d, matchType));
    } else {
      // Return both public + private combined
      const [pubSnap, privSnap] = await Promise.all([
        submissionsColl(userId, "public").get(),
        submissionsColl(userId, "private").get(),
      ]);
      docs = [
        ...pubSnap.docs.map((d) => mapDoc(d, "public")),
        ...privSnap.docs.map((d) => mapDoc(d, "private")),
      ];
    }

    // Sort newest first
    docs.sort((a, b) => {
      if (!a.submittedAt) return 1;
      if (!b.submittedAt) return -1;
      return new Date(b.submittedAt) - new Date(a.submittedAt);
    });

    return res.status(200).json(docs.slice(0, limit));
  } catch (err) {
    console.error("[GET /api/submissions] Error:", err.message);
    return res.status(500).json({ error: "Internal server error", message: err.message });
  }
});

/**
 * POST /api/submissions
 *
 * Write a submission record to the appropriate user subcollection.
 * Called by the Compiler Server (or frontend) after a submission is graded.
 *
 * Body: {
 *   userId, problemId, matchId?, matchType, code, language,
 *   verdict, passed, total, submitCount
 * }
 *
 * Expects Bearer ID token in Authorization header.
 */
router.post("/", authenticateToken, async (req, res) => {
  const uid = req.user.uid;
  const {
    problemId,
    roomId    = null,
    matchId   = null,
    matchType = "public",
    code      = "",
    language  = "",
    verdict,
    status    = null,
    passed,
    total,
    submitCount = 1,
    executionTime = null,
    compileError  = null,
  } = req.body;

  if (!problemId || verdict === undefined || passed === undefined || total === undefined) {
    return res.status(400).json({
      error: "problemId, verdict, passed, total are required",
    });
  }

  if (!["public", "private"].includes(matchType)) {
    return res.status(400).json({ error: "matchType must be 'public' or 'private'" });
  }

  try {
    const submissionData = {
      userId:        uid,
      problemId,
      roomId:        roomId || matchId || null,
      matchId:       matchId || roomId || null,
      matchType,
      code:          code || "",
      language:      language || "cpp",
      verdict,
      status:        status || verdict,
      passed:        Number(passed) || 0,
      total:         Number(total) || 0,
      submitCount:   Number(submitCount) || 1,
      executionTime: executionTime != null ? Number(executionTime) : null,
      compileError:  compileError || null,
      submittedAt:   FieldValue.serverTimestamp(),
    };

    // 1. Write to user's matchType subcollection
    const docRef = await submissionsColl(uid, matchType).add(submissionData);

    // 2. Also write to global submissions collection for centralized lookup
    try {
      await db.collection("submissions").add(submissionData);
    } catch (globalErr) {
      console.warn(`[POST /api/submissions] Warning saving to global submissions: ${globalErr.message}`);
    }

    console.log(`[POST /api/submissions] Saved submission ${docRef.id} for user ${uid} (${matchType}) — verdict: ${verdict}`);
    return res.status(201).json({ id: docRef.id });
  } catch (err) {
    console.error("[POST /api/submissions] Error:", err.message);
    return res.status(500).json({ error: "Internal server error", message: err.message });
  }
});

module.exports = router;
```

## 6. Business Logic and Utilities

Background tasks and maintenance scripts include:
- **Room Sweeper (`src/jobs/roomSweeper.js`)**: Automated background cron job sweeping abandoned waiting and inactive active rooms without disturbing live games.
- **Submissions Migration (`migrate-submissions.js`)**: Migrates root submissions to user subcollections.
- **Problem Seeder (`script.js`)**: Pushes question datasets and hidden test cases into Firestore.
- **Legacy Server Stub (`server.js`)**: Standalone runner reference.

### File: `Code_Duel_B/src/jobs/roomSweeper.js`

```javascript
const { db } = require('../config/firebase');
const { FieldValue } = require('firebase-admin/firestore');

/**
 * Sweeps orphaned and abandoned rooms in Firestore.
 *
 * Rules:
 * 1. Never touch active rooms with connected participants or ongoing gameplay.
 * 2. status === 'waiting' older than waitingThreshold (default 24h) -> sweep to 'abandoned'.
 * 3. status === 'active' older than activeThreshold (default 2h) with NO matchId,
 *    NO connected participants, and NO gameplay activity (zero submitCount, score, progress, lastCode) -> sweep to 'abandoned'.
 * 4. Never touch 'completed' rooms.
 *
 * @param {object} [options]
 * @param {boolean} [options.dryRun]
 * @param {number} [options.waitingThresholdMs]
 * @param {number} [options.activeThresholdMs]
 * @param {number} [options.batchSize]
 * @param {object} [options.dbOverride]
 * @returns {Promise<{ scanned: number, swept: number, sweptIds: string[], dryRun: boolean }>}
 */
async function sweepAbandonedRooms(options = {}) {
  const database = options.dbOverride || db;
  const dryRun =
    options.dryRun !== undefined
      ? options.dryRun
      : process.env.ROOM_SWEEPER_DRY_RUN === 'true';

  const waitingThresholdMs =
    options.waitingThresholdMs ||
    Number(process.env.ROOM_SWEEP_WAITING_HOURS || 24) * 60 * 60 * 1000;
  const activeThresholdMs =
    options.activeThresholdMs ||
    Number(process.env.ROOM_SWEEP_ACTIVE_HOURS || 2) * 60 * 60 * 1000;
  const batchSize =
    options.batchSize || Number(process.env.ROOM_SWEEP_BATCH_SIZE || 100);

  const now = Date.now();
  const waitingCutoffDate = new Date(now - waitingThresholdMs);
  const activeCutoffDate = new Date(now - activeThresholdMs);

  let totalScanned = 0;
  const sweptIds = [];

  console.log(
    `[roomSweeper] Starting sweep (dryRun=${dryRun}, waitingCutoff=${waitingCutoffDate.toISOString()}, activeCutoff=${activeCutoffDate.toISOString()})`
  );

  // ── 1. Sweep 'waiting' rooms older than cutoff ──────────────────────────────
  let lastWaitingDoc = null;
  while (true) {
    let query = database
      .collection('rooms')
      .where('status', '==', 'waiting')
      .where('createdAt', '<', waitingCutoffDate)
      .limit(batchSize);

    if (lastWaitingDoc) {
      query = query.startAfter(lastWaitingDoc);
    }

    const snap = await query.get();
    if (snap.empty) break;

    totalScanned += snap.docs.length;

    for (const doc of snap.docs) {
      const roomId = doc.id;
      if (dryRun) {
        console.log(`[roomSweeper] [DRY RUN] Would sweep waiting room: ${roomId}`);
        sweptIds.push(roomId);
        continue;
      }

      try {
        await database.runTransaction(async (transaction) => {
          const freshSnap = await transaction.get(doc.ref);
          if (!freshSnap.exists) return;
          const freshData = freshSnap.data();

          // Concurrency safety check: confirm status is still 'waiting'
          if (freshData.status === 'waiting') {
            transaction.update(doc.ref, {
              status: 'abandoned',
              completedAt: FieldValue.serverTimestamp(),
              completionReason: 'abandoned_no_activity',
            });
            sweptIds.push(roomId);
          }
        });
      } catch (err) {
        console.error(`[roomSweeper] Failed to sweep waiting room ${roomId}:`, err.message);
      }
    }

    lastWaitingDoc = snap.docs[snap.docs.length - 1];
    if (snap.docs.length < batchSize) break;
  }

  // ── 2. Sweep 'active' rooms older than activeCutoff with zero activity ──────
  let lastActiveDoc = null;
  while (true) {
    let query = database
      .collection('rooms')
      .where('status', '==', 'active')
      .where('startedAt', '<', activeCutoffDate)
      .limit(batchSize);

    if (lastActiveDoc) {
      query = query.startAfter(lastActiveDoc);
    }

    const snap = await query.get();
    if (snap.empty) break;

    totalScanned += snap.docs.length;

    for (const doc of snap.docs) {
      const roomId = doc.id;
      const data = doc.data();

      // Skip rooms that were completed or assigned a matchId
      if (data.matchId) {
        continue;
      }

      // Participant checks: confirm NO connected participant and NO gameplay activity
      const participants = Object.values(data.participants || {});

      // If any participant is connected (from Phase 4 connectionState), NEVER sweep
      const hasConnectedParticipant = participants.some(
        (p) => p.connectionState === 'connected'
      );
      if (hasConnectedParticipant) {
        continue;
      }

      // Conservative gameplay check: check for any signs of actual duel play
      const hasActivity = participants.some(
        (p) =>
          (p.submitCount && p.submitCount > 0) ||
          (p.score && p.score > 0) ||
          (p.progress && p.progress > 0) ||
          (p.lastCode && p.lastCode.trim().length > 0) ||
          p.solved
      );

      if (hasActivity) {
        continue;
      }

      if (dryRun) {
        console.log(`[roomSweeper] [DRY RUN] Would sweep abandoned active room: ${roomId}`);
        sweptIds.push(roomId);
        continue;
      }

      try {
        await database.runTransaction(async (transaction) => {
          const freshSnap = await transaction.get(doc.ref);
          if (!freshSnap.exists) return;
          const freshData = freshSnap.data();

          if (freshData.status === 'active' && !freshData.matchId) {
            const freshParticipants = Object.values(freshData.participants || {});
            const freshConnected = freshParticipants.some(
              (p) => p.connectionState === 'connected'
            );
            if (freshConnected) return;

            transaction.update(doc.ref, {
              status: 'abandoned',
              completedAt: FieldValue.serverTimestamp(),
              completionReason: 'abandoned_no_activity',
            });
            sweptIds.push(roomId);
          }
        });
      } catch (err) {
        console.error(`[roomSweeper] Failed to sweep active room ${roomId}:`, err.message);
      }
    }

    lastActiveDoc = snap.docs[snap.docs.length - 1];
    if (snap.docs.length < batchSize) break;
  }

  console.log(
    `[roomSweeper] Sweep complete — scanned: ${totalScanned}, swept: ${sweptIds.length}, dryRun: ${dryRun}, sweptIds: [${sweptIds.join(', ')}]`
  );

  return {
    scanned: totalScanned,
    swept: sweptIds.length,
    sweptIds,
    dryRun,
  };
}

/**
 * Starts the room sweeper on a recurring interval.
 *
 * @param {object} [options]
 * @param {number} [options.intervalMs] - Sweep interval in ms (default: 24 hours)
 */
function startRoomSweeper(options = {}) {
  const intervalMs =
    options.intervalMs ||
    Number(process.env.ROOM_SWEEPER_INTERVAL_HOURS || 24) * 60 * 60 * 1000;

  console.log(`[roomSweeper] Room sweeper scheduled every ${intervalMs / (60 * 60 * 1000)} hours`);

  // Run on interval
  const timer = setInterval(() => {
    sweepAbandonedRooms().catch((err) => {
      console.error('[roomSweeper] Scheduled sweep failed:', err.message);
    });
  }, intervalMs);

  timer.unref(); // Don't block Node process exit
  return timer;
}

module.exports = {
  sweepAbandonedRooms,
  startRoomSweeper,
};
```

### File: `Code_Duel_B/migrate-submissions.js`

```javascript
/**
 * migrate-submissions.js
 *
 * One-off migration script.
 * Copies all documents from the top-level `submissions` collection into
 * the appropriate user subcollection:
 *
 *   users/{userId}/privateSubmissions/{docId}   (matchType === 'private')
 *   users/{userId}/publicSubmissions/{docId}    (matchType === 'public' or unknown)
 *
 * Safe to run multiple times — uses the original doc ID so re-runs are idempotent.
 *
 * Usage:
 *   node migrate-submissions.js
 */

require('dotenv').config();
const admin = require('firebase-admin');

// ── Firebase Admin init ────────────────────────────────────────────────────────
const serviceAccount = require('./firebase-service-account.json');

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

const db = admin.firestore();

async function migrate() {
  console.log('📦 Reading top-level submissions collection…');
  const snap = await db.collection('submissions').get();

  if (snap.empty) {
    console.log('✅ No documents found in submissions — nothing to migrate.');
    return;
  }

  console.log(`📄 Found ${snap.size} submission document(s). Migrating…\n`);

  let success = 0;
  let skipped = 0;
  let errors  = 0;

  for (const docSnap of snap.docs) {
    const data = docSnap.data();
    const { userId, matchType } = data;

    if (!userId) {
      console.warn(`⚠️  Skipping doc ${docSnap.id} — missing userId`);
      skipped++;
      continue;
    }

    const subColl  = matchType === 'private' ? 'privateSubmissions' : 'publicSubmissions';
    const destRef  = db.collection('users').doc(userId).collection(subColl).doc(docSnap.id);

    try {
      await destRef.set({
        ...data,
        // Ensure matchType is always present in migrated doc
        matchType: matchType || 'public',
        // Preserve original Firestore Timestamps (no conversion needed)
      }, { merge: false });

      console.log(`✅ Migrated ${docSnap.id} → users/${userId}/${subColl}/${docSnap.id}`);
      success++;
    } catch (err) {
      console.error(`❌ Failed to migrate ${docSnap.id}: ${err.message}`);
      errors++;
    }
  }

  console.log(`\n── Migration complete ──`);
  console.log(`   ✅ Migrated: ${success}`);
  console.log(`   ⚠️  Skipped:  ${skipped}`);
  console.log(`   ❌ Errors:   ${errors}`);
  console.log(`\nThe original top-level submissions collection has NOT been deleted.`);
  console.log(`Once you verify the data, you can delete it manually in the Firebase console.`);
}

migrate()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Fatal error:', err);
    process.exit(1);
  });
```

### File: `Code_Duel_B/script.js`

```javascript
/**
 * uploadQuestions.js
 * Uploads questions and test cases to Firestore exactly as they appear in questions_updated.json.
 *
 * IMPORTANT — newline handling:
 *   JSON stores newlines as the two-character escape sequence \n inside string values.
 *   Node.js JSON.parse() (used internally by require()) converts each \n escape into a
 *   real newline character (U+000A) in memory.
 *   The Firestore stringValue then contains actual newlines — which is exactly what the
 *   judge / compiler expects when reading multi-line stdin.
 *   No extra transformation is applied; strings are pushed byte-for-byte as parsed.
 */

const https = require("https");
const crypto = require("crypto");
const questions = require("./questions_updated.json");
const serviceAccount = require("./firebase-service-account.json");

const PROJECT_ID = serviceAccount.project_id;
const FIRESTORE_BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/default/documents`;

// ── JWT / Auth ────────────────────────────────────────────────────────────────

function base64url(buf) {
    return Buffer.from(buf)
        .toString("base64")
        .replace(/=/g, "")
        .replace(/\+/g, "-")
        .replace(/\//g, "_");
}

async function getAccessToken() {
    const now = Math.floor(Date.now() / 1000);
    const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const payload = base64url(
        JSON.stringify({
            iss: serviceAccount.client_email,
            sub: serviceAccount.client_email,
            aud: "https://oauth2.googleapis.com/token",
            iat: now,
            exp: now + 3600,
            scope:
                "https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/cloud-platform",
        })
    );
    const signingInput = `${header}.${payload}`;
    const sign = crypto.createSign("RSA-SHA256");
    sign.update(signingInput);
    sign.end();
    const signature = base64url(sign.sign(serviceAccount.private_key));
    const jwt = `${signingInput}.${signature}`;

    return new Promise((resolve, reject) => {
        const body = `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${jwt}`;
        const req = https.request(
            {
                hostname: "oauth2.googleapis.com",
                path: "/token",
                method: "POST",
                headers: {
                    "Content-Type": "application/x-www-form-urlencoded",
                    "Content-Length": Buffer.byteLength(body),
                },
            },
            (res) => {
                let data = "";
                res.on("data", (c) => (data += c));
                res.on("end", () => {
                    const json = JSON.parse(data);
                    if (json.access_token) resolve(json.access_token);
                    else reject(new Error(JSON.stringify(json)));
                });
            }
        );
        req.on("error", reject);
        req.write(body);
        req.end();
    });
}

// ── Firestore REST ────────────────────────────────────────────────────────────

function httpsRequest(method, url, token, body) {
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const bodyStr = body ? JSON.stringify(body) : null;
        const req = https.request(
            {
                hostname: parsed.hostname,
                path: parsed.pathname + parsed.search,
                method,
                headers: {
                    Authorization: `Bearer ${token}`,
                    "Content-Type": "application/json",
                    ...(bodyStr ? { "Content-Length": Buffer.byteLength(bodyStr) } : {}),
                },
            },
            (res) => {
                let data = "";
                res.on("data", (c) => (data += c));
                res.on("end", () => {
                    try {
                        resolve({ status: res.statusCode, body: JSON.parse(data) });
                    } catch {
                        resolve({ status: res.statusCode, body: data });
                    }
                });
            }
        );
        req.on("error", reject);
        if (bodyStr) req.write(bodyStr);
        req.end();
    });
}

/**
 * Convert a JS value to a Firestore Value.
 *
 * Key rules:
 *  - strings  → stringValue  (newlines inside are preserved as-is)
 *  - integers → integerValue (string representation required by Firestore)
 *  - floats   → doubleValue
 *  - arrays   → arrayValue   (Firestore forbids nested arrays, so inner arrays
 *                              are JSON-stringified into a stringValue)
 *  - objects  → mapValue
 */
function toFSValue(val, insideArray = false) {
    if (val === null || val === undefined) return { nullValue: null };
    if (typeof val === "boolean") return { booleanValue: val };
    if (typeof val === "number") {
        return Number.isInteger(val)
            ? { integerValue: String(val) }
            : { doubleValue: val };
    }
    if (typeof val === "string") return { stringValue: val };
    if (Array.isArray(val)) {
        if (insideArray) {
            // Firestore forbids arrays-inside-arrays: serialise as JSON string
            return { stringValue: JSON.stringify(val) };
        }
        return {
            arrayValue: { values: val.map((item) => toFSValue(item, true)) },
        };
    }
    if (typeof val === "object") {
        const fields = {};
        for (const [k, v] of Object.entries(val)) {
            fields[k] = toFSValue(v, false);
        }
        return { mapValue: { fields } };
    }
    return { stringValue: String(val) };
}

function toFSDoc(obj) {
    const fields = {};
    for (const [k, v] of Object.entries(obj)) {
        fields[k] = toFSValue(v);
    }
    return { fields };
}

async function setDoc(token, collection, docId, data) {
    const url = `${FIRESTORE_BASE}/${collection}/${docId}`;
    const res = await httpsRequest("PATCH", url, token, toFSDoc(data));
    if (res.status !== 200) {
        throw new Error(
            `HTTP ${res.status}: ${JSON.stringify(res.body?.error || res.body)}`
        );
    }
    return res.body;
}

// ── Slug ──────────────────────────────────────────────────────────────────────

function slugify(str) {
    return str
        .toLowerCase()
        .trim()
        .replace(/[^\w\s-]/g, "")
        .replace(/\s+/g, "-");
}

// ── Build test-case payload ───────────────────────────────────────────────────
//
// Each test case is stored as a Firestore MAP with these exact fields:
//   input           : stringValue  ← exact string from JSON; \n escape → real newline (U+000A)
//   output          : stringValue  ← exact string from JSON
//   explanation     : stringValue  ← human-readable explanation (sampleTestCases only)
//   structuredInput : mapValue     ← structured data (sampleTestCases only)
//
// hiddenTestCases only carry input + output.
// Strings are never modified — they are pushed exactly as Node.js parsed them from JSON.

function buildTestCaseMap(tc) {
    const fields = {
        input:  { stringValue: tc.input  },
        output: { stringValue: tc.output },
    };
    if (tc.structuredInput !== undefined) {
        fields.structuredInput = toFSValue(tc.structuredInput);
    }
    if (tc.explanation !== undefined) {
        fields.explanation = { stringValue: tc.explanation };
    }
    return { mapValue: { fields } };
}

function buildTestCasesDoc(q) {
    return {
        fields: {
            sampleTestCases: {
                arrayValue: {
                    values: (q.sampleTestCases || []).map(buildTestCaseMap),
                },
            },
            hiddenTestCases: {
                arrayValue: {
                    values: (q.hiddenTestCases || []).map(buildTestCaseMap),
                },
            },
        },
    };
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function uploadQuestions() {
    const FORCE = process.argv.includes("--force");

    console.log(`🔥 Project  : ${PROJECT_ID}`);
    console.log(`📦 Questions: ${questions.length}`);
    console.log(
        `🔄 Mode     : ${FORCE ? "FORCE UPDATE (overwrite all)" : "SAFE (skip existing)"}\n`
    );

    console.log("🔑 Getting access token...");
    const token = await getAccessToken();
    console.log("✅ Authenticated!\n");

    let uploaded = 0,
        updated = 0,
        skipped = 0,
        failed = 0;

    for (const q of questions) {
        const slug = slugify(q.name);

        try {
            // ── problems collection ──────────────────────────────────────────────
            await setDoc(token, "problems", slug, {
                title: q.name,
                difficulty: q.difficulty.toLowerCase(),
                rating: q.rating,
                description: q.description,
                constraints: q.constraints || {},
                inputFormat: q.inputFormat || [],
                outputFormat: q.outputFormat || [],
            });

            // ── problem_testcases collection (raw doc, NOT toFSDoc) ──────────────
            // We build the Firestore document manually so that each test case is a
            // proper MAP with stringValue fields — not a JSON blob.
            const tcUrl = `${FIRESTORE_BASE}/problem_testcases/${slug}`;
            const tcDoc = buildTestCasesDoc(q);
            const tcRes = await httpsRequest("PATCH", tcUrl, token, tcDoc);
            if (tcRes.status !== 200) {
                throw new Error(
                    `test-cases HTTP ${tcRes.status}: ${JSON.stringify(
                        tcRes.body?.error || tcRes.body
                    )}`
                );
            }

            console.log(`✅ Uploaded  "${q.name}" → ${slug}`);
            uploaded++;
        } catch (err) {
            console.error(`❌ Failed    "${q.name}": ${err.message}`);
            failed++;
        }
    }

    console.log("\n─────────────────────────────────");
    console.log(`✅ Uploaded : ${uploaded}`);
    console.log(`❌ Failed   : ${failed}`);
    console.log("─────────────────────────────────");
    process.exit(failed > 0 ? 1 : 0);
}

uploadQuestions().catch((err) => {
    console.error("\n💥 Fatal:", err.message);
    process.exit(1);
});
```

### File: `Code_Duel_B/server.js`

```javascript
const express = require("express");
const bodyParser = require("body-parser");
const submissionController = require("./controllers/submission.controller");

const app = express();

app.use(bodyParser.json());

app.post("/submit", submissionController.runSubmission);

app.listen(5000, () => {
    console.log("Judge server running on port 5000");
});
```

## 7. Authentication and Authorization

Authentication is enforced at two distinct boundaries:

### 7.1 Client-to-Backend Authentication (Firebase ID Token)
1. The React frontend authenticates via Firebase Auth (Google OAuth or email/password).
2. Client requests include the token in the `Authorization: Bearer <ID_TOKEN>` header.
3. `authenticateToken` middleware verifies the token with Firebase Admin SDK, attaching `{ uid, email, displayName }` to `req.user`.
4. Idempotent initialization occurs on `POST /api/users/init`, bootstrapping new accounts with 1000 base ELO and zeroed match counters.

### 7.2 Inter-Service Cryptographic Authentication (HMAC-SHA256)
Direct service-to-service calls (e.g. `Realtime_Server` -> `Code_Duel_B` and `Code_Duel_B` -> `Realtime_Server`) bypass client tokens and use HMAC signatures:
- **Headers**: `x-internal-timestamp`, `x-internal-nonce`, `x-internal-signature`.
- **Signed Payload**: `${timestamp}.${nonce}.${canonicalStringify(body)}`.
- **Signature**: HMAC-SHA256 computed with `INTERNAL_SECRET`.
- **Freshness**: Timestamps verified within ±60 seconds.
- **Replay Defense**: Nonces recorded in Redis with TTL (`SET key 1 EX 60 NX`).

## 8. Redis and Queue Integrations

The backend integrates with Redis for distributed rate limiting and BullMQ job processing:
- **Redis Client (`src/redis/client.js`)**: Standard ioredis connection supporting local redis and Upstash cloud TLS.
- **Submissions Persistence Worker (`src/queue/submissionWorker.js`)**: BullMQ worker listening on `submissions-persist`. Whenever the Compiler Server finishes judging user code, it dispatches a persistence job. This worker authoritatively commits code, verdict, metrics, and timestamps to Firestore.

### File: `Code_Duel_B/src/redis/client.js`

```javascript
let Redis;
try {
  Redis = require('ioredis');
} catch (e) {
  try {
    Redis = require('../../../Realtime_Server/node_modules/ioredis');
  } catch (e2) {
    try {
      Redis = require('../../../Compiler_Server/node_modules/ioredis');
    } catch (e3) {
      Redis = null;
    }
  }
}

require('dotenv').config();

let client = null;

if (Redis) {
  const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
  const tlsOptions = redisUrl.startsWith('rediss://') ? { tls: {} } : {};

  client = new Redis(redisUrl, {
    retryStrategy(times) {
      return Math.min(times * 100, 3000);
    },
    maxRetriesPerRequest: null,
    enableOfflineQueue: true,
    ...tlsOptions,
  });

  client.on('connect', () => {
    console.log('[redis] Code_Duel_B Redis connected');
  });

  client.on('error', (err) => {
    console.error('[redis] Code_Duel_B Redis error:', err.message);
  });
} else {
  console.warn('[redis] ioredis module not found; running without persistent Redis connection');
}

module.exports = client;
```

### File: `Code_Duel_B/src/queue/submissionWorker.js`

```javascript
const { Worker } = require('bullmq');
const { db } = require('../config/firebase');
const { FieldValue } = require('firebase-admin/firestore');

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
  connection = {
    host: process.env.REDIS_HOST || '127.0.0.1',
    port: Number(process.env.REDIS_PORT) || 6379,
  };
}

function submissionsColl(uid, matchType) {
  const subColl = matchType === 'private' ? 'privateSubmissions' : 'publicSubmissions';
  return db.collection('users').doc(uid).collection(subColl);
}

/**
 * Starts the BullMQ worker that listens on the "submissions-persist" queue.
 * Compiler Server pushes completed submission details here.
 * This worker authoritatively persists code, verdict, and execution metrics into Firestore.
 */
function startSubmissionWorker() {
  const worker = new Worker(
    'submissions-persist',
    async (job) => {
      const {
        userId,
        problemId,
        roomId,
        matchId,
        matchType = 'public',
        code = '',
        language = 'cpp',
        verdict = 'Unknown',
        status = null,
        passed = 0,
        total = 0,
        submitCount = 1,
        executionTime = null,
        compileError = null,
      } = job.data;

      if (!userId || !problemId) {
        console.warn(`[submissionWorker] ⚠️ Job ${job.id} skipped — missing userId or problemId`);
        return;
      }

      console.log(
        `[submissionWorker] 💾 Persisting submission for user=${userId} ` +
        `problem=${problemId} (${matchType}) verdict=${verdict} passed=${passed}/${total}`
      );

      const record = {
        userId,
        problemId,
        roomId:        roomId || matchId || null,
        matchId:       matchId || roomId || null,
        matchType:     matchType === 'private' ? 'private' : 'public',
        code:          code || '',
        language:      language || 'cpp',
        verdict,
        status:        status || verdict,
        passed:        Number(passed) || 0,
        total:         Number(total) || 0,
        submitCount:   Number(submitCount) || 1,
        executionTime: executionTime != null ? Number(executionTime) : null,
        compileError:  compileError || null,
        submittedAt:   FieldValue.serverTimestamp(),
      };

      // 1. Write to user subcollection
      const docRef = await submissionsColl(userId, record.matchType).add(record);

      // 2. Mirror to global submissions collection
      try {
        await db.collection('submissions').add(record);
      } catch (globalErr) {
        console.warn(`[submissionWorker] Warning mirroring to global submissions: ${globalErr.message}`);
      }

      console.log(`[submissionWorker] ✅ Submission saved: docId=${docRef.id} userId=${userId}`);
    },
    {
      connection,
      concurrency: 5,
    }
  );

  worker.on('failed', (job, err) => {
    console.error(`[submissionWorker] ❌ Job ${job?.id} failed: ${err.message}`);
  });

  worker.on('error', (err) => {
    console.error('[submissionWorker] Worker connection error:', err.message);
  });

  console.log('[submissionWorker] 🚀 Listening on "submissions-persist" queue (concurrency=5)');
  return worker;
}

module.exports = { startSubmissionWorker };
```

## 9. Relevant Frontend API Calls and React Code

The following verbatim extracts from the React frontend (`Code_Duel_F`) demonstrate how client components authenticate, query data, and trigger operations on `Code_Duel_B`:

### File: `Code_Duel_F/src/config/firebase.js`

```javascript
import { initializeApp } from "firebase/app";
import { getAuth, GoogleAuthProvider } from "firebase/auth";
import { getFirestore } from "firebase/firestore";

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
  measurementId: import.meta.env.VITE_FIREBASE_MEASUREMENT_ID,
};

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
export const db = getFirestore(app, "default");

export default app;
```

### File: `Code_Duel_F/src/context/AuthContext.jsx`

```jsx
import { createContext, useContext, useEffect, useState, useRef } from 'react';
import { onAuthStateChanged, signOut } from 'firebase/auth';
import { auth } from '../config/firebase';

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:4000';

const AuthContext = createContext(null);

/**
 * Calls the backend to create a users/{uid} document on first login.
 * No-ops silently on repeat logins. Fire-and-forget — never throws.
 */
async function initUserDocument(firebaseUser, username = '') {
  try {
    const idToken = await firebaseUser.getIdToken();
    await fetch(`${API_BASE}/api/users/init`, {
      method:  'POST',
      headers: { 
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${idToken}`
      },
      body: JSON.stringify({
        displayName: firebaseUser.displayName || '',
        photoURL:    firebaseUser.photoURL    || '',
        username:    username || '',
      }),
    });
  } catch (err) {
    console.warn('[AuthContext] initUserDocument failed:', err.message);
  }
}

export function AuthProvider({ children }) {
  const [user, setUser]     = useState(null);
  const [loading, setLoading] = useState(true);
  const pendingUsernameRef = useRef('');

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (firebaseUser) => {
      setUser(firebaseUser);
      setLoading(false);

      if (firebaseUser) {
        initUserDocument(firebaseUser, pendingUsernameRef.current);
        pendingUsernameRef.current = '';
      }
    });
    return unsubscribe;
  }, []);

  const logout = () => signOut(auth);

  // Expose a way for AuthPage to set username before sign-up
  const setPendingUsername = (u) => { pendingUsernameRef.current = u; };

  return (
    <AuthContext.Provider value={{ user, loading, logout, setPendingUsername }}>
      {children}
    </AuthContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be inside <AuthProvider>');
  return ctx;
}
```

### File: `Code_Duel_F/src/components/ProtectedRoute.jsx`

```jsx
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import codeDuelLogo from '../assets/code_duel_logo.png';
import { Loader2, Sword } from 'lucide-react';

/**
 * Wraps a route so only authenticated users can access it.
 * - While Firebase resolves the session → full-screen spinner
 * - Signed-out → redirect to /auth (preserving the intended URL)
 * - Signed-in  → render children
 */
export default function ProtectedRoute({ children }) {
  const { user, loading } = useAuth();
  const location = useLocation();

  if (loading) {
    return (
      <div className="min-h-screen bg-bg-space flex flex-col items-center justify-center gap-4">
        <div className="relative">
          <div className="absolute inset-0 rounded-full bg-brand-purple/20 blur-2xl animate-ping" />
          <img src={codeDuelLogo} alt="CodeDuel Logo" className="w-12 h-12 object-contain relative z-10 animate-float" />
        </div>
        <Loader2 size={20} className="animate-spin text-brand-violet" />
        <p className="text-xs font-semibold text-white/30 tracking-widest uppercase">
          Authenticating…
        </p>
      </div>
    );
  }

  if (!user) {
    return <Navigate to="/auth" state={{ from: location }} replace />;
  }

  return children;
}
```

### File: `Code_Duel_F/src/App.jsx`

```jsx
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider } from './context/AuthContext';
import ProtectedRoute from './components/ProtectedRoute';
import LandingPage from './pages/LandingPage';
import AuthPage from './pages/AuthPage';
import DuelPage from './pages/DuelPage';
import SubmissionsPage from './pages/SubmissionsPage';
import RoomPage from './pages/RoomPage';
import ResultsPage from './pages/ResultsPage';
import PracticePage from './pages/PracticePage';
import MatchmakingPage from './pages/MatchmakingPage';
import MatchHistoryPage from './pages/MatchHistoryPage';
import ArenaPage from './pages/ArenaPage';
import ProfilePage from './pages/ProfilePage';
import ClashNowPage from './pages/ClashNowPage';
import FriendsPage from './pages/FriendsPage';
import NotFoundPage from './pages/NotFoundPage';


export default function App() {
  return (
    <AuthProvider>
      <BrowserRouter>
        <Routes>
          {/* Public routes */}
          <Route path="/"                        element={<LandingPage />} />
          <Route path="/auth"                    element={<AuthPage />} />
          <Route path="/practice"               element={<PracticePage />} />
          <Route path="/profile/:uid"           element={<ProfilePage />} />
          <Route path="/users/:uid"             element={<ProfilePage />} />
          <Route path="/cod3duel/profile/:uid"  element={<ProfilePage />} />

          {/* Protected routes — must be signed in */}
          {/* Match results — reads from matches/{matchId} collection */}
          <Route
            path="/match/:matchId/results"
            element={
              <ProtectedRoute>
                <ResultsPage />
              </ProtectedRoute>
            }
          />
          {/* Legacy results route — rooms no longer hold result data; redirect home */}
          <Route path="/room/:roomId/results" element={<Navigate to="/" replace />} />
          <Route
            path="/room/:roomId"
            element={
              <ProtectedRoute>
                <RoomPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/duel/:roomId"
            element={
              <ProtectedRoute>
                <DuelPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/duel"
            element={
              <ProtectedRoute>
                <DuelPage />
              </ProtectedRoute>
            }
          />

          <Route
            path="/submissions"
            element={
              <ProtectedRoute>
                <SubmissionsPage />
              </ProtectedRoute>
            }
          />

          <Route
            path="/matchmaking"
            element={
              <ProtectedRoute>
                <MatchmakingPage />
              </ProtectedRoute>
            }
          />

          <Route
            path="/arena"
            element={
              <ProtectedRoute>
                <ArenaPage />
              </ProtectedRoute>
            }
          />

          <Route
            path="/matches"
            element={
              <ProtectedRoute>
                <MatchHistoryPage />
              </ProtectedRoute>
            }
          />

          <Route
            path="/clash"
            element={
              <ProtectedRoute>
                <ClashNowPage />
              </ProtectedRoute>
            }
          />

          <Route
            path="/friends"
            element={
              <ProtectedRoute>
                <FriendsPage />
              </ProtectedRoute>
            }
          />

          {/* Catch-all — themed 404 */}
          <Route path="*" element={<NotFoundPage />} />

        </Routes>
      </BrowserRouter>
    </AuthProvider>
  );
}
```

### File: `Code_Duel_F/src/hooks/useProblem.js`

```javascript
/**
 * useProblem — fetches a problem from the backend API
 *
 * - If problemId is provided → GET /api/problems/:problemId
 * - If problemId is null/undefined → GET /api/problems/random
 *
 * hiddenTestCases are NEVER returned by the backend.
 *
 * Returned shape:
 * {
 *   id, title, difficulty, rating, topic,
 *   description, constraints, inputFormat, outputFormat,
 *   sampleTestCases: [{ input, output, explanation? }]
 * }
 */

import { useState, useEffect } from 'react';

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:4000';

/**
 * @param {string|null|undefined} problemId
 *   Pass null/undefined to fetch a random problem via GET /api/problems/random.
 *
 * @param {boolean} [skip=false]
 *   When true, the fetch is suppressed (e.g. while waiting for a room to resolve
 *   its problemId from Firestore). Loading stays true.
 *
 * @param {number} [refetchKey=0]
 *   Increment this to force a fresh fetch even when problemId hasn't changed.
 *   Useful in Practice mode: keep problemId=undefined and bump refetchKey to get
 *   a new random problem each time.
 *
 * @returns {{ problem: object|null, loading: boolean, error: string|null }}
 */
export function useProblem(problemId, skip = false, refetchKey = 0) {
  const [problem, setProblem] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError]     = useState(null);

  useEffect(() => {
    if (skip) {
      setLoading(true);
      return;
    }
    let cancelled = false;

    async function fetchProblem() {
      setLoading(true);
      setError(null);
      setProblem(null);

      // Use /random when no specific ID is provided
      const url = problemId
        ? `${API_BASE}/api/problems/${problemId}`
        : `${API_BASE}/api/problems/random`;

      console.log('[useProblem] problemId received:', problemId);
      console.log('[useProblem] fetching URL:', url);

      try {
        const res = await fetch(url);

        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.error || `HTTP ${res.status}`);
        }

        const data = await res.json();
        console.log('[useProblem] data received:', data);

        if (!cancelled) {
          setProblem(data);
        }
      } catch (err) {
        console.error('[useProblem] fetch error:', err.message, '| URL was:', url);
        if (!cancelled) {
          setError(err.message || 'Failed to load problem');
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }

    fetchProblem();

    return () => {
      cancelled = true;
    };
    // refetchKey is intentionally included so callers can force a re-fetch
    // (e.g. Practice "Shuffle" button) without changing problemId.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [problemId, skip, refetchKey]);

  return { problem, loading, error };
}
```

### File: `Code_Duel_F/src/components/Header.jsx`

**Backend Health Check (GET /api/health)**

```jsx
import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import {
  Sparkles, Sword, ArrowRight, Zap, Lock,
  Plus, Hash, Loader2, Globe, ChevronRight
} from 'lucide-react';
import BattlePreview from './BattlePreview';

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:4000';



// ─── Header ───────────────────────────────────────────────────────────────────
export default function Header({ onStartDuel }) {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [backendStatus, setBackendStatus] = useState('checking');

  useEffect(() => {
    let isMounted = true;

    const checkBackend = async () => {
      try {
        const res = await fetch(`${API_BASE}/api/health`, { cache: 'no-store' });
        const data = await res.json().catch(() => ({}));

        if (!isMounted) return;

        setBackendStatus(res.ok && data?.status === 'UP' ? 'online' : 'offline');
      } catch (error) {
        if (!isMounted) return;
        setBackendStatus('offline');
      }
    };

    checkBackend();
    const interval = setInterval(checkBackend, 30000);

    return () => {
      isMounted = false;
      clearInterval(interval);
    };
  }, []);
```

### File: `Code_Duel_F/src/components/Navbar.jsx`

**User Profile Synchronization (GET /api/users/:uid)**

```jsx
  useEffect(() => {
    if (!user) {
      setProfile(null);
      return;
    }
    const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:4000';
    const loadProfile = async () => {
      try {
        const res = await fetch(`${API_BASE}/api/users/${user.uid}`);
        if (res.ok) {
          const data = await res.json();
          setProfile(data);
        }
      } catch (err) {
        console.warn('Navbar profile sync failed:', err.message);
      }
    };
    
    loadProfile();
    // Listen to visibility or route changes to refresh stats
    const interval = setInterval(loadProfile, 10000);
    return () => clearInterval(interval);
  }, [user, location.pathname]);

  // Click outside to close dropdown
  useEffect(() => {
    function handleClickOutside(event) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target)) {
        setDropdownOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const handleLogout = async () => {
    try {
      setDropdownOpen(false);
      await logout();
      navigate('/');
    } catch (err) {
      console.error('Logout failed:', err.message);
    }
```

### File: `Code_Duel_F/src/pages/AuthPage.jsx`

**Username Uniqueness Validation & Auth Initialization (GET /api/users/check-username/:username & /api/users/init)**

```jsx
  const [checkingUsername, setCheckingUsername] = useState(false);
  const [animating, setAnimating] = useState(false);
  const debounceRef = useRef(null);

  const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:4000';

  const switchMode = (next) => {
    if (next === mode) return;
    setAnimating(true);
    setTimeout(() => {
      setMode(next);
      setError(null);
      setUsernameError('');
      setUsernameAvail(null);
      setAnimating(false);
    }, 220);
  };

  const validateUsername = (val) => {
    if (!val) return 'Username is required.';
    if (val.length < 3) return 'At least 3 characters.';
    if (val.length > 20) return 'Max 20 characters.';
    if (!/^[a-z0-9_]+$/.test(val)) return 'Only lowercase letters, numbers, and underscores.';
    return '';
  };

  // Debounced availability check
  const checkAvailability = useCallback((val) => {
    clearTimeout(debounceRef.current);
    setUsernameAvail(null);
    if (validateUsername(val)) return; // only check if format is valid
    setCheckingUsername(true);
    debounceRef.current = setTimeout(async () => {
      try {
        const res = await fetch(`${API_BASE}/api/users/check-username/${encodeURIComponent(val)}`);
        const data = await res.json();
        setUsernameAvail(data.available);
        if (data.available === false) {
          setUsernameError('Username already taken.');
        } else {
          setUsernameError('');
        }
      } catch {
        setUsernameAvail(null); // network error — let backend decide at submit
      } finally {
        setCheckingUsername(false);
      }
    }, 600);
  }, [API_BASE]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      if (mode === 'signup') {
        const uErr = validateUsername(username);
        if (uErr) { setUsernameError(uErr); setLoading(false); return; }
        // Block if we already know it's taken
        if (usernameAvail === false) {
          setUsernameError('Username already taken. Please choose another.');
          setLoading(false);
          return;
        }
        // Final availability check right before account creation
        const checkRes = await fetch(`${API_BASE}/api/users/check-username/${encodeURIComponent(username)}`);
        const checkData = await checkRes.json();
        if (!checkData.available) {
          setUsernameError('Username just got taken! Please choose another.');
          setUsernameAvail(false);
          setLoading(false);
          return;
        }
        // Store username so AuthContext can pass it to /api/users/init
        setPendingUsername(username.trim());
        const cred = await createUserWithEmailAndPassword(auth, email, password);
        if (username.trim()) {
          await updateProfile(cred.user, { displayName: username.trim() });
        }
      } else {
        await signInWithEmailAndPassword(auth, email, password);
      }
    } catch (err) {
      setError(friendlyError(err.code));
    } finally {
      setLoading(false);
    }
  };

  /* ── Google sign-in ── */
  const handleGoogle = async () => {
    setError(null);
    setLoading(true);
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      setError(friendlyError(err.code));
    } finally {
      setLoading(false);
    }
  };
```

### File: `Code_Duel_F/src/pages/LandingPage.jsx`

**Leaderboard Retrieval & Room Creation (GET /api/users/leaderboard & POST /api/rooms/create)**

```jsx
  const [leaderboard, setLeaderboard] = useState([]);
  const [lbLoading,   setLbLoading]   = useState(false);

  useEffect(() => {
    const load = async () => {
      setLbLoading(true);
      try {
        const res = await fetch(`${API_BASE}/api/users/leaderboard`);
        if (res.ok) setLeaderboard(await res.json());
      } catch { /* silent */ }
      finally { setLbLoading(false); }
    };
    load();
  }, []);

  const handleStartDuel = async () => {
    if (!user) { navigate('/auth', { state: { from: { pathname: '/' } } }); return; }
    try {
      const idToken  = await user.getIdToken();
      const res      = await fetch(`${API_BASE}/api/rooms/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` }
      });
      if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.message || `HTTP ${res.status}`); }
      const data = await res.json();
      navigate(`/room/${data.roomId}`);
    } catch (err) { alert('Failed to create room: ' + err.message); }
  };
```

### File: `Code_Duel_F/src/pages/ArenaPage.jsx`

**User Statistics & Global Leaderboard Queries (GET /api/users/:uid & GET /api/users/leaderboard)**

```jsx

  // Modal profile player
  const [modalPlayer, setModalPlayer] = useState(null);
  const [loadingMod,  setLoadingMod]  = useState(false);

  const fetchUserProfile = useCallback(async () => {
    if (!user) return;
    setLoadingPr(true);
    try {
      const res = await fetch(`${API_BASE}/api/users/${user.uid}`);
      if (res.ok) setProfile(await res.json());
    } catch { /* silent */ }
    finally { setLoadingPr(false); }
  }, [user]);

  const fetchLeaderboard = useCallback(async () => {
    setLoadingLdb(true);
    try {
      const res = await fetch(`${API_BASE}/api/users/leaderboard`);
      if (res.ok) setLeaderboard(await res.json());
    } catch { /* silent */ }
    finally { setLoadingLdb(false); }
  }, []);

  const openPlayerModal = async (uid) => {
    setLoadingMod(true);
    try {
      const res = await fetch(`${API_BASE}/api/users/${uid}`);
      if (res.ok) setModalPlayer(await res.json());
    } catch { /* silent */ }
    finally { setLoadingMod(false); }
  };

  useEffect(() => {
    if (!user) { navigate('/auth', { replace: true }); return; }
    fetchUserProfile();
    fetchLeaderboard();
  }, [user, fetchUserProfile, fetchLeaderboard]);

  const plPlayed   = profile?.matchesPlayedPublic ?? 0;
  const plWon      = profile?.matchesWonPublic ?? 0;
```

### File: `Code_Duel_F/src/pages/ProfilePage.jsx`

**Profile Updates & Friend Requests (GET/PATCH /api/users/profile & POST /api/users/friends/request)**

```jsx
  const debounceRef = useRef(null);

  useEffect(() => {
    const load = async () => {
      setLoading(true); setNotFound(false);
      try {
        const res = await fetch(`${API_BASE}/api/users/${uid}`);
        if (res.status === 404) { setNotFound(true); return; }
        if (!res.ok) throw new Error('fetch failed');
        setProfile(await res.json());
      } catch { setNotFound(true); }
      finally { setLoading(false); }
    };
    load();
  }, [uid]);
  // ── Username availability check (debounced 600ms) ──
  const validateUFmt = (v) => {
    if (!v) return 'Required.';
    if (v.length < 3) return 'At least 3 characters.';
    if (v.length > 20) return 'Max 20 characters.';
    if (!/^[a-z0-9_]+$/.test(v)) return 'Only a-z, 0-9, _';
    return '';
  };

  const checkUAvail = useCallback((val) => {
    clearTimeout(debounceRef.current);
    setUAvail(null);
    const fmt = validateUFmt(val);
    if (fmt) return;
    if (val === profile?.username) { setUAvail(true); return; } // unchanged
    setUChecking(true);
    debounceRef.current = setTimeout(async () => {
      try {
        const r = await fetch(`${API_BASE}/api/users/check-username/${encodeURIComponent(val)}`);
        const d = await r.json();
        setUAvail(d.available);
        if (!d.available) setUFmtErr('Username already taken.');
        else setUFmtErr('');
      } catch { setUAvail(null); }
      finally { setUChecking(false); }
    }, 600);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile?.username]);

  // ── Save handler ──
  const saveProfile = async () => {
    const fmt = validateUFmt(editUsername);
    if (fmt) { setUFmtErr(fmt); return; }
    if (uAvail === false) { setEditError('Username already taken.'); return; }

    setEditSaving(true); setEditError(''); setEditSuccess('');
    try {
      const tok = await user.getIdToken();
      const res = await fetch(`${API_BASE}/api/users/profile`, {
        method:  'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({
          displayName: editName.trim() || undefined,
          username:    editUsername    || undefined,
        }),
      });
      const data = await res.json();
      if (res.status === 409) { setEditError('Username already taken.'); return; }
      if (!res.ok) { setEditError(data.error || 'Save failed.'); return; }
      // Update local profile state
      setProfile(p => ({ ...p, ...data.updated }));
      setEditSuccess('Profile updated!');
      setTimeout(() => { setEditOpen(false); setEditSuccess(''); }, 1500);
    } catch (err) {
      setEditError(err.message || 'Network error.');
    } finally {
      setEditSaving(false);
    }
  };

  useEffect(() => {
    if (!user || isOwnProfile) return;
    const load = async () => {
      try {
        const tok = await user.getIdToken();
        const h   = { Authorization: `Bearer ${tok}` };
        const [fRes, pRes] = await Promise.all([
          fetch(`${API_BASE}/api/users/friends`,         { headers: h }),
          fetch(`${API_BASE}/api/users/friends/pending`, { headers: h }),
        ]);
        if (fRes.ok) setFriends((await fRes.json()).map(f => f.uid));
        if (pRes.ok) setPending((await pRes.json()).map(r => r.fromUid));
      } catch { /* silent */ }
    };
    load();
  }, [user, uid]);

  const sendRequest = async () => {
    if (!user) { navigate('/auth'); return; }
    setSending(true); setFriendMsg('');
    try {
      const tok = await user.getIdToken();
      const res = await fetch(`${API_BASE}/api/users/friends/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ email: profile.email })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed');
      setFriendMsg('✓ Request sent!');
      setPending(p => [...p, uid]);
    } catch (err) { setFriendMsg(err.message); }
    finally { setSending(false); }
  };

  if (loading) return (
```

### File: `Code_Duel_F/src/pages/FriendsPage.jsx`

**Friend List, Invitations & Accept/Decline (GET/POST /api/users/friends/*)**

```jsx
  const fetchUserProfile = async () => {
    if (!user) return;
    try {
      const res = await fetch(`${API_BASE}/api/users/${user.uid}`);
      if (res.ok) setUserProfile(await res.json());
    } catch { /* silent */ }
  };

  const fetchFriendsAndRequests = useCallback(async () => {
    if (!user) return;
    setLoading(true);
    try {
      const tok = await user.getIdToken();
      const headers = { Authorization: `Bearer ${tok}` };
      
      const [friendsRes, pendingRes] = await Promise.all([
        fetch(`${API_BASE}/api/users/friends`, { headers }),
        fetch(`${API_BASE}/api/users/friends/pending`, { headers })
      ]);
      
      if (friendsRes.ok) setFriends(await friendsRes.json());
      if (pendingRes.ok) setPendingRequests(await pendingRes.json());
    } catch (err) {
      console.error('Failed to sync friends & requests:', err);
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    if (!user) { navigate('/auth', { replace: true }); return; }
    fetchUserProfile();
    fetchFriendsAndRequests();
  }, [user, fetchFriendsAndRequests]);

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

  const sendFriendRequest = async (e) => {
    e.preventDefault();
    if (!emailInput.trim()) return;
    setSendingReq(true);
    setRequestMsg({ type: '', text: '' });

    try {
      const tok = await user.getIdToken();
      const res = await fetch(`${API_BASE}/api/users/friends/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ email: emailInput.trim() })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to send request');

      setRequestMsg({ type: 'success', text: 'Friend request sent successfully!' });
      setEmailInput('');
      fetchFriendsAndRequests();
    } catch (err) {
      setRequestMsg({ type: 'error', text: err.message });
    } finally {
      setSendingReq(false);
    }
  };

  const acceptRequest = async (fromUid) => {
    try {
      const tok = await user.getIdToken();
      const res = await fetch(`${API_BASE}/api/users/friends/accept`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ fromUid })
      });
      if (res.ok) {
        fetchFriendsAndRequests();
      } else {
        const d = await res.json();
        alert('Error: ' + d.error);
      }
    } catch (err) {
      console.error('Failed to accept request:', err);
    }
  };

  const declineRequest = async (fromUid) => {
    try {
      const tok = await user.getIdToken();
      const res = await fetch(`${API_BASE}/api/users/friends/decline`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ fromUid })
      });
      if (res.ok) fetchFriendsAndRequests();
    } catch (err) {
      console.error('Failed to decline request:', err);
    }
  };

  const removeFriend = async (friendId) => {
    if (!window.confirm('Are you sure you want to remove this friend?')) return;
    try {
      const tok = await user.getIdToken();
      const res = await fetch(`${API_BASE}/api/users/friends/remove`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ friendId })
      });
      if (res.ok) fetchFriendsAndRequests();
    } catch (err) {
      console.error('Failed to remove friend:', err);
    }
  };

  // Challenge friend: create room → socket notification → navigate to room
```

### File: `Code_Duel_F/src/pages/ClashNowPage.jsx`

**Private Lobby Creation & Join by Code (POST /api/rooms/create & POST /api/rooms/join)**

```jsx
  const createRoom = async () => {
    setCreatingRoom(true);
    setPrivateError('');
    try {
      const tok = await user.getIdToken();
      const res = await fetch(`${API_BASE}/api/rooms/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` }
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      navigate(`/room/${data.roomId}`);
    } catch (err) {
      setPrivateError(err.message);
    } finally {
      setCreatingRoom(false);
    }
  };

  const joinRoom = async (e) => {
    e.preventDefault();
    if (!roomCode.trim()) return;
    setJoiningRoom(true);
    setPrivateError('');
    try {
      const tok = await user.getIdToken();
      const res = await fetch(`${API_BASE}/api/rooms/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ roomCode: roomCode.trim() })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Room not found.');
      navigate(`/room/${data.roomId}`);
    } catch (err) {
      setPrivateError(err.message);
    } finally {
      setJoiningRoom(false);
    }
  };

  // Challenge a friend: create room → send socket challenge → navigate to room
  const challengeFriend = async (friend) => {
```

### File: `Code_Duel_F/src/pages/RoomPage.jsx`

**Room Join & Firestore Live Synchronization (POST /api/rooms/join & onSnapshot)**

```jsx
  // API URL
  const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:4000';

  // Subscribe to Firestore room document
  useEffect(() => {
    if (!roomId) return;

    setLoading(true);
    const roomRef = doc(db, 'rooms', roomId);
    
    const unsubscribe = onSnapshot(
      roomRef,
      (snapshot) => {
        if (!snapshot.exists()) {
          setError('Room not found or has been deleted.');
          setLoading(false);
          return;
        }

        const data = snapshot.data();
        setRoom(data);
        setLoading(false);

        // Auto-navigate to duel arena if match starts
        if (data.status === 'active') {
          navigate(`/duel/${roomId}`);
        }
      },
      (err) => {
        console.error('[RoomPage] Firestore listener error:', err);
        setError('Failed to connect to room channel.');
        setLoading(false);
      }
    );

    return unsubscribe;
  }, [roomId, navigate]);

  // Handle 5-minute lobby expiration countdown
  useEffect(() => {
    const participantsCount = Object.keys(room?.participants || {}).length;
    if (!room?.createdAt || participantsCount > 1) {
      if (participantsCount > 1) {
        setTimeLeft(0); // Stop countdown once another player joins
      }
      return;
    }

    const interval = setInterval(async () => {
      const createdAtMs = room.createdAt.toMillis ? room.createdAt.toMillis() : Date.now();
      const expiresAtMs = createdAtMs + 5 * 60 * 1000; // 5 minutes expiration
      const secLeft = Math.max(0, Math.floor((expiresAtMs - Date.now()) / 1000));

      setTimeLeft(secLeft);

      if (secLeft <= 0) {
        clearInterval(interval);
        
        // Creator cleans up the expired room in Firestore
        if (user && user.uid === room.creatorId && participantsCount === 1) {
          try {
            await deleteDoc(doc(db, 'rooms', roomId));
            console.log(`[RoomPage] Room ${roomId} deleted due to expiration.`);
          } catch (err) {
            console.error('Failed to auto-delete expired room:', err);
          }
        }
        alert('Lobby expired. No opponent joined within 5 minutes.');
        navigate('/');
      }
    }, 1000);

    return () => clearInterval(interval);
  }, [room?.createdAt, room?.participants, room?.creatorId, user, roomId, navigate]);

  // Fetch profiles for all participants
  useEffect(() => {
    const uids = Object.keys(room?.participants || {});
    if (uids.length === 0) return;

    async function fetchProfiles() {
      const fetched = { ...profiles };
      let changed = false;
      await Promise.all(
        uids.map(async (uid) => {
          if (fetched[uid]) return; // already fetched
          changed = true;
          try {
            const res = await fetch(`${API_BASE}/api/users/${uid}`);
            if (res.ok) {
              const data = await res.json();
              fetched[uid] = data;
            } else {
              fetched[uid] = { displayName: `Player (${uid.slice(0, 6)})` };
            }
          } catch (err) {
            console.warn(`Failed to resolve profile for ${uid}:`, err);
            fetched[uid] = { displayName: 'Player' };
          }
        })
      );
      if (changed) {
        setProfiles(fetched);
      }
    }

    fetchProfiles();
  }, [room?.participants, API_BASE]);

  // Copy roomCode to clipboard
  const handleCopyCode = () => {
    if (!room?.roomCode) return;
    navigator.clipboard.writeText(room.roomCode);
```

### File: `Code_Duel_F/src/pages/DuelPage.jsx`

**Match Completion & ELO Rating Trigger (POST /api/matches/complete)**

```jsx

        // Trigger ELO update (fire-and-forget)
        const survivorId = isDraw ? null : winnerId;
        const defeatedId = isDraw ? null : user.uid;
        if (survivorId && defeatedId) {
          const idToken = await user.getIdToken();
          fetch(`${API_BASE}/api/matches/complete`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${idToken}` },
            body: JSON.stringify({
              matchId: matchRef.id,
              roomId,
              matchType,
              isDraw: false,
              player1Id: survivorId,
              player2Id: defeatedId,
              winnerId: survivorId,
              loserId: defeatedId,
            }),
          }).catch((e) => console.warn('[DuelPage] ELO trigger failed (non-fatal):', e.message));
        } else if (isDraw) {
          const idToken = await user.getIdToken();
          fetch(`${API_BASE}/api/matches/complete`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${idToken}` },
            body: JSON.stringify({
              matchId: matchRef.id,
              roomId,
              matchType,
              isDraw: true,
              player1Id: allPlayerIds[0],
              player2Id: allPlayerIds[1] ?? allPlayerIds[0],
            }),
          }).catch((e) => console.warn('[DuelPage] ELO trigger failed (non-fatal):', e.message));
        }
      } else {
```

### File: `Code_Duel_F/src/pages/ResultsPage.jsx`

**Match Results & Participant Profile Retrieval (GET /api/users/:uid & matches collection)**

```jsx
  // Fetch profiles for all participants
  useEffect(() => {
    if (!match?.participantIds?.length) return;
    async function fetchProfiles() {
      const fetched = {};
      await Promise.all(
        match.participantIds.map(async (uid) => {
          try {
            const res = await fetch(`${API_BASE}/api/users/${uid}`);
            fetched[uid] = res.ok ? await res.json() : { displayName: `Player (${uid.slice(0, 6)})` };
          } catch {
            fetched[uid] = { displayName: 'Player' };
          }
        })
      );
      setProfiles(fetched);
    }
    fetchProfiles();
  }, [match?.participantIds]);
```

### File: `Code_Duel_F/src/pages/MatchHistoryPage.jsx`

**Historical Matches Query (GET /api/matches?matchType=...&limit=30)**

```jsx
  // Fetch matches for the active tab
  useEffect(() => {
    if (!user || matches[tab] !== null) return;

    const fetchMatches = async () => {
      setLoading((l) => ({ ...l, [tab]: true }));
      try {
        const idToken = await user.getIdToken();
        const res = await fetch(`${API_BASE}/api/matches?matchType=${tab}&limit=30`, {
          headers: { Authorization: `Bearer ${idToken}` },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        setMatches((m) => ({ ...m, [tab]: data }));

        // Collect all opponent IDs for profile fetch
        const opponentIds = new Set();
        data.forEach((match) => {
          (match.participantIds || []).forEach((id) => {
            if (id !== user.uid) opponentIds.add(id);
          });
        });

        // Fetch missing profiles
        const newProfiles = {};
        await Promise.all(
          [...opponentIds].map(async (uid) => {
            if (profiles[uid]) return;
            try {
              const r = await fetch(`${API_BASE}/api/users/${uid}`);
              if (r.ok) newProfiles[uid] = await r.json();
            } catch { /* ignore */ }
          })
        );
        if (Object.keys(newProfiles).length > 0) {
          setProfiles((p) => ({ ...p, ...newProfiles }));
        }
      } catch (err) {
        console.error('[MatchHistory] fetch error:', err.message);
        setMatches((m) => ({ ...m, [tab]: [] }));
      } finally {
        setLoading((l) => ({ ...l, [tab]: false }));
      }
    };

    fetchMatches();
  }, [tab, user, matches]);

  // Fetch user stats
  useEffect(() => {
    if (!user) return;
    fetch(`${API_BASE}/api/users/${user.uid}`)
      .then((r) => r.ok ? r.json() : null)
      .then((data) => { if (data) setUserStats(data); })
      .catch(() => {});
  }, [user]);
```

### File: `Code_Duel_F/src/pages/SubmissionsPage.jsx`

**User Submissions History Query (GET /api/submissions)**

```jsx
    if (!user) return;
    let cancelled = false;

    async function load() {
      setLoading(true);
      setError(null);
      try {
        const idToken = await user.getIdToken();
        const res  = await fetch(`${API_BASE}/api/submissions`, {
          headers: {
            'Authorization': `Bearer ${idToken}`
          }
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        if (!cancelled) setSubmissions(Array.isArray(data) ? data : []);
      } catch (err) {
        if (!cancelled) setError(err.message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    load();
    return () => { cancelled = true; };
  }, [user, refreshKey]);
```

## 10. Inter-Service Communication

The backend communicates with the other services across well-defined boundaries:

1. **Realtime Server to Backend (Room Creation & Rating Updates)**:
   - `POST /api/rooms/create-internal`: Matchmaker creates a private room for matched players with an idempotency key (`matchAttemptId`).
   - `POST /api/users/update-ratings-internal`: Realtime Server's ELO worker commits calculated ratings and increments match counts.
   - `POST /internal/rooms/:roomId/disconnect`: Realtime Server notifies backend of player socket disconnect, starting 30s grace period.
   - `POST /internal/rooms/:roomId/disconnect-timeout`: Realtime Server terminates match if disconnected player fails to reconnect.

2. **Backend to Realtime Server (Match Result Enqueueing)**:
   - `POST /internal/match-result` on Realtime Server: When a match is completed via `POST /api/matches/complete`, the backend enqueues a job into the Realtime Server's BullMQ `match-results` queue.

3. **Compiler Server to Backend (Submission Persistence)**:
   - Compiler Server delegates persistence to the BullMQ `submissions-persist` queue, consumed by `submissionWorker.js` on the Backend.
