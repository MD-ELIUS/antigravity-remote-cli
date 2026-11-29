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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pkg = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8')
);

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
  .option('--funnel', 'Expose server via Tailscale Funnel (https://<host>.ts.net)', false)
  .option('--local', 'Skip interactive menu and start in Local LAN mode', false)
  .option('--lan', 'Alias for --local (start in Local LAN mode)', false)
  .option('--tailscale-ip', 'Expose server via private Tailscale IP (100.x.x.x)', false)
  .option('--public-url <url>', 'Public domain URL for Named Tunnel Pairing URL & QR code (or PUBLIC_URL env)')
  .option('--allow-sleep', 'Allow the host PC to sleep while server is running', false)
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

const port = Number(opts.port) || 4000;
const rotateKeyFlag = Boolean(opts.rotateKey || opts.newKey);
let apiKey = resolveApiKey({ customKey: opts.key, rotateKey: rotateKeyFlag });
const cdpUrl = opts.cdp;
const idePath = opts.idePath;
const autoLaunch = opts.launch !== false;
const restartIde = Boolean(opts.restartIde);
let tunnelToken = extractTunnelToken(opts.tunnelToken || process.env.CF_TUNNEL_TOKEN || '');
let publicUrl = normalizePublicUrl(opts.publicUrl || process.env.PUBLIC_URL || '');
let useFunnel = Boolean(opts.funnel);
let useTunnel = Boolean(opts.tunnel);
const useLocal = Boolean(opts.local || opts.lan);
let useTailscaleIp = Boolean(opts.tailscaleIp);
const allowSleep = Boolean(opts.allowSleep);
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
  console.log(`\nReceived ${signal}. Shutting down gracefully...`);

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
    wss.close();
  }

  if (server) {
    server.close(() => {
      process.exit(0);
    });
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
        apiKey = resolveApiKey({ rotateKey: true });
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

  server = app.listen(port, '0.0.0.0', async () => {
    wss = attachWebSocketServer(server, { apiKey, cdpUrl });
    const lanIp = getLanIp();
    const tailscaleIp = getTailscaleIp();
    const localUrl = `http://localhost:${port}`;
    const lanUrl = `http://${lanIp}:${port}`;
    const tailscaleUrl = tailscaleIp ? `http://${tailscaleIp}:${port}` : null;
    let funnelUrl = null;
    let tunnelUrl = null;
    let namedTunnelActive = false;

    function printPairingInfo(activeUrl, label = 'Pairing URL') {
      const pairingUrl = `${activeUrl}/?key=${encodeURIComponent(apiKey)}`;
      if (showQr) {
        console.log(`Scan QR code on your mobile device (${label}):`);
        qrcode.generate(pairingUrl, { small: true });
      }
      console.log(`${label}: ${pairingUrl}\n`);
    }

    async function launchQuickTunnel(isRestart = false) {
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
        console.log('Starting Tailscale Funnel...');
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
        console.log('Starting Cloudflare Quick Tunnel (http2)...');
        await launchQuickTunnel(false);
        break;
      } else {
        break;
      }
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

    const RED_BOLD = '\x1b[1;31m';
    const YELLOW = '\x1b[33m';
    const RESET = '\x1b[0m';
    console.log(
      `${RED_BOLD}[SECURITY WARNING]${RESET} ${YELLOW}NEVER share this QR code, Pairing URL, or API Key (or screenshots of them).${RESET}\n` +
      `${YELLOW}Anyone with the link can control your Antigravity IDE, files, and terminal while the server is running.${RESET}\n` +
      `${YELLOW}Press Ctrl+C at any time to shut down the server and immediately revoke access.${RESET}\n`
    );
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
