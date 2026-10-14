# Locate redis-server
$nativeRedis = Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages" -Recurse -Filter "redis-server.exe" -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName

if ($nativeRedis -and (Test-Path $nativeRedis)) {
    Write-Host "[Redis Launcher] Starting native Windows Redis: $nativeRedis" -ForegroundColor Green
    & $nativeRedis --bind 127.0.0.1 --port 6379 --protected-mode no
} elseif (Get-Command redis-server -ErrorAction SilentlyContinue) {
    Write-Host "[Redis Launcher] Starting redis-server from PATH" -ForegroundColor Green
    redis-server --bind 127.0.0.1 --port 6379 --protected-mode no
} else {
    Write-Host "[Redis Launcher] Falling back to WSL Redis..." -ForegroundColor Yellow
    wsl -u root -d Ubuntu-22.04 redis-server --bind 0.0.0.0 --port 6379 --protected-mode no
}
