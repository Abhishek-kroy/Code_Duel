# Code Duel Backend (`Code_Duel_B`) - Comprehensive Architecture & Design Notes

---

## 1. System Overview & Role in the Stack

Code Duel is composed of three interconnected backend services:
1. **`Code_Duel_B` (Core REST API Backend - Express + Firestore)**:
   - Manages persistent data: users, problem metadata, room initialization, friend relationships, leaderboard, and submission histories.
   - Primary security boundary utilizing **Firebase Admin SDK** for client JWT verification and **`x-internal-secret`** for inter-service communication.
2. **`Realtime_Server` (Socket.IO + Redis + BullMQ)**:
   - Manages live matchmaking queues, real-time presence (`online_users`), friend challenge popups, and async background workers (ELO processing).
3. **`Compiler_Server` (Piston / Docker Code Execution Engine)**:
   - Sandboxed execution of user code against public samples and secret hidden test cases.

---

## 2. Directory Structure & File Breakdown (`Code_Duel_B`)

```
Code_Duel_B/
├── package.json
├── firebase-service-account.json
├── src/
│   ├── app.js                   # Express app setup, CORS, logging, health check, router mounting
│   ├── server.js                # HTTP server bootstrap, port listener (default: 4000)
│   ├── config/
│   │   └── firebase.js          # Firebase Admin SDK init, explicit 'default' database targeting
│   ├── middlewares/
│   │   ├── auth.js              # authenticateToken (verifies Bearer ID token via Firebase Auth)
│   │   └── internalAuth.js      # internalAuth (verifies x-internal-secret header for service-to-service)
│   └── routes/
│       ├── problems.js          # /api/problems (all, random, :problemId)
│       ├── users.js             # /api/users (init, profile, leaderboard, friends, rating updates)
│       ├── rooms.js             # /api/rooms (create, join, create-internal)
│       ├── submissions.js       # /api/submissions (get user submissions, save submission)
│       └── matches.js           # /api/matches (complete match + ELO queue trigger, match history)
```

---

## 3. Detailed Route & Function Reference

### A. Configuration & Middlewares
* **`src/config/firebase.js`**:
  - Initializes Firebase Admin with either `process.env.FIREBASE_SERVICE_ACCOUNT_JSON` (cloud deployments) or local `firebase-service-account.json`.
  - Configures `db.settings({ databaseId: 'default' })` to prevent multi-db `NOT_FOUND` routing bugs.
* **`src/middlewares/auth.js` (`authenticateToken`)**:
  - Extracts Bearer token from `Authorization` header.
  - Decodes token via `auth.verifyIdToken(token)` and attaches `{ uid, email, ... }` to `req.user`.
* **`src/middlewares/internalAuth.js` (`internalAuth`)**:
  - Validates `req.headers['x-internal-secret'] === process.env.INTERNAL_SECRET`. Blocks unauthorized external requests to administrative/internal endpoints.

---

### B. Problems (`src/routes/problems.js`)
* **`buildProblemResponse(problemId)`**:
  - Helper reading `problems/{problemId}` (title, difficulty, constraints) and `problem_testcases/{problemId}` (sample test cases).
  - **Security Rule**: Statically excludes `hiddenTestCases` so judge test cases never leak to the client browser.
* **`GET /api/problems/all`**: Returns lightweight problem list sorted by difficulty (`Easy` → `Medium` → `Hard`), then title.
* **`GET /api/problems/random`**: Discovers problems from `problem_testcases`, selects one at random, and returns client data.
* **`GET /api/problems/:problemId`**: Returns single problem data and public samples.

---

### C. Users & Social Subsystem (`src/routes/users.js`)
* **`POST /api/users/init`** *(Auth)*:
  - Idempotent user bootstrap triggered on sign-in.
  - If user exists: Returns profile (and backfills unique `username` if missing).
  - If user is new: Validates username, initializes base rating `1000`, and sets all match counters (`matchesPlayedPublic`, `matchesWonPublic`, `matchesPlayedPrivate`, etc.) to `0`.
* **`GET /api/users/check-username/:username`**:
  - Sanitizes username (`clean = username.toLowerCase().replace(/[^a-z0-9_]/g, '')`), ensures 3–20 character length, checks uniqueness.
* **`GET /api/users/by-username/:username`**: Resolves public profile via username.
* **`PATCH /api/users/profile`** *(Auth)*: Allows updating `displayName` and `username` (with uniqueness checks).
* **`GET /api/users/leaderboard`**: Returns top 20 users by `rating` descending using Firestore's built-in single-field B-Tree index.
* **Friends System**:
  - `GET /api/users/friends` *(Auth)*: Fetches profiles of mutual friends via `db.getAll()`.
  - `POST /api/users/friends/request` *(Auth)*: Appends request object to recipient's `pendingRequests` array.
  - `GET /api/users/friends/pending` *(Auth)*: Reads incoming requests.
  - `POST /api/users/friends/accept` *(Auth)*: Firestore batch moving requester from `pendingRequests` to mutual `friends` arrays.
  - `POST /api/users/friends/decline` *(Auth)*: Removes pending request.
  - `POST /api/users/friends/remove` *(Auth)*: Atomically removes mutual friendship IDs.
* **`POST /api/users/update-ratings-internal`** *(Internal Auth)*:
  - Invoked by the Realtime ELO worker. Atomically updates ratings (public matches only) and increments win/loss/tie counters via Firestore `db.batch()`.

---

### D. Rooms (`src/routes/rooms.js`)
* **`generateRoomCode()`**: Generates a 6-character alphanumeric string (e.g. `K9xP2a`).
* **`POST /api/rooms/create`** *(Auth)*: Selects random problem, generates unique roomCode with collision retries, and initializes `rooms/{roomId}` (`status: "waiting"`).
* **`POST /api/rooms/join`** *(Auth)*: Finds waiting room by code, adds user to `participants.{guestId}` map.
* **`POST /api/rooms/create-internal`** *(Internal Auth)*: Called by Matchmaker on pair match. Instantly creates room with both players marked `ready: true` and `status: "active"`.

---

### E. Submissions (`src/routes/submissions.js`)
* **`GET /api/submissions`** *(Auth)*: Returns user submissions (filtered by `public`, `private`, or both), newest first.
* **`POST /api/submissions`** *(Auth)*: Appends graded submission log (`verdict`, `passed`, `total`, `code`, `language`) to `users/{uid}/publicSubmissions` or `users/{uid}/privateSubmissions`.

---

### F. Matches (`src/routes/matches.js`)
* **`POST /api/matches/complete`** *(Auth)*:
  - Receives match outcome from client.
  - Fetches current ratings of both players in parallel from Firestore.
  - Dispatches internal HTTP request to `Realtime_Server` (`POST /internal/match-result`) with `x-internal-secret` to enqueue BullMQ calculation.
* **`GET /api/matches`** *(Auth)*: Returns user's match history (`participantIds array-contains uid`).

---

## 4. The Three Game Mode Flows

```
┌────────────────────────────────────────────────────────────────────────────────────────┐
│                                   GAME MODE COMPARISON                                 │
├──────────────────────┬────────────────────────┬────────────────────────────────────────┤
│ 🏋️ Practice Mode     │ 👥 Private 1v1 Duel    │ 🏆 Public Ranked Matchmaking           │
├──────────────────────┼────────────────────────┼────────────────────────────────────────┤
│ • Solo sandbox       │ • 2-player custom room │ • Skill-based matchmaking (Redis)      │
│ • No timer / stress  │ • 6-char Room Code     │ • Automated pairing (±100 ELO range)   │
│ • No ELO impact      │ • No ELO impact        │ • ✅ Direct ELO Rating Impact          │
│ • Saved to private   │ • Increments private   │ • Increments public match counters     │
│   submissions subcol │   match counters       │ • Asynchronous BullMQ ELO recalculator │
└──────────────────────┴────────────────────────┴────────────────────────────────────────┘
```

---

## 5. Socket.IO, Rooms & Multi-Tab Presence Deep-Dive

### A. Sockets vs. User Rooms
* **Socket (`socket.id`)**: Represents a single TCP connection for **one tab/window**.
* **Room (`socket.join(userId)`)**: Grouping channel named after the Firebase `userId`.
  - When user Alex opens 2 tabs, both tabs join the room `"alex_123"`.
  - Calling `io.to("alex_123").emit(...)` delivers the event to **all open tabs** simultaneously.

### B. Redis Multi-Tab Bug in Single String Hash & Fix

#### Current Bug:
1. Tab 1 connects (`sock_1`) → `HSET online_users alex sock_1`
2. Tab 2 connects (`sock_2`) → `HSET online_users alex sock_2` (overwrites)
3. Tab 2 closes → disconnect checks if `currentSocket == sock_2` (matches!) → **Deletes `alex` from Redis**.
4. **Bug**: User is marked **Offline**, even though Tab 1 is still open.

#### Robust Solution (Redis Set per User):
```javascript
// On Connect:
await redisClient.sadd(`user_sockets:${userId}`, socket.id);
await redisClient.sadd('online_users', userId);

// On Disconnect:
await redisClient.srem(`user_sockets:${userId}`, socket.id);
const remainingTabs = await redisClient.scard(`user_sockets:${userId}`);
if (remainingTabs === 0) {
    // Only mark offline if ZERO tabs remain open
    await redisClient.srem('online_users', userId);
    await redisClient.del(`user_sockets:${userId}`);
}
```

---

## 6. Architecture Critique & Key Improvements

1. **Eliminate Circular HTTP Ping-Pong (`A → B → A`)**:
   - Current: `Frontend` → `Code_Duel_B` → `Realtime_Server` → `BullMQ Worker` → `Code_Duel_B`.
   - Better: Have `Code_Duel_B` connect directly to Redis to enqueue jobs, or have `Realtime_Server` handle match ending authoritatively.
2. **Authoritative Match Endings**:
   - Prevent frontend clients from declaring themselves winners in `/api/matches/complete`.
   - Let the server grade code and trigger the win condition over WebSockets directly.
3. **Leaderboard Optimization**:
   - Firestore `.orderBy("rating", "desc").limit(20)` is indexed and efficient (only 20 document reads).
   - For high scale, mirror user ratings in a **Redis Sorted Set (`ZSET`)** for instant global rank lookups (`ZREVRANK`) and sub-millisecond leaderboard queries (`ZREVRANGE`).
