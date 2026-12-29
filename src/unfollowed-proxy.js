// Proxies the CLI cannot follow and otherwise does not notice: the ones a
// Linux desktop keeps in its own settings, and the one Windows finds by
// "Automatically detect settings". Only the background service's update check
// (daemon-update.js) asks, because it is a new request: where one of them is
// set, or that cannot be told, nothing is sent. Reads this machine only; the
// Windows detection is the system's own (DHCP and DNS on the local network).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chosenProxies } from './env-proxy.js';
import { systemProxySettings, windowsAutoDetectOff } from './system-proxy.js';

function gnomeProxy(run, env) {
  try {
    const mode = run('gsettings', ['get', 'org.gnome.system.proxy', 'mode'], {
      encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, LC_ALL: 'C' },
    });
    return mode.trim() !== "'none'";
  } catch (error) {
    // No gsettings, or no desktop schemas for it: a server without a desktop.
    return error.code !== 'ENOENT' && !/no such schema|no schemas installed/i.test(String(error.stderr));
  }
}

function kdeProxy(env, home) {
  let text;
  try {
    text = readFileSync(join(env.XDG_CONFIG_HOME || join(home, '.config'), 'kioslaverc'), 'utf8');
  } catch (error) {
    return error.code !== 'ENOENT';
  }
  const group = /^\[Proxy Settings\].*\n((?:(?!\[).*\n?)*)/m.exec(text.replace(/\r/g, ''))?.[1] ?? '';
  return Number(/^ProxyType(?:\[[^\]]*\])?\s*=\s*(\S+)/m.exec(group)?.[1] ?? 0) !== 0;
}

const WPAD_CSHARP = `
using System;
using System.Runtime.InteropServices;
public static class VibeUsageWpad {
  [DllImport("winhttp.dll", SetLastError = true)]
  static extern bool WinHttpDetectAutoProxyConfigUrl(uint flags, out IntPtr url);
  [DllImport("kernel32.dll")]
  static extern IntPtr GlobalFree(IntPtr memory);
  public static string Detect() {
    IntPtr url;
    if (!WinHttpDetectAutoProxyConfigUrl(3, out url)) return "ERROR " + Marshal.GetLastWin32Error();
    if (url != IntPtr.Zero) GlobalFree(url);
    return "FOUND";
  }
}
`;

const WPAD_POWERSHELL = `
$ErrorActionPreference = 'Stop'
try {
  Add-Type -TypeDefinition $env:VIBE_USAGE_WPAD_CS
  [Console]::Out.Write([VibeUsageWpad]::Detect())
  exit 0
} catch {
  exit 1
}
`;

/** `FOUND`, or `ERROR <code>`: 12180 when the network offers no proxy script. */
export function windowsAutoDetect(run = execFileSync, env = process.env) {
  return String(run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-EncodedCommand', Buffer.from(WPAD_POWERSHELL, 'utf16le').toString('base64')], {
    encoding: 'utf8', timeout: 30_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...env, VIBE_USAGE_WPAD_CS: WPAD_CSHARP },
  })).trim();
}

function windowsDetectedProxy(run, env) {
  if (windowsAutoDetectOff(run)) return false;
  try {
    return windowsAutoDetect(run, env) !== 'ERROR 12180';
  } catch {
    return true;
  }
}

/**
 * Whether such a proxy is in force, or may be. Proxy variables come first, as
 * everywhere. A proxy the Windows settings name for https is followed or refused
 * by `serverRouteBlock()`; without one https would go direct, so the detection
 * counts. Settings that cannot be read stop here: the route is worked out from
 * a second reading, which may succeed. The `VIBE_USAGE_SYSTEM_PROXY` test hook
 * answers for all of the machine's settings.
 */
export function unfollowedProxy({
  platform = process.platform, env = process.env, home = homedir(), run = execFileSync, settings = systemProxySettings,
} = {}) {
  const { https, http } = chosenProxies(env);
  if (https || http || env.VIBE_USAGE_SYSTEM_PROXY?.trim()) return false;
  if (platform === 'linux') return gnomeProxy(run, env) || kdeProxy(env, home);
  if (platform === 'win32') {
    const { kind, proxies } = settings({ platform, env, run });
    if (kind === 'unreadable') return true;
    return (kind === 'none' || (kind === 'fixed' && !proxies.https)) && windowsDetectedProxy(run, env);
  }
  return false;
}
