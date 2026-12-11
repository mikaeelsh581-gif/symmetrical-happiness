param(
    [string]$TunnelToken = ""
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path

if ([string]::IsNullOrWhiteSpace($TunnelToken)) {
    $TunnelToken = Read-Host "Paste your Cloudflare Tunnel Token (starts with eyJ...)"
}

if ([string]::IsNullOrWhiteSpace($TunnelToken)) {
    Write-Error "Cloudflare Tunnel Token is required."
    exit 1
}

if (-not (Get-Command cloudflared -ErrorAction SilentlyContinue)) {
    Write-Host "==> Installing cloudflared via winget..." -ForegroundColor White
    winget install --id Cloudflare.cloudflared --accept-source-agreements --accept-package-agreements
}

Write-Host "==> Starting local Rust vesper-server on port 8787..." -ForegroundColor White
$ServerDir = Join-Path $Root "vesper-server"
Start-Process powershell -ArgumentList "-NoExit", "-Command", "cd `"$ServerDir`"; cargo run --release"

Start-Sleep -Seconds 2

Write-Host "==> Connecting Cloudflare Tunnel to http://127.0.0.1:8787 ..." -ForegroundColor White
cloudflared tunnel run --token $TunnelToken.Trim()
