$ErrorActionPreference = 'Stop'
$url = 'http://127.0.0.1:4317'
try {
    $status = Invoke-RestMethod "$url/api/status" -TimeoutSec 3
    if ($status.toolchain) { Write-Output "Lean Lab is already running: $url"; exit 0 }
} catch { }
$node = (Get-Command node).Source
Start-Process -FilePath $node -ArgumentList 'server.mjs' -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -RedirectStandardOutput (Join-Path $PSScriptRoot 'server.log') -RedirectStandardError (Join-Path $PSScriptRoot 'server-error.log')
Write-Output "Starting Lean Lab at $url"
