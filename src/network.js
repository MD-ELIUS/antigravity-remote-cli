import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export function getFirewallRuleName(port) {
  return `Antigravity Remote (Port ${port})`;
}

/**
 * Check whether the inbound Windows Firewall rule for `port` already exists.
 */
export async function hasWindowsFirewallRule(port) {
  if (process.platform !== 'win32') return true;
  const ruleName = getFirewallRuleName(port);
  try {
    await execFileAsync(
      'netsh',
      ['advfirewall', 'firewall', 'show', 'rule', `name=${ruleName}`],
      { timeout: 4000 }
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Check whether any enabled Windows Firewall rule blocks Node.js (`*Node*` or `process.execPath`).
 */
export async function hasBlockedNodeFirewallRule() {
  if (process.platform !== 'win32') return false;
  const escapedExec = process.execPath.replace(/'/g, "''");
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$b1 = Get-NetFirewallRule -DisplayName '*Node*' -Enabled True -Action Block | Select-Object -First 1 -ExpandProperty Name",
    `$b2 = Get-NetFirewallApplicationFilter -Program '${escapedExec}' | Get-NetFirewallRule | Where-Object { $_.Enabled -eq 'True' -and $_.Action -eq 'Block' } | Select-Object -First 1 -ExpandProperty Name`,
    'if ($b1 -or $b2) { Write-Output "BLOCKED" }',
  ].join('; ');

  try {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-EncodedCommand', encoded],
      { timeout: 6000 }
    );
    return String(stdout || '').trim().includes('BLOCKED');
  } catch {
    return false;
  }
}

/**
 * Returns true if the port rule is missing OR a Node.js block rule is active.
 */
export async function needsWindowsFirewallFix(port) {
  if (process.platform !== 'win32') return false;
  const [hasPortRule, hasNodeBlock] = await Promise.all([
    hasWindowsFirewallRule(port),
    hasBlockedNodeFirewallRule(),
  ]);
  return !hasPortRule || hasNodeBlock;
}

/**
 * Run a single UAC-elevated PowerShell command that:
 * 1. Converts any Block rule for *Node* or process.execPath to Allow.
 * 2. Ensures the inbound TCP rule "Antigravity Remote (Port <port>)" exists with Profile Any & Action Allow.
 */
export async function fixWindowsFirewall(port) {
  if (process.platform !== 'win32') return true;
  const ruleName = getFirewallRuleName(port);
  const escapedExec = process.execPath.replace(/'/g, "''");
  const safePort = Number(port) || 4000;

  const elevatedScript = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "Get-NetFirewallRule -DisplayName '*Node*' | Where-Object { $_.Action -eq 'Block' } | Set-NetFirewallRule -Action Allow",
    `Get-NetFirewallApplicationFilter -Program '${escapedExec}' | Get-NetFirewallRule | Where-Object { $_.Action -eq 'Block' } | Set-NetFirewallRule -Action Allow`,
    `$ruleName = '${ruleName}'`,
    'if (Get-NetFirewallRule -DisplayName $ruleName) {',
    '  Set-NetFirewallRule -DisplayName $ruleName -Profile Any -Action Allow -Enabled True',
    '} else {',
    `  New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Protocol TCP -LocalPort ${safePort} -Profile Any -Action Allow | Out-Null`,
    '}',
  ].join('\n');

  const encodedInner = Buffer.from(elevatedScript, 'utf16le').toString('base64');
  const outerCmd = `Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile','-EncodedCommand','${encodedInner}'`;

  try {
    await execFileAsync('powershell.exe', ['-NoProfile', '-Command', outerCmd], {
      timeout: 60000,
    });
    return await hasWindowsFirewallRule(safePort);
  } catch {
    return false;
  }
}
