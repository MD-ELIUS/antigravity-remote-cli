# antigravity-remote-cli

[![npm version](https://img.shields.io/npm/v/antigravity-remote-cli.svg)](https://www.npmjs.com/package/antigravity-remote-cli)
[![npm downloads](https://img.shields.io/npm/dm/antigravity-remote-cli.svg)](https://www.npmjs.com/package/antigravity-remote-cli)
[![license](https://img.shields.io/npm/l/antigravity-remote-cli.svg)](https://github.com/MD-ELIUS/antigravity-remote-cli/blob/main/LICENSE)

**Control Google Antigravity IDE remotely from your phone** — via the built-in mobile Web UI or our [native Android companion app](https://github.com/MD-ELIUS/antigravity-remote-android). Powered by Playwright Chrome DevTools Protocol (CDP), WebSocket live sync, REST API, and zero-config Cloudflare Tunnel / Tailscale Funnel / LAN access.

---

## Features

- **Automatic IDE Launching with CDP:** Automatically detects `Antigravity IDE.exe` across Windows, macOS, and Linux, relaunches with `--remote-debugging-port=9222` if CDP is not reachable, reuses the active window on folder switches, and persists your last active workspace folder.
- **2-Step QR + 6-Digit OTP Pairing (`v1.3.0`):** Neither `[QR 1]` nor `[QR 2]` embeds your raw permanent API key by default (`--no-otp` available for headless setups). Scanning opens a 6-digit RAM-only One-Time Code on your PC terminal (`120s` TTL, 5-attempt challenge lock, 10-attempt 5-minute IP lockout) and issues a SHA-256 hashed per-device token (`ag_dev_...`).
- **PC-Only Device Session & Security Controls:** Manage paired devices interactively (`ag-remote sessions`), revoke individual/all sessions (`ag-remote revoke`), inspect/unblock rate-limited IPs (`ag-remote blocked`), or view pending Web OTPs (`ag-remote code`). Revoking immediately returns `401` on REST and closes active WebSockets (`4001`).
- **Mobile-First Web UI (`v1.3.0`):** Dark/Light emerald mobile interface with 5 bottom tabs (**IDE Chat**, **Git**, **Terminal**, **Screen**, **System**) and real-time WebSocket chat sync:
  - **IDE Chat:** Structured `Agent working` step-progress cards, live `Accept` / `Reject` / `Run` / `Stop` action highlighting, auto-converting **Stop** button while the agent is executing, **Message Queue** (edit, force-execute, or delete queued prompts), multi-file/image attachment previews, voice input, model switcher, and reply copy buttons.
  - **Bottom-Sheet PC Folder Browser:** Browse PC drives and folders (with `.git` repo badges), open any folder directly in Antigravity IDE, and get an **Unsaved / Unaccepted Changes** prompt before switching workspaces.
  - **Git & Terminal:** Branch status, syntax-highlighted diffs, commit & push, quick Git chips, plus a full remote Terminal with command history (`↑`/`↓`) and `ag-remote` quick chips.
  - **Live Screen & System:** Live IDE screenshot mirror with `1x`/`2x` zoom, fullscreen, tap-to-click, scroll controls, and PC CPU/RAM/Uptime + server power controls.
- **Zero-Setup Cloudflare Quick Tunnel & Tailscale Funnel:** Expose your local server over HTTPS (`https://*.trycloudflare.com` or `https://<host>.ts.net`) with live download progress + auto-retries for `cloudflared`, automatic fallback from Cloudflare Quick Tunnel -> Tailscale Funnel -> Local LAN if `trycloudflare.com` is unavailable/rate-limited, plus unified direct mode subcommands (`ag-remote tunnel`, `ag-remote funnel`, `ag-remote lan`, etc.).
- **Daemon + Main Server Architecture:** Background Daemon (`port 4000`) manages tunnels, SSE terminal streaming, and Main Server (`port 4001`) lifecycle so you can restart or recover remotely.
- **Encrypted Mobile App QR Pairing (`[QR 1]`):** Embeds pairing credentials, Nostr E2EE signaling keys, and active connection URLs (`tunnelUrl`, `funnelUrl`, `localUrl`, `tailscaleUrl`) for instant one-scan setup in the Android app.

---

## Quick Start

Install **globally (`-g`)** so the `ag-remote` command works anywhere in your terminal:

```bash
npm install -g antigravity-remote-cli
ag-remote
```

> **Important (`-g` is required for `ag-remote`):** Do **not** copy `npm i antigravity-remote-cli` without `-g` from the npm sidebar if you want to run `ag-remote` directly. If you already installed it locally without `-g`, `ag-remote` will say *"command not found / not recognized"* — either run `npx ag-remote` in that folder, or reinstall globally with `npm install -g antigravity-remote-cli`.

Or run **Web-Only mode** in the foreground (no background Daemon on port `4000`, stops completely on `Ctrl+C`):

```bash
ag-remote --web-only --tunnel
```

Or run directly without installing globally:

```bash
npx antigravity-remote-cli
```

1. In an interactive terminal, choose a connection mode from the menu (**Cloudflare Quick Tunnel** is default option `1`), or run `ag-remote tunnel` / `ag-remote funnel` / `ag-remote lan` directly.
2. `ag-remote` checks if Antigravity CDP (`127.0.0.1:9222`) is reachable and auto-launches Antigravity IDE if needed.
3. Scan **[QR 1]** with the Android app or **[QR 2]** with your phone camera to open the Web UI pre-paired with your Server URL and API Key.

> **Note:** If Antigravity IDE is already open without `--remote-debugging-port=9222`, close it first or run with `--restart-ide`.

---

## CLI Command Aliases & Troubleshooting

Installing `antigravity-remote-cli` globally registers two binary commands:

- `ag-remote` — Primary short command for daily use
- `antigravity-remote-cli` — Full-name fallback command pointing to `bin/cli.js`

### Resolving Command Conflicts

If another tool on your `PATH` uses `ag-remote`:

1. **Use the full-name fallback command:**
   ```bash
   antigravity-remote-cli --tunnel
   ```
2. **Check which binary resolves first on your `PATH`:**
   - **Windows (PowerShell):** `Get-Command ag-remote`
   - **macOS / Linux:** `which -a ag-remote`
3. **Run directly via `npx`:**
   ```bash
   npx antigravity-remote-cli --tunnel
   ```

---

## Connection Modes

| Mode | Command | Best For | URL Stability |
| --- | --- | --- | --- |
| **1. Quick Tunnel** | `ag-remote tunnel` (or `--tunnel`) | Zero-setup remote access from anywhere | Temporary `trycloudflare.com` (auto-restarts on drop) |
| **2. Tailscale Funnel** | `ag-remote funnel` (or `--funnel`) | Permanent free HTTPS URL, no phone app required | Permanent `https://<host>.ts.net` |
| **3. Named Tunnel** | `ag-remote named-tunnel` (or `--tunnel-token <token> --public-url <url>`) | Unattended custom domain setup | Permanent custom HTTPS domain |
| **4. Local LAN** | `ag-remote lan` (or `--local`) | Fastest local Wi-Fi access | Local LAN IP (`192.168.x.x`) |
| **5. Tailscale IP** | `ag-remote tailscale-ip` | Private Tailscale mesh VPN | Static `100.x.x.x` Tailscale IP |

- **Cloudflare Named Tunnel Setup:** Create a tunnel in Cloudflare Zero Trust pointing to `http://localhost:4000`, and pass `--tunnel-token <token> --public-url https://your-domain.com` (or set `CF_TUNNEL_TOKEN` & `PUBLIC_URL`).
- **Tailscale Setup:** Install Tailscale on your PC and phone; `ag-remote` automatically detects your `100.64.x.x`–`100.127.x.x` Tailscale IP.

---

## CLI Flags & Daemon Commands

| Flag | Default | Description |
| --- | --- | --- |
| `-p, --port <number>` | `4000` | Port to bind the HTTP server |
| `-k, --key <string>` | Saved in `~/.antigravity-remote/config.json` | API key (`API_KEY` env); persisted across restarts |
| `--rotate-key`, `--new-key` | `false` | Generate a fresh API key and revoke old pairing links |
| `--cdp <url>` | `http://127.0.0.1:9222` | Antigravity CDP endpoint URL |
| `--projects-dir <path>` | `process.cwd()` | Default workspace directory |
| `--ide-path <path>` | Auto-detected | Override path to Antigravity IDE executable |
| `--no-launch` | `false` | Skip auto-launching Antigravity IDE with CDP |
| `--restart-ide` | `false` | Terminate existing Antigravity IDE processes and relaunch with CDP |
| `--tunnel` | `false` | Expose server via Cloudflare Quick Tunnel |
| `--tunnel-token <token>` | `CF_TUNNEL_TOKEN` | Run permanent Cloudflare Named Tunnel with token |
| `--funnel` | `false` | Expose server via Tailscale Funnel (`https://<host>.ts.net`) |
| `--local` | `false` | Start in Local LAN / Tailscale IP mode |
| `--public-url <url>` | `PUBLIC_URL` | Public domain URL for Named Tunnel Pairing URL & QR code |
| `--allow-sleep` | `false` | Allow the host PC to sleep while the server is running |
| `--web-only` | `false` | Run only the Web UI & IDE server in the foreground without Daemon (`4000`) |
| `--no-otp` | `false` | Disable 6-digit terminal OTP pairing and embed raw API key in QR |
| `--no-qr` | `false` | Disable terminal QR code output |

### Background Daemon & Security Commands

```bash
ag-remote start --tunnel   # Start daemon + server in background
ag-remote tunnel           # Switch/start in Cloudflare Tunnel mode
ag-remote funnel           # Switch/start in Tailscale Funnel mode
ag-remote lan              # Switch/start in Local LAN mode
ag-remote status           # Check daemon & server status
ag-remote logs             # View daemon output & tunnel URL
ag-remote code             # Show active 6-digit pairing OTP (Android OTPs are PC-only)
ag-remote sessions         # Interactive arrow-key menu to inspect/revoke paired devices
ag-remote revoke <id|--all> # Revoke a device session (or all) from PC terminal
ag-remote blocked          # View currently locked IPs, lock history, and unblock IPs
ag-remote restart          # Restart server
ag-remote restart-daemon   # Restart daemon
ag-remote stop             # Stop server
ag-remote stop --all       # Stop both daemon and main server
```

---

## Manual CDP Launch (Optional)

If you use `--no-launch`, start Antigravity manually with `--remote-debugging-port=9222`:

- **Windows (PowerShell):** `& "$env:LOCALAPPDATA\Programs\Antigravity IDE\Antigravity IDE.exe" --remote-debugging-port=9222`
- **macOS:** `/Applications/Antigravity.app/Contents/MacOS/Electron --remote-debugging-port=9222`
- **Linux:** `antigravity --remote-debugging-port=9222`

---

## REST API Reference

All `/api/*` endpoints require `Authorization: Bearer <apiKey>` or `x-api-key` and return JSON.

| Method | Endpoint | Description |
| --- | --- | --- |
| `POST` | `/api/pair/request` | Request a 6-digit RAM-only pairing OTP (`deviceName`, `clientType`) |
| `POST` | `/api/pair/verify` | Verify 6-digit OTP and issue a hashed `ag_dev_...` device token |
| `GET` | `/api/health` | Server status, `cliVersion`, `protocolVersion`, `cdpReachable`, and projects directory |
| `GET` | `/api/windows` | List active Antigravity IDE windows |
| `GET` | `/api/projects` | List open/recent projects and active workspace directory |
| `GET` | `/api/fs/list?path=...` | Browse PC drives and folders (with `isGitRepo` indicator) |
| `POST` | `/api/projects/open` | Open any PC folder in Antigravity IDE and update active `cwd` |
| `GET` | `/api/chat-messages` | Read formatted chat messages & `pendingActions` (`accept`, `reject`, `run`, `stop`) |
| `POST` | `/api/prompt` | Send a prompt to Antigravity chat |
| `POST` | `/api/chat-upload` / `/api/chat/attach` | Upload & attach images or files into Antigravity IDE chat |
| `POST` | `/api/action` | Trigger an IDE action (`accept`, `reject`, `run`, `stop`, `new-chat`, `save`, `escape`, `enter`) |
| `GET` / `POST` | `/api/models` | List or switch active Antigravity AI model |
| `GET` | `/api/screenshot` | Capture PNG screenshot of the IDE window |
| `POST` | `/api/click` / `/api/scroll` | Click normalized coordinates (`0..1`) or scroll the IDE window |
| `GET` / `POST` | `/api/git/status`, `/api/git/diff`, `/api/git/commit` | Inspect Git status, view diffs, and commit/push changes |
| `POST` | `/api/terminal` | Run a shell command in the active workspace |
| `GET` / `POST` | `/api/system`, `/api/system/power` | Monitor PC CPU/RAM/uptime and trigger server/PC power actions |

---

## Security Best Practices

- **Keep your API Key private:** `ag-remote` generates a 256-bit random hex key stored in `~/.antigravity-remote/config.json`, verified with `crypto.timingSafeEqual` and protected by brute-force rate limiting (5-minute lockout after failed attempts).
- **QR Pairing URL:** The Web UI reads `?server=` and `?key=` on load, saves them to `localStorage`, and immediately strips them from the browser URL via `window.history.replaceState`.
- **Tunnel Caution:** `--tunnel` creates a temporary public `trycloudflare.com` URL. Stop both servers (`ag-remote stop --all` or `Ctrl+C`) when finished, or rotate your key anytime with `ag-remote --rotate-key`.

---

## Native Android Companion App

Pair **`antigravity-remote-cli`** with our official **100% native Android app** ([`antigravity-remote-android`](https://github.com/MD-ELIUS/antigravity-remote-android)), built with **Kotlin, Jetpack Compose, and Material 3**:

- **Download Latest APK:** [Download antigravity-remote-android.apk](https://github.com/MD-ELIUS/antigravity-remote-android/releases/latest/download/antigravity-remote-android.apk)
- **Android GitHub Repository:** https://github.com/MD-ELIUS/antigravity-remote-android

### Version Compatibility

| `antigravity-remote-cli` (npm) | `antigravity-remote-android` (APK) | Pairing Mode |
| --- | --- | --- |
| `1.0.x` – `1.2.1` | `1.0.0` | Direct Key QR |
| `1.3.0+` | `1.1.0+` | 2-Step QR + 6-Digit OTP (pass `--no-otp` for legacy `1.0.0` APK) |

---

## FAQ

**Can I control Antigravity IDE from outside my home Wi-Fi?**  
Yes. Use `ag-remote tunnel` (Cloudflare Quick Tunnel) or `ag-remote funnel` (Tailscale Funnel) for instant HTTPS access without router port forwarding.

**Do I need to install an Android app to use it?**  
No. You can use the built-in mobile Web UI from any phone browser (iOS or Android) by scanning `[QR 2]`, or use the native Android app by scanning `[QR 1]` for encrypted Nostr URL sync and native controls.

**How do I stop both the main server and background daemon?**  
Run `ag-remote stop --all` in your terminal.

## License

MIT
