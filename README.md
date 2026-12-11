# Vesper

A lightweight, dark-and-white monochrome **1-on-1 chat, live presence, voice-to-status, and synced hangout planner** built with **Rust**, **Tauri v2**, and **Cloudflare Workers / Axum WebSocket**.

## Connect with Your Friend Using Cloudflare (Recommended)

### Option 1: Cloudflare API Token (Cloudflare Workers + Durable Objects — 24/7 Free)
1. Open PowerShell inside `vesper\vesper-worker` and run:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\deploy_cloudflare.ps1
   ```
2. Paste your **Cloudflare API Token** when prompted (requires Workers Scripts: Edit & Account Settings permissions).
3. Wrangler deploys both the WebSocket Durable Object relay AND the HTTPS Web UI to `https://vesper-relay.<your-subdomain>.workers.dev`.
4. Open Vesper (either the Windows **Tauri v2** app or `https://vesper-relay.<your-subdomain>.workers.dev` in Chrome on Windows/Android):
   - Enter the same **Room Code** (e.g., `VESPER-01`) on both devices.
   - Paste your `https://vesper-relay.<your-subdomain>.workers.dev` URL into **Server URL** (Vesper automatically converts it to `wss://.../ws`).
   - If you set a private **Room Access Token**, enter it on both devices.

### Option 2: Cloudflare Tunnel Token (Host Rust `vesper-server` on Your PC)
If your token is a **Cloudflare Tunnel Token** (`eyJ...`) from Zero Trust → Networks → Tunnels (pointing to `http://127.0.0.1:8787`):
```powershell
powershell -ExecutionPolicy Bypass -File .\run_cloudflare_tunnel.ps1
```
Then paste your tunnel's public domain (e.g., `https://chat.yourdomain.com`) into **Server URL** on both devices.

## Local Development (Windows PowerShell)

```powershell
# Start local Rust relay server + browser UI
powershell -ExecutionPolicy Bypass -File .\run_vesper.ps1

# Or start local server + native Tauri v2 desktop window
powershell -ExecutionPolicy Bypass -File .\run_vesper.ps1 -Tauri
```

## Running Rust Unit Tests

```powershell
cd vesper-app\src-tauri
cargo test
```
