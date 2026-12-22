import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, statSync, symlinkSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { setVariable, withProcess } from './child-process.js';

export { cleanupAllowanceMs, Interrupted, TimedOut } from './child-process.js';

const OUTPUT_LIMIT = 1024 * 1024;
// The character after the protocol tells a complete "HTTP" from an "HTTPS" still arriving.
const PORT = /listening on \w+ port at (\d+) for (HTTPS?)\W/gi;
const LOGIN_URL = /ANTIGRAVITY_OPEN_URL:|https:\/\/accounts\.google\.com\/o\/oauth2\b/i;
// agy also logs "not authenticated, trying silent auth" before a successful login.
export const agyRequiresLogin = text => LOGIN_URL.test(text)
  || /Print mode: not logged in\b|cannot complete interactive login/i.test(text);
const unavailable = () => new Error('Antigravity quota service unavailable');
// Our own desktop engines carry this in their --gemini_dir; never treat one as the user's desktop.
const OWN_DIRECTORY = 'vibe-usage-agy-quota-';
export class LoginRequired extends Error {}

/**
 * When silent sign-in fails (usually a network or keychain timeout while the
 * login is still valid), `agy -p` falls back to interactive OAuth and runs the
 * browser launcher it finds on PATH (CodexBar #4441, verified with agy 1.3.3).
 * Stubs that only leave a mark go first on PATH for our child, and BROWSER
 * points at one; the caller stops agy as soon as the mark appears. A launcher
 * agy reaches without PATH is not covered; the provider's persisted block
 * keeps that to at most one browser tab when agy says it needs sign-in, and to
 * `MAX_AGY_HANGS` when it only runs out of time.
 */
function installBrowserStubs(directory, env, platform) {
  const bin = join(directory, 'browser-stubs');
  const mark = join(directory, 'browser-blocked');
  mkdirSync(bin, { mode: 0o700 });
  if (platform === 'win32') {
    // Inside double quotes cmd keeps & | < > ^ literal; only % and " would change the command.
    if (/["%\r\n]/.test(mark)) throw unavailable();
    const stub = `@echo off\r\ntype nul > "${mark}"\r\nexit /b 1\r\n`;
    writeFileSync(join(bin, 'rundll32.bat'), stub);
    writeFileSync(join(bin, 'browser.bat'), stub);
    setVariable(env, 'BROWSER', join(bin, 'browser.bat'));
  } else {
    if (/['\n]/.test(mark)) throw unavailable();
    for (const name of ['open', 'xdg-open', 'browser']) {
      const path = join(bin, name);
      writeFileSync(path, `#!/bin/sh\n: > '${mark}'\nexit 1\n`, { mode: 0o700 });
      chmodSync(path, 0o700);
    }
    setVariable(env, 'BROWSER', join(bin, 'browser'));
  }
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
  const rest = env[pathKey];
  setVariable(env, pathKey, rest ? `${bin}${platform === 'win32' ? ';' : delimiter}${rest}` : bin);
  return mark;
}

// The user's own customizations in agy's data directory, which agy discovers
// at startup even for `-p /usage`. Matched case-insensitively (Mac volumes are).
const HIDDEN_DATA_ENTRIES = new Set(['agents.md', 'commands', 'extensions', 'gemini.md', 'skills']);
const HIDDEN_CONFIG_ENTRIES = new Set([
  'agents', 'agents.json', 'agents.md', 'gemini.md', 'global_workflows', 'hooks.json', 'mcp_config.json',
  'rules', 'rules.json', 'sidecars', 'skills', 'skills.json', 'workflows', 'workflows.json',
]);
// agy moves customizations from its app data folder into `config/` until this marker exists.
const MIGRATED = '.migrated';

/**
 * macOS only (#229). agy scans its global skills at startup, and macOS
 * charges every file our child touches to the app that started us: one user's
 * ~70 skill links into iCloud Drive, which Vibe Usage may not open, became
 * dozens of privacy denials per read and hung sandboxd for 14 hours. `/usage`
 * gets `--gemini_dir <mirror>` (plain `agy -p` reads only that flag, default
 * `~/.gemini`, not `ANTIGRAVITY_GEMINI_DIR`): one link per entry of
 * `~/.gemini`, so the sign-in files, settings, plugins and `config/config.json`
 * agy reads are the same files, minus the customizations above.
 *
 * Only `~/.gemini` and its `config` are listed; nothing behind a link is
 * opened. The two folders we create are made read-only before agy starts, so
 * nothing of the user's can be moved into them (and then removed with them),
 * and an atomic replace fails instead of leaving the original behind; writes
 * into an existing file still reach it. Returns null, and agy runs on
 * `~/.gemini` as before, when: not macOS; the user set
 * `ANTIGRAVITY_GEMINI_DIR` (which directory agy then uses is not ours to
 * guess); `~/.gemini` or its `config` cannot be listed; or `config` has no
 * migration marker, since agy would then move the user's originals from
 * `antigravity-cli/` into our `config` (agy's own run on `~/.gemini` migrates
 * them in place, and the next read can use a mirror). The keychain sign-in is
 * looked up under fixed names, not this path. Proxy variables are untouched.
 */
export function mirrorAgyDataDir(env, platform) {
  if (platform !== 'darwin' || env.ANTIGRAVITY_GEMINI_DIR?.trim()) return null;
  const home = env.HOME?.trim();
  if (!home || !isAbsolute(home)) return null;
  const source = join(home, '.gemini');
  let names, entries;
  try {
    names = readdirSync(source);
    // As agy checks it: a stat of this exact path, following links (a dangling one is no marker).
    statSync(join(source, 'config', MIGRATED));
    entries = readdirSync(join(source, 'config'));
  } catch { return null; }
  let mirror;
  try {
    // Outside the child's cwd, which agy may treat as its workspace.
    mirror = mkdtempSync(join(tmpdir(), `${OWN_DIRECTORY}data-`));
    for (const name of names) {
      const lower = name.toLowerCase();
      if (HIDDEN_DATA_ENTRIES.has(lower)) continue;
      if (lower !== 'config') {
        symlinkSync(join(source, name), join(mirror, name));
        continue;
      }
      mkdirSync(join(mirror, name), { mode: 0o700 });
      for (const entry of entries) {
        if (!HIDDEN_CONFIG_ENTRIES.has(entry.toLowerCase())) {
          symlinkSync(join(source, name, entry), join(mirror, name, entry));
        }
      }
      chmodSync(join(mirror, name), 0o500);
    }
    chmodSync(mirror, 0o500);
  } catch {
    if (mirror) removeMirror(mirror);
    return null;
  }
  return mirror;
}

/**
 * Removes only what we made: the links (never followed) and the two folders.
 * Every link in those two folders is unlinked; while agy ran they were
 * read-only (0500), so the links in them are ours. Anything else found inside
 * is not ours and is left where it is.
 */
export function removeMirror(mirror) {
  const folders = [mirror];
  try {
    for (const name of readdirSync(mirror)) {
      if (name.toLowerCase() === 'config' && !lstatSync(join(mirror, name)).isSymbolicLink()) {
        folders.unshift(join(mirror, name));
      }
    }
  } catch { /* Listed again below. */ }
  // Writable again first: removing config needs its parent writable too.
  for (const folder of folders) try { chmodSync(folder, 0o700); } catch {}
  for (const folder of folders) {
    let names = [];
    try { names = readdirSync(folder); } catch {}
    for (const name of names) {
      const path = join(folder, name);
      try { if (lstatSync(path).isSymbolicLink()) unlinkSync(path); } catch {}
    }
    try { rmdirSync(folder); } catch {}
  }
}

/**
 * An agy without --gemini_dir stops at its flag check, before it does anything
 * else. Go's flag package says `flag provided but not defined: -gemini_dir`;
 * the parser agy's CLI uses lists every unknown flag, `flags provided but not
 * defined: -a -gemini_dir`. Only the exact name counts.
 */
export function rejectsDataDirFlag({ code, stdout = '', stderr = '' }) {
  if (code === 0) return false;
  for (const [, listed] of `${stderr}\n${stdout}`.matchAll(/flags? provided but not defined:([^\n]*)/g)) {
    if (listed.split(/[\s,]+/).some(token => token.replace(/^-+/, '').split('=')[0] === 'gemini_dir')) return true;
  }
  return false;
}

function withAntigravityProcess(binary, argsFor, {
  environment, timeoutMs, spawnImpl, desktopVersion, agy = false, isolate = false, platform = process.platform,
}, read) {
  let browserMark, mirror;
  function configureEnv(env, directory) {
    if (agy) {
      // Only in this child: the user's own agy keeps updating itself as configured.
      // The literal lowercase "true" is what agy honors (CodexBar #4739).
      setVariable(env, 'AGY_CLI_DISABLE_AUTO_UPDATE', 'true');
      browserMark = installBrowserStubs(directory, env, platform);
      if (isolate) mirror = mirrorAgyDataDir(env, platform);
    }
    if (desktopVersion) {
      // Match --gemini_dir even when the caller set a login directory, so desktop migrations stay in our cwd.
      env.ANTIGRAVITY_GEMINI_DIR = directory;
      env.ANTIGRAVITY_VSCODE_HOST = '1';
    }
  }
  // configureEnv runs first, so the mirror is known when the arguments are built.
  const args = directory => (mirror ? ['--gemini_dir', mirror, ...argsFor(directory)] : argsFor(directory));
  return withProcess(binary, args, {
    prefix: OWN_DIRECTORY, configureEnv, environment, timeoutMs, spawnImpl,
    failureMessage: 'Antigravity quota service unavailable',
  }, context => {
    if (browserMark) {
      const { abort, signal } = context;
      void (async () => {
        while (!signal.aborted) {
          if (existsSync(browserMark)) return abort(new LoginRequired());
          await delay(100, undefined, { signal, ref: false }).catch(() => {});
        }
      })();
    }
    return read({ ...context, browserMark, isolated: Boolean(mirror) });
  }).finally(() => {
    // The process tree is already stopped.
    if (mirror) removeMirror(mirror);
  });
}

/**
 * Runs one official `agy` command (`--version`, `-p /usage`) to completion.
 * `isolate` runs it on a mirror of its data directory when one can be made
 * (`mirrorAgyDataDir`); the answer then says `isolated: true`.
 */
export function runAntigravityCommand(binary, args, options) {
  return withAntigravityProcess(binary, () => args, { ...options, agy: true }, async ({ child, closed, abort, browserMark, isolated }) => {
    child.stdin.end();
    let bytes = 0;
    function capture(stream) {
      const chunks = [];
      let tail = '';
      stream.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > OUTPUT_LIMIT) return abort(unavailable());
        chunks.push(chunk);
        // An unauthenticated CLI can wait for interactive input after its diagnostic.
        if (args.includes('/usage')) {
          const text = tail + chunk.toString();
          if (agyRequiresLogin(text)) abort(new LoginRequired());
          tail = text.slice(-128);
        }
      });
      return chunks;
    }
    const stdout = capture(child.stdout);
    const stderr = capture(child.stderr);
    const code = await closed;
    // agy can reach its launcher and exit before the next poll.
    if (existsSync(browserMark)) throw new LoginRequired();
    return { code, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString(),
      ...(isolated ? { isolated } : {}) };
  });
}

/**
 * Starts the installed desktop `language_server` as our own short-lived engine,
 * reporting the desktop's real version, and reads its quota summary. Given the
 * same arguments, 2.42.0 opens only an HTTP port where earlier versions open
 * HTTPS (#296); an engine that reports both is asked over HTTPS.
 */
export function withAntigravitySession(binary, callback, {
  environment = process.env, timeoutMs = 20000, spawnImpl, desktopVersion,
} = {}) {
  if (!desktopVersion) return Promise.reject(unavailable());
  const token = randomBytes(32).toString('hex');
  const argsFor = directory => [
    '--standalone', '--override_ide_name', 'antigravity', '--subclient_type', 'hub',
    '--override_ide_version', desktopVersion, '--override_user_agent_name', 'antigravity',
    '--https_server_port', '0', '--csrf_token', token, '--app_data_dir', 'antigravity',
    '--api_server_url', 'https://generativelanguage.googleapis.com',
    '--cloud_code_endpoint', 'https://daily-cloudcode-pa.googleapis.com', '--gemini_dir', directory,
  ];
  return withAntigravityProcess(binary, argsFor, { environment, timeoutMs, spawnImpl, desktopVersion },
    async ({ child, closed, abort, signal }) => {
      let port, scheme;
      for (const stream of [child.stdout, child.stderr]) {
        // Only the Google OAuth URL or the desktop's open-URL marker is a login signal.
        let tail = '';
        stream.on('data', chunk => {
          const text = tail + chunk.toString();
          if (LOGIN_URL.test(text)) abort(new LoginRequired());
          for (const [, number, protocol] of text.matchAll(PORT)) {
            if (scheme !== 'https') [port, scheme] = [Number(number), protocol.toLowerCase()];
          }
          tail = text.slice(-128);
        });
      }
      child.stdin.end();
      closed.then(() => abort(unavailable()));
      const deadline = Date.now() + timeoutMs;
      let pause = 150;
      while (!signal.aborted) {
        if (port && !signal.aborted) {
          const value = await callback({ port, scheme, token, timeoutMs: Math.min(2000, Math.max(1, deadline - Date.now())) });
          if (value !== undefined) return value;
          // Every question makes the engine send Google a request of its own.
          pause = Math.min(2000, pause * 2);
        }
        await delay(pause, undefined, { signal });
      }
      throw signal.reason;
    });
}

function execFileText(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024, ...options },
      (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

const CSRF = /--csrf_token[= ]+([0-9a-f-]{8,128})(?=\s|$)/i;

function serverFrom(pid, command) {
  if (!/antigravity/i.test(command) || !/language_server/i.test(command) || command.includes(OWN_DIRECTORY)) return null;
  const token = CSRF.exec(command)?.[1];
  return token && /^\d+$/.test(pid) ? { pid, token } : null;
}

/** `ps -axww -o pid=,uid=,command=` lines → the current user's desktop language servers. */
export function parseUnixProcessList(output, uid) {
  const servers = [];
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match || (uid !== undefined && Number(match[2]) !== uid)) continue;
    const server = serverFrom(match[1], match[3]);
    if (server) servers.push(server);
  }
  return servers;
}

/** `lsof -Fn` output → listening TCP ports. */
export function parseLsofPorts(output) {
  const ports = new Set();
  for (const line of output.split('\n')) {
    const port = Number(/^n.*:(\d+)$/.exec(line.trim())?.[1]);
    if (Number.isInteger(port) && port > 0 && port < 65536) ports.add(port);
  }
  return [...ports];
}

const WINDOWS_SCRIPT = [
  '$s = (Get-Process -Id $PID).SessionId',
  'Get-CimInstance Win32_Process -Filter "Name LIKE \'language_server%\'" | Where-Object { $_.SessionId -eq $s } | ForEach-Object {',
  '  $ports = @(Get-NetTCPConnection -State Listen -OwningProcess $_.ProcessId -ErrorAction SilentlyContinue | ForEach-Object { $_.LocalPort }) -join ","',
  '  "---"; "ProcessId=" + $_.ProcessId; "Ports=" + $ports; "CommandLine=" + $_.CommandLine',
  '}',
].join('\n');

/** The PowerShell records above → this session's desktop language servers with their listening ports. */
export function parseWindowsServers(output) {
  const servers = [];
  for (const record of output.split(/^---\s*$/m)) {
    const field = name => new RegExp(`^${name}=(.*)$`, 'm').exec(record)?.[1]?.trim() ?? '';
    const server = serverFrom(field('ProcessId'), field('CommandLine'));
    if (!server) continue;
    server.ports = [...new Set(field('Ports').split(',').map(Number)
      .filter(port => Number.isInteger(port) && port > 0 && port < 65536))];
    if (server.ports.length) servers.push(server);
  }
  return servers;
}

/**
 * Finds a running Antigravity desktop's own language servers: only local
 * process and socket tables, never the network. Each result is the process's
 * own loopback CSRF token (not an OAuth credential) and the ports that same
 * process listens on; the token is sent nowhere else.
 */
export async function findRunningAntigravityServers({
  platform = process.platform, execImpl = execFileText, uid = process.getuid?.(), timeoutMs = 5000,
} = {}) {
  try {
    if (platform === 'win32') {
      for (const shell of ['powershell.exe', 'pwsh.exe']) {
        try {
          return parseWindowsServers(await execImpl(shell, ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCRIPT],
            { timeout: timeoutMs }));
        } catch { /* Try the next shell. */ }
      }
      return [];
    }
    if (platform !== 'darwin') return [];
    const servers = parseUnixProcessList(await execImpl('/bin/ps', ['-axww', '-o', 'pid=,uid=,command='],
      { timeout: 2000 }), uid);
    const lsof = existsSync('/usr/sbin/lsof') ? '/usr/sbin/lsof' : 'lsof';
    for (const server of servers) {
      try {
        server.ports = parseLsofPorts(await execImpl(lsof,
          ['-nP', '-a', '-p', server.pid, '-iTCP', '-sTCP:LISTEN', '-Fn'], { timeout: 2000 }));
      } catch { server.ports = []; }
    }
    return servers.filter(server => server.ports.length);
  } catch {
    return [];
  }
}
