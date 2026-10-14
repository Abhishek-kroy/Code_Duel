# Compiler Server — Complete Architecture & Technical Reference Notes

The **Compiler Server** is the remote code execution and automated evaluation engine (Online Judge) for **Code Duel**. It compiles and executes code in **C, C++, Java, and Python**, enforces strict time limits, evaluates against hidden and sample test cases, returns verdicts (`Accepted`, `Wrong Answer`, `Time Limit Exceeded`, `Compile Error`, `Runtime Error`), and operates in two execution modes:
1. **Synchronous HTTP API** (for direct solo practice `/run` sample tests & `/submit`).
2. **Asynchronous BullMQ Worker** (consuming from Redis `submissions` queue and producing to `results` queue for 1v1 real-time matches).

---

## 1. Directory Structure

```
Compiler_Server/
├── package.json                 # Dependencies (express, bullmq, ioredis, firebase-admin, cors, dotenv)
├── server.js                   # HTTP server entry point & BullMQ worker initiator
├── redis/
│   └── client.js               # Standalone ioredis client instance (health checks & general ops)
├── src/
│   └── worker.js               # BullMQ Worker processing 'submissions' queue & pushing to 'results'
└── services/
    ├── firebaseAdmin.js        # Firebase Admin SDK singleton (Firestore & Auth)
    ├── auth.js                 # Express middleware to verify Firebase Bearer tokens
    ├── fetchProblem.js         # Queries Firestore for problem metadata & hidden test cases
    ├── saveSubmission.js       # Writes submission verdicts to Firestore for history
    ├── languageConfig.js       # Strategy Pattern mapping language IDs to compilers & spawn configs
    ├── compileC.js             # Writes C code to temp folder, compiles with gcc
    ├── compileCpp.js           # Writes C++ code to temp folder, compiles with g++
    ├── compileJava.js          # Writes Java code to temp folder, compiles with javac
    ├── compilePython.js        # Writes Python code to temp folder, runs py_compile syntax check
    ├── runCode.js              # Spawns OS child process, feeds stdin, handles stdout/stderr & TLE
    └── judgeCode.js            # Core test case runner loop, verdict evaluation & cleanup
```

---

## 2. Dual Architecture: HTTP vs BullMQ Queues

```
                      ┌────────────────────────────────────────────────────────┐
                      │                   FRONTEND / CLIENT                    │
                      └───────────────┬────────────────────────┬───────────────┘
                                      │                        │
         Case A: Practice / Single-Player                      │ Case B: Realtime 1v1 Multiplayer Duel
                 (Direct HTTP Request)                         │ (WebSocket Event)
                                      │                        │
                                      ▼                        ▼
                      ┌────────────────────────┐      ┌────────────────────────────────┐
                      │    COMPILER SERVER     │      │        REALTIME SERVER         │
                      │      POST /submit      │      │     socket.on('submit_code')   │
                      └───────────────┬────────┘      └──────────────┬─────────────────┘
                                      │                              │ Pushes to BullMQ
                                      │                              ▼
                                      │               ┌────────────────────────────────┐
                                      │               │      "submissions" Queue       │
                                      │               │            (Redis)             │
                                      │               └──────────────┬─────────────────┘
                                      │                              │
                                      │                              ▼ Worker picks up job
                                      │               ┌────────────────────────────────┐
                                      │               │  Compiler_Server/src/worker.js │
                                      │               └──────────────┬─────────────────┘
                                      │                              │ Runs judgeCode()
                                      │                              ▼ Pushes verdict
                                      │               ┌────────────────────────────────┐
                                      │               │        "results" Queue         │
                                      │               │            (Redis)             │
                                      │               └──────────────┬─────────────────┘
                                      │                              │
                                      │                              ▼ Worker picks up result
                                      │               ┌────────────────────────────────┐
                                      │               │ Realtime_Server/resultWorker.js│
                                      │               └──────────────┬─────────────────┘
                                      │                              │ Emits Socket.io Event
                                      │                              ▼
                                      │                       io.to(roomId).emit(
                                      │                         'test_results', ...
                                      │                       )
                                      ▼                              │
                               Returns Direct                        ▼
                              HTTP JSON Response              Live UI Update in Match Room
```

### Why Both Exist:
* **Direct HTTP (`POST /submit` & `POST /run`):** Designed for single-player practice. The client holds the request open, awaits `judgeCode()`, and receives the JSON response.
* **BullMQ Queue System (`submissions` $\rightarrow$ `results`):** Designed for live multiplayer duels. Heavy compilation tasks are offloaded to asynchronous background workers (`concurrency: 2`) so that sudden spikes in tournament submissions never block or freeze the Realtime Server's WebSocket connection loop.

---

## 3. End-to-End Submission Execution Lifecycle

```mermaid
sequenceDiagram
    autonumber
    actor Client as User / Frontend
    participant Server as server.js / worker.js
    participant Judge as services/judgeCode.js
    participant DB as Firestore (firebaseAdmin)
    participant Compiler as services/compileCpp.js
    participant Runner as services/runCode.js
    
    Client->>Server: Submit Code (HTTP or Queue Job)
    Server->>Judge: judgeCode(problemId, code, language)
    
    Judge->>DB: fetchProblem(problemId)
    DB-->>Judge: { testCases: [...], timeLimit: 2000 }
    
    Judge->>Compiler: compile(code)
    Note over Compiler: 1. Generate temp/<uuid>/<br/>2. Write main.cpp<br/>3. Execute g++ binary
    Compiler-->>Judge: { success: true, exePath, submissionDir }
    
    loop For Each Test Case (1 to N)
        Judge->>Runner: runCode(exePath, args, lang, input, timeLimit)
        Note over Runner: Spawns OS Child Process<br/>Streams stdin -> Pipes stdout/stderr<br/>Enforces TLE Timeout
        Runner-->>Judge: { success: true, output }
        Note over Judge: Trim & compare with expected output<br/>If mismatch -> return Wrong Answer
    end
    
    Note over Judge: finally: cleanup(submissionDir) -> Deletes temp/<uuid>
    Judge-->>Server: { success, verdict: "Accepted", passed, total }
    Server-->>Client: Return JSON or push to 'results' queue
```

---

## 4. Key Engineering Details & Deep Concepts

### A. BullMQ & `maxRetriesPerRequest: null`
* **The Problem:** Standard `ioredis` instances retry disconnected commands 20 times before throwing an error and rejecting promises.
* **BullMQ's Requirement:** BullMQ workers use **blocking commands** (`BRPOPLPUSH`, `BLMOVE`) that intentionally hang and wait for incoming jobs forever.
* **Why `null` is mandatory:** Setting `maxRetriesPerRequest: null` tells `ioredis` never to give up on waiting commands during network reconnects. Without this, BullMQ throws a fatal error on startup.

### B. Windows Compiler Path & Environment Injection (`childEnv`)
```javascript
const gccBinDir = path.dirname(gccPath);
const childEnv = { ...process.env };
const pathKey = Object.keys(childEnv).find(k => k.toUpperCase() === "PATH") || "PATH";
childEnv[pathKey] = gccBinDir + path.delimiter + (childEnv[pathKey] || "");
exec(compileCmd, { env: childEnv }, ...);
```
* **Why this is required:** On Windows toolchains (MinGW/MSYS2/WinLibs), `g++.exe` or `gcc.exe` is only a frontend driver. It relies on sibling executables (`cc1plus.exe`, `as.exe`, `ld.exe`) and runtime DLLs (`libstdc++-6.dll`, `libwinpthread-1.dll`) in its bin folder.
* If that bin directory is not in `PATH` for the child process, Windows throws `gcc: error: CreateProcess: No such file or directory`. This logic dynamically prepends the compiler directory to `PATH` for each compile/run call.

### C. OS Child Process Management & TLE Watchdog (`runCode.js`)
* **Process Spawning:** Uses `child_process.spawn(command, args, { env: childEnv })` to create an isolated OS process with dedicated PID, memory space, and I/O streams.
* **Stream Feeding:** Writes test input into `runProcess.stdin.write(input)` and calls `runProcess.stdin.end()` (which sends EOF so `cin >> x` or `scanf()` knows input has completed).
* **Time Limit Watchdog:**
  ```javascript
  const timeout = setTimeout(() => {
      tle = true;
      runProcess.kill("SIGKILL"); // Forces OS process termination
  }, timeLimit);
  ```
  If user code enters an infinite loop (`while(true)`), the timer fires, kills the process immediately, and marks the verdict as `Time Limit Exceeded`.
* **Crash & Exit Code Handling:** If the user code throws a segmentation fault, divide-by-zero, or unhandled exception, `exitCode !== 0` triggers a `Runtime Error`.

### D. File Isolation & Automatic Cleanup
* Every submission creates a directory `temp/<UUID>/` using `crypto.randomUUID()`.
* After all test cases finish (or if an error/TLE occurs), the `finally` block in `judgeCode.js` always calls `cleanup(submissionDir)` (`fs.rmSync`) to prevent disk space exhaustion.

---

## 5. File & Component Breakdown

| File | Purpose / Role | Key Functions / Responsibilities |
| :--- | :--- | :--- |
| **`server.js`** | HTTP Server Entrypoint | Hosts `/health`, `/submit`, and `/run` routes; initializes BullMQ worker. |
| **`src/worker.js`** | Queue Worker | Listens on `submissions` queue (`concurrency: 2`), runs `judgeCode()`, and pushes results to `results` queue. |
| **`redis/client.js`** | Shared Redis Client | Configures `ioredis` with backoff retry strategy and `maxRetriesPerRequest: null`. |
| **`services/firebaseAdmin.js`** | Firebase Admin Singleton | Initializes Firestore & Auth from inline JSON or service account file. |
| **`services/auth.js`** | Auth Middleware | Verifies `Bearer <token>` via Firebase Auth SDK before executing `/submit` or `/run`. |
| **`services/fetchProblem.js`** | Problem Data Fetcher | Reads hidden test cases (`problem_testcases/{id}`) and time limits (`problems/{id}`) from Firestore. |
| **`services/saveSubmission.js`** | Submission Logger | Saves verdict history records to the `submissions` collection in Firestore. |
| **`services/languageConfig.js`** | Language Strategy Registry | Open-Closed registry mapping language keys (`c`, `cpp`, `java`, `python`) to compilers and command runners. |
| **`services/compileCpp.js`** | C++ Compiler | Writes `main.cpp`, runs `g++ -std=c++17`, injects compiler bin path, returns `exePath`. |
| **`services/compileC.js`** | C Compiler | Writes `main.c`, runs `gcc -std=c17`, injects compiler bin path, returns `exePath`. |
| **`services/compileJava.js`** | Java Compiler | Writes `Main.java`, runs `javac`, returns `classDir` and sets memory limit (`-Xmx256m`). |
| **`services/compilePython.js`** | Python Syntax Checker | Writes `main.py`, runs `python -m py_compile` for early syntax validation. |
| **`services/runCode.js`** | Process Execution Runner | Spawns binaries, pipes stdin/stdout, manages TLE timers, captures exit codes. |
| **`services/judgeCode.js`** | Judge Orchestrator | Coordinates compile, test case loop, stdout trim comparisons, and disk cleanup. |

---

## 6. Verdict Flow & Decision Logic

```mermaid
graph TD
    A[Start Submission] --> B[Fetch Problem & Test Cases]
    B --> C[Compile Source Code]
    C -- Compilation Failed --> D[Verdict: Compile Error]
    C -- Compilation Success --> E[Loop Test Cases]
    E --> F[runCode for Test Case i]
    F -- Exceeded timeLimit --> G[Verdict: Time Limit Exceeded]
    F -- Crash / Non-zero Exit --> H[Verdict: Runtime Error]
    F -- Finished with Output --> I{stdout.trim === expected.trim}
    I -- No --> J[Verdict: Wrong Answer]
    I -- Yes --> K[passed++]
    K -- i < total --> E
    K -- i == total --> L[Verdict: Accepted]
    
    D --> Z[Cleanup temp/UUID & Return Result]
    G --> Z
    H --> Z
    J --> Z
    L --> Z
```
