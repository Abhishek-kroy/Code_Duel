@echo off
title Stopping CodeDuel Services
echo Stopping all running CodeDuel services...
powershell -ExecutionPolicy Bypass -File "%~dp0scripts\stop-all.ps1"
pause
