import { spawn } from 'node:child_process';

/**
 * Prevent the host PC from sleeping while the CLI server is running.
 * Keeps system & network awake while allowing the display to turn off.
 */
export function startKeepAwake() {
  let child = null;
  let stopped = false;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (child && !child.killed) {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore cleanup error
      }
    }
    child = null;
  };

  if (process.platform === 'win32') {
    const psScript = [
      'Add-Type -Namespace Win32 -Name Power -MemberDefinition \'[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);\';',
      'while ($true) { [Win32.Power]::SetThreadExecutionState(0x80000001) | Out-Null; Start-Sleep -Seconds 45 }',
    ].join(' ');

    try {
      child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
        { stdio: 'ignore', windowsHide: true }
      );
      child.on('error', () => {});
    } catch {
      child = null;
    }
  } else if (process.platform === 'darwin') {
    try {
      child = spawn('caffeinate', ['-i', '-w', String(process.pid)], {
        stdio: 'ignore',
      });
      child.on('error', () => {});
    } catch {
      child = null;
    }
  }

  process.once('exit', stop);
  return { stop };
}
