import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const STATE_DIR = path.join(os.homedir(), '.antigravity-remote');
const PRIVATE_KEY_PATH = path.join(STATE_DIR, 'ag_remote_key');
const PUBLIC_KEY_PATH = path.join(STATE_DIR, 'ag_remote_key.pub');
const AUTH_MARKER_PATH = path.join(STATE_DIR, '.ssh_key_authorized');
const WIN_ADMIN_AUTH_KEYS = 'C:\\ProgramData\\ssh\\administrators_authorized_keys';

export function getSshKeyPaths() {
  return {
    stateDir: STATE_DIR,
    privateKeyPath: PRIVATE_KEY_PATH,
    publicKeyPath: PUBLIC_KEY_PATH,
  };
}

export async function readAutoSshPrivateKey() {
  try {
    const pem = await fs.readFile(PRIVATE_KEY_PATH, 'utf8');
    return pem.trim() ? pem : null;
  } catch {
    return null;
  }
}

export async function ensureSshKeypair() {
  await fs.mkdir(STATE_DIR, { recursive: true, mode: 0o700 });

  if (!fsSync.existsSync(PRIVATE_KEY_PATH) || !fsSync.existsSync(PUBLIC_KEY_PATH)) {
    await execFileAsync(
      'ssh-keygen',
      ['-t', 'rsa', '-b', '2048', '-m', 'PEM', '-f', PRIVATE_KEY_PATH, '-N', '', '-q'],
      { timeout: 15000 }
    );
  }

  const publicKey = (await fs.readFile(PUBLIC_KEY_PATH, 'utf8')).trim();
  return { privateKeyPath: PRIVATE_KEY_PATH, publicKeyPath: PUBLIC_KEY_PATH, publicKey };
}

async function ensureUserAuthorizedKey(publicKey) {
  if (!publicKey) return;
  const sshDir = path.join(os.homedir(), '.ssh');
  const authKeysPath = path.join(sshDir, 'authorized_keys');

  await fs.mkdir(sshDir, { recursive: true, mode: 0o700 });

  let existing = '';
  try {
    existing = await fs.readFile(authKeysPath, 'utf8');
  } catch {
    existing = '';
  }

  const lines = existing
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (!lines.includes(publicKey)) {
    const updated = [...lines, publicKey].join('\n') + '\n';
    await fs.writeFile(authKeysPath, updated, { encoding: 'utf8', mode: 0o600 });
  }
}

async function isAdminKeyAlreadyAuthorized(publicKey) {
  if (process.platform !== 'win32' || !publicKey) return true;
  const keyHash = crypto.createHash('sha256').update(publicKey).digest('hex');

  try {
    const content = await fs.readFile(WIN_ADMIN_AUTH_KEYS, 'utf8');
    const hasKey = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .includes(publicKey);
    if (hasKey) {
      await fs.writeFile(AUTH_MARKER_PATH, keyHash, 'utf8').catch(() => {});
      return true;
    }
    return false;
  } catch {
    if (!fsSync.existsSync(WIN_ADMIN_AUTH_KEYS)) return false;
    try {
      const marker = (await fs.readFile(AUTH_MARKER_PATH, 'utf8')).trim();
      return marker === keyHash;
    } catch {
      return false;
    }
  }
}

export async function isWindowsSshRunning() {
  if (process.platform !== 'win32') return false;
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-Command', '(Get-Service sshd -ErrorAction SilentlyContinue).Status'],
      { timeout: 5000 }
    );
    return String(stdout || '').trim().toLowerCase() === 'running';
  } catch {
    return false;
  }
}

export async function isPosixSshRunning() {
  try {
    await execFileAsync('pgrep', ['-x', 'sshd'], { timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

async function setupWindowsOpenSshElevated({ needSshdSetup, publicKey, needAdminAuth }) {
  const commands = [];

  if (needSshdSetup) {
    commands.push(
      'Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0',
      'Start-Service sshd',
      "Set-Service -Name sshd -StartupType 'Automatic'"
    );
  }

  if (needAdminAuth && publicKey) {
    const escapedKey = publicKey.replace(/'/g, "''");
    commands.push(
      "$sshDir = 'C:\\ProgramData\\ssh'",
      "if (-not (Test-Path $sshDir)) { New-Item -ItemType Directory -Path $sshDir -Force | Out-Null }",
      `$authFile = '${WIN_ADMIN_AUTH_KEYS}'`,
      `$pubKey = '${escapedKey}'`,
      '$existing = if (Test-Path $authFile) { Get-Content $authFile -ErrorAction SilentlyContinue } else { @() }',
      'if (-not ($existing -contains $pubKey)) { Add-Content -Path $authFile -Value $pubKey -Encoding UTF8 }',
      'icacls $authFile /inheritance:r /grant "Administrators:F" /grant "SYSTEM:F" | Out-Null'
    );
  }

  if (commands.length === 0) return true;

  const elevatedScript = commands.join('\n');
  const encoded = Buffer.from(elevatedScript, 'utf16le').toString('base64');
  const outerCmd = `Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile','-EncodedCommand','${encoded}'`;

  try {
    await execFileAsync('powershell.exe', ['-NoProfile', '-Command', outerCmd], {
      timeout: 120000,
    });
    const running = await isWindowsSshRunning();
    if (running && needAdminAuth && publicKey) {
      const keyHash = crypto.createHash('sha256').update(publicKey).digest('hex');
      await fs.writeFile(AUTH_MARKER_PATH, keyHash, 'utf8').catch(() => {});
    }
    return running;
  } catch {
    return false;
  }
}

/**
 * Ensure OpenSSH Server (`sshd`) is running and auto-pair RSA 2048 PEM keypair
 * is generated & authorized, returning connection details for QR pairing.
 */
export async function ensureSshServer({ skip = false, tailscaleIp = null, lanIp = '127.0.0.1' } = {}) {
  const username = os.userInfo().username;
  const sshHost = tailscaleIp || lanIp || '127.0.0.1';
  const sshPort = 22;

  if (skip) {
    return { running: false, skipped: true, username, sshHost, sshPort, keyReady: false };
  }

  let publicKey = '';
  let keyReady = false;
  try {
    const keypair = await ensureSshKeypair();
    publicKey = keypair.publicKey;
    await ensureUserAuthorizedKey(publicKey);
    keyReady = Boolean(publicKey);
  } catch (err) {
    console.warn(`\x1b[33m[Warning] Could not prepare SSH keypair: ${err.message}\x1b[0m`);
  }

  if (process.platform === 'win32') {
    let running = await isWindowsSshRunning();
    const adminAuthorized = publicKey ? await isAdminKeyAlreadyAuthorized(publicKey) : true;
    const needSshdSetup = !running;
    const needAdminAuth = Boolean(publicKey) && !adminAuthorized;

    if (needSshdSetup || needAdminAuth) {
      if (needSshdSetup) {
        console.log('OpenSSH Server (sshd) is not running. Requesting elevation to enable it...');
      } else {
        console.log('Authorizing auto-pair SSH key for Windows Administrators (UAC)...');
      }
      running = await setupWindowsOpenSshElevated({ needSshdSetup, publicKey, needAdminAuth });
      if (!running) {
        console.warn(
          '\x1b[33m[Warning] OpenSSH Server was not started (UAC cancelled or failed). Continuing without SSH...\x1b[0m'
        );
      } else if (needSshdSetup) {
        console.log('\x1b[32mOpenSSH Server (sshd) is now running.\x1b[0m');
      }
    }
    return { running, username, sshHost, sshPort, keyReady };
  }

  const running = await isPosixSshRunning();
  return { running, username, sshHost, sshPort, keyReady };
}
