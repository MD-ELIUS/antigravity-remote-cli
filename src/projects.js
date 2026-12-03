import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { detectIdeExecutable, extractCdpPort, isCdpReachable } from './launcher.js';

const execAsync = promisify(exec);

const PROJECT_MARKERS = [
  'package.json',
  '.git',
  'pubspec.yaml',
  'Cargo.toml',
  'pyproject.toml',
  'go.mod',
  'pom.xml',
  'build.gradle',
  'composer.json',
  'Gemfile',
  'requirements.txt',
];

export function isProjectFolder(dirPath) {
  return PROJECT_MARKERS.some((marker) => fsSync.existsSync(path.join(dirPath, marker)));
}

const MAX_FILE_BYTES = 500 * 1024; // 500 KB
const TERMINAL_TIMEOUT_MS = 30000; // 30s
const IGNORED_FILE_NAMES = new Set(['node_modules', '.git']);
const IGNORED_PROJECT_DIRS = new Set(['node_modules', '.git', 'dist', 'build']);

/**
 * Resolve a target path and guarantee it remains strictly inside `projectsDir`.
 */
export function resolveSafePath(projectsDir, targetPath = '.') {
  const root = path.resolve(projectsDir);
  const resolved = path.resolve(root, targetPath || '.');
  const relative = path.relative(root, resolved);

  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    const err = new Error('Access denied: path traversal outside projects directory is not allowed.');
    err.statusCode = 403;
    throw err;
  }

  return { root, resolved, relative: relative || '.' };
}

function resolveTargetInProject(projectsDir, project = '.', targetPath = '.') {
  const base = resolveSafePath(projectsDir, project && project !== '.' ? project : '.');
  const target = path.resolve(base.resolved, targetPath || '.');
  const relToRoot = path.relative(base.root, target);

  if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
    const err = new Error('Access denied: path traversal outside projects directory is not allowed.');
    err.statusCode = 403;
    throw err;
  }

  return {
    root: base.root,
    projectRoot: base.resolved,
    resolved: target,
    relativeToRoot: relToRoot || '.',
    relativeToProject: path.relative(base.resolved, target) || '.',
  };
}

/**
 * List `projectsDir` itself as the first entry ("."), followed by immediate
 * non-hidden subdirectories (ignoring node_modules, .git, dist, build).
 */
export async function listProjects(projectsDir) {
  const root = path.resolve(projectsDir);
  const folderName = path.basename(root) || root;

  const projects = [
    {
      name: '.',
      label: `${folderName} (Current)`,
      path: '.',
      fullPath: root,
      isRoot: true,
    },
  ];

  const entries = await fs.readdir(root, { withFileTypes: true });
  const subdirs = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (IGNORED_PROJECT_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;

    subdirs.push({
      name: entry.name,
      label: entry.name,
      path: entry.name,
      fullPath: path.join(root, entry.name),
      isRoot: false,
    });
  }

  subdirs.sort((a, b) => a.name.localeCompare(b.name));
  return [...projects, ...subdirs];
}

async function launchIdeOnPath(targetDir, { idePath, cdpUrl }) {
  const executable = detectIdeExecutable(idePath);
  if (!executable) {
    const err = new Error(
      'Antigravity executable not found. Pass --ide-path <path> to specify it.'
    );
    err.statusCode = 400;
    throw err;
  }

  const port = extractCdpPort(cdpUrl);
  const cdpUp = await isCdpReachable(cdpUrl).catch(() => false);
  const args = cdpUp
    ? ['--reuse-window', targetDir]
    : ['--reuse-window', `--remote-debugging-port=${port}`, targetDir];

  const child = spawn(executable, args, {
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
  });
  child.unref();

  return { executable, cdpPort: Number(port) || 9222 };
}

/**
 * Launch Antigravity IDE on a project directory inside `projectsDir`.
 */
export async function openProject(projectsDir, projectPath = '.', { idePath, cdpUrl }) {
  const { resolved } = resolveSafePath(projectsDir, projectPath || '.');
  const stat = await fs.stat(resolved).catch(() => null);
  if (!stat || !stat.isDirectory()) {
    const err = new Error(`Project directory does not exist: ${projectPath}`);
    err.statusCode = 404;
    throw err;
  }

  const { executable, cdpPort } = await launchIdeOnPath(resolved, { idePath, cdpUrl });
  return { ok: true, project: resolved, executable, cdpPort };
}

/**
 * Detect available Windows drive roots (e.g. C:\, D:\).
 */
async function getWindowsDrives() {
  if (process.platform !== 'win32') return [];
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
  const checks = await Promise.all(
    letters.map(async (letter) => {
      const root = `${letter}:\\`;
      try {
        await fs.access(root);
        return root;
      } catch {
        return null;
      }
    })
  );
  return checks.filter(Boolean);
}

/**
 * Browse any readable directory on the host machine (for IDE-style Open Folder).
 */
export async function browseDirectory(dirPath, defaultDir) {
  const homeDir = os.homedir();
  const targetDir = path.resolve(dirPath || defaultDir || homeDir);

  const stat = await fs.stat(targetDir).catch(() => null);
  if (!stat || !stat.isDirectory()) {
    const err = new Error(`Directory does not exist: ${targetDir}`);
    err.statusCode = 404;
    throw err;
  }

  let entries;
  try {
    entries = await fs.readdir(targetDir, { withFileTypes: true });
  } catch (err) {
    const error = new Error(`Cannot read directory: ${err.message}`);
    error.statusCode = 403;
    throw error;
  }

  const folders = [];
  await Promise.all(
    entries.map(async (entry) => {
      if (!entry.isDirectory()) return;
      const fullPath = path.join(targetDir, entry.name);
      try {
        await fs.access(fullPath, fsSync.constants.R_OK);
        folders.push({ name: entry.name, path: fullPath });
      } catch {
        // Ignore inaccessible system/restricted directories cleanly
      }
    })
  );

  folders.sort((a, b) => a.name.localeCompare(b.name));

  const parsedParent = path.dirname(targetDir);
  const parentDir = parsedParent !== targetDir ? parsedParent : null;
  const drives = await getWindowsDrives();

  return {
    ok: true,
    currentDir: targetDir,
    parentDir,
    homeDir,
    drives,
    folders,
  };
}

/**
 * List drives (when path is empty on Windows) or subdirectories & files inside `targetPath`,
 * indicating whether each directory is a Git repository (`.git` exists).
 */
export async function listFileSystem(targetPath = '') {
  const raw = typeof targetPath === 'string' ? targetPath.trim() : '';
  const drives = await getWindowsDrives();

  if (process.platform === 'win32' && !raw) {
    return {
      ok: true,
      currentDir: '',
      parentDir: null,
      homeDir: os.homedir(),
      drives,
      entries: drives.map((d) => ({
        name: d,
        path: d,
        type: 'drive',
        isGitRepo: false,
      })),
    };
  }

  const targetDir = path.resolve(raw || os.homedir());
  const stat = await fs.stat(targetDir).catch(() => null);
  if (!stat || !stat.isDirectory()) {
    const err = new Error(`Directory does not exist: ${targetDir}`);
    err.statusCode = 404;
    throw err;
  }

  let dirEntries;
  try {
    dirEntries = await fs.readdir(targetDir, { withFileTypes: true });
  } catch (err) {
    const error = new Error(`Cannot read directory: ${err.message}`);
    error.statusCode = 403;
    throw error;
  }

  const dirs = [];
  const files = [];

  await Promise.all(
    dirEntries.map(async (entry) => {
      const fullPath = path.join(targetDir, entry.name);
      if (entry.isDirectory()) {
        try {
          await fs.access(fullPath, fsSync.constants.R_OK);
          const isGitRepo = fsSync.existsSync(path.join(fullPath, '.git'));
          dirs.push({ name: entry.name, path: fullPath, type: 'dir', isGitRepo });
        } catch {
          // Ignore inaccessible directories
        }
      } else if (entry.isFile()) {
        const fStat = await fs.stat(fullPath).catch(() => null);
        files.push({
          name: entry.name,
          path: fullPath,
          type: 'file',
          size: fStat ? fStat.size : 0,
        });
      }
    })
  );

  dirs.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b) => a.name.localeCompare(b.name));

  const parsedParent = path.dirname(targetDir);
  const parentDir = parsedParent !== targetDir ? parsedParent : process.platform === 'win32' ? '' : null;

  return {
    ok: true,
    currentDir: targetDir,
    parentDir,
    homeDir: os.homedir(),
    drives,
    entries: [...dirs, ...files],
  };
}

/**
 * Launch Antigravity IDE on any validated directory path on the host machine.
 */
export async function openFolder(folderPath, { idePath, cdpUrl }) {
  if (!folderPath || typeof folderPath !== 'string' || !folderPath.trim()) {
    const err = new Error('folderPath is required.');
    err.statusCode = 400;
    throw err;
  }

  const resolved = path.resolve(folderPath.trim());
  const stat = await fs.stat(resolved).catch(() => null);
  if (!stat || !stat.isDirectory()) {
    const err = new Error(`Folder does not exist or is not a directory: ${resolved}`);
    err.statusCode = 404;
    throw err;
  }

  const { executable, cdpPort } = await launchIdeOnPath(resolved, { idePath, cdpUrl });
  return {
    ok: true,
    folderPath: resolved,
    opened: resolved,
    executable,
    cdpPort,
    message: `Opened ${resolved} in Antigravity IDE.`,
  };
}

/**
 * Execute a shell command inside `projectsDir` (or a safe project/subdirectory) with a 30s timeout.
 */
export async function runTerminalCommand(projectsDir, command, cwdPath = '.', project = '.') {
  if (!command || typeof command !== 'string' || !command.trim()) {
    const err = new Error('Command is required.');
    err.statusCode = 400;
    throw err;
  }

  const { resolved: cwd } = resolveTargetInProject(projectsDir, project, cwdPath);
  const stat = await fs.stat(cwd).catch(() => null);
  if (!stat || !stat.isDirectory()) {
    const err = new Error('Working directory does not exist.');
    err.statusCode = 400;
    throw err;
  }

  try {
    const { stdout, stderr } = await execAsync(command, {
      cwd,
      timeout: TERMINAL_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, AG_REMOTE_CLIENT_TERMINAL: '1' },
      ...(process.platform === 'win32' ? { shell: 'powershell.exe' } : {}),
    });
    return {
      ok: true,
      exitCode: 0,
      stdout: stdout || '',
      stderr: stderr || '',
      cwd,
    };
  } catch (error) {
    return {
      ok: true,
      exitCode: typeof error.code === 'number' ? error.code : 1,
      stdout: error.stdout || '',
      stderr: error.stderr || error.message || 'Command failed',
      timedOut: Boolean(error.killed),
      cwd,
    };
  }
}

/**
 * List files and directories inside `projectsDir` (or a safe project), ignoring `node_modules` and `.git`.
 */
export async function listFiles(projectsDir, dirPath = '.', project = '.') {
  const { projectRoot, resolved, relativeToProject } = resolveTargetInProject(
    projectsDir,
    project,
    dirPath
  );
  const entries = await fs.readdir(resolved, { withFileTypes: true });
  const items = [];

  for (const entry of entries) {
    if (IGNORED_FILE_NAMES.has(entry.name)) continue;

    const fullPath = path.join(resolved, entry.name);
    const relPath = path.relative(projectRoot, fullPath).split(path.sep).join('/');
    const isDir = entry.isDirectory();

    let size = 0;
    if (!isDir) {
      const stat = await fs.stat(fullPath).catch(() => null);
      size = stat ? stat.size : 0;
    }

    items.push({
      name: entry.name,
      path: relPath,
      type: isDir ? 'dir' : 'file',
      size,
    });
  }

  items.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return {
    ok: true,
    cwd: relativeToProject.split(path.sep).join('/'),
    items,
  };
}

/**
 * Read a file inside `projectsDir` enforcing the 500KB limit.
 */
export async function readFileContent(projectsDir, filePath, project = '.') {
  if (!filePath || typeof filePath !== 'string') {
    const err = new Error('File path is required.');
    err.statusCode = 400;
    throw err;
  }

  const { resolved, relativeToProject } = resolveTargetInProject(projectsDir, project, filePath);
  const stat = await fs.stat(resolved).catch(() => null);
  if (!stat || !stat.isFile()) {
    const err = new Error(`File not found: ${filePath}`);
    err.statusCode = 404;
    throw err;
  }

  if (stat.size > MAX_FILE_BYTES) {
    const err = new Error(`File exceeds 500KB limit (${stat.size} bytes).`);
    err.statusCode = 413;
    throw err;
  }

  const content = await fs.readFile(resolved, 'utf8');
  return {
    ok: true,
    path: relativeToProject.split(path.sep).join('/'),
    size: stat.size,
    content,
  };
}

/**
 * Write a file inside `projectsDir` enforcing the 500KB limit.
 */
export async function writeFileContent(projectsDir, filePath, content, project = '.') {
  if (!filePath || typeof filePath !== 'string') {
    const err = new Error('File path is required.');
    err.statusCode = 400;
    throw err;
  }
  if (typeof content !== 'string') {
    const err = new Error('File content must be a string.');
    err.statusCode = 400;
    throw err;
  }

  const byteLength = Buffer.byteLength(content, 'utf8');
  if (byteLength > MAX_FILE_BYTES) {
    const err = new Error(`Content exceeds 500KB limit (${byteLength} bytes).`);
    err.statusCode = 413;
    throw err;
  }

  const { resolved, relativeToProject } = resolveTargetInProject(projectsDir, project, filePath);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await fs.writeFile(resolved, content, 'utf8');

  return {
    ok: true,
    path: relativeToProject.split(path.sep).join('/'),
    size: byteLength,
  };
}
