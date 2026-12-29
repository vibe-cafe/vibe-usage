// The operating system's proxy settings, for the requests the CLI makes with a
// vendor account -- Cursor's (#218) and the Kimi, ZCode and OpenCode Go quota
// reads (#260) -- (network-privacy principle rules 1 and 2, workspace
// AGENTS.md). The CLI otherwise follows only the proxy its environment names
// (`env-proxy.js`); the desktop apps turn the system proxy and PAC into those
// variables, but a terminal or the background service gets none.
//
// - `systemProxySettings()` (2026-12-14, #218, plan B): the settings the way
//   the system applies them to a request, read again on every call -- none, a
//   fixed proxy per scheme plus its bypass list, PAC, automatic discovery, or
//   unreadable. On macOS the system itself picks the settings for each host
//   (`scutil --proxy <host>`, per-domain settings such as a VPN's included).
//   `systemProxyRoute()` gives the route of one request. `cursorRoute()`
//   (cursor-login.js) and `vendorRoute()` (system-route.js, the three quota
//   reads) send those requests through a fixed proxy with `proxy-tunnel.js`
//   and pause them for the rest. A PAC script is evaluated by the system
//   itself (`pac.js`, #261, approved 2026-12-16): its first answer is the
//   route; where the system gives none, the request stops.
// - `systemProxyConfigured()` (2026-11-25): is anything configured at all.
//   Kept for the desktop apps' paths: a stored Cursor sign-in in an app's run,
//   and older Mac apps' (before 0.8.1) Cursor quota, which then reads the web
//   endpoint. It answers yes where the system cannot read its own settings
//   (#265), as `systemProxySettings()` reads them as unreadable.
//
// Only read, never changed. A query that fails on macOS / Windows counts as
// unreadable (when unsure, do not send). Not covered: Linux desktop proxy
// settings, and Windows proxies handed out only by WPAD ("Automatically detect
// settings" is on by default, so it cannot tell a proxy apart from none) --
// the desktop apps' known gap.
//
// Test hook `VIBE_USAGE_SYSTEM_PROXY`: `0` no system proxy; `1` one whose
// settings cannot be read; `reg:<file>` that file read as the output of
// `reg query` of the Internet Settings key; `scutil:<file>` that file read as
// the output of `scutil --proxy <host>` for every host, `scutil:<directory>`
// the file named after the host, else `default`. With a `scutil` hook,
// `VIBE_USAGE_SYSTEM_PROXY_STORE=<file>` is the recorded answer of
// `show State:/Network/Global/Proxies` (#265; none: the store cannot be read).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import net from 'node:net';
import { pacEvaluator } from './pac.js';

const WINDOWS_SETTINGS_KEY = 'Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const WINDOWS_POLICY_KEY = 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

const NONE = Object.freeze({ kind: 'none' });
const PAC = Object.freeze({ kind: 'pac' });
const AUTO_DISCOVERY = Object.freeze({ kind: 'autoDiscovery' });
const UNREADABLE = Object.freeze({ kind: 'unreadable' });

function scutilProxy(run, host) {
  return run('/usr/sbin/scutil', host === undefined ? ['--proxy'] : ['--proxy', host],
    { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
}

/**
 * Whether `scutil` can read the system's network configuration at all (#265,
 * approved by the maintainer 2026-12-16), asked only after an empty answer.
 * `scutil --proxy` prints an empty dictionary in two cases that must not be
 * confused: a process that may not reach the configuration service
 * (com.apple.SystemConfiguration.configd) -- Codex's default sandboxes run
 * commands that way -- and a machine whose network service has no proxy entry
 * at all (a full-tunnel VPN such as WireGuard, Tailscale or sing-box as the
 * primary service; probably no network yet), where the system sends direct.
 * Reading the global proxy key from the dynamic store tells them apart: the
 * sandbox answers `Permission denied` (exit code 0), any other process a
 * dictionary (read in full, `parseScutil()`) or `No such key`. Asked again
 * after every empty answer, never kept. Only read.
 */
function storeAnswerReadable(text) {
  const answer = String(text).trim();
  if (/Permission denied/i.test(answer)) return false;
  return answer === 'No such key' || parseScutil(answer) !== null;
}

function configStoreReadable(run) {
  try {
    return storeAnswerReadable(run('/usr/sbin/scutil', [],
      { input: 'show State:/Network/Global/Proxies\n', encoding: 'utf8', timeout: 2000, stdio: ['pipe', 'pipe', 'ignore'] }));
  } catch {
    return false;
  }
}


/**
 * macOS: the settings for each host, asked of the system when first needed
 * (`scutil --proxy <host>`, about 15 ms) and kept for this call's lifetime.
 */
function byHost(answer, readable, pac) {
  const answers = new Map();
  return {
    kind: 'byHost',
    pac,
    lookup(host) {
      if (answers.has(host)) return answers.get(host);
      let config;
      try {
        config = fromScutilHost(answer(host), host, readable);
      } catch {
        config = UNREADABLE;
      }
      // "No proxy" read from an empty answer is asked again every time: at
      // the start of a sync without network (a lid just opened, Wi-Fi not
      // joined yet) it would otherwise outlive the proxy coming back.
      if (config !== EMPTY_NONE) answers.set(host, config);
      return config;
    },
  };
}

/**
 * The Internet Settings values that apply: HKLM under a machine-wide policy
 * (ProxySettingsPerUser = 0), else HKCU. `reg` exits 1 when the policy key
 * does not exist, which means per user. With `strict`, a policy query that did
 * not run or did not finish throws instead (it could not tell where the
 * settings are); the apps' 2026-11-25 check keeps reading it as per user.
 */
function windowsInternetSettings(run, options) {
  return windowsQuery(run, windowsSettingsKey(run, options));
}

function windowsQuery(run, key) {
  return run('reg', ['query', key], {
    encoding: 'utf8', timeout: 2000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function windowsSettingsKey(run, { strict = false } = {}) {
  let machineWide = false;
  try {
    machineWide = /\bProxySettingsPerUser\s+REG_DWORD\s+0x0+\b/i.test(windowsQuery(run, WINDOWS_POLICY_KEY));
  } catch (error) {
    if (strict && !(error?.status === 1 && !error.signal)) throw error;
  }
  return `${machineWide ? 'HKLM' : 'HKCU'}\\${WINDOWS_SETTINGS_KEY}`;
}

/**
 * Whether "Automatically detect settings" is surely off: bit 0x08 of the ninth
 * byte of `DefaultConnectionSettings`. It is on by default, so a value that is
 * missing or cannot be read, or a policy query that failed (whose settings
 * apply?), does not count as off.
 */
export function windowsAutoDetectOff(run = execFileSync) {
  try {
    const text = windowsQuery(run, `${windowsSettingsKey(run, { strict: true })}\\Connections`);
    const bytes = /\bDefaultConnectionSettings\s+REG_BINARY\s+([0-9a-f]{18,})/i.exec(text)?.[1];
    return bytes !== undefined && (parseInt(bytes.slice(16, 18), 16) & 0x08) === 0;
  } catch {
    return false;
  }
}

/** The test hook's recorded `show State:/Network/Global/Proxies`; none: the store cannot be read. */
function hookedStoreReadable(env) {
  const path = env.VIBE_USAGE_SYSTEM_PROXY_STORE?.trim();
  try {
    return Boolean(path) && storeAnswerReadable(readFileSync(path, 'utf8'));
  } catch {
    return false;
  }
}

function testHook(env, pac) {
  const forced = env.VIBE_USAGE_SYSTEM_PROXY?.trim();
  if (forced === '0') return { settings: NONE };
  if (forced === '1') return { settings: UNREADABLE };
  const file = forced?.match(/^(scutil|reg):(.+)$/s);
  if (!file) return null;
  if (file[1] === 'scutil') {
    const path = file[2];
    return { settings: byHost(host => {
      if (!statSync(path).isDirectory()) return readFileSync(path, 'utf8');
      return readFileSync(existsSync(join(path, host)) ? join(path, host) : join(path, 'default'), 'utf8');
    }, () => hookedStoreReadable(env), pac) };
  }
  try {
    return { settings: withPac(fromRegistry(readFileSync(file[2], 'utf8')), pac) };
  } catch {
    return { settings: UNREADABLE };
  }
}

// A PAC setting comes with the evaluator of its settings (`pac.js`).
const withPac = (settings, pac) => (settings.kind === 'pac' ? { ...settings, pac } : settings);

/**
 * The system proxy for this user, as the system applies it:
 *   { kind: 'none' }
 *   { kind: 'fixed', proxies: { https, http }, bypass: { entries, simpleHosts, globs } }
 *     -- `proxies` holds the proxy each scheme goes through (`http://host:port`
 *     for an HTTP CONNECT proxy, `socks5://host:port`), null where the system
 *     sends that scheme direct;
 *   { kind: 'pac', url } -- the PAC script's address, evaluated by the system
 *     (`pac` on the settings: `pacEvaluator()`; `systemProxyRouteFor()` asks it);
 *   { kind: 'autoDiscovery' } | { kind: 'unreadable' } |
 *   { kind: 'unsure', reason } -- the settings that apply cannot be told.
 * On macOS: `{ kind: 'byHost' }`, the system answering per host;
 * `systemProxyConfigFor()` gives the settings for one URL either way. The
 * evaluator, like the answers, lives as long as the returned settings.
 */
export function systemProxySettings({
  platform = process.platform, env = process.env, run = execFileSync, pac = pacEvaluator({ platform, run, env }),
} = {}) {
  const forced = testHook(env, pac);
  if (forced) return forced.settings;
  if (platform === 'darwin') return byHost(host => scutilProxy(run, host), () => configStoreReadable(run), pac);
  try {
    if (platform === 'win32') return withPac(fromRegistry(windowsInternetSettings(run, { strict: true })), pac);
  } catch {
    return platform === 'darwin' || platform === 'win32' ? UNREADABLE : NONE;
  }
  return NONE;
}

/**
 * Whether the operating system has a proxy or PAC configured at all
 * (2026-11-25). The desktop apps' paths still use it; terminal and background
 * runs use `systemProxySettings()`. When unsure it answers yes: a failed query,
 * and on macOS an empty answer (#265, `isEmptyDictionary()`).
 */
export function systemProxyConfigured({ platform = process.platform, env = process.env, run = execFileSync } = {}) {
  const forced = testHook(env);
  if (forced) return systemProxyConfigFor('https://cursor.com/', forced.settings).kind !== 'none';
  try {
    if (platform === 'darwin') {
      const text = scutilProxy(run);
      const root = parseScutil(text);
      if (root && isEmptyDictionary(root)) return !configStoreReadable(run);
      return /\b(?:HTTPEnable|HTTPSEnable|SOCKSEnable|ProxyAutoConfigEnable|ProxyAutoDiscoveryEnable)\s*:\s*1\b/
        .test(text);
    }
    if (platform === 'win32') {
      const out = windowsInternetSettings(run);
      return /\bProxyEnable\s+REG_DWORD\s+0x0*1\b/i.test(out) || /\bAutoConfigURL\s+REG_SZ\s+\S/i.test(out);
    }
  } catch {
    return platform === 'darwin' || platform === 'win32';
  }
  return false;
}

// --- Reading the two systems' answers ---------------------------------------

/** `host:port` for a URL (an IPv6 literal in brackets), or null when unusable. */
function address(host, port) {
  const name = String(host ?? '').trim().replace(/^\[|\]$/g, '');
  const number = Number(String(port ?? '').trim());
  if (!name || /[\s/@[\]]/.test(name)) return null;
  if (!Number.isInteger(number) || number < 1 || number > 65535) return null;
  const literal = net.isIPv6(name) ? `[${name}]` : name;
  try {
    if (!new URL(`http://${literal}:${number}`).hostname) return null;
  } catch {
    return null;
  }
  return `${literal}:${number}`;
}

/**
 * `scutil --proxy` as nested objects (dictionaries) and arrays, or null when
 * it is not one well-formed dictionary.
 */
function parseScutil(text) {
  // Only the indentation goes: a value keeps any space of its own.
  const lines = String(text).split(/\r?\n/).map(line => line.replace(/^\s+/, '')).filter(line => line.trim());
  if (lines[0]?.trim() !== '<dictionary> {') return null;
  const root = Object.create(null);
  const stack = [root];
  for (const line of lines.slice(1)) {
    if (!stack.length) return null;
    if (line.trim() === '}') {
      stack.pop();
      continue;
    }
    const entry = line.match(/^(.+?) :(?: (.*))?$/) ?? line.trimEnd().match(/^(.+?) :()$/);
    if (!entry) return null;
    const [, key, value = ''] = entry;
    const opens = value.trim();
    const child = opens === '<dictionary> {' ? Object.create(null) : opens === '<array> {' ? [] : null;
    const parent = stack.at(-1);
    if (Array.isArray(parent)) parent.push(child ?? value);
    else parent[key] = child ?? value;
    if (child) stack.push(child);
  }
  return stack.length ? null : root;
}

function stringList(value) {
  return Array.isArray(value) ? value.filter(item => typeof item === 'string') : [];
}

/**
 * Whether `scutil` answered with an empty dictionary (#265): no proxy where the
 * system can read its settings, unreadable where it cannot
 * (`configStoreReadable()`). Only a dictionary without any key counts. A
 * machine whose proxy settings were never touched answers without a single
 * switch, only the defaults (`ExceptionsList` *.local, 169.254/16 and
 * `FTPPassive`; macOS 26 on GitHub's runners), which is no proxy; missing
 * switches read as off.
 */
const isEmptyDictionary = dict => Object.keys(dict).length === 0;
// No proxy, read from an empty answer: never kept (`byHost()`).
const EMPTY_NONE = Object.freeze({ kind: 'none' });
const emptyAnswer = readable => (readable?.() ? EMPTY_NONE : UNREADABLE);

/**
 * One macOS proxy dictionary. For an https URL macOS uses the secure web
 * proxy (HTTPS), else SOCKS, else none -- a web proxy (HTTP) alone leaves
 * https direct (measured, see the plan's appendix); for http the web proxy,
 * else SOCKS. PAC wins over a fixed proxy.
 */
function macConfig(dict, bypass) {
  const flags = ['ProxyAutoConfig', 'ProxyAutoDiscovery', 'HTTP', 'HTTPS', 'SOCKS'].map(name => switchValue(dict[`${name}Enable`]));
  if (flags.includes(null)) return UNREADABLE;
  const [pac, discovery, ...fixedOn] = flags;
  if (pac) {
    const url = typeof dict.ProxyAutoConfigURLString === 'string' ? dict.ProxyAutoConfigURLString.trim() : '';
    return url ? { kind: 'pac', url } : PAC;
  }
  if (discovery) return AUTO_DISCOVERY;
  const servers = {};
  for (const [i, name] of ['HTTP', 'HTTPS', 'SOCKS'].entries()) {
    if (!fixedOn[i]) continue;
    servers[name] = address(dict[`${name}Proxy`], dict[`${name}Port`]);
    if (!servers[name]) return UNREADABLE;
  }
  if (!Object.keys(servers).length) return NONE;
  const socks = servers.SOCKS ? `socks5://${servers.SOCKS}` : null;
  return {
    kind: 'fixed',
    proxies: { https: servers.HTTPS ? `http://${servers.HTTPS}` : socks, http: servers.HTTP ? `http://${servers.HTTP}` : socks },
    bypass,
  };
}

/**
 * A `…Enable` value: missing or `0` is off, `1` on. The system reads any other
 * number (or a boolean) as on, so anything else cannot be read (null).
 */
function switchValue(raw) {
  const value = typeof raw === 'string' ? raw.trim() : raw;
  if (value === undefined || value === '0') return false;
  return value === '1' ? true : null;
}

const isDictionary = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const ownBypass = dict => ({ entries: stringList(dict.ExceptionsList), simpleHosts: dict.ExcludeSimpleHostnames === '1', globs: 'mac' });
// Any switch that is not plainly off.
const anyEnabled = node => isDictionary(node)
  && Object.entries(node).some(([key, value]) => (key.endsWith('Enable') && switchValue(value) !== false) || anyEnabled(value))
  || Array.isArray(node) && node.some(anyEnabled);

/**
 * `scutil --proxy <host>`: the system matches the host itself
 * (`SCNetworkProxiesCopyMatching`: a per-domain entry such as a VPN's for a
 * host in its domain, else the primary network service's settings) and
 * prints `server = <host>`, then each matching dictionary as `proxy #n`.
 * Several that differ cannot be told apart; none at all ("No matching proxy
 * configurations") is unreadable; an empty one (`isEmptyDictionary()`) is no
 * proxy only where the system can read its settings (`readable()`). An answer
 * without the `server` line is read as `scutil --proxy` alone
 * (`fromScutilTop()`).
 */
function fromScutilHost(text, host, readable) {
  const answer = String(text);
  const header = answer.match(/^server = (.*)\r?\n/);
  if (!header) return fromScutilTop(answer, readable);
  if (header[1].trim().toLowerCase() !== host) return UNREADABLE;
  const blocks = answer.slice(header[0].length).split(/^proxy #\d+\r?\n/m);
  if (blocks.shift().trim() || !blocks.length) return UNREADABLE;
  const configs = [];
  for (const block of blocks) {
    const dict = parseScutil(block);
    if (!dict) return UNREADABLE;
    if (isEmptyDictionary(dict)) {
      const empty = emptyAnswer(readable);
      if (empty === UNREADABLE) return UNREADABLE;
      configs.push(empty);
    } else {
      configs.push(macConfig(dict, ownBypass(dict)));
    }
  }
  if (!configs.every(config => JSON.stringify(config) === JSON.stringify(configs[0]))) return { kind: 'unsure', reason: 'domainUnsure' };
  return configs.includes(EMPTY_NONE) ? EMPTY_NONE : configs[0];
}

/**
 * `scutil --proxy` alone: the primary network service's settings. Where it
 * still shows per-domain (`__SUPPLEMENTAL__`) or other per-interface or
 * per-service settings (`__SCOPED__`, `__SERVICES__`) that would proxy,
 * which of them applies to a host cannot be told from here. An empty answer is
 * read as in `fromScutilHost()`.
 */
function fromScutilTop(text, readable) {
  const root = parseScutil(text);
  if (!root) return UNREADABLE;
  if (isEmptyDictionary(root)) return emptyAnswer(readable);
  const top = macConfig(root, ownBypass(root));
  if (anyEnabled(root.__SUPPLEMENTAL__)) return { kind: 'unsure', reason: 'domainUnsure' };
  const others = [...Object.values(isDictionary(root.__SCOPED__) ? root.__SCOPED__ : {}),
    ...Object.values(isDictionary(root.__SERVICES__) ? root.__SERVICES__ : {})];
  if (others.some(dict => anyEnabled(dict) && JSON.stringify(macConfig(dict, ownBypass(dict))) !== JSON.stringify(top))) {
    return { kind: 'unsure', reason: 'scopedUnsure' };
  }
  return top;
}

function registryValues(text) {
  const values = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const value = line.match(/^\s+(\S.*?)\s{2,}(REG_[A-Z0-9_]+)(?:\s{2,}(.*?))?\s*$/);
    if (value) values.set(value[1].toLowerCase(), { type: value[2], data: value[3] ?? '' });
  }
  return values;
}

/** One `ProxyServer` address: `host[:port]`, optionally `http://`; WinINet's default ports. */
function windowsAddress(value, defaultPort) {
  const text = value.trim().replace(/^http:\/\//i, '').replace(/\/$/, '');
  const parts = text.match(/^(\[[^\]]+\]|[^:[\]/]+)(?::(\d+))?$/);
  return parts ? address(parts[1], parts[2] ?? defaultPort) : null;
}

const WINDOWS_SCHEMES = new Set(['http', 'https', 'ftp', 'socks', 'gopher']);

/**
 * `ProxyServer`: one address for every scheme (`127.0.0.1:7890`), or one per
 * scheme (`http=…;https=…;socks=…`), where a scheme without its own entry uses
 * the SOCKS one, else none (WinINet, and Chromium reading the same setting).
 */
function windowsProxies(text) {
  const items = text.split(/[;\s]+/).filter(Boolean);
  if (!items.length) return null;
  if (!items.some(item => item.includes('='))) {
    const one = items.length === 1 ? windowsAddress(items[0], 80) : null;
    return one && { https: `http://${one}`, http: `http://${one}` };
  }
  const byScheme = {};
  for (const item of items) {
    const [scheme, value, extra] = item.split('=');
    if (value === undefined || extra !== undefined) return null;
    const name = scheme.trim().toLowerCase();
    // The schemes the Windows proxy dialog writes; any other is not understood.
    if (!WINDOWS_SCHEMES.has(name)) return null;
    const server = windowsAddress(value, name === 'socks' ? 1080 : 80);
    if (!server) return null;
    byScheme[name] = server;
  }
  const socks = byScheme.socks ? `socks5://${byScheme.socks}` : null;
  return {
    https: byScheme.https ? `http://${byScheme.https}` : socks,
    http: byScheme.http ? `http://${byScheme.http}` : socks,
  };
}

/** `reg query` of the Internet Settings key. */
function fromRegistry(text) {
  const values = registryValues(text);
  if (!values.size) return UNREADABLE;
  const pacUrl = values.get('autoconfigurl')?.data.trim();
  if (pacUrl) return { kind: 'pac', url: pacUrl };
  const enabled = values.get('proxyenable');
  if (!enabled) return NONE;
  if (enabled.type !== 'REG_DWORD') return UNREADABLE;
  if (/^0x0+$/i.test(enabled.data.trim())) return NONE;
  if (!/^0x0*1$/i.test(enabled.data.trim())) return UNREADABLE;
  const proxies = windowsProxies(values.get('proxyserver')?.data ?? '');
  if (!proxies) return UNREADABLE;
  const entries = (values.get('proxyoverride')?.data ?? '').split(';').map(entry => entry.trim()).filter(Boolean);
  const local = entry => entry.toLowerCase() === '<local>';
  return {
    kind: 'fixed',
    proxies,
    bypass: { entries: entries.filter(entry => !local(entry)), simpleHosts: entries.some(local), globs: 'windows' },
  };
}

// --- Which route a request takes ----------------------------------------------

function ipv4Number(text) {
  const parts = text.split('.');
  if (parts.length > 4 || parts.some(part => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return null;
  while (parts.length < 4) parts.push('0');
  return parts.reduce((sum, part) => sum * 256 + Number(part), 0);
}

/** A CIDR entry (`169.254/16`, `10.0.0.0/8`): only an IP literal can fall in it. */
function cidrMatch(entry, host) {
  if (!net.isIP(host)) return 'no';
  const [base, bits, extra] = entry.split('/');
  const prefix = Number(bits);
  const start = ipv4Number(base);
  if (extra !== undefined || !net.isIPv4(host) || start === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return 'maybe';
  }
  const size = 2 ** (32 - prefix);
  return Math.floor(ipv4Number(host) / size) === Math.floor(start / size) ? 'sure' : 'no';
}

function globMatches(pattern, host) {
  const source = pattern.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${source}$`).test(host);
}

/** Read as broadly as any system might: a domain of the host, with or without `.` / `*.` / `*`. */
function looselyMatches(pattern, host) {
  const domain = pattern.replace(/^\*?\.?/, '');
  if (!domain) return true;
  if (domain.includes('*')) return globMatches(pattern, host) || globMatches(domain, host) || globMatches(`*.${domain}`, host);
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * How one bypass entry covers `host`: 'sure' when every reading sends it
 * direct, 'maybe' when only some do, 'no' when none does. Windows matches
 * entries as wildcard patterns over the host name, `*` alone being every
 * host. On macOS a lone `*` covers nothing (the system still proxies
 * Cursor's hosts with it, checked against its own answer in review); how
 * macOS reads anything else beyond an exact host and a leading `*.` is not
 * documented, so that counts as 'maybe', as does a macOS entry with spaces
 * around it. A scheme or a port in the entry is not interpreted.
 */
function entryMatch(raw, host, globs) {
  const entry = raw.trim().toLowerCase();
  if (!entry) return 'no';
  // Whether macOS trims an entry is not documented.
  if (globs === 'mac' && entry !== raw.toLowerCase()) return entryMatch(entry, host, globs) === 'no' ? 'no' : 'maybe';
  if (entry === '*') return globs === 'windows' ? 'sure' : 'no';
  if (entry === '<local>') return host.includes('.') || net.isIP(host) ? 'no' : 'sure';
  if (entry.includes('/') && !entry.includes('://')) return cidrMatch(entry, host);
  if (!/^[a-z0-9.*_-]+$/.test(entry)) {
    const loose = entry.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    return looselyMatches(loose, host) ? 'maybe' : 'no';
  }
  if (entry === host) return 'sure';
  if (entry.includes('*') && globMatches(entry, host)) {
    return globs === 'windows' || /^\*\.[^*]+$/.test(entry) ? 'sure' : 'maybe';
  }
  return looselyMatches(entry, host) ? 'maybe' : 'no';
}

/** Whether the system's bypass list sends `host` direct: 'sure', 'maybe' or 'no'. */
export function systemProxyBypass(host, bypass) {
  const name = String(host).toLowerCase().replace(/^\[|\]$/g, '');
  if (bypass.simpleHosts && !name.includes('.') && !net.isIP(name)) return 'sure';
  let maybe = false;
  for (const entry of bypass.entries) {
    const match = entryMatch(entry, name, bypass.globs);
    if (match === 'sure') return 'sure';
    if (match === 'maybe') maybe = true;
  }
  return maybe ? 'maybe' : 'no';
}

function hostOf(name) {
  return String(name).toLowerCase().replace(/^\[|\]$/g, '');
}

/** The settings that apply to a request to `url` (on macOS the system's answer for its host). */
export function systemProxyConfigFor(url, settings) {
  let target;
  try {
    target = new URL(url);
  } catch {
    return UNREADABLE;
  }
  return settings.kind === 'byHost' ? settings.lookup(hostOf(target.hostname)) : settings;
}

/** The URL a PAC script is asked about for a request to `host` (the path plays no part here). */
function pacTarget(scheme, host) {
  const name = hostOf(host);
  return `${scheme}://${net.isIPv6(name) ? `[${name}]` : name}/`;
}

/**
 * The route a request for `scheme` (`https` / `http`) to `host` takes:
 *   { route: 'proxy', proxy } | { route: 'direct' } -- no proxy for its
 *     scheme, its host surely on the bypass list, or the system's answer for
 *     a PAC script;
 *   { route: 'stop', reason } -- the system's choice cannot be worked out:
 *     'pac' (the system gave no usable answer for the PAC script, or there is
 *     no evaluator), 'autoDiscovery', 'unreadable', 'bypassUnsure' (the bypass
 *     list may or may not cover it), 'domainUnsure' / 'scopedUnsure' (which of
 *     several settings applies cannot be told).
 */
export function systemProxyRouteFor(scheme, host, settings) {
  const name = hostOf(host);
  const config = settings.kind === 'byHost' ? settings.lookup(name) : settings;
  if (config.kind === 'none') return { route: 'direct' };
  if (config.kind === 'pac') {
    return config.url && settings.pac ? settings.pac.route(config, pacTarget(scheme, name)) : { route: 'stop', reason: 'pac' };
  }
  if (config.kind === 'unsure') return { route: 'stop', reason: config.reason };
  if (config.kind !== 'fixed') return { route: 'stop', reason: config.kind };
  const proxy = config.proxies[scheme];
  if (!proxy) return { route: 'direct' };
  const bypass = systemProxyBypass(name, config.bypass);
  if (bypass === 'sure') return { route: 'direct' };
  return bypass === 'maybe' ? { route: 'stop', reason: 'bypassUnsure' } : { route: 'proxy', proxy };
}

function schemeAndHost(url) {
  let target;
  try {
    target = new URL(url);
  } catch {
    return null;
  }
  const scheme = { 'https:': 'https', 'http:': 'http' }[target.protocol];
  return scheme ? { scheme, host: target.hostname } : null;
}

/** `systemProxyRouteFor()` for a URL; one that is not http(s) cannot be worked out. */
export function systemProxyRoute(url, settings) {
  const target = schemeAndHost(url);
  return target ? systemProxyRouteFor(target.scheme, target.host, settings) : { route: 'stop', reason: 'unreadable' };
}

/**
 * Asks the system about every URL of a decision that falls under a PAC script
 * in one call per script, instead of one call per URL (`pac.js`; on Windows a
 * call costs about 0.4 s). Routing afterwards uses the answers.
 */
export function prepareSystemProxy(urls, settings) {
  if (!settings.pac) return;
  const byScript = new Map();
  for (const url of urls) {
    const target = schemeAndHost(url);
    if (!target) continue;
    const config = settings.kind === 'byHost' ? settings.lookup(hostOf(target.host)) : settings;
    if (config.kind !== 'pac' || !config.url) continue;
    if (!byScript.has(config.url)) byScript.set(config.url, { config, targets: [] });
    byScript.get(config.url).targets.push(pacTarget(target.scheme, target.host));
  }
  for (const { config, targets } of byScript.values()) settings.pac.prepare(config, targets);
}
