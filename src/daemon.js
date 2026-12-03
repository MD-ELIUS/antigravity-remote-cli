import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';

import { createRateLimitedAuth, getClientIp } from './auth.js';
import { ensureIdentityConfig, publishEndpointsToNostr } from './signaling.js';
import { startTunnel, startTailscaleFunnel, detectTailscaleInfo } from './tunnel.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '../public');

const STATE_DIR = path.join(os.homedir(), '.antigravity-remote');
const DAEMON_PID_FILE = path.join(STATE_DIR, 'daemon.pid');
const SERVER_PID_FILE = path.join(STATE_DIR, 'server.pid');
const LOG_FILE = path.join(STATE_DIR, 'daemon.log');
const ARGS_FILE = path.join(STATE_DIR, 'daemon-args.json');
const STATUS_FILE = path.join(STATE_DIR, 'daemon-status.json');

export const DEFAULT_DAEMON_PORT = 4000;
export const DEFAULT_SERVER_PORT = 4001;

function ensureStateDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
}

function readPidFile(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function writeServerPid(pid) {
  ensureStateDir();
  fs.writeFileSync(SERVER_PID_FILE, `${pid}\n`, { encoding: 'utf8', mode: 0o600 });
}

export function clearServerPid() {
  try {
    if (fs.existsSync(SERVER_PID_FILE)) fs.unlinkSync(SERVER_PID_FILE);
  } catch {
    // ignore
  }
}

export function isDaemonRunning() {
  const pid = readPidFile(DAEMON_PID_FILE);
  return Boolean(pid && isPidAlive(pid));
}

export function isMainServerRunning() {
  const pid = readPidFile(SERVER_PID_FILE);
  return Boolean(pid && isPidAlive(pid));
}

export async function startMainServerDaemon(cliEntryPath, extraArgs = []) {
  ensureStateDir();
  const existingPid = readPidFile(SERVER_PID_FILE);
  if (existingPid && isPidAlive(existingPid)) {
    return { ok: true, alreadyRunning: true, pid: existingPid };
  }

  const serverLogFile = path.join(STATE_DIR, 'server.log');
  const outFd = fs.openSync(serverLogFile, 'a');
  const child = spawn(process.execPath, [cliEntryPath, ...extraArgs], {
    shell: false,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', outFd, outFd],
  });
  child.unref();
  fs.closeSync(outFd);

  return { ok: true, pid: child.pid, logFile: serverLogFile };
}

function saveArgs(args) {
  ensureStateDir();
  fs.writeFileSync(ARGS_FILE, JSON.stringify(args, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
}

function loadSavedArgs() {
  try {
    const parsed = JSON.parse(fs.readFileSync(ARGS_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function getLanIp() {
  const interfaces = os.networkInterfaces();
  let fallback = null;
  for (const name of Object.keys(interfaces)) {
    if (/(tailscale|vethernet|wsl|virtualbox|vmware|docker|hyper-v)/i.test(name)) continue;
    for (const iface of interfaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        if (iface.address.startsWith('192.168.')) return iface.address;
        if (!fallback) fallback = iface.address;
      }
    }
  }
  return fallback || '127.0.0.1';
}

export function readDaemonStatus() {
  try {
    return JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8')) || null;
  } catch {
    return null;
  }
}

function writeDaemonStatus(status) {
  ensureStateDir();
  fs.writeFileSync(
    STATUS_FILE,
    JSON.stringify({ ...status, updatedAt: new Date().toISOString() }, null, 2) + '\n',
    { encoding: 'utf8', mode: 0o600 }
  );
}

/**
 * Persistent stateful shell session (`powershell.exe` on Windows, `$SHELL` or `/bin/sh` on Unix)
 * using `child_process.spawn(..., { shell: false })`.
 */
function createStatefulShell() {
  let shellProc = null;
  const clients = new Set();
  const historyBuffer = [];
  const MAX_HISTORY = 200;

  function broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    if (event === 'output') {
      historyBuffer.push(payload);
      if (historyBuffer.length > MAX_HISTORY) historyBuffer.shift();
    }
    for (const res of clients) {
      try {
        res.write(payload);
      } catch {
        clients.delete(res);
      }
    }
  }

  function spawnShell() {
    if (shellProc && !shellProc.killed) {
      try {
        shellProc.kill('SIGTERM');
      } catch {
        // ignore
      }
    }

    const isWin = process.platform === 'win32';
    const bin = isWin ? 'powershell.exe' : process.env.SHELL || '/bin/sh';
    const args = isWin ? ['-NoLogo', '-NoExit', '-Command', '-'] : [];

    shellProc = spawn(bin, args, {
      shell: false,
      windowsHide: true,
      cwd: os.homedir(),
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, AG_REMOTE_CLIENT_TERMINAL: '1' },
    });

    shellProc.stdout.on('data', (chunk) => {
      broadcast('output', { stream: 'stdout', text: chunk.toString('utf8') });
    });

    shellProc.stderr.on('data', (chunk) => {
      broadcast('output', { stream: 'stderr', text: chunk.toString('utf8') });
    });

    shellProc.on('exit', (code) => {
      broadcast('status', { state: 'exited', code });
    });

    broadcast('status', { state: 'ready', shell: bin });
  }

  spawnShell();

  return {
    attachStream(req, res) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      for (const item of historyBuffer) {
        res.write(item);
      }
      res.write(`event: status\ndata: ${JSON.stringify({ state: 'connected' })}\n\n`);

      clients.add(res);
      const keepAlive = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          clearInterval(keepAlive);
          clients.delete(res);
        }
      }, 20000);
      keepAlive.unref();

      req.on('close', () => {
        clearInterval(keepAlive);
        clients.delete(res);
      });
    },

    writeInput(text) {
      if (!shellProc || shellProc.killed || !shellProc.stdin.writable) {
        spawnShell();
      }
      const line = String(text ?? '');
      shellProc.stdin.write(line.endsWith('\n') ? line : `${line}\n`);
    },

    interrupt() {
      spawnShell();
      return { ok: true, respawned: true, message: 'Shell interrupted and respawned.' };
    },

    close() {
      for (const res of clients) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
      clients.clear();
      if (shellProc && !shellProc.killed) {
        try {
          shellProc.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    },
  };
}

/**
 * Run the ultra-lightweight Daemon HTTP/WebSocket Proxy + Persistent Shell + Nostr Signaling on Port 4000.
 */
export async function runDaemonServer({
  daemonPort = DEFAULT_DAEMON_PORT,
  serverPort = DEFAULT_SERVER_PORT,
  useTunnel = false,
  useFunnel = false,
} = {}) {
  ensureStateDir();
  fs.writeFileSync(DAEMON_PID_FILE, `${process.pid}\n`, { encoding: 'utf8', mode: 0o600 });

  const identity = ensureIdentityConfig();
  const { apiKey, pairId, sharedSecret, nostrPrivKey } = identity;
  const auth = createRateLimitedAuth(apiKey);
  const shell = createStatefulShell();

  const app = express();
  app.use(cors());

  // Serve static mobile Web UI directly from daemon so it works even if 4001 is stopped
  app.use(express.static(PUBLIC_DIR));

  // SSE stream supports Authorization: Bearer, x-api-key, or ?key= query param
  app.get('/api/terminal/stream', (req, res) => {
    const ip = getClientIp(req);
    const headerToken =
      (req.header('authorization') || '').replace(/^bearer\s+/i, '').trim() ||
      (req.header('x-api-key') || '').trim();
    const queryToken = typeof req.query.key === 'string' ? req.query.key.trim() : '';
    const check = auth.verifyToken(ip, headerToken || queryToken);

    if (check.locked) {
      return res.status(429).json({ ok: false, error: 'Too many failed auth attempts. Locked out for 5 minutes.' });
    }
    if (!check.ok) {
      return res.status(401).json({ ok: false, error: 'Unauthorized' });
    }
    shell.attachStream(req, res);
  });

  app.post('/api/terminal/input', auth.middleware, express.json({ limit: '1mb' }), (req, res) => {
    const cmd = req.body?.command ?? req.body?.input;
    if (typeof cmd !== 'string' || !cmd.length) {
      return res.status(400).json({ ok: false, error: 'command is required.' });
    }
    shell.writeInput(cmd);
    res.json({ ok: true });
  });

  app.post('/api/terminal/interrupt', auth.middleware, (_req, res) => {
    const result = shell.interrupt();
    res.json(result);
  });

  app.get('/api/daemon/status', auth.middleware, (_req, res) => {
    const serverPid = readPidFile(SERVER_PID_FILE);
    res.json({
      ok: true,
      daemonPort,
      serverPort,
      serverOnline: Boolean(serverPid && isPidAlive(serverPid)),
      directTerminalReady: true,
    });
  });

  // Forward public 2-step pairing & localhost-only internal endpoints to Main Server
  app.use(
    [
      '/api/pair/request',
      '/api/pair/verify',
      '/api/internal/pair-code',
      '/api/internal/blocked-ips',
      '/api/internal/unblock-ip',
      '/api/internal/clear-blocked-history',
    ],
    (req, res) => {
    const proxyReq = http.request(
      {
        hostname: '127.0.0.1',
        port: serverPort,
        path: req.originalUrl,
        method: req.method,
        headers: {
          ...req.headers,
          host: `127.0.0.1:${serverPort}`,
        },
        timeout: 15000,
      },
      (proxyRes) => {
        res.status(proxyRes.statusCode || 502);
        for (const [k, v] of Object.entries(proxyRes.headers)) {
          if (v !== undefined) res.setHeader(k, v);
        }
        proxyRes.pipe(res);
      }
    );
    proxyReq.on('error', () => {
      if (!res.headersSent) {
        res.status(503).json({ ok: false, error: 'Main server is offline.' });
      }
    });
    req.pipe(proxyReq);
  });

  // Reverse proxy all other /api/* traffic to the decoupled Main Server (127.0.0.1:4001)
  app.use('/api', auth.middleware, (req, res) => {
    const proxyReq = http.request(
      {
        hostname: '127.0.0.1',
        port: serverPort,
        path: req.originalUrl,
        method: req.method,
        headers: {
          ...req.headers,
          host: `127.0.0.1:${serverPort}`,
        },
        timeout: 30000,
      },
      (proxyRes) => {
        res.status(proxyRes.statusCode || 502);
        for (const [k, v] of Object.entries(proxyRes.headers)) {
          if (v !== undefined) res.setHeader(k, v);
        }
        proxyRes.pipe(res);
      }
    );

    proxyReq.on('error', () => {
      if (!res.headersSent) {
        res.status(503).json({
          ok: false,
          serverOnline: false,
          directTerminalReady: true,
          message: 'Server Offline — Direct Terminal Ready',
        });
      }
    });

    req.pipe(proxyReq);
  });

  const httpServer = http.createServer(app);

  // Proxy WebSocket /ws upgrades to 127.0.0.1:4001 after auth check
  httpServer.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/ws', 'http://localhost');
    const token =
      (req.headers.authorization || '').replace(/^bearer\s+/i, '').trim() ||
      String(req.headers['x-api-key'] || '').trim() ||
      url.searchParams.get('key') ||
      '';
    const check = auth.verifyToken(getClientIp(req), token);
    if (!check.ok) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    const upstream = net.connect(serverPort, '127.0.0.1', () => {
      const headers = Object.entries(req.headers)
        .map(([k, v]) => `${k}: ${v}`)
        .join('\r\n');
      upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n${headers}\r\n\r\n`);
      if (head?.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });

    upstream.on('error', () => {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
    });
    socket.on('error', () => upstream.destroy());
  });

  let tunnelHandle = null;
  let tunnelUrl = null;
  let tailscaleUrl = null;
  let shuttingDown = false;

  async function publishCurrentEndpoints() {
    const lanIp = getLanIp();
    const localUrl = `http://${lanIp}:${daemonPort}`;
    const tsInfo = await detectTailscaleInfo();
    if (tsInfo.running && tsInfo.ip && !tailscaleUrl) {
      tailscaleUrl = `http://${tsInfo.ip}:${daemonPort}`;
    }
    const endpoints = { localUrl, tunnelUrl, tailscaleUrl };
    const nostrRes = await publishEndpointsToNostr({
      pairId,
      sharedSecret,
      nostrPrivKey,
      endpoints,
    }).catch(() => ({ ok: false, publishedCount: 0 }));
    writeDaemonStatus({
      ...endpoints,
      daemonPort,
      serverPort,
      pairId,
      nostrPublished: Boolean(nostrRes?.ok),
      nostrPublishedCount: nostrRes?.publishedCount || 0,
    });
  }

  async function initTunnelsWithRetry(attempt = 1) {
    if (shuttingDown) return;
    try {
      if (useFunnel) {
        tunnelHandle = await startTailscaleFunnel(daemonPort, {
          onUnexpectedExit: () => {
            if (!shuttingDown) setTimeout(() => initTunnelsWithRetry(1), 4000).unref();
          },
        });
        tailscaleUrl = tunnelHandle.url;
      } else if (useTunnel) {
        try {
          tunnelHandle = await startTunnel(daemonPort, {
            onUnexpectedExit: () => {
              if (!shuttingDown) setTimeout(() => initTunnelsWithRetry(1), 4000).unref();
            },
          });
          tunnelUrl = tunnelHandle.url;
        } catch {
          // Fallback to Tailscale Funnel if Cloudflare Quick Tunnel fails (e.g. 429 rate limit)
          tunnelHandle = await startTailscaleFunnel(daemonPort, {
            onUnexpectedExit: () => {
              if (!shuttingDown) setTimeout(() => initTunnelsWithRetry(1), 4000).unref();
            },
          });
          tailscaleUrl = tunnelHandle.url;
        }
      }
      await publishCurrentEndpoints();
    } catch {
      if (!shuttingDown && attempt < 6) {
        const delayMs = Math.min(30000, attempt * 5000);
        setTimeout(() => initTunnelsWithRetry(attempt + 1), delayMs).unref();
      }
    }
  }

  await new Promise((resolve, reject) => {
    httpServer.on('error', reject);
    httpServer.listen(daemonPort, '0.0.0.0', resolve);
  });

  await publishCurrentEndpoints();
  if (useTunnel || useFunnel) {
    initTunnelsWithRetry(1);
  }

  const shutdownDaemon = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    shell.close();
    tunnelHandle?.close?.();
    httpServer.close(() => process.exit(0));
    httpServer.closeAllConnections?.();
    setTimeout(() => process.exit(0), 2000).unref();
  };

  process.on('SIGINT', shutdownDaemon);
  process.on('SIGTERM', shutdownDaemon);

  return { httpServer, daemonPort, serverPort, identity };
}

// ---- Lifecycle Helpers for CLI (`bin/cli.js`) ----

export async function startDaemon(daemonEntryPath, extraArgs = []) {
  ensureStateDir();
  const existingPid = readPidFile(DAEMON_PID_FILE);
  if (existingPid && isPidAlive(existingPid)) {
    const savedArgs = loadSavedArgs();
    const savedStatus = readDaemonStatus();
    const modeChanged = JSON.stringify(savedArgs) !== JSON.stringify(extraArgs);
    const missingTunnel = extraArgs.includes('--tunnel') && !savedStatus?.tunnelUrl;
    const missingFunnel =
      extraArgs.includes('--funnel') &&
      !(typeof savedStatus?.tailscaleUrl === 'string' && savedStatus.tailscaleUrl.startsWith('https://'));

    if (modeChanged || missingTunnel || missingFunnel) {
      return await restartDaemon(daemonEntryPath, extraArgs);
    }
    return { ok: true, alreadyRunning: true, pid: existingPid };
  }

  saveArgs(extraArgs);
  const outFd = fs.openSync(LOG_FILE, 'a');
  const child = spawn(process.execPath, [daemonEntryPath, ...extraArgs], {
    shell: false,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', outFd, outFd],
  });
  child.unref();
  fs.closeSync(outFd);

  fs.writeFileSync(DAEMON_PID_FILE, `${child.pid}\n`, { encoding: 'utf8', mode: 0o600 });
  return { ok: true, pid: child.pid, logFile: LOG_FILE };
}

export async function stopMainServerOnly() {
  const pid = readPidFile(SERVER_PID_FILE);
  if (!pid || !isPidAlive(pid)) {
    clearServerPid();
    console.log('Main Antigravity server (port 4001) is not running.');
    return { ok: true, stopped: false };
  }

  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // ignore
  }

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await new Promise((r) => setTimeout(r, 150));
  }
  clearServerPid();
  console.log(`Main Antigravity server stopped (PID ${pid}). Daemon & Direct Terminal remain active on port 4000.`);
  return { ok: true, stopped: true, pid };
}

export async function stopDaemon({ includeMainServer = true } = {}) {
  if (includeMainServer) {
    await stopMainServerOnly();
  }

  const pid = readPidFile(DAEMON_PID_FILE);
  if (!pid || !isPidAlive(pid)) {
    if (fs.existsSync(DAEMON_PID_FILE)) fs.unlinkSync(DAEMON_PID_FILE);
    console.log('Antigravity Remote daemon (port 4000) is not running.');
    return { ok: true, stopped: false };
  }

  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // ignore
  }

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await new Promise((r) => setTimeout(r, 150));
  }

  if (fs.existsSync(DAEMON_PID_FILE)) {
    fs.unlinkSync(DAEMON_PID_FILE);
  }
  console.log(`Antigravity Remote daemon stopped (PID ${pid}).`);
  return { ok: true, stopped: true, pid };
}

export async function restartDaemon(daemonEntryPath, extraArgs = []) {
  await stopDaemon({ includeMainServer: false });
  await new Promise((r) => setTimeout(r, 400));
  const args = extraArgs.length > 0 ? extraArgs : loadSavedArgs();
  return startDaemon(daemonEntryPath, args);
}

export function statusDaemon() {
  const daemonPid = readPidFile(DAEMON_PID_FILE);
  const serverPid = readPidFile(SERVER_PID_FILE);
  const daemonAlive = Boolean(daemonPid && isPidAlive(daemonPid));
  const serverAlive = Boolean(serverPid && isPidAlive(serverPid));

  console.log(`Daemon (Port 4000):      ${daemonAlive ? `Running (PID ${daemonPid})` : 'Stopped'}`);
  console.log(`Main Server (Port 4001): ${serverAlive ? `Running (PID ${serverPid})` : 'Stopped'}`);
  console.log(`Logs:                    ${LOG_FILE}`);
  return { daemonRunning: daemonAlive, daemonPid, serverRunning: serverAlive, serverPid };
}

export function logsDaemon(lineCount = 80) {
  if (!fs.existsSync(LOG_FILE)) {
    console.log('No daemon logs found.');
    return;
  }
  const content = fs.readFileSync(LOG_FILE, 'utf8');
  const lines = content.split(/\r?\n/);
  console.log(lines.slice(-Math.max(1, lineCount)).join('\n'));
}

// Standalone execution entry (`node src/daemon.js [--tunnel] [--funnel] [--port 4000] [--server-port 4001]`)
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  const args = process.argv.slice(2);
  const getFlagVal = (flag, fallback) => {
    const idx = args.indexOf(flag);
    return idx !== -1 && args[idx + 1] ? Number(args[idx + 1]) || fallback : fallback;
  };
  await runDaemonServer({
    daemonPort: getFlagVal('--port', DEFAULT_DAEMON_PORT),
    serverPort: getFlagVal('--server-port', DEFAULT_SERVER_PORT),
    useTunnel: args.includes('--tunnel'),
    useFunnel: args.includes('--funnel'),
  });
}
