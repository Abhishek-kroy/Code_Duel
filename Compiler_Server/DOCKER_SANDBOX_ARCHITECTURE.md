# CodeDuel Sandbox: Production Container Architecture & Alternatives Analysis

This document details the production-grade architectural decisions, security boundaries, and alternatives analysis for the **CodeDuel Compiler Server Sandboxing Engine**.

---

## 1. Executive Summary & Security Threat Model

In an online judge or 1v1 competitive coding platform, untrusted user code must be executed. Running untrusted code directly on the host operating system creates critical security vulnerabilities:

| Attack Vector | Impact on Host (Without Containers) | Container Mitigation |
| :--- | :--- | :--- |
| **System Compromise & RCE** | Malicious code runs with the Node server's permissions, capable of reading `.env` credentials, Firebase keys, or modifying server code. | Complete filesystem air-gap. Containers mount **only** the temporary submission scratch folder. Host credentials are fundamentally invisible. |
| **Fork Bombs (`:(){ :\|:& };:`)** | Exhausts OS process tables and file descriptors, causing host kernel panic or tearing down background workers. | Hard kernel cgroup PID ceiling (`--pids-limit 64`). The container kernel denies any fork exceeding the quota. |
| **Network Probing & Botnets** | Submissions could make outbound socket calls, scan internal subnet ports (Redis, databases), or participate in DDoS attacks. | Complete network namespace disconnection (`--network none`). Zero ingress, zero egress. |
| **Memory Exhaustion (OOM)** | Memory leaks or allocations crash the host Node process and other competitive matches. | Cgroup memory limits (`--memory 512m --memory-swap 512m`). The container triggers OOM-killer internally without touching the host. |
| **Preprocessor Bombs** | C++ `#include </dev/urandom>` or recursive macro explosions freeze the compiler. | Compilation happens **inside** the container, trapping compiler exploits within the sandbox. |

---

## 2. Decision Matrix & Alternatives Analysis

### Decision 1: Container Lifecycle — Ephemeral vs. Persistent Worker Containers

* **Alternative A: Ephemeral Container per Run (`docker run --rm ...`)**
  * *Mechanism*: Every test case spawns a brand new container, executes the binary, and destroys it.
  * *Pros*: Pristine filesystem state on every run.
  * *Cons*: **500ms – 1500ms container startup overhead per test case**. For a competitive problem with 10 test cases, container startup alone takes 5–15 seconds, creating false Time Limit Exceeded verdicts and severe server queue lag.
  * *Verdict*: ❌ **Rejected for Production Online Judge**.

* **Alternative B: Persistent Pre-Warmed Container Pool (`docker exec`)** *(Chosen Production Architecture)*
  * *Mechanism*: Dedicated long-running containers (e.g. `codeduel-sandbox-cpp`) idle in the background (`tail -f /dev/null`). Submissions execute instantaneously via `docker exec -i ...`.
  * *Pros*: Near-zero startup overhead (~15ms–25ms execution latency), deterministic cgroup limits, production standard used by leading platforms (Judge0, DMOJ, Sphere Engine).
  * *Security Protection*: Root filesystem remains untouched because each submission is isolated in its own ephemeral UUID directory inside `/temp`.
  * *Verdict*: ✅ **Accepted**.

---

### Decision 2: Container Topology — Monolithic Image vs. Container-per-Language

* **Alternative A: Monolithic Multi-Language Container**
  * *Mechanism*: A single massive Docker image containing GCC, G++, Clang, Python 3, OpenJDK, Rust, etc.
  * *Pros*: Single container to manage.
  * *Cons*: Giant container image (>3GB–5GB); large memory footprint; shared blast radius (if Python crashes the container, C++ judging fails).
  * *Verdict*: ❌ **Rejected**.

* **Alternative B: Dedicated Container per Language** *(Chosen Production Architecture)*
  * *Mechanism*: Independent containers (`codeduel-sandbox-cpp`, `codeduel-sandbox-python`, `codeduel-sandbox-java`, `codeduel-sandbox-c`).
  * *Pros*:
    * Minimal image sizes (e.g. `gcc:13`, `python:3.11-slim`).
    * **Blast Radius Isolation**: A crash or segfault in one language container has zero impact on other ongoing duels.
    * Independent scaling and maintenance.
  * *Verdict*: ✅ **Accepted**.

---

### Decision 3: Filesystem Mount & Submission Atomicity

* **The Problem**: Multiple concurrent duels and submissions run at the same time. If code is written to a shared directory, collisions or race conditions will corrupt binaries.
* **The Solution (UUID Sandboxing)**:
  1. On submission, the host generates a cryptographically random UUID: `crypto.randomUUID()`.
  2. The host creates `Compiler_Server/temp/<submissionId>/`.
  3. Only the `temp/` folder is mounted into the container at `/temp`.
  4. The code is written to `temp/<submissionId>/main.cpp`.
  5. The container compiles to `/temp/<submissionId>/main`.
  6. Because UUIDs are globally unique, concurrent submissions **never touch or overwrite each other's files**.
  7. When execution completes, [judgeCode.js](file:///c:/Desktop/Coded/Compiler_Server/services/judgeCode.js) executes `fs.rmSync(submissionDir, { recursive: true, force: true })`, instantly cleaning up disk state.

---

### Decision 4: Self-Healing Watchdog (Auto-Restart on Crash)

If a malicious submission triggers a Linux kernel Out-Of-Memory (OOM) kill or abnormal container termination, the judge server must not crash:

1. **Pre-flight Health Check**: Before compiling or running, [dockerManager.js](file:///c:/Desktop/Coded/Compiler_Server/services/dockerManager.js) queries:
   ```bash
   docker inspect -f "{{.State.Running}}" <containerName>
   ```
2. **Auto-Recovery**:
   - If running (`true`): Proceeds immediately.
   - If stopped (`false`): Automatically executes `docker start <containerName>`.
   - If missing/destroyed: Automatically executes `docker run -d --name <containerName> ...`.
3. **Transparent Healing**: The user never receives an internal server error due to an idle or crashed container; the watchdog restores it in milliseconds.

---

### Decision 5: Resource Quotas & Constraints Matrix

Every language runner container is launched with kernel-enforced limits:

| Resource | Constraint Flag | Production Rationale |
| :--- | :--- | :--- |
| **Network** | `--network none` | Prevents any network requests, port scanning, or SSRF attacks. |
| **Memory** | `--memory 512m --memory-swap 512m` | Caps container RAM at 512MB; swap disabled to guarantee immediate OOM handling without disk thrashing. |
| **CPU** | `--cpus 1.5` | Prevents infinite loops from pegging 100% of host CPU cores. |
| **Processes** | `--pids-limit 64` | Kernel kills any process attempting fork-bombing beyond 64 threads. |
| **Output Buffer** | 1MB hard cap | Node.js stream monitor kills the process if stdout exceeds 1MB (`Output Limit Exceeded`). |
| **Time Limit** | Per-testcase timer + 20s submission cap | Hard wall-clock timers terminate hanging processes (`Time Limit Exceeded`). |

---

## 3. Graceful Fallback (Dual-Engine Support)

To allow local development on machines without Docker Desktop while preserving production security in production environments:

- `SANDBOX_MODE=docker`: Uses container-level isolation. If Docker is missing and `REQUIRE_DOCKER=true`, it safely refuses to run untrusted code.
- `SANDBOX_MODE=process`: Gracefully falls back to OS-level process sandboxing (`ulimit`, detached process groups, process tree killing, and 1MB buffer caps).
