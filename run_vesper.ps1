param(
    [switch]$Tauri
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path

Write-Host "==> Starting Vesper Rust relay server on port 8787..." -ForegroundColor White
$ServerDir = Join-Path $Root "vesper-server"
Start-Process powershell -ArgumentList "-NoExit", "-Command", "cd `"$ServerDir`"; cargo run --release"

Start-Sleep -Seconds 2

if ($Tauri) {
    Write-Host "==> Launching Vesper Tauri v2 desktop app..." -ForegroundColor White
    Set-Location (Join-Path $Root "vesper-app")
    cargo tauri dev
} else {
    Write-Host "==> Server starting. Opening Vesper UI at http://127.0.0.1:8787 ..." -ForegroundColor White
    Write-Host "    Tip: Run .\run_vesper.ps1 -Tauri to launch the native Tauri v2 desktop window." -ForegroundColor Gray
    Start-Process "http://127.0.0.1:8787"
}
