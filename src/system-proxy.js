// The operating system's proxy settings, for the requests the CLI makes with a
// Cursor account (network-privacy principle rules 1 and 2, workspace
// AGENTS.md). The CLI otherwise follows only the proxy its environment names
// (`env-proxy.js`); the desktop apps turn the system proxy and PAC into those
// variables, but a terminal or the background service gets none.
//
// - `systemProxySettings()` (2026-12-14, #218, plan B): the settings the way
//   the system applies them to a request, read again on every call -- none, a
//   fixed proxy per scheme plus its bypass list, PAC, automatic discovery, or
//   unreadable, and on macOS the per-domain settings that take precedence for
//   their domains (`__SUPPLEMENTAL__`, e.g. a VPN's). `systemProxyRoute()`
//   gives the route of one request. `cursorRoute()` (cursor-login.js) sends
//   Cursor's requests through a fixed proxy with `proxy-tunnel.js` and pauses
//   them for the rest: only the system can evaluate a PAC script.
// - `systemProxyConfigured()` (2026-11-25): is anything configured at all.
//   Kept as it was for the desktop apps' paths, which are unchanged.
//
// Only read, never changed. A query that fails on macOS / Windows counts as
// unreadable (when unsure, do not send). Not covered: Linux desktop proxy
// settings, and Windows proxies handed out only by WPAD ("Automatically detect
// settings" is on by default, so it cannot tell a proxy apart from none) --
// the desktop apps' known gap.
//
// Test hook `VIBE_USAGE_SYSTEM_PROXY`: `0` no system proxy; `1` one whose
// settings cannot be read; `scutil:<file>` / `reg:<file>` that file read as
// the output of `scutil --proxy` / `reg query` of the Internet Settings key.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import net from 'node:net';

const WINDOWS_SETTINGS_KEY = 'Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const WINDOWS_POLICY_KEY = 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

const NONE = Object.freeze({ kind: 'none' });
const PAC = Object.freeze({ kind: 'pac' });
const AUTO_DISCOVERY = Object.freeze({ kind: 'autoDiscovery' });
const UNREADABLE = Object.freeze({ kind: 'unreadable' });

function scutilProxy(run) {
  return run('/usr/sbin/scutil', ['--proxy'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
}

/**
 * The Internet Settings values that apply: HKLM under a machine-wide policy
 * (ProxySettingsPerUser = 0), else HKCU. `reg` exits 1 when the policy key
 * does not exist, which means per user. With `strict`, a policy query that did
 * not run or did not finish throws instead (it could not tell where the
 * settings are); the apps' 2026-11-25 check keeps reading it as per user.
 */
function windowsInternetSettings(run, { strict = false } = {}) {
  const query = key => run('reg', ['query', key], {
    encoding: 'utf8', timeout: 2000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
  });
  let machineWide = false;
  try {
    machineWide = /\bProxySettingsPerUser\s+REG_DWORD\s+0x0+\b/i.test(query(WINDOWS_POLICY_KEY));
  } catch (error) {
    if (strict && !(error?.status === 1 && !error.signal)) throw error;
  }
  return query(`${machineWide ? 'HKLM' : 'HKCU'}\\${WINDOWS_SETTINGS_KEY}`);
}

function testHook(env) {
  const forced = env.VIBE_USAGE_SYSTEM_PROXY?.trim();
  if (forced === '0') return { settings: NONE };
  if (forced === '1') return { settings: UNREADABLE };
  const file = forced?.match(/^(scutil|reg):(.+)$/s);
  if (!file) return null;
  try {
    const text = readFileSync(file[2], 'utf8');
    return { settings: file[1] === 'scutil' ? fromScutil(text) : fromRegistry(text) };
  } catch {
    return { settings: UNREADABLE };
  }
}

/**
 * The system proxy for this user, as the system applies it:
 *   { kind: 'none' }
 *   { kind: 'fixed', proxies: { https, http }, bypass: { entries, simpleHosts, globs } }
 *     -- `proxies` holds the proxy each scheme goes through (`http://host:port`
 *     for an HTTP CONNECT proxy, `socks5://host:port`), null where the system
 *     sends that scheme direct;
 *   { kind: 'pac' } | { kind: 'autoDiscovery' } | { kind: 'unreadable' }.
 * On macOS, `domains` (only when there are any) lists the per-domain settings,
 * `{ domain, config }`, `config` being one of the shapes above; they apply to
 * hosts in their domain instead of the rest. `scoped` (only when one differs
 * from the top level) lists the per-interface settings; see `systemProxyRoute()`.
 */
export function systemProxySettings({ platform = process.platform, env = process.env, run = execFileSync } = {}) {
  const forced = testHook(env);
  if (forced) return forced.settings;
  try {
    if (platform === 'darwin') return fromScutil(scutilProxy(run));
    if (platform === 'win32') return fromRegistry(windowsInternetSettings(run, { strict: true }));
  } catch {
    return platform === 'darwin' || platform === 'win32' ? UNREADABLE : NONE;
  }
  return NONE;
}

/**
 * Whether the operating system has a proxy or PAC configured at all
 * (2026-11-25). The desktop apps' paths still use it; terminal and background
 * runs use `systemProxySettings()`.
 */
export function systemProxyConfigured({ platform = process.platform, env = process.env, run = execFileSync } = {}) {
  const forced = testHook(env);
  if (forced) return forced.settings.kind !== 'none';
  try {
    if (platform === 'darwin') {
      return /\b(?:HTTPEnable|HTTPSEnable|SOCKSEnable|ProxyAutoConfigEnable|ProxyAutoDiscoveryEnable)\s*:\s*1\b/
        .test(scutilProxy(run));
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
 * One macOS proxy dictionary. For an https URL macOS uses the secure web
 * proxy (HTTPS), else SOCKS, else none -- a web proxy (HTTP) alone leaves
 * https direct (measured, see the plan's appendix); for http the web proxy,
 * else SOCKS. PAC wins over a fixed proxy.
 */
function macConfig(dict, bypass) {
  const on = name => dict[`${name}Enable`] === '1';
  if (on('ProxyAutoConfig')) return PAC;
  if (on('ProxyAutoDiscovery')) return AUTO_DISCOVERY;
  const servers = {};
  for (const name of ['HTTP', 'HTTPS', 'SOCKS']) {
    if (!on(name)) continue;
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

const isDictionary = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const ownBypass = dict => ({ entries: stringList(dict.ExceptionsList), simpleHosts: dict.ExcludeSimpleHostnames === '1', globs: 'mac' });

/**
 * `scutil --proxy`. The top-level dictionary is the primary network
 * service's settings and applies to every host outside the per-domain
 * entries of `__SUPPLEMENTAL__` (e.g. a VPN's; the domain is under
 * `__MATCH_DOMAIN__`, the value of `kSCPropNetProxiesSupplementalMatchDomain`).
 * `__SCOPED__` holds each network interface's own settings; an ordinary
 * request uses the top level, so those equal to it are dropped and the rest
 * are kept as `scoped`: where the top level would send a host direct but
 * one of them would not, the route cannot be worked out. A per-domain entry
 * without its own bypass list is marked `inherited`: whether the top-level
 * list applies to it is not documented, so it reads as unsure where it
 * would matter.
 */
function fromScutil(text) {
  const root = parseScutil(text);
  if (!root) return UNREADABLE;
  const bypass = ownBypass(root);
  let settings = macConfig(root, bypass);
  const supplemental = root.__SUPPLEMENTAL__;
  if (supplemental !== undefined) {
    if (!Array.isArray(supplemental) || !supplemental.every(isDictionary)) return UNREADABLE;
    const domains = supplemental.map(entry => ({
      // An entry whose domain cannot be read may cover any host.
      domain: typeof entry.__MATCH_DOMAIN__ === 'string' ? entry.__MATCH_DOMAIN__ : null,
      config: macConfig(entry, 'ExceptionsList' in entry || 'ExcludeSimpleHostnames' in entry
        ? ownBypass(entry) : { ...bypass, inherited: true }),
    }));
    if (domains.length) settings = { ...settings, domains };
  }
  const interfaces = root.__SCOPED__;
  if (interfaces !== undefined) {
    if (!isDictionary(interfaces) || !Object.values(interfaces).every(isDictionary)) return UNREADABLE;
    const top = JSON.stringify(macConfig(root, bypass));
    const scoped = Object.values(interfaces).map(dict => macConfig(dict, ownBypass(dict)))
      .filter(config => config.kind !== 'none' && JSON.stringify(config) !== top);
    if (scoped.length) settings = { ...settings, scoped };
  }
  return settings;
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
  if (values.get('autoconfigurl')?.data.trim()) return PAC;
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
 * host; how macOS reads anything beyond an exact host and a leading `*.` is
 * not documented (a lone `*` there still sends Cursor's hosts through the
 * proxy, checked against the system's own answer in review), so for macOS
 * that counts as 'maybe', as does a macOS entry with spaces around it. A
 * scheme or a port in the entry is not interpreted.
 */
function entryMatch(raw, host, globs) {
  const entry = raw.trim().toLowerCase();
  if (!entry) return 'no';
  // Whether macOS trims an entry is not documented.
  if (globs === 'mac' && entry !== raw.toLowerCase()) return entryMatch(entry, host, globs) === 'no' ? 'no' : 'maybe';
  if (entry === '*') return globs === 'windows' ? 'sure' : 'maybe';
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

/**
 * Whether a per-domain entry's domain covers `host`. macOS compares it with
 * the end of the host name, ignoring case, at a label boundary; an empty
 * domain (or `.`) covers every host. Anything else that may cover it (a bare
 * suffix without the dot, a wildcard, a domain that cannot be read) is
 * 'maybe'.
 */
function domainMatch(host, raw) {
  if (typeof raw !== 'string') return 'maybe';
  const domain = raw.trim().toLowerCase().replace(/\.$/, '');
  if (!domain) return 'sure';
  if (!/^[a-z0-9._-]+$/.test(domain)) return looselyMatches(domain, host) ? 'maybe' : 'no';
  if (host === domain || host.endsWith(`.${domain}`)) return 'sure';
  return host.endsWith(domain) ? 'maybe' : 'no';
}

/** The settings that apply to `host`: a per-domain entry's, the top-level ones, or null when unsure. */
function configFor(host, settings) {
  const matches = [];
  for (const { domain, config } of settings.domains ?? []) {
    const match = domainMatch(host, domain);
    if (match === 'maybe') return null;
    if (match === 'sure') matches.push(config);
  }
  if (!matches.length) return settings;
  // Two entries for one host: which one the system picks is not documented.
  return matches.every(config => JSON.stringify(config) === JSON.stringify(matches[0])) ? matches[0] : null;
}

/** Whether any proxy or PAC is configured at all, per-domain and per-interface settings included. */
export function systemProxyInUse(settings) {
  return settings.kind !== 'none' || (settings.domains ?? []).some(({ config }) => config.kind !== 'none')
    || Boolean(settings.scoped?.length);
}

/**
 * The route a request for `scheme` (`https` / `http`) to `host` takes:
 *   { route: 'proxy', proxy } | { route: 'direct' } -- no proxy for its
 *     scheme, or its host surely on the bypass list;
 *   { route: 'stop', reason } -- the system's choice cannot be worked out:
 *     'pac', 'autoDiscovery', 'unreadable', 'bypassUnsure' (the bypass list
 *     may or may not cover it), 'domainUnsure' (a per-domain setting may or
 *     may not apply), 'scopedUnsure' (the top level sends it direct, a
 *     network interface's own settings would not).
 */
export function systemProxyRouteFor(scheme, host, settings) {
  const name = String(host).toLowerCase().replace(/^\[|\]$/g, '');
  const route = routeIn(scheme, name, settings);
  if (route.route === 'direct' && route.config === settings
      && (settings.scoped ?? []).some(config => routeIn(scheme, name, config).route !== 'direct')) {
    return { route: 'stop', reason: 'scopedUnsure' };
  }
  delete route.config;
  return route;
}

/** The route in `settings` alone, with the config it came from. */
function routeIn(scheme, name, settings) {
  const config = configFor(name, settings);
  if (!config) return { route: 'stop', reason: 'domainUnsure' };
  const route = routeInConfig(scheme, name, config);
  route.config = config;
  return route;
}

function routeInConfig(scheme, name, config) {
  if (config.kind === 'none') return { route: 'direct' };
  if (config.kind !== 'fixed') return { route: 'stop', reason: config.kind };
  const proxy = config.proxies[scheme];
  if (!proxy) return { route: 'direct' };
  let bypass = systemProxyBypass(name, config.bypass);
  // A per-domain entry without its own list: the top-level one may or may not apply.
  if (config.bypass.inherited && bypass === 'sure') bypass = 'maybe';
  if (bypass === 'sure') return { route: 'direct' };
  return bypass === 'maybe' ? { route: 'stop', reason: 'bypassUnsure' } : { route: 'proxy', proxy };
}

/** `systemProxyRouteFor()` for a URL; one that is not http(s) cannot be worked out. */
export function systemProxyRoute(url, settings) {
  let target;
  try {
    target = new URL(url);
  } catch {
    return { route: 'stop', reason: 'unreadable' };
  }
  const scheme = { 'https:': 'https', 'http:': 'http' }[target.protocol];
  return scheme ? systemProxyRouteFor(scheme, target.hostname, settings) : { route: 'stop', reason: 'unreadable' };
}
