import fs from 'node:fs';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const TUNNEL_URL_REGEX = /https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/;

const CLOUDFLARED_INSTALL_GUIDE = [
  'cloudflared is required for Cloudflare Tunnel.',
  'Step 1: Install cloudflared',
  '  - Windows: winget install Cloudflare.cloudflared',
  '  - macOS:   brew install cloudflared',
  '  - Other:   https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/',
  'Step 2: Restart your terminal and re-run ag-remote.',
].join('\n');

async function hasGlobalCloudflared() {
  try {
    await execFileAsync('cloudflared', ['--version'], { timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

export async function checkCloudflared() {
  if (await hasGlobalCloudflared()) {
    return 'cloudflared';
  }

  let bundledBin = '';
  let installCloudflared = null;
  try {
    const cf = await import('cloudflared');
    bundledBin = cf.bin || '';
    installCloudflared = cf.install || null;
  } catch {
    throw new Error(CLOUDFLARED_INSTALL_GUIDE);
  }

  if (!bundledBin) {
    throw new Error(CLOUDFLARED_INSTALL_GUIDE);
  }

  if (!fs.existsSync(bundledBin)) {
    if (typeof installCloudflared !== 'function') {
      throw new Error(CLOUDFLARED_INSTALL_GUIDE);
    }
    console.log('Downloading cloudflared binary for first-time tunnel use...');
    try {
      await installCloudflared(bundledBin);
    } catch {
      throw new Error(CLOUDFLARED_INSTALL_GUIDE);
    }
  }

  if (!fs.existsSync(bundledBin)) {
    throw new Error(CLOUDFLARED_INSTALL_GUIDE);
  }

  return bundledBin;
}

/**
 * Spawn a Cloudflare Quick Tunnel (`cloudflared tunnel --protocol http2 --url http://localhost:<port>`)
 * using a global binary if available or the auto-installed npm `cloudflared` binary.
 */
export async function startTunnel(port, { timeoutMs = 20000, onUnexpectedExit } = {}) {
  const binaryPath = await checkCloudflared();

  return new Promise((resolve, reject) => {
    let settled = false;
    let manuallyClosed = false;
    let timer;

    const child = spawn(
      binaryPath,
      ['tunnel', '--protocol', 'http2', '--url', `http://localhost:${port}`],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );

    const cleanup = () => {
      if (timer) clearTimeout(timer);
    };

    const close = () => {
      manuallyClosed = true;
      if (!child.killed) {
        child.kill('SIGTERM');
      }
    };

    const handleOutput = (chunk) => {
      if (settled) return;
      const text = chunk.toString('utf8');
      const match = text.match(TUNNEL_URL_REGEX);
      if (match) {
        settled = true;
        cleanup();
        resolve({ url: match[0], process: child, close });
      }
    };

    child.stdout.on('data', handleOutput);
    child.stderr.on('data', handleOutput);

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on('exit', (code) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(new Error(`cloudflared exited unexpectedly with code ${code}`));
        return;
      }
      if (!manuallyClosed && typeof onUnexpectedExit === 'function') {
        onUnexpectedExit(code);
      }
    });

    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      close();
      reject(new Error(`Timed out waiting for Cloudflare Quick Tunnel URL after ${timeoutMs}ms.`));
    }, timeoutMs);
  });
}

/**
 * Spawn a permanent Cloudflare Named Tunnel using a tunnel token:
 * `cloudflared tunnel --protocol http2 run --token <token>`
 */
export async function startNamedTunnel(token, { onUnexpectedExit } = {}) {
  if (!token || typeof token !== 'string' || !token.trim()) {
    throw new Error('Cloudflare tunnel token is required.');
  }

  const binaryPath = await checkCloudflared();
  let manuallyClosed = false;

  const child = spawn(
    binaryPath,
    ['tunnel', '--protocol', 'http2', 'run', '--token', token.trim()],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  const close = () => {
    manuallyClosed = true;
    if (!child.killed) {
      child.kill('SIGTERM');
    }
  };

  child.on('error', (err) => {
    if (!manuallyClosed) {
      console.warn(`[Warning] Named tunnel error: ${err.message}`);
    }
  });

  child.on('exit', (code) => {
    if (!manuallyClosed && typeof onUnexpectedExit === 'function') {
      onUnexpectedExit(code);
    }
  });

  return { process: child, close };
}

const TAILSCALE_URL_REGEX = /https:\/\/[a-zA-Z0-9.-]+\.ts\.net/;
const TAILSCALE_LOGIN_URL_REGEX = /https:\/\/login\.tailscale\.com\/[^\s]+/;

const TAILSCALE_MISSING_MSG = [
  'Tailscale is required for Tailscale Funnel / Tailscale App IP mode.',
  'Step 1: Install via terminal (Windows): winget install Tailscale.Tailscale',
  '        Or download & install: https://tailscale.com/download',
  'Step 2: Open the Tailscale app and sign in (Google/GitHub/Microsoft).',
  'Step 3: Re-run: ag-remote --funnel',
  'Tip: Want zero-setup remote access without installing Tailscale? Use --tunnel instead.',
].join('\n');

const TAILSCALE_NOT_LOGGED_IN_MSG = [
  'Tailscale is installed, but not logged in or stopped.',
  'Step 1: Open the Tailscale app on your PC and click "Log in" (or run: tailscale up).',
  'Step 2: Complete login in your browser, then re-run ag-remote --funnel.',
].join('\n');

export async function resolveTailscaleBin() {
  try {
    await execFileAsync('tailscale', ['--version'], { timeout: 3000 });
    return 'tailscale';
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      return 'tailscale';
    }
  }

  if (process.platform === 'win32') {
    const winCandidates = [
      'C:\\Program Files\\Tailscale\\tailscale.exe',
      'C:\\Program Files (x86)\\Tailscale\\tailscale.exe',
    ];
    for (const candidate of winCandidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

export function installTailscale() {
  return new Promise((resolve) => {
    let cmd;
    let args;
    if (process.platform === 'win32') {
      cmd = 'winget';
      args = [
        'install',
        '--id',
        'Tailscale.Tailscale',
        '-e',
        '--accept-package-agreements',
        '--accept-source-agreements',
      ];
    } else if (process.platform === 'darwin') {
      cmd = 'brew';
      args = ['install', '--cask', 'tailscale'];
    } else {
      cmd = 'sh';
      args = ['-c', 'curl -fsSL https://tailscale.com/install.sh | sh'];
    }

    const child = spawn(cmd, args, { stdio: 'inherit' });
    child.on('error', () => resolve(false));
    child.on('exit', (code) => resolve(code === 0));
  });
}

function makeNotLoggedInError() {
  const err = new Error(TAILSCALE_NOT_LOGGED_IN_MSG);
  err.code = 'TAILSCALE_NOT_LOGGED_IN';
  return err;
}

export async function checkTailscaleStatus() {
  const tailscaleBin = await resolveTailscaleBin();
  if (!tailscaleBin) {
    const err = new Error(TAILSCALE_MISSING_MSG);
    err.code = 'TAILSCALE_NOT_INSTALLED';
    throw err;
  }

  try {
    const { stdout } = await execFileAsync(tailscaleBin, ['status', '--json'], { timeout: 4000 });
    const parsed = JSON.parse(stdout || '{}');
    const state = String(parsed.BackendState || '');
    if (state === 'NeedsLogin' || state === 'NoState' || state === 'Stopped') {
      throw makeNotLoggedInError();
    }
  } catch (err) {
    if (err.code === 'TAILSCALE_NOT_LOGGED_IN') {
      throw err;
    }
    const combined = `${err.stdout || ''} ${err.stderr || ''} ${err.message || ''}`;
    if (/logged out|not logged in|stopped|tailscale up/i.test(combined)) {
      throw makeNotLoggedInError();
    }
  }

  return tailscaleBin;
}

async function runTailscaleAuthCmd(tailscaleBin, subcommand) {
  return new Promise((resolve) => {
    const child = spawn(tailscaleBin, [subcommand], { stdio: 'inherit' });
    child.on('error', () => resolve(false));
    child.on('exit', (code) => resolve(code === 0));
  });
}

/**
 * Run `tailscale login` (with fallback to `tailscale up` on older versions)
 * using inherited stdio so the user sees the login URL directly in the terminal.
 */
export async function runTailscaleLogin() {
  const tailscaleBin = (await resolveTailscaleBin()) || 'tailscale';
  const ok = await runTailscaleAuthCmd(tailscaleBin, 'login');
  if (ok) return true;
  return await runTailscaleAuthCmd(tailscaleBin, 'up');
}

function formatFunnelFailure(detail, fallback) {
  const enableMatch = detail.match(TAILSCALE_LOGIN_URL_REGEX);
  if (enableMatch) {
    return [
      'Tailscale Funnel is not enabled on your tailnet yet.',
      `Step 1: Open this link to enable Funnel on your account: ${enableMatch[0]}`,
      'Step 2: Click "Enable Funnel", then re-run ag-remote --funnel.',
    ].join('\n');
  }
  if (/logged out|not logged in|stopped|tailscale up/i.test(detail)) {
    return TAILSCALE_NOT_LOGGED_IN_MSG;
  }
  return detail || fallback;
}

/**
 * Spawn Tailscale Funnel in foreground mode (`tailscale funnel <port>`)
 * so it stops cleanly when the CLI exits.
 */
export async function startTailscaleFunnel(port, { timeoutMs = 20000, onUnexpectedExit } = {}) {
  const tailscaleBin = await checkTailscaleStatus();

  return new Promise((resolve, reject) => {
    let settled = false;
    let manuallyClosed = false;
    let timer;
    let outputLog = '';

    const child = spawn(tailscaleBin, ['funnel', String(port)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const cleanup = () => {
      if (timer) clearTimeout(timer);
    };

    const stop = () => {
      manuallyClosed = true;
      if (!child.killed) {
        child.kill('SIGTERM');
      }
    };

    const handleOutput = (chunk) => {
      const text = chunk.toString('utf8');
      outputLog += text;
      if (settled) return;

      const match = outputLog.match(TAILSCALE_URL_REGEX);
      if (match) {
        settled = true;
        cleanup();
        resolve({ url: match[0], process: child, stop, close: stop });
      }
    };

    child.stdout.on('data', handleOutput);
    child.stderr.on('data', handleOutput);

    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        cleanup();
        if (err.code === 'ENOENT') {
          const missingErr = new Error(TAILSCALE_MISSING_MSG);
          missingErr.code = 'TAILSCALE_NOT_INSTALLED';
          reject(missingErr);
        } else {
          reject(err);
        }
        return;
      }
      if (!manuallyClosed && typeof onUnexpectedExit === 'function') {
        onUnexpectedExit(1, err.message);
      }
    });

    child.on('exit', (code) => {
      if (!settled) {
        settled = true;
        cleanup();
        const detail = outputLog.trim();
        reject(
          new Error(
            formatFunnelFailure(detail, `tailscale funnel exited unexpectedly with code ${code}`)
          )
        );
        return;
      }
      if (!manuallyClosed && typeof onUnexpectedExit === 'function') {
        onUnexpectedExit(code, outputLog.trim());
      }
    });

    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      stop();
      const detail = outputLog.trim();
      reject(
        new Error(
          formatFunnelFailure(detail, `Timed out waiting for Tailscale Funnel URL after ${timeoutMs}ms.`)
        )
      );
    }, timeoutMs);
  });
}
