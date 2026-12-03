import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const TUNNEL_URL_REGEX = /https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/;
const CLOUDFLARED_BIN_DIR = path.join(os.homedir(), '.antigravity-remote', 'bin');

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
    await execFileAsync('cloudflared', ['--version'], { shell: false, windowsHide: true, timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

function getCloudflaredAssetName() {
  const plat = process.platform;
  const arch = process.arch;
  if (plat === 'win32') {
    return arch === 'ia32' ? 'cloudflared-windows-386.exe' : 'cloudflared-windows-amd64.exe';
  }
  if (plat === 'darwin') {
    return arch === 'arm64' ? 'cloudflared-darwin-arm64.tgz' : 'cloudflared-darwin-amd64.tgz';
  }
  if (arch === 'arm64') return 'cloudflared-linux-arm64';
  if (arch === 'arm') return 'cloudflared-linux-arm';
  return 'cloudflared-linux-amd64';
}

function getLocalCloudflaredPath() {
  const ext = process.platform === 'win32' ? '.exe' : '';
  return path.join(CLOUDFLARED_BIN_DIR, `cloudflared${ext}`);
}

async function downloadBufferWithProgress(url) {
  const maxAttempts = 3;
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'antigravity-remote-cli' },
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const totalBytes = Number(res.headers.get('content-length') || 0);
      if (!res.body || typeof res.body.getReader !== 'function') {
        return Buffer.from(await res.arrayBuffer());
      }
      const reader = res.body.getReader();
      const chunks = [];
      let received = 0;
      let lastPrintAt = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.byteLength;
        const now = Date.now();
        if (now - lastPrintAt >= 200) {
          lastPrintAt = now;
          const mbGot = (received / (1024 * 1024)).toFixed(1);
          if (totalBytes > 0) {
            const pct = Math.min(100, Math.round((received / totalBytes) * 100));
            const mbTotal = (totalBytes / (1024 * 1024)).toFixed(1);
            process.stdout.write(`\rDownloading cloudflared: ${pct}% (${mbGot} / ${mbTotal} MB)   `);
          } else {
            process.stdout.write(`\rDownloading cloudflared: ${mbGot} MB   `);
          }
        }
      }
      if (received > 0) {
        const mbGot = (received / (1024 * 1024)).toFixed(1);
        process.stdout.write(`\rDownloading cloudflared: 100% (${mbGot} MB)          \n`);
      }
      return Buffer.concat(chunks);
    } catch (err) {
      lastErr = err;
      process.stdout.write('\n');
      if (attempt < maxAttempts) {
        console.log(`Download interrupted (${err.message}), retrying (${attempt}/${maxAttempts - 1})...`);
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
  }
  throw new Error(`Failed to download cloudflared (${lastErr?.message || 'network error'})`);
}

async function resolveCloudflaredReleaseInfo(assetName) {
  const escaped = assetName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const extractSha256 = (text) => {
    const m =
      text.match(new RegExp(`${escaped}[^\\n<]*?\\b([a-f0-9]{64})\\b`, 'i')) ||
      text.match(new RegExp(`\\b([a-f0-9]{64})\\b\\s+\\*?${escaped}`, 'i')) ||
      text.match(new RegExp(`([a-f0-9]{64})[^<]*?${escaped}`, 'i'));
    return m ? m[1].toLowerCase() : null;
  };

  // Primary: GitHub REST API
  try {
    const relRes = await fetch('https://api.github.com/repos/cloudflare/cloudflared/releases/latest', {
      headers: { 'User-Agent': 'antigravity-remote-cli' },
    });
    if (relRes.ok) {
      const relJson = await relRes.json();
      const asset = (relJson.assets || []).find((a) => a.name === assetName);
      const expectedSha256 = extractSha256(String(relJson.body || ''));
      if (asset?.browser_download_url && expectedSha256) {
        return { downloadUrl: asset.browser_download_url, expectedSha256 };
      }
    }
  } catch {
    // Fall through to GitHub web fallback (avoids api.github.com 403 rate limits)
  }

  // Fallback: GitHub web release redirect + release page HTML (no REST API rate limit)
  const latestRes = await fetch('https://github.com/cloudflare/cloudflared/releases/latest', {
    headers: { 'User-Agent': 'antigravity-remote-cli' },
  });
  if (!latestRes.ok) {
    throw new Error(`Failed to fetch cloudflared release page (HTTP ${latestRes.status})`);
  }
  const tagMatch = String(latestRes.url || '').match(/\/releases\/tag\/([^/?#]+)/);
  const tag = tagMatch ? tagMatch[1] : null;
  if (!tag) {
    throw new Error('Could not determine latest cloudflared release tag.');
  }

  const html = await latestRes.text();
  const expectedSha256 = extractSha256(html);
  if (!expectedSha256) {
    throw new Error(`Official SHA-256 checksum for ${assetName} not found on release page.`);
  }

  return {
    downloadUrl: `https://github.com/cloudflare/cloudflared/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(assetName)}`,
    expectedSha256,
  };
}

async function downloadAndVerifyCloudflared(destPath) {
  const assetName = getCloudflaredAssetName();
  const { downloadUrl, expectedSha256 } = await resolveCloudflaredReleaseInfo(assetName);

  const buffer = await downloadBufferWithProgress(downloadUrl);
  const actualSha256 = crypto.createHash('sha256').update(buffer).digest('hex').toLowerCase();
  if (actualSha256 !== expectedSha256) {
    throw new Error(`SHA-256 verification failed for ${assetName} (expected ${expectedSha256}, got ${actualSha256}).`);
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
  if (assetName.endsWith('.tgz')) {
    const tgzPath = `${destPath}.tgz`;
    fs.writeFileSync(tgzPath, buffer, { mode: 0o600 });
    await execFileAsync('tar', ['-xzf', tgzPath, '-C', path.dirname(destPath)], { shell: false, timeout: 15000 });
    fs.unlinkSync(tgzPath);
  } else {
    fs.writeFileSync(destPath, buffer, { mode: 0o755 });
  }
  if (process.platform !== 'win32') {
    fs.chmodSync(destPath, 0o755);
  }
}

export async function checkCloudflared() {
  if (await hasGlobalCloudflared()) {
    return 'cloudflared';
  }

  const localBin = getLocalCloudflaredPath();
  if (fs.existsSync(localBin)) {
    return localBin;
  }

  console.log('Downloading official cloudflared binary & verifying SHA-256 checksum...');
  try {
    await downloadAndVerifyCloudflared(localBin);
  } catch (err) {
    throw new Error(`${CLOUDFLARED_INSTALL_GUIDE}\n(${err.message})`);
  }

  if (!fs.existsSync(localBin)) {
    throw new Error(CLOUDFLARED_INSTALL_GUIDE);
  }

  return localBin;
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
    let stderrTail = '';

    const child = spawn(
      binaryPath,
      ['tunnel', '--protocol', 'http2', '--url', `http://localhost:${port}`],
      { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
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

    const handleOutput = (chunk, isErr = false) => {
      if (settled) return;
      const text = chunk.toString('utf8');
      if (isErr) {
        stderrTail = (stderrTail + text).slice(-600);
      }
      const match = text.match(TUNNEL_URL_REGEX);
      if (match) {
        settled = true;
        cleanup();
        resolve({ url: match[0], process: child, close });
      }
    };

    child.stdout.on('data', (c) => handleOutput(c, false));
    child.stderr.on('data', (c) => handleOutput(c, true));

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
        const detail = stderrTail.trim().split(/\r?\n/).slice(-3).join(' | ');
        reject(new Error(`cloudflared exited unexpectedly with code ${code}${detail ? `: ${detail}` : ''}`));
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
    { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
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

export async function detectTailscaleInfo() {
  const tailscaleBin = await resolveTailscaleBin();
  if (!tailscaleBin) return { installed: false, running: false, ip: null, dnsName: null };
  try {
    const { stdout } = await execFileAsync(tailscaleBin, ['status', '--json'], {
      shell: false,
      windowsHide: true,
      timeout: 4000,
    });
    const parsed = JSON.parse(stdout || '{}');
    const state = String(parsed.BackendState || '');
    const self = parsed.Self || {};
    const ips = Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs : [];
    const ipv4 = ips.find((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip)) || null;
    const dnsName = typeof self.DNSName === 'string' ? self.DNSName.replace(/\.$/, '') : null;
    return {
      installed: true,
      running: state === 'Running',
      ip: ipv4,
      dnsName,
    };
  } catch {
    return { installed: true, running: false, ip: null, dnsName: null };
  }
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
    let stderrTail = '';
    let outputLog = '';

    const child = spawn(tailscaleBin, ['funnel', String(port)], {
      shell: false,
      windowsHide: true,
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
