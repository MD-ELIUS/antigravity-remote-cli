import os from 'node:os';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { WebSocketServer } from 'ws';

import {
  createRateLimitedAuth,
  createOtpPairingManager,
  DEFAULT_SESSIONS_FILE,
  loadSessions,
  loadBlockedHistory,
  clearBlockedHistory,
  getClientIp,
  extractApiKeyFromRequest,
  timingSafeEqualStr,
} from './auth.js';

const execFileAsync = promisify(execFile);

import {
  listWindows,
  sendPrompt,
  getChatMessages,
  performAction,
  captureScreenshot,
  clickAt,
  scrollPage,
  getModels,
  selectModel,
  attachFileToChat,
  closeWindow,
} from './cdp.js';
import {
  listProjects,
  openProject,
  browseDirectory,
  listFileSystem,
  openFolder,
  runTerminalCommand,
  listFiles,
  readFileContent,
  writeFileContent,
  resolveSafePath,
} from './projects.js';
import { isCdpReachable } from './launcher.js';
import { saveConfigFields } from './signaling.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const CLI_VERSION = (() => {
  try {
    return JSON.parse(fsSync.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8')).version || '1.3.0';
  } catch {
    return '1.3.0';
  }
})();
const PROTOCOL_VERSION = 2;

const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

function isLocalhostIp(ip) {
  const s = String(ip || '').trim();
  return s === '127.0.0.1' || s === '::1' || s === '::ffff:127.0.0.1' || s === 'localhost';
}

export function createServer({
  apiKey,
  cdpUrl,
  projectsDir,
  defaultProject = '.',
  idePath,
  sessionsFile = DEFAULT_SESSIONS_FILE,
  onNewChallenge = null,
}) {
  const app = express();
  const auth = createRateLimitedAuth(apiKey, { sessionsFile });
  const otpManager = createOtpPairingManager({
    sessionsFile,
    onNewChallenge:
      onNewChallenge ||
      (({ code, deviceName, clientType, ip, expiresInSec }) => {
        console.log('\n\x1b[33m==================================================\x1b[0m');
        console.log(`\x1b[1m[PAIRING REQUEST]\x1b[0m ${deviceName} (${clientType}) from ${ip}`);
        console.log(`\x1b[32m\x1b[1mOne-Time Code: ${code}\x1b[0m  (expires in ${expiresInSec}s)`);
        console.log('\x1b[33m==================================================\x1b[0m\n');
      }),
  });
  app.locals.auth = auth;
  app.locals.otpManager = otpManager;
  let activeProjectsDir = path.resolve(projectsDir);
  let activeDefaultProject = defaultProject;

  async function syncActiveDirWithIdeWindow() {
    try {
      const wins = await listWindows(cdpUrl);
      if (!Array.isArray(wins) || !wins.length) return;
      const rawTitle = String(wins[0]?.title || '').replace(/^\[\d+\]\s*/, '').trim();
      const parts = rawTitle.split(/\s+[-—|]\s+/).map((p) => p.trim()).filter(Boolean);
      if (parts.length > 1 && /antigravity/i.test(parts[parts.length - 1])) parts.pop();
      const folderName = parts.length >= 2 ? parts[parts.length - 1] : (parts[0] || '');
      if (!folderName || folderName.toLowerCase() === path.basename(activeProjectsDir).toLowerCase()) return;

      const candidates = [
        path.join(path.dirname(activeProjectsDir), folderName),
        path.join(activeProjectsDir, folderName),
        path.join(os.homedir(), 'Projects', folderName),
        path.join(os.homedir(), folderName),
      ];
      for (const c of candidates) {
        if (fsSync.existsSync(c) && fsSync.statSync(c).isDirectory()) {
          activeProjectsDir = c;
          activeDefaultProject = '.';
          saveConfigFields({ lastProjectsDir: activeProjectsDir });
          return;
        }
      }
    } catch {
      // Ignore CDP unavailability
    }
  }

  app.use(cors());
  app.use(express.json({ limit: '20mb' }));

  // Serve standalone-ready mobile web UI
  app.use(express.static(PUBLIC_DIR));

  // Public 2-Step Pairing endpoints (rate-limited, RAM-only OTP)
  app.post('/api/pair/request', (req, res) => {
    const ip = getClientIp(req);
    const { deviceName, clientType } = req.body || {};
    const result = otpManager.requestChallenge({ deviceName, clientType, ip });
    if (!result.ok) {
      return res.status(result.status || 429).json(result);
    }
    return res.json(result);
  });

  app.post('/api/pair/verify', (req, res) => {
    const ip = getClientIp(req);
    const { challengeId, code } = req.body || {};
    const result = otpManager.verifyChallenge({ challengeId, code, ip });
    if (!result.ok) {
      return res.status(result.status || 401).json(result);
    }
    return res.json(result);
  });

  // Localhost + Master Key only: lets `ag-remote code` read pending RAM OTP in daemon mode
  app.get('/api/internal/pair-code', (req, res) => {
    const ip = req.socket?.remoteAddress || req.ip || '';
    const token = extractApiKeyFromRequest(req);
    if (!isLocalhostIp(ip) || !timingSafeEqualStr(token, apiKey)) {
      return res.status(403).json({ ok: false, error: 'Forbidden' });
    }
    return res.json({
      ok: true,
      pending: otpManager.getActiveChallengeForLocalDisplay(),
    });
  });

  app.get('/api/internal/blocked-ips', (req, res) => {
    const ip = req.socket?.remoteAddress || req.ip || '';
    const token = extractApiKeyFromRequest(req);
    if (!isLocalhostIp(ip) || !timingSafeEqualStr(token, apiKey)) {
      return res.status(403).json({ ok: false, error: 'Forbidden' });
    }
    const active = [...auth.getLockedIps(), ...otpManager.getLockedIps()];
    return res.json({ ok: true, active, history: loadBlockedHistory() });
  });

  app.post('/api/internal/unblock-ip', (req, res) => {
    const ip = req.socket?.remoteAddress || req.ip || '';
    const token = extractApiKeyFromRequest(req);
    if (!isLocalhostIp(ip) || !timingSafeEqualStr(token, apiKey)) {
      return res.status(403).json({ ok: false, error: 'Forbidden' });
    }
    const targetIp = String(req.body?.ip || '').trim();
    if (!targetIp) return res.status(400).json({ ok: false, error: 'ip is required.' });
    const a = auth.unblockIp(targetIp);
    const b = otpManager.unblockIp(targetIp);
    return res.json({ ok: true, unblocked: a || b, ip: targetIp });
  });

  app.post('/api/internal/clear-blocked-history', (req, res) => {
    const ip = req.socket?.remoteAddress || req.ip || '';
    const token = extractApiKeyFromRequest(req);
    if (!isLocalhostIp(ip) || !timingSafeEqualStr(token, apiKey)) {
      return res.status(403).json({ ok: false, error: 'Forbidden' });
    }
    clearBlockedHistory();
    return res.json({ ok: true });
  });

  // Protect all remaining /api/* routes with Master Key or Device Session Token + rate limiting
  app.use('/api', auth.middleware);

  app.get(
    '/api/health',
    asyncHandler(async (req, res) => {
      const cdpReachable = await isCdpReachable(cdpUrl);
      if (cdpReachable) await syncActiveDirWithIdeWindow();
      res.json({
        ok: true,
        server: 'running',
        cliVersion: CLI_VERSION,
        protocolVersion: PROTOCOL_VERSION,
        cdp: {
          reachable: cdpReachable,
          url: cdpUrl,
        },
        cdpReachable,
        cdpUrl,
        projectsDir: activeProjectsDir,
        defaultProject: activeDefaultProject,
        timestamp: new Date().toISOString(),
      });
    })
  );

  app.get(
    '/api/windows',
    asyncHandler(async (req, res) => {
      const windows = await listWindows(cdpUrl);
      res.json({ ok: true, windows });
    })
  );

  app.post(
    '/api/windows/close',
    asyncHandler(async (req, res) => {
      const { windowTitle, windowIndex } = req.body || {};
      const result = await closeWindow(cdpUrl, windowTitle ?? windowIndex ?? null);
      res.json(result);
    })
  );

  app.get(
    '/api/projects',
    asyncHandler(async (req, res) => {
      await syncActiveDirWithIdeWindow();
      const projects = await listProjects(activeProjectsDir);
      res.json({
        ok: true,
        projectsDir: activeProjectsDir,
        defaultProject: activeDefaultProject,
        projects,
      });
    })
  );

  app.post(
    '/api/open-project',
    asyncHandler(async (req, res) => {
      const targetPath = req.body?.project || req.body?.path || '.';
      const result = await openProject(activeProjectsDir, targetPath, { idePath, cdpUrl });
      res.json(result);
    })
  );

  app.get(
    '/api/browse',
    asyncHandler(async (req, res) => {
      const dir = typeof req.query.dir === 'string' && req.query.dir.trim() ? req.query.dir.trim() : '';
      const result = await browseDirectory(dir, activeProjectsDir);
      res.json(result);
    })
  );

  app.get(
    '/api/fs/list',
    asyncHandler(async (req, res) => {
      const targetPath = typeof req.query.path === 'string' ? req.query.path : '';
      const result = await listFileSystem(targetPath);
      res.json(result);
    })
  );

  app.post(
    '/api/projects/open',
    asyncHandler(async (req, res) => {
      const targetPath = req.body?.path || req.body?.folderPath || req.body?.project;
      const result = await openFolder(targetPath, { idePath, cdpUrl });
      activeProjectsDir = result.folderPath;
      activeDefaultProject = '.';
      saveConfigFields({ lastProjectsDir: activeProjectsDir });
      res.json({
        ...result,
        cwd: activeProjectsDir,
        projectsDir: activeProjectsDir,
        defaultProject: activeDefaultProject,
      });
    })
  );

  app.post(
    '/api/open-folder',
    asyncHandler(async (req, res) => {
      const folderPath = req.body?.folderPath;
      const result = await openFolder(folderPath, { idePath, cdpUrl });
      activeProjectsDir = result.folderPath;
      activeDefaultProject = '.';
      saveConfigFields({ lastProjectsDir: activeProjectsDir });
      res.json({ ...result, projectsDir: activeProjectsDir, defaultProject: activeDefaultProject });
    })
  );

  app.get(
    '/api/chat-messages',
    asyncHandler(async (req, res) => {
      const windowIndex = req.query.windowIndex ?? 0;
      const result = await getChatMessages(cdpUrl, windowIndex);
      res.json(result);
    })
  );

  app.post(
    '/api/prompt',
    asyncHandler(async (req, res) => {
      const { prompt, windowIndex = 0 } = req.body || {};
      const result = await sendPrompt(cdpUrl, prompt, windowIndex);
      res.json(result);
    })
  );

  app.post(
    '/api/action',
    asyncHandler(async (req, res) => {
      const { action, windowIndex = 0 } = req.body || {};
      const result = await performAction(cdpUrl, action, windowIndex);
      res.json(result);
    })
  );

  app.get(
    '/api/screenshot',
    asyncHandler(async (req, res) => {
      const windowIndex = req.query.windowIndex ?? 0;
      const buffer = await captureScreenshot(cdpUrl, windowIndex);
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-store');
      res.send(buffer);
    })
  );

  app.post(
    '/api/click',
    asyncHandler(async (req, res) => {
      const { xRatio, yRatio, windowIndex = 0 } = req.body || {};
      const result = await clickAt(cdpUrl, xRatio, yRatio, windowIndex);
      res.json(result);
    })
  );

  app.post(
    '/api/scroll',
    asyncHandler(async (req, res) => {
      const { direction = 'down', amount = 400, windowIndex = 0 } = req.body || {};
      const result = await scrollPage(cdpUrl, direction, amount, windowIndex);
      res.json(result);
    })
  );

  app.get(
    '/api/models',
    asyncHandler(async (req, res) => {
      const windowSel = req.query.windowTitle ?? req.query.windowIndex ?? null;
      const result = await getModels(cdpUrl, windowSel);
      res.json(result);
    })
  );

  app.post(
    '/api/models',
    asyncHandler(async (req, res) => {
      const { model, modelName, windowTitle, windowIndex } = req.body || {};
      const targetModel = modelName || model;
      const windowSel = windowTitle ?? windowIndex ?? null;
      const result = await selectModel(cdpUrl, targetModel, windowSel);
      res.json(result);
    })
  );

  app.post(
    '/api/chat/attach',
    express.raw({ type: 'multipart/form-data', limit: '20mb' }),
    asyncHandler(async (req, res) => {
      let filename = '';
      let mimeType = 'application/octet-stream';
      let fileBuffer = null;
      let promptText = '';
      let windowSel = null;

      const contentType = req.header('content-type') || '';
      if (contentType.includes('multipart/form-data') && Buffer.isBuffer(req.body)) {
        const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
        const boundary = boundaryMatch ? boundaryMatch[1] || boundaryMatch[2] : '';
        if (!boundary) {
          return res.status(400).json({ ok: false, error: 'Missing multipart boundary.' });
        }
        const boundaryBuf = Buffer.from(`--${boundary}`);
        const raw = req.body;
        let pos = raw.indexOf(boundaryBuf);
        while (pos !== -1) {
          const next = raw.indexOf(boundaryBuf, pos + boundaryBuf.length);
          if (next === -1) break;
          const part = raw.subarray(pos + boundaryBuf.length + 2, next - 2);
          const headerEnd = part.indexOf(Buffer.from('\r\n\r\n'));
          if (headerEnd !== -1) {
            const headersStr = part.subarray(0, headerEnd).toString('utf8');
            const bodyBuf = part.subarray(headerEnd + 4);
            const nameMatch = headersStr.match(/name="([^"]+)"/i);
            const fileMatch = headersStr.match(/filename="([^"]+)"/i);
            const typeMatch = headersStr.match(/content-type:\s*([^\r\n]+)/i);
            const fieldName = nameMatch ? nameMatch[1] : '';
            if (fileMatch) {
              filename = fileMatch[1];
              if (typeMatch) mimeType = typeMatch[1].trim();
              fileBuffer = bodyBuf;
            } else if (fieldName === 'prompt') {
              promptText = bodyBuf.toString('utf8').trim();
            } else if (fieldName === 'windowTitle' || fieldName === 'windowIndex') {
              windowSel = bodyBuf.toString('utf8').trim();
            }
          }
          pos = next;
        }
      } else {
        const {
          filename: fn,
          mimeType: mt,
          data,
          dataBase64,
          prompt,
          windowTitle,
          windowIndex,
        } = req.body || {};
        filename = typeof fn === 'string' ? fn : '';
        mimeType = typeof mt === 'string' && mt ? mt : mimeType;
        promptText = typeof prompt === 'string' ? prompt.trim() : '';
        windowSel = windowTitle ?? windowIndex ?? null;
        const b64 = typeof data === 'string' ? data : typeof dataBase64 === 'string' ? dataBase64 : '';
        if (b64) {
          fileBuffer = Buffer.from(b64.replace(/^data:[^;]+;base64,/, ''), 'base64');
        }
      }

      if (!filename || !fileBuffer || fileBuffer.length === 0) {
        return res.status(400).json({ ok: false, error: 'filename and file data are required.' });
      }

      const attachmentId = crypto.randomUUID();
      const safeName = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_') || 'attachment';
      const uploadDir = path.join(activeProjectsDir, '.antigravity-remote', 'uploads');
      await fs.mkdir(uploadDir, { recursive: true });
      const localPath = path.join(uploadDir, `${attachmentId}-${safeName}`);
      await fs.writeFile(localPath, fileBuffer);

      const attachResult = await attachFileToChat(cdpUrl, localPath, mimeType, safeName, windowSel);
      if (promptText) {
        await sendPrompt(cdpUrl, promptText, windowSel);
      }

      res.json({
        ...attachResult,
        ok: true,
        attachmentId,
        localPath,
        filename: safeName,
        mimeType,
      });
    })
  );

  app.post(
    '/api/chat-upload',
    asyncHandler(async (req, res) => {
      const { filename, mimeType, dataBase64, windowTitle, windowIndex } = req.body || {};
      if (!filename || typeof filename !== 'string' || !dataBase64 || typeof dataBase64 !== 'string') {
        return res.status(400).json({ ok: false, error: 'filename and dataBase64 are required.' });
      }

      const safeName = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_') || 'attachment';
      const tempPath = path.join(os.tmpdir(), `ag-remote-${Date.now()}-${safeName}`);
      const cleanB64 = dataBase64.replace(/^data:[^;]+;base64,/, '');
      await fs.writeFile(tempPath, Buffer.from(cleanB64, 'base64'));

      // Clean up temp file after 10 seconds
      setTimeout(() => {
        fs.unlink(tempPath).catch(() => {});
      }, 10000).unref();

      const windowSel = windowTitle ?? windowIndex ?? null;
      const result = await attachFileToChat(
        cdpUrl,
        tempPath,
        mimeType || 'application/octet-stream',
        safeName,
        windowSel
      );
      res.json(result);
    })
  );

  app.post(
    '/api/terminal',
    asyncHandler(async (req, res) => {
      const { command, cwd = '.', project = '.' } = req.body || {};
      const result = await runTerminalCommand(activeProjectsDir, command, cwd, project);
      res.json(result);
    })
  );

  app.get(
    '/api/files',
    asyncHandler(async (req, res) => {
      const dirPath =
        typeof req.query.subpath === 'string'
          ? req.query.subpath
          : typeof req.query.path === 'string'
            ? req.query.path
            : '.';
      const project = typeof req.query.project === 'string' ? req.query.project : '.';
      const result = await listFiles(activeProjectsDir, dirPath, project);
      res.json({ ...result, entries: result.items });
    })
  );

  app.get(
    '/api/file',
    asyncHandler(async (req, res) => {
      const filePath =
        typeof req.query.file === 'string'
          ? req.query.file
          : typeof req.query.path === 'string'
            ? req.query.path
            : '';
      const project = typeof req.query.project === 'string' ? req.query.project : '.';
      const result = await readFileContent(activeProjectsDir, filePath, project);
      res.json(result);
    })
  );

  app.post(
    '/api/file',
    asyncHandler(async (req, res) => {
      const { file, path: filePath, content, project = '.' } = req.body || {};
      const result = await writeFileContent(activeProjectsDir, file || filePath, content, project);
      res.json({ ...result, message: 'File saved.' });
    })
  );

  // Live PC Health (CPU & RAM)
  let prevCpuInfo = os.cpus();
  app.get('/api/system', (_req, res) => {
    const curCpuInfo = os.cpus();
    let idleDiff = 0;
    let totalDiff = 0;

    for (let i = 0; i < curCpuInfo.length; i++) {
      const prev = prevCpuInfo[i]?.times;
      const cur = curCpuInfo[i]?.times;
      if (!prev || !cur) continue;
      const prevTotal = prev.user + prev.nice + prev.sys + prev.idle + prev.irq;
      const curTotal = cur.user + cur.nice + cur.sys + cur.idle + cur.irq;
      idleDiff += cur.idle - prev.idle;
      totalDiff += curTotal - prevTotal;
    }
    prevCpuInfo = curCpuInfo;

    const cpuPercent = totalDiff > 0
      ? Math.min(100, Math.max(0, Math.round(((totalDiff - idleDiff) / totalDiff) * 100)))
      : 0;

    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    const ramTotalGb = Number((totalMem / 1024 ** 3).toFixed(1));
    const ramUsedGb = Number((usedMem / 1024 ** 3).toFixed(1));
    const ramPercent = totalMem > 0 ? Math.round((usedMem / totalMem) * 100) : 0;

    res.json({
      ok: true,
      cpuPercent,
      ramUsedGb,
      ramTotalGb,
      ramPercent,
      uptimeSec: Math.round(os.uptime()),
      platform: process.platform,
    });
  });

  app.post(
    '/api/system/power',
    asyncHandler(async (req, res) => {
      const action = typeof req.body?.action === 'string' ? req.body.action.trim().toLowerCase() : '';
      if (!['restart', 'stop', 'shutdown'].includes(action)) {
        return res.status(400).json({
          ok: false,
          error: 'Invalid action. Expected "restart", "stop", or "shutdown".',
        });
      }

      if (action === 'restart') {
        // Soft restart: keep HTTP server + Cloudflare Quick Tunnel alive so the URL never changes,
        // re-establish CDP connection, and reset WebSocket clients so mobile auto-reconnects cleanly.
        await listWindows(cdpUrl).catch(() => []);
        res.json({
          ok: true,
          action: 'restart',
          mode: 'soft',
          message: 'Server & CDP restarted. Reconnecting...',
        });
        setTimeout(() => {
          app.locals.wss?.softReset?.();
        }, 100).unref();
        return;
      }

      if (action === 'stop') {
        res.json({ ok: true, action: 'stop', message: 'Stopping server...' });
        setTimeout(() => {
          setTimeout(() => process.exit(0), 1000).unref();
          process.emit('SIGTERM');
        }, 500).unref();
        return;
      }

      res.json({ ok: true, action: 'shutdown', message: 'Shutting down PC...' });
      setTimeout(() => {
        const args = process.platform === 'win32' ? ['/s', '/t', '3'] : ['-h', 'now'];
        execFile('shutdown', args, { shell: false, windowsHide: true }, () => {});
      }, 500).unref();
    })
  );

  // Git Status, Diff & One-Tap Commit
  async function execGit(cwd, args) {
    return execFileAsync('git', args, {
      cwd,
      timeout: 15000,
      maxBuffer: 2 * 1024 * 1024,
    });
  }

  app.get(
    '/api/git/status',
    asyncHandler(async (req, res) => {
      const project = typeof req.query.project === 'string' ? req.query.project : '.';
      const { resolved: projectDir } = resolveSafePath(activeProjectsDir, project);
      try {
        const { stdout: branchOut } = await execGit(projectDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
        const { stdout: statusOut } = await execGit(projectDir, ['status', '--porcelain']);
        const files = statusOut
          .split(/\r?\n/)
          .filter((line) => line.length >= 4)
          .map((line) => ({
            status: line.slice(0, 2).trim() || 'M',
            path: line.slice(3).trim(),
          }));
        res.json({
          ok: true,
          isGitRepo: true,
          branch: branchOut.trim() || 'HEAD',
          files,
        });
      } catch {
        res.json({ ok: true, isGitRepo: false, branch: '', files: [] });
      }
    })
  );

  app.get(
    '/api/git/diff',
    asyncHandler(async (req, res) => {
      const project = typeof req.query.project === 'string' ? req.query.project : '.';
      const file = typeof req.query.file === 'string' ? req.query.file.trim() : '';
      const { resolved: projectDir } = resolveSafePath(activeProjectsDir, project);

      const args = ['diff'];
      if (file) {
        const { relative } = resolveSafePath(projectDir, file);
        args.push('--', relative);
      }

      const { stdout } = await execGit(projectDir, args).catch(() => ({ stdout: '' }));
      res.json({ ok: true, diff: stdout || '(No unstaged diff for this selection)' });
    })
  );

  app.post(
    '/api/git/commit',
    asyncHandler(async (req, res) => {
      const { project = '.', message, push = false } = req.body || {};
      if (!message || typeof message !== 'string' || !message.trim()) {
        return res.status(400).json({ ok: false, error: 'Commit message is required.' });
      }
      const { resolved: projectDir } = resolveSafePath(activeProjectsDir, project);
      const outputs = [];

      await execGit(projectDir, ['add', '-A']);
      const commitRes = await execGit(projectDir, ['commit', '-m', message.trim()]);
      outputs.push([commitRes.stdout, commitRes.stderr].filter(Boolean).join('\n'));

      if (push) {
        const pushRes = await execGit(projectDir, ['push']);
        outputs.push([pushRes.stdout, pushRes.stderr].filter(Boolean).join('\n'));
      }

      res.json({
        ok: true,
        output: outputs.filter(Boolean).join('\n').trim() || 'Committed successfully.',
      });
    })
  );

  // JSON 404 handler for /api/*
  app.use('/api', (req, res) => {
    res.status(404).json({ ok: false, error: `API endpoint not found: ${req.method} ${req.originalUrl}` });
  });

  // Global Express JSON error handler (never returns HTML)
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.statusCode || err.status || 500;
    const message = err?.message || 'Internal server error';
    res.status(status).json({ ok: false, error: message });
  });

  return app;
}

/**
 * Attach an authenticated WebSocket server at /ws to broadcast live chat updates
 * only when at least one client is connected and chat content changes.
 */
export function attachWebSocketServer(httpServer, { apiKey, cdpUrl, sessionsFile = DEFAULT_SESSIONS_FILE }) {
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });
  const auth = createRateLimitedAuth(apiKey, { sessionsFile });
  let pollTimer = null;
  const lastHashByWindow = new Map();

  function disconnectRevokedClients() {
    if (wss.clients.size === 0) return;
    let sessions = null;
    for (const client of wss.clients) {
      if (!client.sessionId || client.readyState !== 1) continue;
      if (!sessions) sessions = loadSessions(sessionsFile);
      const s = sessions.find((item) => item.id === client.sessionId);
      if (!s || s.revoked || (s.expiresAt && Date.now() >= Date.parse(s.expiresAt))) {
        try {
          client.close(4001, 'Session revoked');
        } catch {
          // Ignore already-closed socket
        }
      }
    }
  }

  async function pollAndBroadcast() {
    try {
      disconnectRevokedClients();
      if (wss.clients.size === 0) return;

      const groups = new Map();
      for (const client of wss.clients) {
        if (client.readyState !== 1) continue;
        const winKey = client.windowTitle || '';
        if (!groups.has(winKey)) groups.set(winKey, new Set());
        groups.get(winKey).add(client);
      }

      for (const [windowTitle, clients] of groups.entries()) {
        try {
          const data = await getChatMessages(cdpUrl, windowTitle || null);
          if (data.skipped) continue;
          const payload = JSON.stringify({
            type: 'chat_update',
            windowTitle,
            messages: data.messages || [],
            pendingActions: data.pendingActions || null,
          });
          const hash = crypto.createHash('sha1').update(payload).digest('hex');
          if (hash !== lastHashByWindow.get(windowTitle)) {
            lastHashByWindow.set(windowTitle, hash);
            for (const client of clients) {
              if (client.readyState === 1) {
                try {
                  client.send(payload);
                } catch {
                  // Ignore closed/broken client socket send error
                }
              }
            }
          }
        } catch {
          // Keep silent if CDP is temporarily unavailable
        }
      }
    } catch {
      // Never let broadcast loop throw unhandled rejections
    }
  }

  function ensurePolling() {
    if (wss.clients.size > 0 && !pollTimer) {
      pollTimer = setInterval(pollAndBroadcast, 1000);
      pollTimer.unref();
    } else if (wss.clients.size === 0 && pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
      lastHashByWindow.clear();
    }
  }

  wss.on('error', (err) => {
    console.warn(`[Warning] WebSocket server error: ${err.message}`);
  });

  wss.on('connection', (ws, req) => {
    try {
      const url = new URL(req.url || '/ws', 'http://localhost');
      const authHeader = (req.headers.authorization || '').replace(/^bearer\s+/i, '').trim();
      const key = authHeader || String(req.headers['x-api-key'] || '').trim() || url.searchParams.get('key') || '';
      const check = auth.verifyToken(getClientIp(req), key);
      if (!check.ok) {
        ws.close(4001, check.locked ? 'Rate limited' : 'Unauthorized');
        return;
      }
      ws.sessionId = check.sessionId || null;
    } catch {
      ws.close(4001, 'Unauthorized');
      return;
    }

    ws.windowTitle = '';

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg && msg.type === 'subscribe') {
          ws.windowTitle = typeof msg.windowTitle === 'string'
            ? msg.windowTitle
            : String(msg.windowTitle ?? '');
        }
      } catch {
        // Ignore malformed client messages
      }
    });

    ensurePolling();
    ws.on('close', ensurePolling);
    ws.on('error', ensurePolling);
  });

  wss.softReset = () => {
    lastHashByWindow.clear();
    for (const client of wss.clients) {
      try {
        client.close(1012, 'Server soft restart');
      } catch {
        // Ignore already-closed socket
      }
    }
    ensurePolling();
  };

  return wss;
}
