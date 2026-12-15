// A system proxy set to a PAC script, evaluated by the system itself (#261,
// approved by the maintainer 2026-12-16). The CLI never runs a PAC script:
// Node's `vm` is no security boundary for a script that may come from a remote
// server, its DNS functions need synchronous lookups Node does not offer, and
// the system's reading of SOCKS entries and list order is what counts.
//
// - macOS: `osascript` (JavaScript for Automation) calls the system's
//   `CFNetworkCopyProxiesForAutoConfigurationScript` with the script, which the
//   CLI reads first -- directly, never through a proxy (`curl --noproxy '*'`,
//   3 s, at most 1 MiB; http, https and file URLs), as the system itself reads
//   it. About 0.05-0.1 s for every URL of a decision at once; no prompt.
// - Windows: PowerShell compiles a small C# helper that calls WinHTTP's
//   `WinHttpGetProxyForUrlEx` + `WinHttpGetProxyResult` on the PAC address;
//   WinHTTP reads the script itself. About 0.4 s. The older
//   `WinHttpGetProxyForUrl` and .NET's `GetSystemWebProxy()` answer "direct"
//   for a SOCKS-only PAC (measured in the plan), so they are not used. Where
//   PowerShell may not compile it (an application allow-list, constrained
//   language mode), nothing is worked out.
//
// The first answer counts, as the desktop apps take it: an HTTP or HTTPS proxy
// is used as `http://host:port` (CONNECT), SOCKS as `socks5://host:port`,
// DIRECT goes direct. An empty answer, any other kind, an address that does
// not parse, a script that cannot be read, an error or a timeout: not worked
// out, and the request is not sent. The script and the answers are kept for
// one round -- one sync (`beginSystemProxyRound()` in system-route.js starts
// the next) or one command -- and shared by every decision in it, so a sync
// reads the script once and asks the system once per address.

import { execFileSync } from 'node:child_process';
import net from 'node:net';

const SCRIPT_TIMEOUT_S = 3;
const MAX_SCRIPT_BYTES = 1024 * 1024;
const EVALUATE_TIMEOUT_MS = 15_000;

const JXA = `
ObjC.import('Foundation');
ObjC.import('CoreServices');
(() => {
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const request = JSON.parse($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding).js);
  const script = $(request.script);
  return JSON.stringify(request.urls.map(url => {
    const target = $.NSURL.URLWithString(url);
    if (!target || target.isNil()) return [];
    const answer = $.CFNetworkCopyProxiesForAutoConfigurationScript(script, target, Ref());
    if (!answer) return [];
    const list = ObjC.castRefToObject(answer);
    const out = [];
    for (let i = 0; i < list.count; i += 1) {
      const entry = list.objectAtIndex(i);
      const field = key => ObjC.unwrap(entry.objectForKey($(key)));
      out.push({ type: field('kCFProxyTypeKey'), host: field('kCFProxyHostNameKey'), port: field('kCFProxyPortNumberKey') });
    }
    return out;
  }));
})();
`;

// WINHTTP_AUTOPROXY_CONFIG_URL; an async session (WinHttpGetProxyForUrlEx
// requires one) that reads the script directly (WINHTTP_ACCESS_TYPE_NO_PROXY).
// Every string handed to WinHTTP lives in unmanaged memory until the answer is
// in. Written for the C# 5 compiler PowerShell 5.1 ships with.
const CSHARP = `
using System;
using System.Runtime.InteropServices;
using System.Threading;
public static class VibeUsagePac {
  [StructLayout(LayoutKind.Sequential)]
  struct AutoProxyOptions { public uint Flags; public uint AutoDetectFlags; public IntPtr AutoConfigUrl; public IntPtr Reserved; public uint Reserved2; public int AutoLogon; }
  [StructLayout(LayoutKind.Sequential)]
  struct ProxyResult { public uint Count; public IntPtr Entries; }
  [StructLayout(LayoutKind.Sequential)]
  struct ProxyResultEntry { public int IsProxy; public int IsBypass; public int Scheme; public IntPtr Proxy; public ushort Port; }
  delegate void StatusCallback(IntPtr handle, IntPtr context, uint status, IntPtr info, uint length);
  [DllImport("winhttp.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr WinHttpOpen(string agent, uint accessType, string proxy, string bypass, uint flags);
  [DllImport("winhttp.dll")]
  static extern uint WinHttpCreateProxyResolver(IntPtr session, out IntPtr resolver);
  [DllImport("winhttp.dll")]
  static extern IntPtr WinHttpSetStatusCallback(IntPtr handle, StatusCallback callback, uint flags, IntPtr reserved);
  [DllImport("winhttp.dll")]
  static extern uint WinHttpGetProxyForUrlEx(IntPtr resolver, IntPtr url, IntPtr options, IntPtr context);
  [DllImport("winhttp.dll")]
  static extern uint WinHttpGetProxyResult(IntPtr resolver, ref ProxyResult result);
  [DllImport("winhttp.dll")]
  static extern void WinHttpFreeProxyResult(ref ProxyResult result);
  [DllImport("winhttp.dll")]
  static extern bool WinHttpCloseHandle(IntPtr handle);
  static StatusCallback callback = OnStatus;
  static ManualResetEvent done = new ManualResetEvent(false);
  static uint failure;
  static void OnStatus(IntPtr handle, IntPtr context, uint status, IntPtr info, uint length) {
    if (status == 0x00200000) failure = (uint)Marshal.ReadInt32(info, IntPtr.Size);
    else if (status == 0x01000000) failure = 0;
    else return;
    done.Set();
  }
  public static string[] Resolve(string pac, string[] urls) {
    string[] lines = new string[urls.Length];
    IntPtr session = WinHttpOpen("vibe-usage", 1, null, null, 0x10000000);
    for (int i = 0; i < urls.Length; i++) lines[i] = session == IntPtr.Zero ? "ERROR open" : One(session, pac, urls[i]);
    if (session != IntPtr.Zero) WinHttpCloseHandle(session);
    return lines;
  }
  static string One(IntPtr session, string pac, string url) {
    IntPtr resolver;
    uint code = WinHttpCreateProxyResolver(session, out resolver);
    if (code != 0) return "ERROR " + code;
    IntPtr pacText = Marshal.StringToHGlobalUni(pac);
    IntPtr urlText = Marshal.StringToHGlobalUni(url);
    IntPtr options = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(AutoProxyOptions)));
    try {
      AutoProxyOptions value = new AutoProxyOptions();
      value.Flags = 2;
      value.AutoConfigUrl = pacText;
      Marshal.StructureToPtr(value, options, false);
      done.Reset();
      failure = 0;
      if (WinHttpSetStatusCallback(resolver, callback, 0x01200000, IntPtr.Zero) == new IntPtr(-1)) return "ERROR callback";
      code = WinHttpGetProxyForUrlEx(resolver, urlText, options, IntPtr.Zero);
      if (code != 997) return "ERROR " + code;
      if (!done.WaitOne(10000)) return "ERROR timeout";
      if (failure != 0) return "ERROR " + failure;
      ProxyResult result = new ProxyResult();
      code = WinHttpGetProxyResult(resolver, ref result);
      if (code != 0) return "ERROR " + code;
      try {
        if (result.Count == 0) return "ERROR empty";
        ProxyResultEntry entry = (ProxyResultEntry)Marshal.PtrToStructure(result.Entries, typeof(ProxyResultEntry));
        if (entry.IsProxy == 0) return "DIRECT";
        string kind = entry.Scheme == 4 ? "SOCKS" : entry.Scheme == 1 || entry.Scheme == 2 ? "PROXY" : "OTHER";
        return kind + " " + Marshal.PtrToStringUni(entry.Proxy) + " " + entry.Port;
      } finally {
        WinHttpFreeProxyResult(ref result);
      }
    } finally {
      WinHttpCloseHandle(resolver);
      Marshal.FreeHGlobal(options);
      Marshal.FreeHGlobal(urlText);
      Marshal.FreeHGlobal(pacText);
    }
  }
}
`;

const POWERSHELL = `
$ErrorActionPreference = 'Stop'
try {
  Add-Type -TypeDefinition @'
${CSHARP}
'@
  $request = ConvertFrom-Json $env:VIBE_USAGE_PAC_REQUEST
  $lines = [VibeUsagePac]::Resolve([string]$request.pac, [string[]]@($request.urls))
  [Console]::Out.Write(($lines -join "\`n"))
  exit 0
} catch {
  exit 1
}
`;

/** `host:port` as the tunnel reads it, or null. */
function address(host, port) {
  const name = String(host ?? '').trim().replace(/^\[|\]$/g, '');
  const number = Number(port);
  if (!name || /[\s/@[\]]/.test(name) || !Number.isInteger(number) || number < 1 || number > 65535) return null;
  const literal = net.isIPv6(name) ? `[${name}]` : name;
  try {
    if (!new URL(`http://${literal}:${number}`).hostname) return null;
  } catch {
    return null;
  }
  return `${literal}:${number}`;
}

const STOP = Object.freeze({ route: 'stop', reason: 'pac' });

/** The route of the first answer: `{ kind: 'direct' | 'http' | 'socks' | 'other', host, port }`. */
function firstRoute(entries) {
  const first = Array.isArray(entries) ? entries[0] : null;
  if (!first) return STOP;
  if (first.kind === 'direct') return { route: 'direct' };
  const server = address(first.host, first.port);
  if (!server) return STOP;
  if (first.kind === 'http') return { route: 'proxy', proxy: `http://${server}` };
  if (first.kind === 'socks') return { route: 'proxy', proxy: `socks5://${server}` };
  return STOP;
}

const MAC_KINDS = { kCFProxyTypeNone: 'direct', kCFProxyTypeHTTP: 'http', kCFProxyTypeHTTPS: 'http', kCFProxyTypeSOCKS: 'socks' };

/** The script behind a PAC address, read directly (no proxy), or null. */
function readScript(url, run) {
  try {
    const text = run('/usr/bin/curl', ['-q', '--noproxy', '*', '-fsSL', '--max-time', String(SCRIPT_TIMEOUT_S),
      '--max-filesize', String(MAX_SCRIPT_BYTES), '--proto', '=http,https,file', '--proto-redir', '=http,https', '--', url], {
      encoding: 'utf8', timeout: (SCRIPT_TIMEOUT_S + 2) * 1000, maxBuffer: MAX_SCRIPT_BYTES + 1, stdio: ['ignore', 'pipe', 'ignore'],
    });
    return text.trim() ? text : null;
  } catch {
    return null;
  }
}

function evaluateMac(config, urls, run, scripts) {
  if (!scripts.has(config.url)) scripts.set(config.url, readScript(config.url, run));
  const script = scripts.get(config.url);
  if (!script) return urls.map(() => null);
  const out = run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', JXA], {
    input: JSON.stringify({ script, urls }), encoding: 'utf8', timeout: EVALUATE_TIMEOUT_MS,
    maxBuffer: 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const answers = JSON.parse(out);
  return urls.map((_, i) => (Array.isArray(answers?.[i]) ? answers[i].map(entry => ({
    kind: MAC_KINDS[entry?.type] ?? 'other', host: entry?.host, port: entry?.port,
  })) : null));
}

function evaluateWindows(config, urls, run, env) {
  const out = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-EncodedCommand', Buffer.from(POWERSHELL, 'utf16le').toString('base64')], {
    encoding: 'utf8', timeout: EVALUATE_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'], env: { ...env, VIBE_USAGE_PAC_REQUEST: JSON.stringify({ pac: config.url, urls }) },
  });
  const lines = String(out).split(/\r?\n/);
  return urls.map((_, i) => {
    const [word, host, port] = (lines[i] ?? '').trim().split(/\s+/);
    if (word === 'DIRECT') return [{ kind: 'direct' }];
    if (word === 'PROXY') return [{ kind: 'http', host, port: Number(port) }];
    if (word === 'SOCKS') return [{ kind: 'socks', host, port: Number(port) }];
    return null;
  });
}

// This round's scripts (by address) and answers (by script address and URL).
let shared = { scripts: new Map(), answers: new Map() };

/** Forget this round's scripts and answers. */
export function resetPacRound() {
  shared = { scripts: new Map(), answers: new Map() };
}

/**
 * An evaluator for one set of system settings, sharing this round's scripts
 * and answers:
 *   `prepare(config, urls)` -- evaluates every URL not answered yet in one call;
 *   `route(config, url)` -- `{ route: 'proxy', proxy } | { route: 'direct' } |
 *     { route: 'stop', reason: 'pac' }` for a request to `url`.
 * `config` is a PAC setting with its address (`{ kind: 'pac', url }`); one
 * without an address, or a platform without a system evaluator, stops.
 * `evaluate(config, urls)` replaces the system call in tests: per URL, the
 * answer list (`{ kind, host, port }`) or null; such an evaluator keeps its
 * answers to itself.
 */
export function pacEvaluator({ platform = process.platform, run = execFileSync, env = process.env, evaluate } = {}) {
  const own = evaluate ? { scripts: new Map(), answers: new Map() } : null;
  // Read when used: a new round replaces the shared store.
  const store = () => own ?? shared;
  const system = evaluate
    ?? (platform === 'darwin' ? (config, urls) => evaluateMac(config, urls, run, store().scripts)
      : platform === 'win32' ? (config, urls) => evaluateWindows(config, urls, run, env)
        : null);
  const key = (config, url) => `${config.url}\n${url}`;
  const prepare = (config, urls) => {
    const { answers } = store();
    const missing = [...new Set(urls)].filter(url => !answers.has(key(config, url)));
    if (!missing.length) return;
    let results = missing.map(() => null);
    if (system && config.url) {
      try {
        results = system(config, missing);
      } catch {
        // Not worked out: every URL of this call stops.
      }
    }
    missing.forEach((url, i) => answers.set(key(config, url), firstRoute(results?.[i])));
  };
  return {
    prepare,
    route(config, url) {
      prepare(config, [url]);
      return store().answers.get(key(config, url));
    },
  };
}
