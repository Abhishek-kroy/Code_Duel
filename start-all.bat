@echo off
title CodeDuel All Services Launcher
echo ========================================================
echo         Launching CodeDuel Multi-Service Stack
echo ========================================================
echo.
echo 1. Starting Redis Server...
start "CodeDuel - Redis (6379)" powershell -NoExit -ExecutionPolicy Bypass -File "%~dp0scripts\start-redis.ps1"
timeout /t 2 /nobreak > nul

echo 2. Starting Backend API (Port 4000)...
start "CodeDuel - Backend (4000)" cmd /k "cd /d %~dp0Code_Duel_B && npm run dev"
timeout /t 2 /nobreak > nul

echo 3. Starting Realtime Server (Port 3001)...
start "CodeDuel - Realtime (3001)" cmd /k "cd /d %~dp0Realtime_Server && npm run dev"
timeout /t 2 /nobreak > nul

echo 4. Starting Compiler Server (Port 3005)...
start "CodeDuel - Compiler (3005)" cmd /k "cd /d %~dp0Compiler_Server && npm start"
timeout /t 2 /nobreak > nul

echo 5. Starting Frontend (Port 5173)...
start "CodeDuel - Frontend (5173)" cmd /k "cd /d %~dp0Code_Duel_F && npm run dev"

echo.
echo ========================================================
echo All 5 services launched in separate windows!
echo Frontend: http://localhost:5173
echo Backend:  http://localhost:4000/health
echo Realtime: http://localhost:3001/health
echo Compiler: http://localhost:3005/health
echo ========================================================
