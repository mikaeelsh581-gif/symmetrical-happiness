param(
    [string]$ApiToken = "",
    [string]$RoomSecret = ""
)

$ErrorActionPreference = "Stop"
$WorkerDir = Split-Path -Parent $MyInvocation.MyCommand.Path

if ([string]::IsNullOrWhiteSpace($ApiToken)) {
    $ApiToken = Read-Host "Paste your Cloudflare API Token"
}

if ([string]::IsNullOrWhiteSpace($ApiToken)) {
    Write-Error "Cloudflare API Token is required."
    exit 1
}

$env:CLOUDFLARE_API_TOKEN = $ApiToken.Trim()

Set-Location $WorkerDir

Write-Host "==> Deploying Vesper Relay + Web UI to Cloudflare Workers..." -ForegroundColor White
npx --yes wrangler deploy

if (-not [string]::IsNullOrWhiteSpace($RoomSecret)) {
    Write-Host "==> Setting optional VESPER_ACCESS_TOKEN secret..." -ForegroundColor White
    $RoomSecret | npx --yes wrangler secret put VESPER_ACCESS_TOKEN
} else {
    $wantSecret = Read-Host "Optional: Set a private Access Token for your room? (leave blank to skip)"
    if (-not [string]::IsNullOrWhiteSpace($wantSecret)) {
        $wantSecret.Trim() | npx --yes wrangler secret put VESPER_ACCESS_TOKEN
    }
}

Write-Host ""
Write-Host "Done! Copy your *.workers.dev URL shown above and paste it into Vesper Room Setup." -ForegroundColor Green
Write-Host "Example: https://vesper-relay.<your-subdomain>.workers.dev" -ForegroundColor Gray
