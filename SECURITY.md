# Security Model & Hardening (`antigravity-remote-cli`)

## 1. End-to-End Encrypted (E2EE) Decentralized Signaling
- On first run, `src/signaling.js` generates a 32-byte `pairId`, 32-byte `sharedSecret`, 32-byte `apiKey`, and 32-byte `nostrPrivKey` exclusively using Node.js `crypto.randomBytes(32)`.
- Active endpoint metadata (`localUrl`, `tunnelUrl`, `tailscaleUrl`) is encrypted locally with **AES-256-GCM** (`sharedSecret`, random 12-byte IV, 16-byte authentication tag) before leaving the machine.
- Public Nostr relays (`wss://relay.damus.io`, `wss://nos.lol`, `wss://relay.snort.social`) only ever receive ciphertext and cannot read your URLs, IP addresses, or credentials.

## 2. Local Credential Protection
- Credentials are stored in `~/.antigravity-remote/config.json` with strict `0600` file permissions (`chmodSync`).
- Neither `config.json` nor any private keys are ever committed or included in the npm package (`"files"` whitelist).

## 3. Constant-Time Authentication & Rate Limiting
- All protected HTTP endpoints (`/api/*`) and WebSocket (`/ws`) / SSE (`/api/terminal/stream`) connections validate `Authorization: Bearer <apiKey>` (or `x-api-key`) using `crypto.timingSafeEqual` to prevent timing attacks.
- In-memory IP-based rate limiting locks out any client IP for **5 minutes** after **5 failed authentication attempts** (`HTTP 429`).

## 4. Safe Binary Execution & Zero `postinstall` Scripts
- System tools (`cloudflared`, `tailscale`, `schtasks`, `launchctl`, `systemctl`, `shutdown`, `powershell.exe`, `/bin/sh`) are invoked strictly with argument arrays (`shell: false`)—never `shell: true` or string-concatenated `exec()`.
- `package.json` contains **zero** `postinstall` network scripts.
- When `--tunnel` is invoked without a global `cloudflared` binary, `src/tunnel.js` downloads the official binary on-demand and verifies its **SHA-256 checksum** before execution.

## 5. Zero Telemetry
- `antigravity-remote-cli` collects **zero** analytics, crash reports, or usage telemetry. All traffic stays between your host machine, your paired mobile device, and your chosen tunnel/relays.
