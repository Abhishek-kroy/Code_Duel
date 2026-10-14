# ⚔️ CodeDuel — Quick Run Reference

This guide lists the fast ways to launch, manage, and debug the CodeDuel project locally.

---

## ⚡ Quick Run (All Services Together)

### Option 1: Using npm (Single Terminal with unified logs)
Runs all 5 services concurrently in one terminal with color-coded labels:
```bash
npm start
```
*(or `npm run dev`)*

To stop all services:
```bash
npm run stop
```

---

### Option 2: Using Batch Scripts (Separate Windows)
- **Start All**: Double-click [`start-all.bat`](./start-all.bat) or run:
  ```cmd
  .\start-all.bat
  ```
  *(Opens dedicated terminal windows for Redis, Backend, Realtime, Compiler, and Frontend)*

- **Stop All**: Double-click [`stop-all.bat`](./stop-all.bat) or run:
  ```cmd
  .\stop-all.bat
  ```

---

## 🛠️ Individual Service Commands

You can also run any individual service separately in its own terminal:

### 1. Redis Server (Port 6379)
```powershell
npm run redis
# OR manually:
powershell -File ./scripts/start-redis.ps1
```

### 2. Backend API (Port 4000)
```bash
npm run backend
# OR manually:
cd Code_Duel_B
npm run dev
```

### 3. Realtime WebSocket Server (Port 3001)
```bash
npm run realtime
# OR manually:
cd Realtime_Server
npm run dev
```

### 4. Compiler Server (Port 3005)
```bash
npm run compiler
# OR manually:
cd Compiler_Server
npm start
```

### 5. Frontend React App (Port 5173)
```bash
npm run frontend
# OR manually:
cd Code_Duel_F
npm run dev
```

---

## 🏥 Health Check URLs

Once started, verify your services:

- **Frontend**: [http://localhost:5173](http://localhost:5173)
- **Backend**: [http://localhost:4000/health](http://localhost:4000/health)
- **Realtime**: [http://localhost:3001/health](http://localhost:3001/health)
- **Compiler**: [http://localhost:3005/health](http://localhost:3005/health)

Quick health check in terminal:
```bash
curl http://localhost:4000/health
curl http://localhost:3001/health
curl http://localhost:3005/health
```

---

## 🛑 Kill / Clean Stuck Ports

If a port is ever occupied or stuck:
```powershell
powershell -File ./scripts/stop-all.ps1
```
*(Frees ports 5173, 4000, 3001, 3005, and 6379)*
