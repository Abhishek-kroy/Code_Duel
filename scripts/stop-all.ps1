$ports = @(4000, 3001, 3005, 5173, 6379)
Write-Host "Stopping all CodeDuel services on ports: $($ports -join ', ')..." -ForegroundColor Yellow

foreach ($port in $ports) {
    try {
        $connections = Get-NetTCPConnection -LocalPort $port -ErrorAction SilentlyContinue
        if ($connections) {
            $pids = $connections | Select-Object -ExpandProperty OwningProcess -Unique
            foreach ($p in $pids) {
                if ($p -and $p -ne 0) {
                    $proc = Get-Process -Id $p -ErrorAction SilentlyContinue
                    if ($proc) {
                        Write-Host "Killing process '$($proc.ProcessName)' (PID $p) on port $port" -ForegroundColor Cyan
                        Stop-Process -Id $p -Force -ErrorAction SilentlyContinue
                    }
                }
            }
        }
    } catch {
        # Ignore port check errors
    }
}

Write-Host "All CodeDuel services stopped successfully." -ForegroundColor Green
