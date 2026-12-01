#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import fs from 'node:fs';
import readline from 'node:readline';
import readlinePromises from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import qrcode from 'qrcode-terminal';

import { createServer, attachWebSocketServer } from '../src/server.js';
import {
  startTunnel,
  startNamedTunnel,
  startTailscaleFunnel,
  checkCloudflared,
  checkTailscaleStatus,
  runTailscaleLogin,
  installTailscale,
} from '../src/tunnel.js';
import { ensureIdeRunning } from '../src/launcher.js';
import { isProjectFolder } from '../src/projects.js';
import { startKeepAwake } from '../src/keepAwake.js';
import { needsWindowsFirewallFix, fixWindowsFirewall } from '../src/network.js';
import {
  ensureIdentityConfig,
  saveConfigFields,
  buildMobilePairingPayload,
  publishEndpointsToNostr,
} from '../src/signaling.js';
import {
  startDaemon,
  stopDaemon,
  stopMainServerOnly,
  restartDaemon,
  statusDaemon,
  logsDaemon,
  readDaemonStatus,
  isDaemonRunning,
  isMainServerRunning,
  startMainServerDaemon,
  writeServerPid,
  clearServerPid,
  DEFAULT_DAEMON_PORT,
  DEFAULT_SERVER_PORT,
} from '../src/daemon.js';
import {
  enableAutostart,
  disableAutostart,
  statusAutostart,
  ensureAutostartOnFirstRun,
} from '../src/autostart.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pkg = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8')
);

async function waitForDaemonEndpoints({ expectTunnel = false, expectFunnel = false, startedAtMs = 0, timeoutMs = 15000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = readDaemonStatus();
    const updatedMs = status?.updatedAt ? Date.parse(status.updatedAt) : 0;
    if (status && updatedMs >= startedAtMs - 1000) {
      if (expectTunnel && status.tunnelUrl) return status;
      if (expectFunnel && typeof status.tailscaleUrl === 'string' && status.tailscaleUrl.startsWith('https://')) return status;
      if (!expectTunnel && !expectFunnel) return status;
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  return readDaemonStatus();
}

function resolveDirectWebUrl(status, fallbackUrl = null) {
  const funnelCandidate =
    typeof status?.tailscaleUrl === 'string' && status.tailscaleUrl.startsWith('https://')
      ? status.tailscaleUrl
      : null;
  const rawBase =
    funnelCandidate ||
    status?.tunnelUrl ||
    fallbackUrl ||
    status?.tailscaleUrl ||
    status?.localUrl ||
    '';
  return rawBase ? rawBase.replace(/\/+$/, '') : '';
}

function printDualQrCodes({
  identity,
  directBaseUrl = '',
  endpoints = {},
  showAppQr = true,
  showWebQr = true,
  label = 'Web Browser URL',
}) {
  const cleanBase = directBaseUrl ? directBaseUrl.replace(/\/+$/, '') : '';
  const directPairingUrl = cleanBase ? `${cleanBase}/?key=${encodeURIComponent(identity.apiKey)}` : '';

  if (showAppQr) {
    const mobilePayload = buildMobilePairingPayload({
      pairId: identity.pairId,
      sharedSecret: identity.sharedSecret,
      nostrPrivKey: identity.nostrPrivKey,
      apiKey: identity.apiKey,
      tunnelUrl: endpoints.tunnelUrl || null,
      funnelUrl: endpoints.funnelUrl || null,
      localUrl: endpoints.localUrl || null,
      tailscaleUrl: endpoints.tailscaleUrl || null,
    });
    console.log('\n\x1b[36m[QR 1] Mobile App Pairing QR (E2EE Nostr Always-On):\x1b[0m');
    console.log('  Scan with Antigravity Remote Android app (survives reboots & URL rotations).');
    console.log('  Download APK: https://github.com/MD-ELIUS/antigravity-remote-android/releases/latest/download/antigravity-remote-android.apk');
    qrcode.generate(mobilePayload, { small: true });
    console.log(`  Pair ID: ${identity.pairId.slice(0, 12)}...`);
  }

  if (showWebQr && directPairingUrl) {
    console.log('\n\x1b[32m[QR 2] Web Browser Direct QR (No App Needed):\x1b[0m');
    console.log('  Scan with phone camera to open the Web UI immediately in any browser.');
    qrcode.generate(directPairingUrl, { small: true });
    console.log(`  ${label}: ${directPairingUrl}`);
  } else if (showWebQr && !directPairingUrl) {
    console.log('\n\x1b[33m[QR 2] Web Browser Direct QR unavailable (no active URL yet).\x1b[0m');
  }
  console.log('');
}

function printSecurityAndStopInstructions({ isForeground = false, webOnly = false } = {}) {
  const RED_BOLD = '\x1b[1;31m';
  const YELLOW = '\x1b[33m';
  const CYAN = '\x1b[36m';
  const RESET = '\x1b[0m';
  const stopLines = webOnly
    ? `${YELLOW}  • Stop Web Server: ${CYAN}Ctrl+C${YELLOW} (Web-Only mode — no background Daemon is running)${RESET}\n`
    : (isForeground
        ? `${YELLOW}  • Stop Main Server (Port 4001) only: ${CYAN}Ctrl+C${YELLOW} or ${CYAN}ag-remote stop${YELLOW} (keeps Daemon 4000 & Direct Terminal alive)${RESET}\n`
        : `${YELLOW}  • Stop Main Server (Port 4001) only: ${CYAN}ag-remote stop${YELLOW} (keeps Daemon 4000 & Direct Terminal alive)${RESET}\n`) +
      `${YELLOW}  • Stop BOTH Main Server & Daemon (Port 4000): ${CYAN}ag-remote stop --all${YELLOW} (revokes all access & closes tunnels)${RESET}\n`;
  console.log(
    `${RED_BOLD}[SECURITY WARNING]${RESET} ${YELLOW}NEVER share this QR code, Pairing URL, or API Key (or screenshots of them).${RESET}\n` +
    `${YELLOW}Anyone with the link can control your Antigravity IDE, files, and terminal while the servers are running.${RESET}\n` +
    stopLines +
    `${CYAN}Contact & Support: mdelius.nfs@gmail.com${RESET}\n`
  );
}

function printDaemonEndpointsAndQr(identity, status = readDaemonStatus(), extraArgs = []) {
  if (status) {
    console.log('');
    if (status.localUrl) console.log(`Local LAN URL:       ${status.localUrl}`);
    if (status.tailscaleUrl) console.log(`Tailscale URL:       ${status.tailscaleUrl}`);
    if (status.tunnelUrl) console.log(`Cloudflare Tunnel:   ${status.tunnelUrl}`);
    const nostrText = status.nostrPublished
      ? `\x1b[32mPublished (${status.nostrPublishedCount || 1} relays)\x1b[0m`
      : '\x1b[33mPending / Offline\x1b[0m';
    console.log(`Nostr E2EE Signal:   ${nostrText}`);
  }

  const hasAppFlag = extraArgs.includes('--app-qr');
  const hasWebFlag = extraArgs.includes('--web-qr');
  const showAppQr = !hasWebFlag || hasAppFlag;
  const showWebQr = !hasAppFlag || hasWebFlag;

  const funnelUrl =
    typeof status?.tailscaleUrl === 'string' && status.tailscaleUrl.startsWith('https://')
      ? status.tailscaleUrl
      : null;

  printDualQrCodes({
    identity,
    directBaseUrl: resolveDirectWebUrl(status),
    endpoints: {
      tunnelUrl: status?.tunnelUrl || null,
      funnelUrl,
      localUrl: status?.localUrl || null,
      tailscaleUrl: status?.tailscaleUrl || null,
    },
    showAppQr,
    showWebQr,
  });
  printSecurityAndStopInstructions({ isForeground: false });
}

const DIRECT_MODE_SUBCMDS = new Set([
  'tunnel',
  'funnel',
  'named-tunnel',
  'lan',
  'tailscale-ip',
  'tailscale',
]);
const rawSubcmd = process.argv[2];
const isDirectModeSubcmd = DIRECT_MODE_SUBCMDS.has(rawSubcmd);
const subcmd = isDirectModeSubcmd ? 'start' : rawSubcmd;

if (
  subcmd === 'start' ||
  subcmd === 'stop' ||
  subcmd === 'restart' ||
  subcmd === 'status' ||
  subcmd === 'logs' ||
  subcmd === 'qr' ||
  subcmd === 'autostart'
) {
  const extraArgs = isDirectModeSubcmd
    ? [`--${rawSubcmd}`, ...process.argv.slice(3)]
    : process.argv.slice(3);
  const daemonEntry = path.resolve(__dirname, '../src/daemon.js');
  if (subcmd === 'start') {
    const daemonOnly = extraArgs.includes('--daemon-only');
    const skipAutostart = extraArgs.includes('--no-autostart');
    const remainingFlags = extraArgs.filter(
      (arg) => arg !== '-d' && arg !== '--daemon' && arg !== '--daemon-only' && arg !== '--no-autostart'
    );
    const hasExplicitMode = remainingFlags.some((f) =>
      ['--tunnel', '--funnel', '--named-tunnel', '--tunnel-token', '--lan', '--local', '--tailscale-ip', '--tailscale'].includes(f)
    );
    if (!hasExplicitMode) {
      remainingFlags.push('--tunnel');
    }

    const tunnelFlag = remainingFlags.includes('--funnel') ? '--funnel' : '--tunnel';
    await ensureAutostartOnFirstRun({ skip: skipAutostart, tunnelFlag });

    const daemonFlags = ['--port', String(DEFAULT_DAEMON_PORT), '--server-port', String(DEFAULT_SERVER_PORT)];
    if (remainingFlags.includes('--tunnel')) daemonFlags.push('--tunnel');
    else if (remainingFlags.includes('--funnel')) daemonFlags.push('--funnel');

    const startedAtMs = Date.now();
    await startDaemon(daemonEntry, daemonFlags);
    console.log('Antigravity Remote daemon (port 4000) started in background.');

    if (!daemonOnly) {
      await startMainServerDaemon(__filename, remainingFlags);
      console.log('Antigravity Main Server (port 4001) & IDE launcher started in background.');
    }

    const expectTunnel = remainingFlags.includes('--tunnel');
    const expectFunnel = remainingFlags.includes('--funnel');
    if (expectTunnel || expectFunnel) {
      console.log('Waiting for tunnel & E2EE Nostr broadcast...');
    }
    const status = await waitForDaemonEndpoints({
      expectTunnel,
      expectFunnel,
      startedAtMs,
      timeoutMs: expectTunnel || expectFunnel ? 18000 : 4000,
    });
    const id = ensureIdentityConfig();
    printDaemonEndpointsAndQr(id, status, extraArgs);
  } else if (subcmd === 'stop') {
    if (extraArgs.includes('--all')) {
      await stopDaemon({ includeMainServer: true });
    } else {
      await stopMainServerOnly();
    }
  } else if (subcmd === 'restart') {
    await restartDaemon(daemonEntry, extraArgs);
  } else if (subcmd === 'status') {
    statusDaemon();
    const id = ensureIdentityConfig();
    printDaemonEndpointsAndQr(id, readDaemonStatus(), extraArgs);
  } else if (subcmd === 'qr') {
    const id = ensureIdentityConfig();
    printDaemonEndpointsAndQr(id, readDaemonStatus(), extraArgs);
  } else if (subcmd === 'logs') {
    logsDaemon();
  } else if (subcmd === 'autostart') {
    const action = (extraArgs[0] || 'on').toLowerCase();
    if (action === 'on' || action === 'enable') {
      await enableAutostart();
    } else if (action === 'off' || action === 'disable' || action === '--remove' || action === 'remove') {
      await disableAutostart();
    } else if (action === 'status') {
      await statusAutostart();
    } else {
      console.error('Usage: ag-remote autostart [on|off|--remove|status]');
      process.exit(1);
    }
  }
  process.exit(0);
}

function isTailscaleIp(ip) {
  const parts = String(ip || '').split('.').map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function getTailscaleIp() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal && isTailscaleIp(iface.address)) {
        return iface.address;
      }
    }
  }
  return null;
}

const VIRTUAL_ADAPTER_REGEX = /(tailscale|vethernet|wsl|virtualbox|vmware|docker|hyper-v)/i;

function getLanIp() {
  const interfaces = os.networkInterfaces();
  let match192 = null;
  let match10 = null;
  let match172 = null;
  let fallback = null;

  for (const name of Object.keys(interfaces)) {
    if (VIRTUAL_ADAPTER_REGEX.test(name)) continue;

    for (const iface of interfaces[name] || []) {
      if (iface.family !== 'IPv4' || iface.internal) continue;
      const ip = iface.address || '';
      if (ip.startsWith('127.') || ip.startsWith('169.254.') || isTailscaleIp(ip)) {
        continue;
      }

      const parts = ip.split('.').map(Number);
      if (parts[0] === 192 && parts[1] === 168) {
        if (!match192) match192 = ip;
      } else if (parts[0] === 10) {
        if (!match10) match10 = ip;
      } else if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) {
        if (!match172) match172 = ip;
      } else if (!fallback) {
        fallback = ip;
      }
    }
  }

  return match192 || match10 || match172 || fallback || '127.0.0.1';
}

function printSummaryBox({
  localUrl,
  lanUrl,
  tailscaleUrl,
  funnelUrl,
  tunnelUrl,
  namedTunnelActive,
  keepAwakeActive,
  apiKey,
  cdpUrl,
  projectsDir,
}) {
  const lines = [
    `Antigravity Remote CLI v${pkg.version}`,
    `Local URL:    ${localUrl}`,
    `LAN URL:      ${lanUrl}`,
    ...(tailscaleUrl ? [`Tailscale:    ${tailscaleUrl}`] : []),
    ...(funnelUrl ? [`Funnel URL:   ${funnelUrl}`] : []),
    ...(tunnelUrl ? [`Tunnel URL:   ${tunnelUrl}`] : []),
    ...(namedTunnelActive ? ['Tunnel Mode:  Permanent Named Tunnel (http2)'] : []),
    `Keep-Awake:   ${keepAwakeActive ? 'Enabled (system stays awake)' : 'Disabled (--allow-sleep)'}`,
    `CDP Endpoint: ${cdpUrl}`,
    `Projects Dir: ${projectsDir}`,
    `API Key:      ${apiKey}`,
    `npm Package:  https://www.npmjs.com/package/antigravity-remote-cli`,
    `CLI GitHub:   https://github.com/MD-ELIUS/antigravity-remote-cli`,
    `Android App:  https://github.com/MD-ELIUS/antigravity-remote-android`,
  ];

  const width = Math.max(...lines.map((l) => l.length)) + 4;
  const border = '+' + '-'.repeat(width) + '+';

  console.log('');
  console.log(border);
  for (const line of lines) {
    console.log(`|  ${line.padEnd(width - 4)}  |`);
  }
  console.log(border);
  console.log('');
}

const program = new Command();

program
  .name('ag-remote')
  .description('Remotely control Antigravity IDE from a mobile browser or custom mobile app')
  .version(pkg.version)
  .option('-p, --port <number>', 'Port to bind the HTTP server', '4000')
  .option('-k, --key <string>', 'Custom API key (min 12 chars, or API_KEY env; persisted automatically if omitted)')
  .option('--rotate-key', 'Generate a new API key and overwrite ~/.antigravity-remote/config.json', false)
  .option('--new-key', 'Alias for --rotate-key (generate a new API key and revoke old links)', false)
  .option('--cdp <url>', 'Antigravity CDP endpoint URL', 'http://127.0.0.1:9222')
  .option('--projects-dir <path>', 'Root directory for projects, files, and terminal (auto-detects parent workspace if cwd is a project)')
  .option('--ide-path <path>', 'Override path to Antigravity IDE executable')
  .option('--no-launch', 'Skip auto-launching Antigravity IDE with CDP')
  .option('--restart-ide', 'Terminate existing Antigravity IDE processes and relaunch with CDP', false)
  .option('--tunnel', 'Expose server via Cloudflare Quick Tunnel (cloudflared http2)', false)
  .option('--tunnel-token <token>', 'Run permanent Cloudflare Named Tunnel with token (or CF_TUNNEL_TOKEN env)')
  .option('--named-tunnel', 'Expose server via saved Cloudflare Named Tunnel token', false)
  .option('--funnel', 'Expose server via Tailscale Funnel (https://<host>.ts.net)', false)
  .option('--local', 'Skip interactive menu and start in Local LAN mode', false)
  .option('--lan', 'Alias for --local (start in Local LAN mode)', false)
  .option('--tailscale-ip', 'Expose server via private Tailscale IP (100.x.x.x)', false)
  .option('--tailscale', 'Alias for --tailscale-ip', false)
  .option('--public-url <url>', 'Public domain URL for Named Tunnel Pairing URL & QR code (or PUBLIC_URL env)')
  .option('--allow-sleep', 'Allow the host PC to sleep while server is running', false)
  .option('--daemon-only', 'Start only the background Daemon (port 4000) without Antigravity IDE or Main Server (port 4001)', false)
  .option('--web-only', 'Run only the Web UI & IDE server in the foreground without background Daemon (port 4000)', false)
  .option('--no-autostart', 'Skip automatic boot autostart setup on first run')
  .option('--no-qr', 'Disable terminal QR code output');

program.parse(process.argv);
const opts = program.opts();

function normalizePublicUrl(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (!/^https?:\/\//i.test(trimmed)) {
    trimmed = `https://${trimmed}`;
  }
  return trimmed;
}

function resolveApiKey({ customKey, rotateKey } = {}) {
  const explicit = (customKey || process.env.API_KEY || '').trim();
  if (explicit && !rotateKey) {
    if (explicit.length < 12) {
      console.error('Error: Custom API key must be at least 12 characters long.');
      process.exit(1);
    }
    return explicit;
  }

  const configDir = path.join(os.homedir(), '.antigravity-remote');
  const configPath = path.join(configDir, 'config.json');

  if (!rotateKey && fs.existsSync(configPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (parsed && typeof parsed.apiKey === 'string' && parsed.apiKey.trim()) {
        return parsed.apiKey.trim();
      }
    } catch {
      // Corrupt config; regenerate below
    }
  }

  const newKey = crypto.randomBytes(16).toString('base64url');
  try {
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(configPath, JSON.stringify({ apiKey: newKey }, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    });
    if (rotateKey) {
      console.log('API Key rotated. Previous pairing URLs are now invalid.');
    } else {
      console.log(`Saved persistent API key to ${configPath}`);
    }
  } catch (err) {
    console.warn(`[Warning] Could not persist API key to ${configPath}: ${err.message}`);
  }

  return newKey;
}

function extractTunnelToken(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') return '';
  const stripped = rawInput.trim().replace(/^["']+|["']+$/g, '').trim();
  if (!stripped) return '';
  const lastPart = stripped.split(/\s+/).pop() || '';
  return lastPart.replace(/^["']+|["']+$/g, '').trim();
}

function loadCliConfig() {
  const configPath = path.join(os.homedir(), '.antigravity-remote', 'config.json');
  try {
    if (fs.existsSync(configPath)) {
      return JSON.parse(fs.readFileSync(configPath, 'utf8')) || {};
    }
  } catch {
    // ignore corrupt config
  }
  return {};
}

function saveCliConfig(updates) {
  const configDir = path.join(os.homedir(), '.antigravity-remote');
  const configPath = path.join(configDir, 'config.json');
  try {
    const existing = loadCliConfig();
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(configPath, JSON.stringify({ ...existing, ...updates }, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    });
  } catch {
    // ignore
  }
}

function writeDaemonStatus({ tunnelUrl, connectionMode, port: activePort, apiKey: activeKey }) {
  const statusDir = path.join(os.homedir(), '.antigravity-remote');
  const statusPath = path.join(statusDir, 'daemon-status.json');
  try {
    fs.mkdirSync(statusDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      statusPath,
      JSON.stringify(
        {
          tunnelUrl: tunnelUrl || null,
          connectionMode: connectionMode || 'cloudflare_quick',
          port: activePort,
          apiKey: activeKey,
          updatedAt: new Date().toISOString(),
        },
        null,
        2
      ) + '\n',
      { encoding: 'utf8', mode: 0o600 }
    );
  } catch {
    // ignore
  }
}

const savedCfg = loadCliConfig();
const port = Number(opts.port) || DEFAULT_DAEMON_PORT;
const serverPort = DEFAULT_SERVER_PORT;
const rotateKeyFlag = Boolean(opts.rotateKey || opts.newKey);
let identity;
try {
  identity = ensureIdentityConfig({
    customKey: opts.key || process.env.API_KEY || '',
    rotateKey: rotateKeyFlag,
  });
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}
if (rotateKeyFlag) {
  console.log('API Key rotated. Previous pairing URLs are now invalid.');
}
let apiKey = identity.apiKey;
const { pairId, sharedSecret, nostrPrivKey } = identity;
const cdpUrl = opts.cdp;
const idePath = opts.idePath;
const autoLaunch = opts.launch !== false;
const restartIde = Boolean(opts.restartIde);
let tunnelToken = extractTunnelToken(
  opts.tunnelToken || process.env.CF_TUNNEL_TOKEN || (opts.namedTunnel ? savedCfg.tunnelToken : '') || ''
);
let publicUrl = normalizePublicUrl(
  opts.publicUrl || process.env.PUBLIC_URL || (opts.namedTunnel ? savedCfg.publicUrl : '') || ''
);
let useFunnel = Boolean(opts.funnel);
let useTunnel = Boolean(opts.tunnel);
const useLocal = Boolean(opts.local || opts.lan);
let useTailscaleIp = Boolean(opts.tailscaleIp || opts.tailscale);
const allowSleep = Boolean(opts.allowSleep);
const webOnly = Boolean(opts.webOnly);
const showQr = opts.qr !== false;

if ([useLocal, useTailscaleIp, useFunnel, useTunnel, Boolean(tunnelToken)].filter(Boolean).length > 1) {
  console.error('Error: --local/--lan, --tailscale-ip, --funnel, --tunnel, and --tunnel-token are mutually exclusive. Choose one.');
  process.exit(1);
}

if (rotateKeyFlag && !useLocal && !useTailscaleIp && !useFunnel && !useTunnel && !tunnelToken) {
  console.log(`New API Key: ${apiKey}`);
  process.exit(0);
}

let projectsDir;
let defaultProject = '.';

if (opts.projectsDir) {
  projectsDir = path.resolve(opts.projectsDir);
  if (!fs.existsSync(projectsDir) || !fs.statSync(projectsDir).isDirectory()) {
    console.error(`Error: --projects-dir path does not exist or is not a directory: ${projectsDir}`);
    process.exit(1);
  }
} else {
  const cwd = path.resolve(process.cwd());
  if (isProjectFolder(cwd)) {
    projectsDir = path.dirname(cwd);
    defaultProject = path.basename(cwd);
  } else {
    projectsDir = cwd;
    defaultProject = '.';
  }
}

let server;
let wss = null;
let tunnelHandle = null;
let keepAwakeHandle = null;
let isShuttingDown = false;

function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`\nReceived ${signal}. Stopping Main Antigravity Server (port ${serverPort})...`);
  clearServerPid();

  if (keepAwakeHandle) {
    keepAwakeHandle.stop();
  }

  if (tunnelHandle) {
    if (typeof tunnelHandle.stop === 'function') {
      tunnelHandle.stop();
    } else if (typeof tunnelHandle.close === 'function') {
      tunnelHandle.close();
    }
  }

  if (wss) {
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // Ignore already-closed WebSocket client
      }
    }
    wss.close();
  }

  if (server) {
    server.close(() => {
      process.exit(0);
    });
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    setTimeout(() => process.exit(0), 3000).unref();
  } else {
    process.exit(0);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// Keep server alive on transient errors
process.on('uncaughtException', (err) => {
  console.error('[UncaughtException]', err?.stack || err?.message || err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[UnhandledRejection]', reason);
});
process.on('exit', (code) => {
  if (keepAwakeHandle) {
    keepAwakeHandle.stop();
  }
  console.log(`[CLI] Process exiting with code ${code}`);
});

const MENU_OPTIONS = [
  { label: 'Cloudflare Quick Tunnel', desc: '(Free temporary URL, zero setup)' },
  { label: 'Tailscale Funnel', desc: '(Permanent free HTTPS URL, no phone app)' },
  { label: 'Cloudflare Named Tunnel', desc: '(Permanent custom domain)' },
  { label: 'Local LAN', desc: '(Same Wi-Fi, no phone app)' },
  { label: 'Tailscale App IP', desc: '(Requires Tailscale app on phone)' },
  { label: 'Rotate API Key', desc: '(Generate new key & revoke old)' },
];

function selectConnectionMenu() {
  return new Promise((resolve) => {
    let selected = 0;
    const totalLines = MENU_OPTIONS.length + 2; // options + blank + hint
    let renderedOnce = false;

    const CYAN_BOLD = '\x1b[1;36m';
    const GREEN_BOLD = '\x1b[1;32m';
    const DIM = '\x1b[2m';
    const RESET = '\x1b[0m';

    function render() {
      if (renderedOnce) {
        process.stdout.write(`\x1b[${totalLines}A`);
      }
      renderedOnce = true;

      for (let i = 0; i < MENU_OPTIONS.length; i++) {
        const opt = MENU_OPTIONS[i];
        const isSel = i === selected;
        const prefix = isSel ? `${GREEN_BOLD}❯${RESET}` : ' ';
        const num = `${i + 1})`;
        const title = isSel ? `${CYAN_BOLD}${num} ${opt.label.padEnd(28)}${RESET}` : `${num} ${opt.label.padEnd(28)}`;
        const desc = `${DIM}${opt.desc}${RESET}`;
        process.stdout.write(`\x1b[2K${prefix} ${title} ${desc}\n`);
      }
      process.stdout.write('\x1b[2K\n');
      process.stdout.write(`\x1b[2K${DIM}Use ↑/↓ arrows or press 1-6, Enter to select, Ctrl+C to exit${RESET}\n`);
    }

    function cleanup() {
      process.stdin.removeListener('keypress', onKeypress);
      if (process.stdin.isTTY) {
        process.stdin.setRawMode(false);
      }
      process.stdout.write('\x1b[?25h');
    }

    function onKeypress(str, key = {}) {
      if (key.ctrl && key.name === 'c') {
        cleanup();
        process.stdout.write('\n');
        process.exit(0);
      }

      if (key.name === 'up') {
        selected = (selected - 1 + MENU_OPTIONS.length) % MENU_OPTIONS.length;
        render();
        return;
      }

      if (key.name === 'down') {
        selected = (selected + 1) % MENU_OPTIONS.length;
        render();
        return;
      }

      if (str === '1' || str === '2' || str === '3' || str === '4' || str === '5' || str === '6') {
        selected = Number(str) - 1;
        render();
        cleanup();
        resolve(selected + 1);
        return;
      }

      if (key.name === 'return' || key.name === 'enter') {
        cleanup();
        resolve(selected + 1);
      }
    }

    console.log('\nSelect connection mode:');
    process.stdout.write('\x1b[?25l');
    readline.emitKeypressEvents(process.stdin);
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
    }
    process.stdin.resume();
    render();
    process.stdin.on('keypress', onKeypress);
  });
}

let cameFromInteractiveMenu = false;

async function waitForEnterToReturn() {
  const rl = readlinePromises.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    await rl.question('Press Enter to return to the main menu (or Ctrl+C to exit)...');
  } finally {
    rl.close();
  }
}

async function askYesNo(promptText) {
  const rl = readlinePromises.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const ans = (await rl.question(promptText)).trim().toLowerCase();
    return !ans || ans === 'y' || ans === 'yes';
  } finally {
    rl.close();
  }
}

async function ensureTailscaleReadyInteractive(modeLabel) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await checkTailscaleStatus();
      return true;
    } catch (err) {
      if (err.code === 'TAILSCALE_NOT_INSTALLED' && process.stdin.isTTY) {
        const shouldInstall = await askYesNo(
          '\nTailscale is not installed. Install it automatically via terminal now? (Y/n): '
        );
        if (shouldInstall) {
          console.log('');
          const installed = await installTailscale();
          if (installed) {
            continue;
          }
          console.error(`\n\x1b[31m[${modeLabel}]\x1b[0m\nAutomatic install failed or was cancelled.\n${err.message}\n`);
          await waitForEnterToReturn();
          return false;
        }
      }

      if (err.code === 'TAILSCALE_NOT_LOGGED_IN' && process.stdin.isTTY) {
        const shouldLogin = await askYesNo(
          '\nTailscale is not logged in. Run "tailscale login" now to get a login link? (Y/n): '
        );
        if (shouldLogin) {
          console.log('');
          const loggedIn = await runTailscaleLogin();
          if (loggedIn) {
            continue;
          }
        }
      }

      console.error(`\n\x1b[31m[${modeLabel}]\x1b[0m\n${err.message}\n`);
      await waitForEnterToReturn();
      return false;
    }
  }
  return false;
}

async function promptConnectionMode() {
  if (useLocal || useTailscaleIp || useFunnel || useTunnel || tunnelToken || !process.stdin.isTTY) {
    return;
  }

  cameFromInteractiveMenu = true;

  while (true) {
    const choice = await selectConnectionMenu();

    if (choice === 1) {
      try {
        await checkCloudflared();
      } catch (err) {
        console.error(`\n\x1b[31m[Cloudflare Quick Tunnel]\x1b[0m\n${err.message}\n`);
        await waitForEnterToReturn();
        continue;
      }
      useTunnel = true;
      return;
    }
    if (choice === 2) {
      if (await ensureTailscaleReadyInteractive('Tailscale Funnel')) {
        useFunnel = true;
        return;
      }
      continue;
    }
    if (choice === 4) {
      return;
    }
    if (choice === 5) {
      if (!(await ensureTailscaleReadyInteractive('Tailscale App IP'))) {
        continue;
      }
      if (!getTailscaleIp()) {
        console.error('\n\x1b[31m[Tailscale App IP]\x1b[0m\nTailscale is running, but no 100.x.x.x IP address was detected yet.\nMake sure Tailscale is connected and try again.\n');
        await waitForEnterToReturn();
        continue;
      }
      useTailscaleIp = true;
      return;
    }

    if (choice === 6) {
      const confirmed = await askYesNo(
        '\nGenerate a new API Key and invalidate all existing links? (Y/n): '
      );
      if (confirmed) {
        apiKey = ensureIdentityConfig({ rotateKey: true }).apiKey;
        console.log(`\x1b[32mNew API Key:\x1b[0m ${apiKey}\n`);
      }
      continue;
    }

    if (choice === 3) {
      try {
        await checkCloudflared();
      } catch (err) {
        console.error(`\n\x1b[31m[Cloudflare Named Tunnel]\x1b[0m\n${err.message}\n`);
        await waitForEnterToReturn();
        continue;
      }

      const rl = readlinePromises.createInterface({
        input: process.stdin,
        output: process.stdout,
      });

      try {
        console.log('\n\x1b[36mCloudflare Named Tunnel Setup (Requires a domain on Cloudflare):\x1b[0m');
        console.log('  Step 1: Open https://one.dash.cloudflare.com -> Networks -> Tunnels -> Create a tunnel (Cloudflared).');
        console.log('  Step 2: Copy ONLY the token (starts with "eyJ...") from the install command and paste it below.');
        console.log(`  Step 3: In "Public Hostname" tab, add your subdomain (e.g. ide.yourdomain.com) -> Service: HTTP -> URL: localhost:${port}.`);
        console.log('\n(Type "b" or press Enter on empty token to go back)');
        const rawToken = (await rl.question('Enter Cloudflare Tunnel Token (or "b" to go back): ')).trim();
        const lowerToken = rawToken.toLowerCase();
        if (!rawToken || lowerToken === 'b' || lowerToken === 'back') {
          continue;
        }
        const extractedToken = extractTunnelToken(rawToken);
        if (!extractedToken) {
          continue;
        }

        let resolvedUrl = publicUrl;
        if (!resolvedUrl) {
          const rawUrl = (
            await rl.question('Enter Public URL (optional, e.g. https://ide.yourdomain.com, or "b" to go back): ')
          ).trim();
          const lowerUrl = rawUrl.toLowerCase();
          if (lowerUrl === 'b' || lowerUrl === 'back') {
            continue;
          }
          resolvedUrl = normalizePublicUrl(rawUrl);
        }

        tunnelToken = extractedToken;
        publicUrl = resolvedUrl;
        return;
      } finally {
        rl.close();
      }
    }
  }
}

async function ensureWindowsFirewallForLan() {
  if (
    process.platform !== 'win32' ||
    !process.stdin.isTTY ||
    useFunnel ||
    useTunnel ||
    tunnelToken ||
    useTailscaleIp
  ) {
    return;
  }

  const needsFix = await needsWindowsFirewallFix(port);
  if (!needsFix) return;

  const rl = readlinePromises.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  let ans = 'y';
  try {
    ans = (
      await rl.question(
        `\nWindows Firewall may block phone access on port ${port}. Fix automatically? (Y/n): `
      )
    )
      .trim()
      .toLowerCase();
  } finally {
    rl.close();
  }

  if (!ans || ans === 'y' || ans === 'yes') {
    const fixed = await fixWindowsFirewall(port);
    if (fixed) {
      console.log(`\x1b[32mFirewall rule added for port ${port}.\x1b[0m`);
    } else {
      console.warn(
        `\x1b[33mFirewall rule was not added (UAC cancelled or failed). If your phone cannot connect, allow port ${port} in Windows Firewall.\x1b[0m`
      );
    }
  }
}

async function main() {
  await promptConnectionMode();
  await ensureAutostartOnFirstRun({
    skip: opts.autostart === false,
    tunnelFlag: useFunnel ? '--funnel' : '--tunnel',
  });
  await ensureWindowsFirewallForLan();

  if (!allowSleep) {
    keepAwakeHandle = startKeepAwake();
  }

  if (autoLaunch) {
    await ensureIdeRunning({
      cdpUrl,
      idePath,
      projectsDir,
      restartIde,
    });
  }

  const app = createServer({ apiKey, cdpUrl, projectsDir, defaultProject, idePath });

  // Ensure the ultra-lightweight Daemon (port 4000) is running in background (unless --web-only)
  const daemonEntry = path.resolve(__dirname, '../src/daemon.js');
  const daemonStartedAt = Date.now();
  if (!webOnly && !isDaemonRunning()) {
    const daemonArgs = ['--port', String(port), '--server-port', String(serverPort)];
    if (useTunnel) daemonArgs.push('--tunnel');
    else if (useFunnel) daemonArgs.push('--funnel');
    await startDaemon(daemonEntry, daemonArgs);
  }

  const listenPort = webOnly ? port : serverPort;
  const listenHost = webOnly ? '0.0.0.0' : '127.0.0.1';
  server = app.listen(listenPort, listenHost, async () => {
    writeServerPid(process.pid);
    wss = attachWebSocketServer(server, { apiKey, cdpUrl });
    app.locals.wss = wss;
    const lanIp = getLanIp();
    const tailscaleIp = getTailscaleIp();

    const modeMeta = tunnelToken
      ? { connectionMode: 'cloudflare_named' }
      : useFunnel
        ? { connectionMode: 'tailscale_funnel' }
        : useTunnel
          ? { connectionMode: 'cloudflare_quick' }
          : useTailscaleIp
            ? { connectionMode: 'tailscale_ip' }
            : { connectionMode: 'local_lan' };

    if (tunnelToken) {
      saveConfigFields({ tunnelToken, ...(publicUrl ? { publicUrl } : {}) });
    }

    const localUrl = `http://localhost:${port}`;
    const lanUrl = `http://${lanIp}:${port}`;
    let tailscaleUrl = tailscaleIp ? `http://${tailscaleIp}:${port}` : null;
    let funnelUrl = null;
    let tunnelUrl = null;
    let namedTunnelActive = false;

    function printPairingInfo(activeUrl, label = 'Pairing URL') {
      if (showQr) {
        printDualQrCodes({
          identity: { pairId, sharedSecret, nostrPrivKey, apiKey },
          directBaseUrl: activeUrl,
          endpoints: {
            tunnelUrl: tunnelUrl || null,
            funnelUrl: funnelUrl || null,
            localUrl: lanUrl || null,
            tailscaleUrl: tailscaleUrl || null,
          },
          showAppQr: !webOnly,
          showWebQr: true,
          label,
        });
      } else if (activeUrl) {
        console.log(`${label}: ${activeUrl}/?key=${encodeURIComponent(apiKey)}`);
        console.log(`Pair ID: ${pairId.slice(0, 12)}...\n`);
      }
    }

    async function launchQuickTunnel(isRestart = false, attempt = 1) {
      try {
        tunnelHandle = await startTunnel(port, {
          onUnexpectedExit: (code) => {
            if (isShuttingDown) return;
            console.warn(
              `\n\x1b[33m[Warning] Cloudflare Tunnel exited unexpectedly (code ${code}). Restarting in 3 seconds...\x1b[0m`
            );
            setTimeout(() => {
              if (!isShuttingDown) {
                launchQuickTunnel(true);
              }
            }, 3000).unref();
          },
        });
        tunnelUrl = tunnelHandle.url;
        if (isRestart) {
          console.log(`\n\x1b[32m[Tunnel Restored]\x1b[0m New Tunnel URL: ${tunnelUrl}`);
          printPairingInfo(tunnelUrl);
        }
      } catch (err) {
        if (!isRestart && attempt < 2) {
          console.warn(`\x1b[33m[Retry]\x1b[0m Tunnel attempt ${attempt} failed (${err.message}). Retrying in 2s...`);
          await new Promise((r) => setTimeout(r, 2000));
          return launchQuickTunnel(false, attempt + 1);
        }
        console.warn(`[Warning] Tunnel unavailable: ${err.message}`);
        if (!isRestart) {
          console.warn('Continuing with Local/LAN URLs.\n');
        }
      }
    }

    async function launchNamedTunnel(isRestart = false) {
      try {
        tunnelHandle = await startNamedTunnel(tunnelToken, {
          onUnexpectedExit: (code) => {
            if (isShuttingDown) return;
            console.warn(
              `\n\x1b[33m[Warning] Named Tunnel exited unexpectedly (code ${code}). Restarting in 3 seconds...\x1b[0m`
            );
            setTimeout(() => {
              if (!isShuttingDown) {
                launchNamedTunnel(true);
              }
            }, 3000).unref();
          },
        });
        namedTunnelActive = true;
        if (isRestart) {
          console.log('\n\x1b[32m[Named Tunnel Restored]\x1b[0m Connected.');
        }
      } catch (err) {
        console.warn(`[Warning] Named tunnel unavailable: ${err.message}`);
      }
    }

    async function launchTailscaleFunnel(isRestart = false) {
      try {
        tunnelHandle = await startTailscaleFunnel(port, {
          onUnexpectedExit: (code, detail) => {
            if (isShuttingDown) return;
            console.warn(
              `\n\x1b[33m[Warning] Tailscale Funnel exited unexpectedly (code ${code}).${detail ? ` Output: ${detail}` : ''} Restarting in 3 seconds...\x1b[0m`
            );
            setTimeout(() => {
              if (!isShuttingDown) {
                launchTailscaleFunnel(true);
              }
            }, 3000).unref();
          },
        });
        funnelUrl = tunnelHandle.url;
        if (isRestart) {
          console.log(`\n\x1b[32m[Funnel Restored]\x1b[0m Funnel URL: ${funnelUrl}`);
          printPairingInfo(funnelUrl, 'Funnel Pairing URL');
        }
        return true;
      } catch (err) {
        if (!isRestart) {
          console.error(`\n\x1b[31m[Tailscale Funnel Error]\x1b[0m\n${err.message}\n`);
          if (keepAwakeHandle) keepAwakeHandle.stop();
          if (wss) wss.close();
          if (server) {
            server.close(() => process.exit(1));
            setTimeout(() => process.exit(1), 1500).unref();
          } else {
            process.exit(1);
          }
          return false;
        }
        console.warn(`\x1b[33m[Warning] Tailscale Funnel restart failed:\x1b[0m ${err.message}. Retrying in 3 seconds...`);
        setTimeout(() => {
          if (!isShuttingDown) {
            launchTailscaleFunnel(true);
          }
        }, 3000).unref();
        return false;
      }
    }

    while (true) {
      if (useFunnel) {
        if (!webOnly) {
          console.log('Starting Tailscale Funnel on Daemon (port 4000)...');
          const daemonStatus = await waitForDaemonEndpoints({
            expectFunnel: true,
            startedAtMs: daemonStartedAt,
            timeoutMs: 18000,
          });
          if (daemonStatus?.tailscaleUrl && daemonStatus.tailscaleUrl.startsWith('https://')) {
            funnelUrl = daemonStatus.tailscaleUrl;
            break;
          }
        } else {
          console.log(`Starting Tailscale Funnel directly (port ${port}, Web-Only)...`);
        }
        try {
          tunnelHandle = await startTailscaleFunnel(port, {
            onUnexpectedExit: (code, detail) => {
              if (isShuttingDown) return;
              console.warn(
                `\n\x1b[33m[Warning] Tailscale Funnel exited unexpectedly (code ${code}).${detail ? ` Output: ${detail}` : ''} Restarting in 3 seconds...\x1b[0m`
              );
              setTimeout(() => {
                if (!isShuttingDown) {
                  launchTailscaleFunnel(true);
                }
              }, 3000).unref();
            },
          });
          funnelUrl = tunnelHandle.url;
          break;
        } catch (err) {
          console.error(`\n\x1b[31m[Tailscale Funnel Error]\x1b[0m\n${err.message}\n`);
          if (cameFromInteractiveMenu) {
            await waitForEnterToReturn();
            useFunnel = false;
            await promptConnectionMode();
            continue;
          }
          if (keepAwakeHandle) keepAwakeHandle.stop();
          if (wss) wss.close();
          server.close(() => process.exit(1));
          setTimeout(() => process.exit(1), 1500).unref();
          return;
        }
      } else if (tunnelToken) {
        console.log('Starting Cloudflare Permanent Named Tunnel (http2)...');
        await launchNamedTunnel(false);
        if (namedTunnelActive && publicUrl) {
          tunnelUrl = publicUrl;
        }
        break;
      } else if (useTunnel) {
        if (!webOnly) {
          console.log('Starting Cloudflare Quick Tunnel on Daemon (port 4000)...');
          const daemonStatus = await waitForDaemonEndpoints({
            expectTunnel: true,
            startedAtMs: daemonStartedAt,
            timeoutMs: 18000,
          });
          if (daemonStatus?.tunnelUrl) {
            tunnelUrl = daemonStatus.tunnelUrl;
          } else {
            await launchQuickTunnel(false);
          }
        } else {
          console.log(`Starting Cloudflare Quick Tunnel directly (port ${port}, Web-Only)...`);
          await launchQuickTunnel(false);
        }
        break;
      } else {
        break;
      }
    }

    if (!webOnly && (tunnelUrl || funnelUrl)) {
      await publishEndpointsToNostr({
        pairId,
        sharedSecret,
        nostrPrivKey,
        endpoints: {
          localUrl: lanUrl,
          tunnelUrl,
          tailscaleUrl: funnelUrl || tailscaleUrl,
        },
      }).catch(() => {});
    }

    if (!webOnly) {
      writeDaemonStatus({
        localUrl: lanUrl,
        tailscaleUrl: funnelUrl || tailscaleUrl,
        tunnelUrl: tunnelUrl || null,
        connectionMode: modeMeta.connectionMode,
        port,
        apiKey,
      });
    }

    printSummaryBox({
      localUrl,
      lanUrl,
      tailscaleUrl,
      funnelUrl,
      tunnelUrl,
      namedTunnelActive,
      keepAwakeActive: !allowSleep,
      apiKey,
      cdpUrl,
      projectsDir,
    });

    if (funnelUrl) {
      printPairingInfo(funnelUrl, 'Funnel Pairing URL');
      console.log('How to connect:');
      console.log('  Step 1: Scan the QR code (no phone app needed!).');
      console.log('  Step 2: Bookmark this permanent URL for 1-tap access anytime.\n');
    } else if (tunnelUrl) {
      printPairingInfo(tunnelUrl, 'Tunnel Pairing URL');
      console.log('How to connect:');
      if (namedTunnelActive) {
        console.log('  Step 1: Scan the QR code on your phone.');
        console.log('  Step 2: Bookmark this permanent custom domain URL for 1-tap access.\n');
      } else {
        console.log('  Step 1: Scan the QR code (or open the Tunnel Pairing URL) on your phone.');
        console.log('  Step 2: Bookmarking is temporary — Quick Tunnel URL changes on restart.\n');
      }
    } else if (namedTunnelActive) {
      console.log('Tip: Pass --public-url https://your-domain.com to display a direct Pairing URL & QR code.\n');
    } else if (useTailscaleIp && tailscaleUrl) {
      printPairingInfo(tailscaleUrl, 'Tailscale Pairing URL');
      console.log('How to connect:');
      console.log('  Step 1: Install the Tailscale app on your phone and sign in to the same account.');
      console.log('  Step 2: Turn Tailscale ON in the phone app, then scan the QR code.\n');
    } else {
      printPairingInfo(lanUrl, 'LAN Pairing URL');
      console.log('How to connect:');
      console.log('  Step 1: Connect your phone to the same Wi-Fi network as this PC.');
      console.log(`  Step 2: Scan the QR code (if blocked, allow port ${port} in Windows Firewall).\n`);
    }

    printSecurityAndStopInstructions({ isForeground: true, webOnly });
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`\n\x1b[31m[Error]\x1b[0m Port ${port} is already in use. Try another port with --port ${port + 1}.`);
    } else if (err.code === 'EACCES') {
      console.error(`\n\x1b[31m[Error]\x1b[0m Permission denied to bind to port ${port}. Try a higher port like --port ${port + 1}.`);
    } else {
      console.error(`\n\x1b[31m[Server Error]\x1b[0m ${err.message}`);
    }
    if (keepAwakeHandle) keepAwakeHandle.stop();
    if (tunnelHandle) {
      if (typeof tunnelHandle.stop === 'function') tunnelHandle.stop();
      else if (typeof tunnelHandle.close === 'function') tunnelHandle.close();
    }
    if (wss) wss.close();
    process.exit(1);
  });
}

main().catch((err) => {
  console.error('Fatal startup error:', err.message);
  process.exit(1);
});
