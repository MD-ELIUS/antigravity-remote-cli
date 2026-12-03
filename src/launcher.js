import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { exec, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execAsync = promisify(exec);

export function extractCdpPort(cdpUrl) {
  try {
    const parsed = new URL(cdpUrl);
    return parsed.port || '9222';
  } catch {
    return '9222';
  }
}

/**
 * Auto-detect Antigravity IDE executable across Windows, macOS, and Linux.
 */
export function detectIdeExecutable(overridePath) {
  if (overridePath) {
    if (fsSync.existsSync(overridePath)) {
      return overridePath;
    }
    throw new Error(`Configured --ide-path not found: ${overridePath}`);
  }

  const platform = process.platform;
  const home = os.homedir();
  const candidates = [];

  if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    candidates.push(
      path.join(localAppData, 'Programs', 'Antigravity IDE', 'Antigravity IDE.exe'),
      path.join(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'),
      path.join(programFiles, 'Antigravity IDE', 'Antigravity IDE.exe'),
      path.join(programFiles, 'Antigravity', 'Antigravity.exe'),
      path.join(localAppData, 'Antigravity', 'Antigravity.exe')
    );
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Antigravity IDE.app/Contents/MacOS/Electron',
      '/Applications/Antigravity.app/Contents/MacOS/Electron',
      '/Applications/Antigravity.app/Contents/MacOS/Antigravity',
      path.join(home, 'Applications', 'Antigravity.app', 'Contents', 'MacOS', 'Electron')
    );
  } else {
    candidates.push(
      '/usr/bin/antigravity',
      '/usr/local/bin/antigravity',
      '/opt/Antigravity/antigravity',
      path.join(home, '.local', 'bin', 'antigravity')
    );
  }

  for (const candidate of candidates) {
    if (fsSync.existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

export async function isCdpReachable(cdpUrl) {
  const versionUrl = `${cdpUrl.replace(/\/+$/, '')}/json/version`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetch(versionUrl, { signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function isIdeProcessRunning(executable = '') {
  try {
    if (process.platform === 'win32') {
      const names = new Set(['Antigravity IDE.exe', 'Antigravity.exe']);
      if (executable) names.add(path.basename(executable));
      for (const name of names) {
        const { stdout } = await execAsync(`tasklist /FI "IMAGENAME eq ${name}" /NH`);
        if (stdout && stdout.toLowerCase().includes(name.toLowerCase())) {
          return true;
        }
      }
      return false;
    }
    const { stdout } = await execAsync('pgrep -f "Antigravity"');
    return Boolean((stdout || '').trim());
  } catch {
    return false;
  }
}

async function terminateExistingIde(executable = '') {
  if (process.platform === 'win32') {
    const names = new Set(['Antigravity IDE.exe', 'Antigravity.exe']);
    if (executable) names.add(path.basename(executable));
    for (const name of names) {
      await execAsync(`taskkill /IM "${name}" /F`).catch(() => {});
    }
  } else {
    await execAsync('pkill -f "Antigravity"').catch(() => {});
  }
  await new Promise((r) => setTimeout(r, 1500));
}

/**
 * Ensure Antigravity IDE is running with CDP enabled.
 */
export async function ensureIdeRunning({
  cdpUrl,
  idePath,
  projectsDir,
  restartIde = false,
  timeoutMs = 15000,
}) {
  if (await isCdpReachable(cdpUrl)) {
    console.log(`Antigravity CDP is already reachable at ${cdpUrl}`);
    return { launched: false, reachable: true };
  }

  let executable;
  try {
    executable = detectIdeExecutable(idePath);
  } catch (err) {
    console.warn(`[Warning] ${err.message}`);
    return { launched: false, reachable: false };
  }

  if (!executable) {
    console.warn(
      '[Warning] Antigravity IDE executable not found. Start Antigravity manually with --remote-debugging-port=9222 or pass --ide-path <path>.'
    );
    return { launched: false, reachable: false };
  }

  if (restartIde) {
    console.log('Terminating existing Antigravity IDE processes (--restart-ide)...');
    await terminateExistingIde(executable);
  } else if (await isIdeProcessRunning(executable)) {
    console.log(`Antigravity IDE is already open without CDP port ${extractCdpPort(cdpUrl)}. Relaunching with CDP enabled...`);
    await terminateExistingIde(executable);
  }

  const port = extractCdpPort(cdpUrl);
  const args = [`--remote-debugging-port=${port}`];
  if (projectsDir) {
    args.push(path.resolve(projectsDir));
  }

  console.log(`Launching Antigravity IDE with CDP port ${port}...`);
  const child = spawn(executable, args, {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isCdpReachable(cdpUrl)) {
      console.log(`Antigravity CDP is ready at ${cdpUrl}`);
      return { launched: true, reachable: true };
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  console.warn(
    `[Warning] Antigravity CDP at ${cdpUrl} is still unreachable after ${timeoutMs / 1000}s.`
  );
  console.warn(
    'If an Antigravity window was already open without remote debugging, close it first or re-run with --restart-ide.'
  );
  return { launched: true, reachable: false };
}
