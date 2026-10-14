# 📘 Realtime Server — Comprehensive Technical Notes & Architecture Reference

A microservice built with **Node.js, Express, Socket.IO, Redis (ioredis), and BullMQ** for real-time matchmaking, live code submission streaming, presence tracking, and asynchronous ELO rating updates.

---

## 🏛️ System Architecture Overview

```
                      ┌─────────────────────────────────────────────────────────┐
                      │                    REALTIME SERVER                      │
                      │                                                         │
  [Clients / UI] ───> │ 1. WebSocket Layer (Socket.IO)                         │
     (Browser)        │    - Tracks online users (online_users in Redis)        │
                      │    - Manages 1v1 challenges and queue joins             │
                      │                                                         │
                      │ 2. Matchmaking Engine                                   │
                      │    - Sorted Set by ELO (matchmaking_queue in Redis)     │
                      │    - Atomic 2-player pairing via Lua Scripts            │
                      │    - Calls Backend API to create match rooms            │
                      │                                                         │
                      │ 3. BullMQ Producer & Workers                            │
                      │    - submissions queue (sends code to judges)           │
                      │    - results queue worker (streams test results to UI)  │
                      │    - match-results queue worker (calculates ELO)        │
                      └────────────────────────────┬────────────────────────────┘
                                                   │
                         ┌─────────────────────────┴─────────────────────────┐
                         │                                                   │
                         ▼                                                   ▼
             ┌───────────────────────┐                           ┌───────────────────────┐
             │     Redis Engine      │                           │     Main Backend      │
             │ (Data, Queues, Lua)   │                           │ (Firestore / Database)│
             └───────────────────────┘                           └───────────────────────┘
```

---

## 📂 File-by-File Breakdown & Code Explanation

---

### 1. `redis/client.js` — Shared Operational Redis Client
* **Purpose**: Centralized `ioredis` instance for fast, non-blocking operational Redis commands.
* **Key Features & Code Logic**:
  * **TLS / Cloud Support**: Automatically detects `rediss://` endpoints (like Upstash) and sets `{ tls: {} }`.
  * **Connection Retry Strategy**: Employs an incremental reconnect backoff: `Math.min(times * 100, 3000)` ms.
  * **Usage**: Shared by Socket.IO presence management (`hset`, `hget`, `hdel`), matchmaking queue (`zadd`, `zrange`, `zrem`), and health checks (`ping`).

---

### 2. `src/index.js` — Server Bootstrap, Health & HTTP Endpoints
* **Purpose**: Main server entry point.
* **Key Features & Code Logic**:
  * **CORS Configuration**: Restricts origins to trusted frontends (`localhost`, `vercel`, `netlify`).
  * **Health Check (`GET /health`)**: Verifies server uptime and checks Redis connectivity via `redisClient.ping()`.
  * **Internal Endpoint (`POST /internal/match-result`)**:
    * Protected by `x-internal-secret` header.
    * Called by the main backend when a game concludes.
    * Uses `addMatchResultJob(...)` to asynchronously enqueue an ELO update without blocking the HTTP response.
  * **Graceful Shutdown**:
    * Handles `SIGTERM` / `SIGINT`.
    * Stops matchmaker loop (`stopMatchmaker()`), closes all client sockets (`io.close()`), closes BullMQ workers (`worker.close()`), and quits Redis (`redisClient.quit()`).
    * Includes a **5-second hard timeout kill-switch** to prevent lingering connections from hanging the process.

---

### 3. `src/socket/index.js` — WebSocket Events & User Presence
* **Purpose**: Manages real-time client socket connections, user registrations, and invitations.
* **Event Handlers**:
  * **`connection` (`io.on`)**: Global event fired when a new client connects.
  * **`register` (`socket.on`)**:
    * Maps `userId -> socket.id` in Redis hash `online_users` using `HSET`.
    * Adds the socket to a private room: `socket.join(userId)`.
    * Stores mapping in local memory `socketToUser` map.
  * **`join-queue`**: Adds player to Redis Sorted Set via `joinQueue(userId, rating)` and kicks off the matchmaking loop with `checkAndStart(io)`.
  * **`leave-queue`**: Removes player from the queue via `leaveQueue(userId)`.
  * **`send-challenge` / `decline-challenge`**: Routes 1v1 direct friend battle invitations using `io.to(toUserId).emit(...)`.
  * **`disconnect`**:
    * Auto-removes player from the matchmaking queue.
    * Cleans up `online_users` in Redis with a **race-condition check** (`if currentSocketId === socket.id`).

---

### 4. `src/matchmaker/queue.js` — Low-Level Queue Operations
* **Purpose**: Wrapper functions around Redis Sorted Set (`matchmaking_queue`).
* **Functions**:
  * **`joinQueue(userId, rating)`**: Runs `ZADD matchmaking_queue <rating> <userId>`. Keeps players sorted by skill automatically.
  * **`leaveQueue(userId)`**: Runs `ZREM matchmaking_queue <userId>`.
  * **`getQueueState()`**: Reads players ordered by rating ascending using `ZRANGE matchmaking_queue 0 -1 WITHSCORES`.

---

### 5. `src/matchmaker/index.js` — Matchmaking Engine & Pairing Algorithm
* **Purpose**: Continuous background pairing loop.
* **Functions & Flow**:
  * **`startMatchmaker(io)` / `checkAndStart(io)`**:
    * Starts a 2-second interval (`TICK_INTERVAL = 2000`) calling `matchmakingTick`.
    * Calls `intervalHandle.unref()` so the timer does not prevent graceful server shutdown.
  * **`stopMatchmaker()`**:
    * Clears interval and sets `intervalHandle = null` when the queue is idle (< 2 players) to save CPU/Redis bandwidth.
  * **`matchmakingTick(io)`**:
    * Fetches sorted queue.
    * Iterates through adjacent players $(P_i, P_{i+1})$.
    * If $|P_{i+1}.rating - P_i.rating| \le 200$ (`RATING_WINDOW`):
      * Executes **Lua Script** (`ATOMIC_MATCH_SCRIPT`) to atomically verify scores and remove both players in one step.
      * If removal succeeds, calls `onMatchFound`.
  * **`onMatchFound(io, p1, p2)`**:
    * Verifies both players are still connected via `online_users`.
    * Calls Backend HTTP API (`createRoom(p1.id, p2.id)`) to initialize match state.
    * Emits `match-found` with `roomId` to both player sockets.
    * *Fault Handling*: If one disconnected, re-queues the surviving player. If the backend fails, re-queues both.

---

### 6. `src/elo/index.js` — Mathematical Rating Engine
* **Purpose**: Pure mathematical calculation of ELO adjustments.
* **Formula**:
  $$E_{\text{winner}} = \frac{1}{1 + 10^{(R_{\text{loser}} - R_{\text{winner}})/400}}$$
  $$\Delta_{\text{winner}} = \text{round}(K \times (1 - E_{\text{winner}})) \quad (\text{with } K=32)$$
  $$\Delta_{\text{loser}} = \text{round}(K \times (0 - E_{\text{loser}}))$$
* Floors new ratings at `0` so players cannot have negative scores.

---

### 7. `src/http/backend.js` — Main Backend Integration Client
* **Purpose**: Outgoing authenticated HTTP client to the main Express / Firestore backend.
* **Functions**:
  * **`internalPost(path, body)`**: Sends HTTP requests attached with `x-internal-secret` header.
  * **`createRoom(player1Id, player2Id)`**: Calls `/api/rooms/create-internal` to persist new match rooms.
  * **`updateRatings(payload)`**: Calls `/api/users/update-ratings-internal` to persist calculated ELO changes into the database.

---

### 8. `src/queue/producer.js` — BullMQ Queue Ingestion
* **Purpose**: Fast, non-blocking job creator for BullMQ.
* **Queues Defined**:
  * **`submissionsQueue`**: For enqueuing code submissions for judges (`attempts: 3`, exponential backoff).
  * **`matchResultsQueue`**: For enqueuing completed match rating jobs (`attempts: 5`, exponential backoff).
* **Functions**:
  * **`addSubmissionJob(payload)`**: Pushes code to `submissions` queue.
  * **`addMatchResultJob(payload)`**: Pushes completed game to `match-results` queue using **idempotent job ID** (`jobId: 'elo-' + roomId`).

---

### 9. `src/queue/eloWorker.js` — Rating Processor Worker
* **Purpose**: BullMQ background consumer for `match-results` queue (`concurrency: 5`).
* **Processing Rules**:
  * **Draws (`isDraw: true`)**: Skips rating changes ($\Delta = 0$), records tie in DB.
  * **Private Matches (`matchType: 'private'`)**: Skips rating changes ($\Delta = 0$), increments match counters only.
  * **Public Matches**: Runs `calculateElo` and syncs new ratings via `updateRatings()`.

---

### 10. `src/queue/resultWorker.js` — Real-Time Result Streamer
* **Purpose**: BullMQ background consumer for `results` queue (`concurrency: 10`).
* **Flow**:
  * Receives evaluation payload from judge worker (`status`, `testsPassed`, `executionTime`).
  * Queries Redis `online_users` to find the user's active `socket.id`.
  * Streams `submission-result` event straight to the user's socket over WebSocket.

---

## 🧠 Key Architecture Concepts & Discussions Summary

### 1. Connection Isolation (BullMQ vs. Shared Redis Client)
* **Problem**: BullMQ workers use **blocking commands** (`BLMOVE`, `BRPOP`) to wait for jobs.
* **Solution**: `producer.js`, `eloWorker.js`, and `resultWorker.js` pass a raw configuration object (`connection = { host, port, tls }`) rather than the shared `ioredis` instance. This creates a dedicated connection pool and prevents freezing the main server's `HSET` / `ZADD` queries.

### 2. Idempotency & Exactly-Once Semantics (`jobId: 'elo-${roomId}'`)
* **Problem**: Network retries or rapid double-submissions could process rating updates twice for the same match.
* **Solution**: BullMQ deduplicates jobs by `jobId`. If a job with `elo-room_123` already exists, any secondary submission is ignored.
* **Eviction Buffer**: `removeOnComplete: { count: 200 }` retains the last 200 finished job IDs in memory to keep the deduplication window active while avoiding Redis memory overflow.

### 3. Worker Concurrency (`concurrency: 10`)
* **How it works**: Node.js handles up to 10 jobs concurrently via the event loop. While one job waits on asynchronous I/O (Redis `HGET` or Socket emission), other jobs proceed without stalling.

### 4. What Happens on Browser Refresh?
1. **Old Socket Dies**: TCP drops $\rightarrow$ `disconnect` fires $\rightarrow$ automatically leaves Socket.IO rooms $\rightarrow$ Redis `leaveQueue` called $\rightarrow$ `online_users` entry cleaned up.
2. **New Socket Connects**: Browser re-renders $\rightarrow$ new `socket.id` generated $\rightarrow$ frontend emits `register` $\rightarrow$ `online_users` updated via `HSET` $\rightarrow$ new socket calls `socket.join(userId)`.

### 5. Why Lua Scripts for Matchmaking?
* **Atomicity**: Redis executes Lua scripts in a single thread without interruption.
* **Race Condition Prevention**: Ensures no two server instances can pop the same player at the same time.

### 6. Why `intervalHandle.unref()`?
* Tells Libuv/Node.js **not** to increment the active reference counter for the matchmaking timer.
* Allows Node.js to shut down cleanly and instantly on `SIGTERM` without hanging indefinitely.
