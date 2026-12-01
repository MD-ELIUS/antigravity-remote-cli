import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DAEMON_ENTRY_PATH = path.resolve(__dirname, 'daemon.js');
const STATE_DIR = path.join(os.homedir(), '.antigravity-remote');

const WIN_TASK_NAME = 'AntigravityRemoteDaemon';
const WIN_VBS_PATH = path.join(STATE_DIR, 'daemon-autostart.vbs');
const MAC_PLIST_PATH = path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.antigravity.remote.daemon.plist');
const LINUX_SERVICE_PATH = path.join(os.homedir(), '.config', 'systemd', 'user', 'antigravity-remote.service');

function getWindowsStartupVbsPath() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'AntigravityRemote.vbs');
}

function buildDaemonVbsContent(flagArg) {
  const escapedNode = process.execPath.replace(/"/g, '""');
  const escapedDaemon = DAEMON_ENTRY_PATH.replace(/"/g, '""');
  return [
    'Set WshShell = CreateObject("WScript.Shell")',
    `WshShell.Run """${escapedNode}"" ""${escapedDaemon}"" ${flagArg}", 0, False`,
    '',
  ].join('\r\n');
}

async function isWindowsAdmin() {
  if (process.platform !== 'win32') return false;
  try {
    await execFileAsync('net', ['session'], { shell: false, windowsHide: true, timeout: 4000 });
    return true;
  } catch {
    return false;
  }
}

function runSpawnExitCode(bin, args) {
  return new Promise((resolve) => {
    try {
      const child = spawn(bin, args, { shell: false, windowsHide: true, stdio: 'ignore' });
      child.on('error', () => resolve(1));
      child.on('close', (code) => resolve(typeof code === 'number' ? code : 1));
    } catch {
      resolve(1);
    }
  });
}

function escapePsSingleQuoted(value) {
  return String(value).replace(/'/g, "''");
}

async function runSchtasksElevatedOrDirect(args) {
  if (await isWindowsAdmin()) {
    const code = await runSpawnExitCode('schtasks.exe', args);
    return code === 0;
  }

  const psArgsLiteral = args.map((a) => `'${escapePsSingleQuoted(a)}'`).join(', ');
  const psCommand = [
    'try {',
    `  $p = Start-Process -FilePath 'schtasks.exe' -ArgumentList @(${psArgsLiteral}) -Verb RunAs -Wait -WindowStyle Hidden -PassThru`,
    '  exit $p.ExitCode',
    '} catch {',
    '  exit 1',
    '}',
  ].join('; ');

  const code = await runSpawnExitCode('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    psCommand,
  ]);
  return code === 0;
}

export async function enableAutostart({ tunnelFlag = '--tunnel' } = {}) {
  const nodeExe = process.execPath;
  const flagArg = tunnelFlag === '--funnel' ? '--funnel' : '--tunnel';

  if (process.platform === 'win32') {
    fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    const vbs = buildDaemonVbsContent(flagArg);
    fs.writeFileSync(WIN_VBS_PATH, vbs, { encoding: 'utf8', mode: 0o600 });

    const created = await runSchtasksElevatedOrDirect([
      '/Create',
      '/SC',
      'ONLOGON',
      '/TN',
      WIN_TASK_NAME,
      '/TR',
      `wscript.exe "${WIN_VBS_PATH}"`,
      '/F',
    ]);

    if (created) {
      console.log(`\x1b[32mAutostart enabled (Windows Task Scheduler ONLOGON).\x1b[0m Task: ${WIN_TASK_NAME}`);
      return { ok: true, platform: 'win32', mode: 'schtasks', target: WIN_TASK_NAME };
    }

    // Graceful fallback to user-level Startup folder if UAC was declined/cancelled
    const startupVbs = getWindowsStartupVbsPath();
    fs.mkdirSync(path.dirname(startupVbs), { recursive: true });
    fs.writeFileSync(startupVbs, vbs, 'utf8');
    console.log(`\x1b[33mUAC cancelled.\x1b[0m Configured user-level login autostart instead: ${startupVbs}`);
    return { ok: true, platform: 'win32', mode: 'startup-folder', target: startupVbs };
  }

  if (process.platform === 'darwin') {
    fs.mkdirSync(path.dirname(MAC_PLIST_PATH), { recursive: true });
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.antigravity.remote.daemon</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeExe}</string>
    <string>${DAEMON_ENTRY_PATH}</string>
    <string>${flagArg}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict>
</plist>
`;
    fs.writeFileSync(MAC_PLIST_PATH, plist, 'utf8');
    await execFileAsync('launchctl', ['load', '-w', MAC_PLIST_PATH], { shell: false, timeout: 10000 }).catch(() => { });
    console.log(`\x1b[32mAutostart enabled (macOS launchd).\x1b[0m Plist: ${MAC_PLIST_PATH}`);
    return { ok: true, platform: 'darwin', target: MAC_PLIST_PATH };
  }

  fs.mkdirSync(path.dirname(LINUX_SERVICE_PATH), { recursive: true });
  const service = `[Unit]
Description=Antigravity Remote Daemon
After=network-online.target

[Service]
ExecStart="${nodeExe}" "${DAEMON_ENTRY_PATH}" ${flagArg}
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`;
  fs.writeFileSync(LINUX_SERVICE_PATH, service, 'utf8');
  await execFileAsync('systemctl', ['--user', 'daemon-reload'], { shell: false, timeout: 10000 }).catch(() => { });
  await execFileAsync('systemctl', ['--user', 'enable', '--now', 'antigravity-remote.service'], {
    shell: false,
    timeout: 10000,
  }).catch(() => { });
  console.log(`\x1b[32mAutostart enabled (systemd --user).\x1b[0m Service: ${LINUX_SERVICE_PATH}`);
  return { ok: true, platform: 'linux', target: LINUX_SERVICE_PATH };
}

export async function disableAutostart() {
  if (process.platform === 'win32') {
    let taskExists = false;
    try {
      await execFileAsync('schtasks.exe', ['/Query', '/TN', WIN_TASK_NAME], {
        shell: false,
        windowsHide: true,
        timeout: 5000,
      });
      taskExists = true;
    } catch {
      taskExists = false;
    }

    if (taskExists) {
      await runSchtasksElevatedOrDirect(['/Delete', '/TN', WIN_TASK_NAME, '/F']);
    }

    if (fs.existsSync(WIN_VBS_PATH)) fs.unlinkSync(WIN_VBS_PATH);
    const startupVbs = getWindowsStartupVbsPath();
    if (fs.existsSync(startupVbs)) fs.unlinkSync(startupVbs);

    console.log(`\x1b[32mAutostart disabled.\x1b[0m Removed Windows autostart entries.`);
    return { ok: true, enabled: false };
  }

  if (process.platform === 'darwin') {
    await execFileAsync('launchctl', ['unload', '-w', MAC_PLIST_PATH], { shell: false, timeout: 10000 }).catch(() => { });
    if (fs.existsSync(MAC_PLIST_PATH)) fs.unlinkSync(MAC_PLIST_PATH);
    console.log(`\x1b[32mAutostart disabled.\x1b[0m Removed: ${MAC_PLIST_PATH}`);
    return { ok: true, enabled: false };
  }

  await execFileAsync('systemctl', ['--user', 'disable', '--now', 'antigravity-remote.service'], {
    shell: false,
    timeout: 10000,
  }).catch(() => { });
  if (fs.existsSync(LINUX_SERVICE_PATH)) fs.unlinkSync(LINUX_SERVICE_PATH);
  console.log(`\x1b[32mAutostart disabled.\x1b[0m Removed: ${LINUX_SERVICE_PATH}`);
  return { ok: true, enabled: false };
}

export async function isAutostartConfigured() {
  if (process.platform === 'win32') {
    let taskEnabled = false;
    try {
      await execFileAsync('schtasks.exe', ['/Query', '/TN', WIN_TASK_NAME], {
        shell: false,
        windowsHide: true,
        timeout: 5000,
      });
      taskEnabled = true;
    } catch {
      taskEnabled = false;
    }
    return taskEnabled || fs.existsSync(getWindowsStartupVbsPath());
  }

  if (process.platform === 'darwin') {
    return fs.existsSync(MAC_PLIST_PATH);
  }

  return fs.existsSync(LINUX_SERVICE_PATH);
}

export async function ensureAutostartOnFirstRun({ skip = false, tunnelFlag = '--tunnel' } = {}) {
  if (skip) return { ok: true, skipped: true };
  if (await isAutostartConfigured()) {
    return { ok: true, alreadyConfigured: true };
  }
  return await enableAutostart({ tunnelFlag });
}

export async function statusAutostart() {
  if (process.platform === 'win32') {
    let taskEnabled = false;
    try {
      await execFileAsync('schtasks.exe', ['/Query', '/TN', WIN_TASK_NAME], {
        shell: false,
        windowsHide: true,
        timeout: 5000,
      });
      taskEnabled = true;
    } catch {
      taskEnabled = false;
    }
    const startupEnabled = fs.existsSync(getWindowsStartupVbsPath());
    const enabled = taskEnabled || startupEnabled;
    const mode = taskEnabled ? 'Windows Task Scheduler' : startupEnabled ? 'Windows Startup Folder' : 'Disabled';
    console.log(`Autostart: ${enabled ? `Enabled (${mode})` : 'Disabled'}`);
    return { supported: true, enabled, mode, target: WIN_TASK_NAME };
  }

  if (process.platform === 'darwin') {
    const enabled = fs.existsSync(MAC_PLIST_PATH);
    console.log(`Autostart (macOS launchd): ${enabled ? 'Enabled' : 'Disabled'}`);
    return { supported: true, enabled, target: MAC_PLIST_PATH };
  }

  const enabled = fs.existsSync(LINUX_SERVICE_PATH);
  console.log(`Autostart (Linux systemd --user): ${enabled ? 'Enabled' : 'Disabled'}`);
  return { supported: true, enabled, target: LINUX_SERVICE_PATH };
}
