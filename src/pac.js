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
// - Windows: PowerShell compiles a small C# helper that reads the script the
//   same way (no proxy, 3 s, 1 MiB) and calls WinHTTP's
//   `WinHttpGetProxyForUrlEx` + `WinHttpGetProxyResult`. About 0.4 s. The older
//   `WinHttpGetProxyForUrl` and .NET's `GetSystemWebProxy()` answer "direct"
//   for a SOCKS-only PAC (measured in the plan), so they are not used. Where
//   PowerShell may not compile it (an application allow-list, constrained
//   language mode), nothing is worked out.
//
// Both system evaluators skip two keywords browsers know, `SOCKS5` and
// `HTTPS` (a proxy spoken to over TLS): `SOCKS5 a; DIRECT` answers DIRECT
// (found in cross-review; genpac's template). So the CLI reads the script
// itself on both systems and hands the system a copy with those two rewritten
// (`rewritePacScript()`): `SOCKS5 ` -> `SOCKS `, `HTTPS a` -> `PROXY a` with
// `a` remembered as a TLS proxy. On Windows that copy is served from a
// loopback listener inside the same PowerShell call, at a random port and
// name, for WinHTTP to read, and closed when the call ends.
//
// The first answer counts, as the desktop apps take it: an HTTP proxy is used
// as `http://host:port` (CONNECT), one the script named with `HTTPS` as
// `https://host:port` (an address it names both ways cannot be told apart),
// SOCKS as `socks5://host:port`, DIRECT goes direct. An empty answer, any other kind, an address that does
// not parse, a script that cannot be read, an error or a timeout: not worked
// out, and the request is not sent. The answers are kept for one round -- one
// sync (`beginSystemProxyRound()` in system-route.js starts the next) or one
// command -- and shared by every decision in it, so the system is asked once
// per address. On macOS the script, too, is read once per round; on Windows
// each call reads it again (it runs inside the PowerShell call).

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

// The two keywords the system evaluators skip, and the PROXY entries an
// address may also appear in, as they are matched inside one string literal
// of the script (`rewritePacScript()`); the Windows helper runs the same
// patterns. An entry's address: anything up to a space or `;`. `HTTPS` only
// before whitespace, so `https:` in a URL is left alone; `HTTPS ` at the end
// of a literal (`"HTTPS " + address`) names an address the CLI cannot see.
const PAC_PATTERNS = Object.freeze({
  socks5: String.raw`\bSOCKS5(?=\s)`,
  https: String.raw`\bHTTPS(\s+)([^\s;]+)`,
  httpsOpen: String.raw`\bHTTPS(\s+)$`,
  proxy: String.raw`\bPROXY\s+([^\s;]+)`,
});

// Words after which a `/` starts a regular expression, not a division.
const REGEX_AFTER_WORDS = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'instanceof']);

/**
 * The string literals of a JavaScript source: `[start, end, continued]` of
 * each one's contents ('…', "…", and the text parts of `…` around `${…}`);
 * `continued` when the script adds something right after it (a `${…}` in a
 * template, or a `+` after the literal). Comments, regular-expression
 * literals, identifiers, property names and expressions are skipped. The
 * Windows helper's `Literals()` is the same scanner.
 */
export function pacStringLiterals(source) {
  const text = String(source);
  const n = text.length;
  const literals = [];
  const templates = []; // brace depth inside each open `${`
  let inTemplate = false;
  let start = 0;
  let last = ''; // the last token of code: a punctuation character or a word
  let i = 0;
  // Whether the next character that is not a space, after `from`, is a `+`.
  const plusAfter = from => {
    let k = from;
    while (k < n && /\s/.test(text[k])) k += 1;
    return text[k] === '+';
  };
  while (i < n) {
    const c = text[i];
    if (inTemplate) {
      if (c === '\\') { i += 2; continue; }
      if (c === '`') { literals.push([start, i, plusAfter(i + 1)]); inTemplate = false; last = '`'; i += 1; continue; }
      if (c === '$' && text[i + 1] === '{') { literals.push([start, i, true]); templates.push(0); inTemplate = false; last = '{'; i += 2; continue; }
      i += 1;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') { while (i < n && text[i] !== '\n') i += 1; continue; }
    if (c === '/' && text[i + 1] === '*') { const end = text.indexOf('*/', i + 2); i = end < 0 ? n : end + 2; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && text[j] !== c && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
      literals.push([i + 1, Math.min(j, n), plusAfter(j + 1)]);
      last = c;
      i = j + 1;
      continue;
    }
    if (c === '`') { inTemplate = true; start = i + 1; i += 1; continue; }
    if (c === '/' && (last === '' || '(,=:[!&|?{};+-*%<>~^'.includes(last) || REGEX_AFTER_WORDS.has(last))) {
      let j = i + 1;
      let inClass = false;
      while (j < n && text[j] !== '\n') {
        if (text[j] === '\\') { j += 2; continue; }
        if (text[j] === '[') inClass = true;
        else if (text[j] === ']') inClass = false;
        else if (text[j] === '/' && !inClass) break;
        j += 1;
      }
      last = '/';
      i = j + 1;
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(text[j])) j += 1;
      last = text.slice(i, j);
      i = j;
      continue;
    }
    if (templates.length && c === '{') templates[templates.length - 1] += 1;
    if (templates.length && c === '}') {
      if (templates[templates.length - 1] === 0) {
        templates.pop();
        inTemplate = true;
        start = i + 1;
        i += 1;
        continue;
      }
      templates[templates.length - 1] -= 1;
    }
    if (!/\s/.test(c)) last = c;
    i += 1;
  }
  if (inTemplate) literals.push([start, n, false]);
  return literals;
}

/**
 * The script with `SOCKS5` and `HTTPS` entries rewritten for the system
 * evaluators -- only inside string literals, where a PAC script writes its
 * answers; an identifier such as `proxies.https` is never touched -- and what
 * the original said: the addresses named after `HTTPS` (`tls`) and `PROXY`
 * (`plain`), and whether an `HTTPS` address is built at run time
 * (`tlsUnknown`: every HTTP proxy the system answers then stops) -- an
 * `HTTPS` with nothing after it in the literal, an address ending in `:`
 * (`"HTTPS 127.0.0.1:" + port`), or one that ends the literal while the script
 * adds to it.
 */
export function rewritePacScript(text) {
  const source = String(text);
  const marks = { tls: [], plain: [], tlsUnknown: false };
  let script = '';
  let at = 0;
  for (const [start, end, continued] of pacStringLiterals(source)) {
    const literal = source.slice(start, end);
    for (const match of literal.matchAll(new RegExp(PAC_PATTERNS.proxy, 'gi'))) marks.plain.push(match[1]);
    const withSocks = literal.replace(new RegExp(PAC_PATTERNS.socks5, 'gi'), 'SOCKS');
    const rewritten = withSocks
      .replace(new RegExp(PAC_PATTERNS.https, 'gi'), (whole, space, address, offset) => {
        if (address.endsWith(':') || (continued && offset + whole.length === withSocks.length)) marks.tlsUnknown = true;
        else marks.tls.push(address);
        return `PROXY${space}${address}`;
      })
      .replace(new RegExp(PAC_PATTERNS.httpsOpen, 'i'), (_, space) => {
        marks.tlsUnknown = true;
        return `PROXY${space}`;
      });
    script += source.slice(at, start) + rewritten;
    at = end;
  }
  return { script: script + source.slice(at), marks };
}

// Windows: read the script (no proxy, 3 s, 1 MiB), rewrite it with the same
// patterns, serve the copy on 127.0.0.1 at a random port and name (a raw
// TcpListener: no URL reservation needed), and ask WinHTTP about it with an
// async session (WinHttpGetProxyForUrlEx requires one) that reads it directly
// (WINHTTP_ACCESS_TYPE_NO_PROXY; WINHTTP_AUTOPROXY_CONFIG_URL). The listener
// is stopped when the call ends, whatever happened. Every string handed to
// WinHTTP lives in unmanaged memory until the answer is in. Output, one line
// each: `SERVED <port>`, `MARK TLS|PLAIN <address>`, `ANSWER <index> <answer>`.
// Written for the C# 5 compiler PowerShell 5.1 ships with.
const CSHARP = `
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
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
  static string ReadScript(string url) {
    try {
      ServicePointManager.SecurityProtocol |= (SecurityProtocolType)3072;
      WebRequest request = WebRequest.Create(url);
      HttpWebRequest web = request as HttpWebRequest;
      if (web != null) { web.Proxy = null; web.Timeout = 3000; web.ReadWriteTimeout = 3000; }
      else if (!(request is FileWebRequest)) return null;
      Stopwatch clock = Stopwatch.StartNew();
      using (WebResponse response = request.GetResponse())
      using (Stream stream = response.GetResponseStream()) {
        MemoryStream copy = new MemoryStream();
        byte[] buffer = new byte[16384];
        int read;
        while ((read = stream.Read(buffer, 0, buffer.Length)) > 0) {
          copy.Write(buffer, 0, read);
          if (copy.Length > 1048576 || clock.ElapsedMilliseconds > 3000) return null;
        }
        string text = new UTF8Encoding(false).GetString(copy.ToArray());
        return text.Trim().Length == 0 ? null : text;
      }
    } catch {
      return null;
    }
  }
  static void Serve(TcpListener listener, string path, byte[] body) {
    while (true) {
      TcpClient client;
      try { client = listener.AcceptTcpClient(); } catch { return; }
      try {
        client.ReceiveTimeout = 2000;
        client.SendTimeout = 2000;
        NetworkStream stream = client.GetStream();
        byte[] head = new byte[8192];
        int total = 0;
        while (total < head.Length) {
          int read = stream.Read(head, total, head.Length - total);
          if (read <= 0) break;
          total += read;
          if (Encoding.ASCII.GetString(head, 0, total).Contains("\\r\\n\\r\\n")) break;
        }
        string first = Encoding.ASCII.GetString(head, 0, total).Split('\\n')[0];
        bool found = first.StartsWith("GET " + path + " ");
        byte[] payload = found ? body : new byte[0];
        byte[] reply = Encoding.ASCII.GetBytes("HTTP/1.1 " + (found ? "200 OK" : "404 Not Found")
          + "\\r\\nContent-Type: application/x-ns-proxy-autoconfig\\r\\nContent-Length: " + payload.Length + "\\r\\nConnection: close\\r\\n\\r\\n");
        stream.Write(reply, 0, reply.Length);
        stream.Write(payload, 0, payload.Length);
      } catch {
      } finally {
        client.Close();
      }
    }
  }
  static bool IsWordChar(char c) {
    return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '$';
  }
  static readonly string[] RegexAfterWords = { "return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw", "instanceof" };
  // 1 when the next character that is not a space, from \`from\`, is a '+'.
  static int PlusAfter(string text, int from) {
    int k = from;
    while (k < text.Length && char.IsWhiteSpace(text[k])) k += 1;
    return k < text.Length && text[k] == '+' ? 1 : 0;
  }
  // pacStringLiterals() in pac.js, step for step: { start, end, continued }.
  static List<int[]> Literals(string text) {
    List<int[]> literals = new List<int[]>();
    List<int> templates = new List<int>();
    bool inTemplate = false;
    int start = 0;
    string last = "";
    int n = text.Length;
    int i = 0;
    while (i < n) {
      char c = text[i];
      if (inTemplate) {
        if (c == '\\\\') { i += 2; continue; }
        if (c == '\`') { literals.Add(new int[] { start, i, PlusAfter(text, i + 1) }); inTemplate = false; last = "\`"; i += 1; continue; }
        if (c == '$' && i + 1 < n && text[i + 1] == '{') { literals.Add(new int[] { start, i, 1 }); templates.Add(0); inTemplate = false; last = "{"; i += 2; continue; }
        i += 1;
        continue;
      }
      if (c == '/' && i + 1 < n && text[i + 1] == '/') { while (i < n && text[i] != '\\n') i += 1; continue; }
      if (c == '/' && i + 1 < n && text[i + 1] == '*') { int end = text.IndexOf("*/", i + 2, StringComparison.Ordinal); i = end < 0 ? n : end + 2; continue; }
      if (c == '"' || c == '\\'') {
        int j = i + 1;
        while (j < n && text[j] != c && text[j] != '\\n') j += text[j] == '\\\\' ? 2 : 1;
        literals.Add(new int[] { i + 1, Math.Min(j, n), PlusAfter(text, j + 1) });
        last = c.ToString();
        i = j + 1;
        continue;
      }
      if (c == '\`') { inTemplate = true; start = i + 1; i += 1; continue; }
      if (c == '/' && (last.Length == 0 || (last.Length == 1 && "(,=:[!&|?{};+-*%<>~^".IndexOf(last[0]) >= 0) || Array.IndexOf(RegexAfterWords, last) >= 0)) {
        int j = i + 1;
        bool inClass = false;
        while (j < n && text[j] != '\\n') {
          if (text[j] == '\\\\') { j += 2; continue; }
          if (text[j] == '[') inClass = true;
          else if (text[j] == ']') inClass = false;
          else if (text[j] == '/' && !inClass) break;
          j += 1;
        }
        last = "/";
        i = j + 1;
        continue;
      }
      if (IsWordChar(c)) {
        int j = i + 1;
        while (j < n && IsWordChar(text[j])) j += 1;
        last = text.Substring(i, j - i);
        i = j;
        continue;
      }
      if (templates.Count > 0 && c == '{') templates[templates.Count - 1] += 1;
      if (templates.Count > 0 && c == '}') {
        if (templates[templates.Count - 1] == 0) {
          templates.RemoveAt(templates.Count - 1);
          inTemplate = true;
          start = i + 1;
          i += 1;
          continue;
        }
        templates[templates.Count - 1] -= 1;
      }
      if (!char.IsWhiteSpace(c)) last = c.ToString();
      i += 1;
    }
    if (inTemplate) literals.Add(new int[] { start, n, 0 });
    return literals;
  }
  // rewritePacScript() in pac.js: only inside string literals.
  static string Rewrite(string source, string socks5, string https, string httpsOpen, string proxy, List<string> lines) {
    StringBuilder script = new StringBuilder();
    int at = 0;
    foreach (int[] range in Literals(source)) {
      string literal = source.Substring(range[0], range[1] - range[0]);
      foreach (Match match in Regex.Matches(literal, proxy, RegexOptions.IgnoreCase)) lines.Add("MARK PLAIN " + match.Groups[1].Value);
      string withSocks = Regex.Replace(literal, socks5, "SOCKS", RegexOptions.IgnoreCase);
      bool continued = range[2] == 1;
      string rewritten = Regex.Replace(withSocks, https, delegate(Match match) {
        string address = match.Groups[2].Value;
        if (address.EndsWith(":") || (continued && match.Index + match.Length == withSocks.Length)) lines.Add("MARK TLSUNKNOWN");
        else lines.Add("MARK TLS " + address);
        return "PROXY" + match.Groups[1].Value + address;
      }, RegexOptions.IgnoreCase);
      rewritten = new Regex(httpsOpen, RegexOptions.IgnoreCase).Replace(rewritten, delegate(Match match) {
        lines.Add("MARK TLSUNKNOWN");
        return "PROXY" + match.Groups[1].Value;
      }, 1);
      script.Append(source, at, range[0] - at).Append(rewritten);
      at = range[1];
    }
    script.Append(source, at, source.Length - at);
    return script.ToString();
  }
  public static string[] Resolve(string pac, string[] urls, string socks5, string https, string httpsOpen, string proxy) {
    List<string> lines = new List<string>();
    string script = ReadScript(pac);
    if (script == null) {
      lines.Add("SERVED 0");
      for (int i = 0; i < urls.Length; i++) lines.Add("ANSWER " + i + " ERROR script");
      return lines.ToArray();
    }
    string rewritten = Rewrite(script, socks5, https, httpsOpen, proxy, lines);
    byte[] body = new UTF8Encoding(false).GetBytes(rewritten);
    TcpListener listener = new TcpListener(IPAddress.Loopback, 0);
    listener.Start();
    try {
      int port = ((IPEndPoint)listener.LocalEndpoint).Port;
      string path = "/" + Guid.NewGuid().ToString("N") + ".pac";
      Thread server = new Thread(delegate() { Serve(listener, path, body); });
      server.IsBackground = true;
      server.Start();
      lines.Add("SERVED " + port);
      string local = "http://127.0.0.1:" + port + path;
      IntPtr session = WinHttpOpen("vibe-usage", 1, null, null, 0x10000000);
      for (int i = 0; i < urls.Length; i++) lines.Add("ANSWER " + i + " " + (session == IntPtr.Zero ? "ERROR open" : One(session, local, urls[i])));
      if (session != IntPtr.Zero) WinHttpCloseHandle(session);
    } finally {
      listener.Stop();
    }
    return lines.ToArray();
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

// Only this short shell travels on the command line (-EncodedCommand); the C#
// source and the request come in environment variables, so the command line
// stays far below Windows' 32,767-character limit however the helper grows.
const POWERSHELL = `
$ErrorActionPreference = 'Stop'
try {
  Add-Type -TypeDefinition $env:VIBE_USAGE_PAC_CS
  $request = ConvertFrom-Json $env:VIBE_USAGE_PAC_REQUEST
  $lines = [VibeUsagePac]::Resolve([string]$request.pac, [string[]]@($request.urls),
    [string]$request.socks5, [string]$request.https, [string]$request.httpsOpen, [string]$request.proxy)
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

/** Whether a script's address token (`host`, `host:port`, `[v6]:port`) names this host and port. */
function namesAddress(token, host, port) {
  const parts = String(token).match(/^(?:\[([^\]]+)\]|([^:]+))(?::(\d+))?$/);
  if (!parts) return false;
  const name = (parts[1] ?? parts[2]).toLowerCase();
  if (name !== String(host ?? '').toLowerCase().replace(/^\[|\]$/g, '')) return false;
  return parts[3] === undefined || Number(parts[3]) === Number(port);
}

/**
 * The route of the first answer (`{ kind: 'direct' | 'http' | 'socks' |
 * 'other', host, port }`). An HTTP proxy the script named with `HTTPS`
 * (`marks.tls`) is a TLS proxy, unless it also names it with `PROXY`; where
 * the script builds an `HTTPS` address at run time (`marks.tlsUnknown`), no
 * HTTP proxy it answers can be told from a TLS one, and the request stops.
 */
function firstRoute(entries, marks) {
  const first = Array.isArray(entries) ? entries[0] : null;
  if (!first) return STOP;
  if (first.kind === 'direct') return { route: 'direct' };
  const server = address(first.host, first.port);
  if (!server) return STOP;
  if (first.kind === 'http') {
    if (marks?.tlsUnknown) return STOP;
    const named = list => (marks?.[list] ?? []).some(token => namesAddress(token, first.host, first.port));
    if (named('tls')) return named('plain') ? STOP : { route: 'proxy', proxy: `https://${server}` };
    return { route: 'proxy', proxy: `http://${server}` };
  }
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

/** `{ answers: per URL the entries or null, marks }`. */
function evaluateMac(config, urls, run, scripts) {
  if (!scripts.has(config.url)) {
    const text = readScript(config.url, run);
    scripts.set(config.url, text === null ? null : rewritePacScript(text));
  }
  const read = scripts.get(config.url);
  if (!read) return { answers: urls.map(() => null), marks: null };
  const out = run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', JXA], {
    input: JSON.stringify({ script: read.script, urls }), encoding: 'utf8', timeout: EVALUATE_TIMEOUT_MS,
    maxBuffer: 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const answers = JSON.parse(out);
  return {
    answers: urls.map((_, i) => (Array.isArray(answers?.[i]) ? answers[i].map(entry => ({
      kind: MAC_KINDS[entry?.type] ?? 'other', host: entry?.host, port: entry?.port,
    })) : null)),
    marks: read.marks,
  };
}

// The port the last Windows call served its copy of the script on (0: none),
// for the test that checks it is closed afterwards.
let lastServedPort = 0;
export function lastPacServedPortForTests() {
  return lastServedPort;
}

/** `{ answers, marks }`, as `evaluateMac()`, from the Windows helper's lines. */
function evaluateWindows(config, urls, run, env) {
  const request = { pac: config.url, urls, ...PAC_PATTERNS };
  const out = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-EncodedCommand', Buffer.from(POWERSHELL, 'utf16le').toString('base64')], {
    encoding: 'utf8', timeout: EVALUATE_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...env, VIBE_USAGE_PAC_CS: CSHARP, VIBE_USAGE_PAC_REQUEST: JSON.stringify(request) },
  });
  const marks = { tls: [], plain: [], tlsUnknown: false };
  const answers = urls.map(() => null);
  for (const line of String(out).split(/\r?\n/)) {
    const words = line.trim().split(/\s+/);
    if (words[0] === 'SERVED') lastServedPort = Number(words[1]) || 0;
    if (words[0] === 'MARK' && words[1] === 'TLSUNKNOWN') marks.tlsUnknown = true;
    if (words[0] === 'MARK' && (words[1] === 'TLS' || words[1] === 'PLAIN') && words[2]) {
      marks[words[1] === 'TLS' ? 'tls' : 'plain'].push(words[2]);
    }
    if (words[0] !== 'ANSWER' || !/^\d+$/.test(words[1] ?? '') || Number(words[1]) >= urls.length) continue;
    const [, index, word, host, port] = words;
    answers[Number(index)] = word === 'DIRECT' ? [{ kind: 'direct' }]
      : word === 'PROXY' ? [{ kind: 'http', host, port: Number(port) }]
        : word === 'SOCKS' ? [{ kind: 'socks', host, port: Number(port) }]
          : null;
  }
  return { answers, marks };
}

// This round's answers (by script address and URL) and, on macOS, its scripts (by address).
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
 * answer list (`{ kind, host, port }`) or null (or `{ answers, marks }`); such
 * an evaluator keeps its answers to itself.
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
    let results = { answers: missing.map(() => null), marks: null };
    if (system && config.url) {
      try {
        const answered = system(config, missing);
        results = Array.isArray(answered) ? { answers: answered, marks: null } : answered;
      } catch {
        // Not worked out: every URL of this call stops.
      }
    }
    missing.forEach((url, i) => answers.set(key(config, url), firstRoute(results?.answers?.[i], results?.marks)));
  };
  return {
    prepare,
    route(config, url) {
      prepare(config, [url]);
      return store().answers.get(key(config, url));
    },
  };
}
