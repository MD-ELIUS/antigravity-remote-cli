import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { WebSocketServer } from 'ws';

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
  openFolder,
  runTerminalCommand,
  listFiles,
  readFileContent,
  writeFileContent,
  resolveSafePath,
} from './projects.js';
import { isCdpReachable } from './launcher.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '../public');

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

export function createServer({ apiKey, cdpUrl, projectsDir, defaultProject = '.', idePath }) {
  const app = express();
  let activeProjectsDir = path.resolve(projectsDir);
  let activeDefaultProject = defaultProject;

  app.use(cors());
  app.use(express.json({ limit: '20mb' }));

  // Serve standalone-ready mobile web UI
  app.use(express.static(PUBLIC_DIR));

  // Protect all /api/* routes with x-api-key middleware
  app.use('/api', (req, res, next) => {
    const provided = req.header('x-api-key') || '';
    if (!timingSafeEqualStr(provided, apiKey)) {
      return res.status(401).json({
        ok: false,
        error: 'Unauthorized: invalid or missing x-api-key header.',
      });
    }
    return next();
  });

  app.get(
    '/api/health',
    asyncHandler(async (req, res) => {
      const cdpReachable = await isCdpReachable(cdpUrl);
      res.json({
        ok: true,
        server: 'running',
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

  app.post(
    '/api/open-folder',
    asyncHandler(async (req, res) => {
      const folderPath = req.body?.folderPath;
      const result = await openFolder(folderPath, { idePath, cdpUrl });
      activeProjectsDir = result.folderPath;
      activeDefaultProject = '.';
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
export function attachWebSocketServer(httpServer, { apiKey, cdpUrl }) {
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });
  let pollTimer = null;
  const lastHashByWindow = new Map();

  async function pollAndBroadcast() {
    try {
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
      const key = url.searchParams.get('key') || '';
      if (!timingSafeEqualStr(key, apiKey)) {
        ws.close(4001, 'Unauthorized');
        return;
      }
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

  return wss;
}
