// Cursor in a terminal or the background service follows the system proxy
// (#218, plan B approved by the maintainer 2026-12-14). Synthetic tokens, a
// temporary HOME and local stand-ins only: cursor.com is a local HTTPS server
// under the made-up name of the test certificate, which only the stand-in
// proxies can reach (a direct attempt cannot even resolve it); api2.cursor.sh
// is a loopback server. The machine's own proxy settings are never read or
// changed: `VIBE_USAGE_SYSTEM_PROXY=scutil:<file>` / `reg:<file>` hands the CLI
// a recorded answer of `scutil --proxy` / `reg query`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { systemProxyBypass, systemProxyConfigFor, systemProxyConfigured, systemProxyRoute, systemProxySettings } from '../src/system-proxy.js';
import { proxyFetch } from '../src/proxy-tunnel.js';
import { cursorCredential, cursorRoute, writeStoredCursorLogin } from '../src/cursor-login.js';
import { PROXY_SKIP_NOTICE_PREFIX, cursorAccountLabel } from '../src/parsers/cursor.js';
import { classifyWarning } from '../src/warning-codes.js';
import { fetchQuotaProducts } from '../src/quotas/registry.js';
import { deadPort as closedPort } from '../test-support/proxy-stand-ins.js';

// A PAC address nothing serves: since #261 the CLI reads it, so it is a port
// taken and let go, never a fixed one something might listen on.
const CLOSED_PAC = `http://127.0.0.1:${await closedPort()}/proxy.pac`;

const FIXTURE = new URL('./fixtures/proxy-tunnel/', import.meta.url);
// The only name the test certificate is valid for; `.invalid` never resolves.
const WEB_HOST = 'tunnel-target.vibe-usage-proxy-test.invalid';
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(ROOT, 'bin', 'vibe-usage.js');
const USER = 'auth0|proxy-user';
const DAY = 24 * 60 * 60 * 1000;
const tokenFor = (expiresInMs, nonce) => `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({
  sub: USER, exp: Math.floor((Date.now() + expiresInMs) / 1000), nonce })).toString('base64url')}.sig`;
const TOKEN = tokenFor(60 * DAY, 'current');
// Cursor's usage rows (one three hours ago unless a test adds more), each
// returned only to an export range that holds it.
const ROW_AT = Date.now() - 3 * 60 * 60 * 1000;
const CSV = (rows, start = 0, end = Infinity) => [
  'Date,Model,Input (w/ Cache Write),Input (w/o Cache Write),Cache Read,Output Tokens',
  ...rows.filter(row => row.at >= start && row.at <= end)
    .map(row => `${new Date(row.at).toISOString()},${row.model},10,20,30,40`),
].join('\n');

function tempDir(t, prefix = 'vbu-system-proxy-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// --- Recorded answers ---------------------------------------------------------

/** The keys of one macOS proxy dictionary, indented to `depth`. */
function proxyKeys(depth, { http: web, https: secure, socks, pac = false, discovery = false, exceptions, simple, domain } = {}) {
  const pad = '  '.repeat(depth);
  const lines = [];
  if (exceptions) lines.push(`${pad}ExceptionsList : <array> {`, ...exceptions.map((entry, i) => `${pad}  ${i} : ${entry}`), `${pad}}`);
  if (simple !== undefined) lines.push(`${pad}ExcludeSimpleHostnames : ${simple ? 1 : 0}`);
  lines.push(`${pad}FTPPassive : 1`);
  for (const [name, server] of [['HTTP', web], ['HTTPS', secure]]) {
    lines.push(`${pad}${name}Enable : ${server ? 1 : 0}`);
    if (server) lines.push(`${pad}${name}Port : ${server.split(':').pop()}`, `${pad}${name}Proxy : ${server.split(':')[0]}`);
  }
  if (discovery) lines.push(`${pad}ProxyAutoDiscoveryEnable : 1`);
  lines.push(`${pad}ProxyAutoConfigEnable : ${pac ? 1 : 0}`);
  if (pac) lines.push(`${pad}ProxyAutoConfigURLString : ${CLOSED_PAC}`);
  lines.push(`${pad}SOCKSEnable : ${socks ? 1 : 0}`);
  if (socks) lines.push(`${pad}SOCKSPort : ${socks.split(':').pop()}`, `${pad}SOCKSProxy : ${socks.split(':')[0]}`);
  // The key of kSCPropNetProxiesSupplementalMatchDomain, as scutil prints it.
  if (domain !== undefined) lines.push(`${pad}__MATCH_DOMAIN__ : ${domain}`);
  return lines;
}

/**
 * `scutil --proxy` as macOS prints it (keys sorted): the top-level settings,
 * per-interface copies under __SCOPED__ (`scoped`: one entry per network
 * service), and per-domain settings under __SUPPLEMENTAL__ (`supplemental`).
 */
function scutil({ exceptions = [], simple = false, scoped = { en0: { exceptions: ['scoped-only.example'] } }, supplemental, ...top } = {}) {
  const lines = ['<dictionary> {', ...proxyKeys(1, { ...top, exceptions: exceptions.length ? exceptions : undefined, simple })];
  lines.push('  __SCOPED__ : <dictionary> {');
  for (const [name, keys] of Object.entries(scoped)) lines.push(`    ${name} : <dictionary> {`, ...proxyKeys(3, keys), '    }');
  lines.push('  }');
  if (supplemental) {
    lines.push('  __SUPPLEMENTAL__ : <array> {');
    supplemental.forEach((keys, i) => lines.push(`    ${i} : <dictionary> {`, ...proxyKeys(3, keys), '    }'));
    lines.push('  }');
  }
  lines.push('}');
  return `${lines.join('\n')}\n`;
}

/** `reg query "HKCU\...\Internet Settings"` as Windows prints it; `enable: null` leaves ProxyEnable out. */
function reg({ enable = true, server, override, pac } = {}) {
  const lines = ['', 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    '    DisableCachingOfSSLPages    REG_DWORD    0x0',
    '    User Agent    REG_SZ    Mozilla/4.0 (compatible; MSIE 8.0; Win32)'];
  if (enable !== null) lines.push(`    ProxyEnable    REG_DWORD    ${enable ? '0x1' : '0x0'}`);
  if (server !== undefined) lines.push(`    ProxyServer    REG_SZ    ${server}`);
  if (override !== undefined) lines.push(`    ProxyOverride    REG_SZ    ${override}`);
  if (pac) lines.push(`    AutoConfigURL    REG_SZ    ${pac}`);
  lines.push('    EnableNegotiate    REG_DWORD    0x1', '',
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\\5.0', '');
  return lines.join('\r\n');
}

/** One macOS proxy dictionary as `scutil` prints it. */
const dictionary = (keys = {}) => `${['<dictionary> {', ...proxyKeys(1, keys), '}'].join('\n')}\n`;
/** `scutil --proxy <host>`: the system's own match for that host, one `proxy #n` per matching dictionary. */
const answer = (host, ...dicts) => `server = ${host}\n${dicts.map((dict, i) => `\nproxy #${i + 1}\n${dict}`).join('')}`;
// `scutil --proxy cursor.com` as recorded on macOS 27.0.1 without a proxy.
const RECORDED_NONE = 'server = cursor.com\n\nproxy #1\n<dictionary> {\n  HTTPEnable : 0\n  HTTPSEnable : 0\n'
  + '  ProxyAutoConfigEnable : 0\n  SOCKSEnable : 0\n}\n';
// `scutil --proxy cursor.com` and `scutil --proxy` as recorded on macOS 27.0.1
// where the system cannot read its proxy settings (#265).
const RECORDED_SANDBOXED = 'server = cursor.com\n\nproxy #1\n<dictionary> {\n}\n';
const RECORDED_SANDBOXED_TOP = '<dictionary> {\n}\n';
// `scutil --proxy cursor.com` on GitHub's macOS 26 runner (2026-12-16), whose
// proxy settings were never touched: the defaults, not a single switch. No proxy.
const RECORDED_PRISTINE = 'server = cursor.com\n\nproxy #1\n<dictionary> {\n  ExceptionsList : <array> {\n    0 : *.local\n'
  + '    1 : 169.254/16\n  }\n  FTPPassive : 1\n}\n';

// `show State:/Network/Global/Proxies` piped to `scutil`, asked after an empty
// answer (#265): in a sandbox denied configd (recorded on macOS 27.0.1, also in
// Codex's `:read-only` / `:workspace` sandboxes, exit code 0), where the global
// key is missing, and where only per-interface settings exist (a full-tunnel VPN
// as the primary service; `scutil --proxy <host>` then answers an empty
// dictionary, byte for byte RECORDED_SANDBOXED).
const STORE_DENIED = '  Permission denied\n  Permission denied\n';
const STORE_NO_KEY = '  No such key\n';
const STORE_SCOPED_ONLY = '<dictionary> {\n  __SCOPED__ : <dictionary> {\n    utun4 : <dictionary> {\n      ExceptionsList : <array> {\n'
  + '        0 : *.local\n      }\n      FTPPassive : 1\n    }\n  }\n}\n';

/**
 * macOS settings with `answers` (host → text, or a function of the host) as
 * the system's, and `store` as the dynamic store's answer (none: the query
 * fails); every call recorded.
 */
function macSystem(answers, { store } = {}) {
  const calls = [];
  const settings = systemProxySettings({ platform: 'darwin', env: {}, run: (file, args) => {
    calls.push([file, ...args]);
    if (!args.length) {
      if (store === undefined) throw new Error('scutil failed');
      return store;
    }
    const text = typeof answers === 'function' ? answers(args[1]) : answers[args[1]] ?? answers.default;
    if (text === undefined) throw new Error('scutil failed');
    return text;
  } });
  return { settings, calls };
}
const mac = (text, host = 'cursor.com') => systemProxyConfigFor(`https://${host}/`, macSystem(() => text).settings);

// `reg` exits 1 when a key does not exist.
const NO_KEY = () => { throw Object.assign(new Error('Command failed: reg query'), { status: 1, signal: null }); };
const win = text => systemProxySettings({ platform: 'win32', env: {}, run: (file, [, key]) => (key.includes('Policies') ? NO_KEY() : text) });

test('macOS: the system answers per host; the secure web proxy for https, else SOCKS; a web proxy alone leaves https direct', () => {
  const exceptions = ['192.168.0.0/16', '10.0.0.0/8', '127.0.0.1', 'localhost', '*.local'];
  // ClashX / Clash Verge "system proxy": one mixed port for all three.
  assert.deepEqual(mac(answer('cursor.com', dictionary({ http: '127.0.0.1:7890', https: '127.0.0.1:7890', socks: '127.0.0.1:7890', exceptions, simple: true }))), {
    kind: 'fixed',
    proxies: { https: 'http://127.0.0.1:7890', http: 'http://127.0.0.1:7890' },
    bypass: { entries: exceptions, simpleHosts: true, globs: 'mac' },
  });
  assert.deepEqual(mac(answer('cursor.com', dictionary({ socks: '127.0.0.1:7891' }))).proxies,
    { https: 'socks5://127.0.0.1:7891', http: 'socks5://127.0.0.1:7891' });
  assert.deepEqual(mac(answer('cursor.com', dictionary({ http: '10.0.0.2:3128' }))).proxies, { https: null, http: 'http://10.0.0.2:3128' });
  assert.deepEqual(mac(answer('cursor.com', dictionary({ https: 'proxy.example:8443', socks: '127.0.0.1:1080' }))).proxies,
    { https: 'http://proxy.example:8443', http: 'socks5://127.0.0.1:1080' });
  assert.deepEqual(mac(answer('cursor.com', '<dictionary> {\n  HTTPSEnable : 1\n  HTTPSPort : 7890\n  HTTPSProxy : ::1\n}\n')).proxies,
    { https: 'http://[::1]:7890', http: null });
  // Asked as `scutil --proxy <host>`, once per host within one decision.
  const { settings, calls } = macSystem(host => answer(host, dictionary({ https: '127.0.0.1:7890' })));
  systemProxyRoute('https://cursor.com/a', settings);
  systemProxyRoute('https://CURSOR.com/b', settings);
  systemProxyRoute('https://api2.cursor.sh/', settings);
  assert.deepEqual(calls, [['/usr/sbin/scutil', '--proxy', 'cursor.com'], ['/usr/sbin/scutil', '--proxy', 'api2.cursor.sh']]);
});

test('macOS: PAC, automatic discovery, nothing, and answers that cannot be read', () => {
  // PAC wins even with a fixed proxy also switched on.
  assert.equal(mac(answer('cursor.com', dictionary({ https: '127.0.0.1:7890', pac: true }))).kind, 'pac');
  assert.equal(mac(answer('cursor.com', dictionary({ discovery: true }))).kind, 'autoDiscovery');
  assert.deepEqual(mac(RECORDED_NONE), { kind: 'none' });
  // Settings never touched: the defaults without a single switch (#265 must not read this as unreadable).
  assert.deepEqual(mac(RECORDED_PRISTINE), { kind: 'none' });
  // Only some of the switches: the missing ones are off.
  assert.deepEqual(mac(answer('cursor.com', '<dictionary> {\n  HTTPSEnable : 0\n}\n')), { kind: 'none' });
  assert.equal(mac(answer('cursor.com', '<dictionary> {\n  HTTPSEnable : 1\n  HTTPSPort : 7890\n  HTTPSProxy : 127.0.0.1\n}\n')).kind, 'fixed');
  // On, but without a usable address: unreadable, never "none".
  for (const text of [
    answer('cursor.com', '<dictionary> {\n  HTTPSEnable : 1\n  HTTPSProxy : 127.0.0.1\n}\n'),
    answer('cursor.com', '<dictionary> {\n  HTTPSEnable : 1\n  HTTPSPort : 7890\n  HTTPSProxy :\n}\n'),
    answer('cursor.com', '<dictionary> {\n  HTTPSEnable : 1\n'),
    'server = cursor.com\n', // no dictionary
    'No matching proxy configurations\n',
    answer('another.example', dictionary({})), // not the host asked about
    'Proxy settings unavailable',
    // A switch that is neither 0 nor 1: the system reads any other number or a boolean as on.
    answer('cursor.com', '<dictionary> {\n  HTTPSEnable : 2\n  HTTPSPort : 7890\n  HTTPSProxy : 127.0.0.1\n}\n'),
    answer('cursor.com', '<dictionary> {\n  SOCKSEnable : -1\n  SOCKSPort : 1080\n  SOCKSProxy : 127.0.0.1\n}\n'),
    answer('cursor.com', '<dictionary> {\n  ProxyAutoConfigEnable : TRUE\n}\n'),
  ]) assert.equal(mac(text).kind, 'unreadable', text);
  assert.equal(mac(answer('cursor.com', '<dictionary> {\n  HTTPSEnable : 1 \n  HTTPSPort : 7890\n  HTTPSProxy : 127.0.0.1\n}\n')).kind, 'fixed');
  assert.equal(systemProxyConfigFor('https://cursor.com/', macSystem({}).settings).kind, 'unreadable', 'scutil failed');
  assert.deepEqual(systemProxySettings({ platform: 'linux', env: {}, run: () => assert.fail('not asked') }), { kind: 'none' });
});

test('macOS: an empty answer is unreadable only where the system cannot read its settings (#265)', () => {
  const macWith = (store, text) => systemProxyConfigFor('https://cursor.com/', macSystem(() => text, { store }).settings);
  const empty = '<dictionary> {\n}\n';
  // A sandbox denied the network configuration service: the store says so (or
  // cannot be asked at all). One empty dictionary among several is enough.
  for (const store of [STORE_DENIED, undefined, 'something else\n', '<dictionary> {\n  HTTPEnable : 0\n']) {
    for (const text of [RECORDED_SANDBOXED, RECORDED_SANDBOXED_TOP, answer('cursor.com', dictionary({}), empty),
      answer('cursor.com', empty, dictionary({ https: '127.0.0.1:7890' }))]) {
      assert.deepEqual(macWith(store, text), { kind: 'unreadable' }, `${store} ${text}`);
    }
  }
  assert.deepEqual(systemProxyRoute('https://cursor.com/', macSystem(() => RECORDED_SANDBOXED, { store: STORE_DENIED }).settings),
    { route: 'stop', reason: 'unreadable' });
  assert.equal(cursorRoute(CURSOR_URLS, { env: {},
    systemProxy: () => macSystem(host => answer(host, empty), { store: STORE_DENIED }).settings }).block.reason, 'systemProxyUnreadable');
  // The system can read its settings and none applies (a full-tunnel VPN as
  // the primary service, no global key): no proxy, direct through the VPN.
  for (const store of [STORE_NO_KEY, STORE_SCOPED_ONLY]) {
    assert.deepEqual(macWith(store, RECORDED_SANDBOXED), { kind: 'none' }, store);
    assert.deepEqual(macWith(store, RECORDED_SANDBOXED_TOP), { kind: 'none' }, store);
    assert.deepEqual(cursorRoute(CURSOR_URLS, { env: {}, systemProxy: () => macSystem(host => answer(host, empty), { store }).settings }), {});
  }
  // Readable, one empty among dictionaries that differ: which applies cannot be told.
  assert.deepEqual(macWith(STORE_NO_KEY, answer('cursor.com', empty, dictionary({ https: '127.0.0.1:7890' }))),
    { kind: 'unsure', reason: 'domainUnsure' });
  // "No proxy" from an empty answer is never kept: the next request asks the
  // system again (no network yet at the start of a sync, the proxy back a few
  // seconds later). An answer with keys is kept for the decision.
  const answers = { 'cursor.com': answer('cursor.com', empty) };
  const asked = macSystem(answers, { store: STORE_NO_KEY });
  assert.deepEqual(systemProxyRoute('https://cursor.com/', asked.settings), { route: 'direct' });
  answers['cursor.com'] = answer('cursor.com', dictionary({ https: '127.0.0.1:7890' }));
  assert.deepEqual(systemProxyRoute('https://cursor.com/', asked.settings), { route: 'proxy', proxy: 'http://127.0.0.1:7890' });
  answers['cursor.com'] = answer('cursor.com', empty);
  assert.deepEqual(systemProxyRoute('https://cursor.com/', asked.settings), { route: 'proxy', proxy: 'http://127.0.0.1:7890' }, 'kept');
  assert.deepEqual(asked.calls.map(call => call.length), [3, 1, 3], 'scutil per host, the store only after the empty answer');
  // The same holds where several matching dictionaries agree on "no proxy".
  const twice = macSystem(() => answer('cursor.com', empty, dictionary({})), { store: STORE_NO_KEY });
  systemProxyRoute('https://cursor.com/', twice.settings);
  systemProxyRoute('https://cursor.com/', twice.settings);
  assert.equal(twice.calls.filter(call => call.length === 3).length, 2);
  const pristine = macSystem(host => RECORDED_PRISTINE.replace('cursor.com', host));
  assert.deepEqual(cursorRoute(CURSOR_URLS, { env: {}, systemProxy: () => pristine.settings }), {});
  assert.equal(pristine.calls.filter(call => call.length === 1).length, 0, 'settings never touched: an answer, the store not asked');
  assert.deepEqual(macWith(undefined, RECORDED_PRISTINE), { kind: 'none' });
  // The apps' check (`scutil --proxy` alone): an empty answer counts as a
  // proxy only where the store cannot be read, so a stored sign-in is not sent.
  const configured = (text, store) => systemProxyConfigured({ platform: 'darwin', env: {},
    run: (file, args) => { if (args.length) return text; if (store === undefined) throw new Error('scutil failed'); return store; } });
  assert.equal(configured(RECORDED_SANDBOXED_TOP, STORE_DENIED), true);
  assert.equal(configured(RECORDED_SANDBOXED_TOP, undefined), true);
  assert.equal(configured(RECORDED_SANDBOXED_TOP, STORE_NO_KEY), false);
  assert.equal(configured(RECORDED_SANDBOXED_TOP, STORE_SCOPED_ONLY), false);
  assert.equal(configured('<dictionary> {\n  HTTPEnable : 0\n  HTTPSEnable : 0\n  ProxyAutoConfigEnable : 0\n  SOCKSEnable : 0\n}\n'), false);
  assert.equal(configured(RECORDED_PRISTINE.replace(/^[^<]*/, '')), false, 'settings never touched');
  assert.equal(configured('<dictionary> {\n  HTTPSEnable : 0\n}\n'), false, 'some of the switches');
  assert.equal(configured(scutil({ https: '127.0.0.1:7890' })), true);
});

test('macOS: per-domain settings come with the system\'s own answer for the host', () => {
  // Only Cursor's domain has a proxy (e.g. a VPN's per-domain entry): the
  // system answers with that entry for cursor.com, the primary service's
  // settings for the rest (the case review found going direct).
  const vpn = dictionary({ https: '127.0.0.1:7890' });
  const { settings } = macSystem({ 'cursor.com': answer('cursor.com', vpn), 'api2.cursor.sh': answer('api2.cursor.sh', dictionary({})) });
  assert.deepEqual(systemProxyRoute('https://cursor.com/api', settings), { route: 'proxy', proxy: 'http://127.0.0.1:7890' });
  assert.deepEqual(systemProxyRoute('https://api2.cursor.sh/', settings), { route: 'direct' });
  // The matched entry's own bypass list counts, not the primary service's
  // (checked against the system's own answer in review).
  assert.deepEqual(mac(answer('cursor.com', dictionary({ https: '127.0.0.1:7890', exceptions: ['other.example'] }))).bypass.entries,
    ['other.example']);
  // Spaces around a bypass entry, as `scutil` prints them, are kept: whether
  // macOS trims them is not documented.
  const spaced = 'server = cursor.com\n\nproxy #1\n<dictionary> {\n  ExceptionsList : <array> {\n    0 : cursor.com \n  }\n'
    + '  HTTPSEnable : 1\n  HTTPSPort : 7890\n  HTTPSProxy : 127.0.0.1\n}\n';
  assert.deepEqual(mac(spaced).bypass.entries, ['cursor.com ']);
  assert.deepEqual(systemProxyRoute('https://cursor.com/', macSystem(() => spaced).settings), { route: 'stop', reason: 'bypassUnsure' });
  // Several matching dictionaries: the same ones are used; different ones cannot be told apart.
  assert.equal(mac(answer('cursor.com', vpn, vpn)).kind, 'fixed');
  assert.deepEqual(mac(answer('cursor.com', vpn, dictionary({ socks: '127.0.0.1:1080' }))), { kind: 'unsure', reason: 'domainUnsure' });
  assert.deepEqual(systemProxyRoute('https://cursor.com/', macSystem(() => answer('cursor.com', vpn, dictionary({}))).settings),
    { route: 'stop', reason: 'domainUnsure' });
});

test('macOS: an answer without the host line is read as the top level, and any sign of other proxy settings stops it', () => {
  // Plain `scutil --proxy` output (a scutil that ignored the host).
  assert.equal(mac(scutil({ https: '127.0.0.1:7890' })).proxies.https, 'http://127.0.0.1:7890');
  assert.deepEqual(mac(scutil({})), { kind: 'none' });
  // Per-domain entries that would proxy (as `scutil -d --proxy` shows them).
  assert.deepEqual(mac(scutil({ supplemental: [{ domain: 'corp.example', https: '10.8.0.1:3128' }] })), { kind: 'unsure', reason: 'domainUnsure' });
  assert.deepEqual(mac(scutil({ supplemental: [{ domain: 'corp.example' }] })), { kind: 'none' }, 'no proxy in it');
  const oddSwitch = scutil({}).replace(/}\n$/, '  __SUPPLEMENTAL__ : <array> {\n    0 : <dictionary> {\n      HTTPSEnable : -1\n'
    + '      HTTPSPort : 3128\n      HTTPSProxy : 10.8.0.1\n      __MATCH_DOMAIN__ : corp.example\n    }\n  }\n}\n');
  assert.deepEqual(mac(oddSwitch), { kind: 'unsure', reason: 'domainUnsure' }, 'a switch that is not plainly off counts');
  // Per-interface or per-service settings that differ and would proxy.
  assert.deepEqual(mac(scutil({ scoped: { en0: {}, en1: { https: '127.0.0.1:7890' } } })), { kind: 'unsure', reason: 'scopedUnsure' });
  const services = scutil({}).replace(/}\n$/, '  __SERVICES__ : <dictionary> {\n    A1B2 : <dictionary> {\n      HTTPSEnable : 1\n'
    + '      HTTPSPort : 8080\n      HTTPSProxy : 10.0.0.1\n    }\n  }\n}\n');
  assert.deepEqual(mac(services), { kind: 'unsure', reason: 'scopedUnsure' });
  // Interfaces equal to the top level, or without a proxy: the top level.
  assert.equal(mac(scutil({ https: '127.0.0.1:7890', scoped: { en0: { https: '127.0.0.1:7890' }, en1: { https: '127.0.0.1:7890' } } })).kind, 'fixed');
  assert.deepEqual(mac(scutil({ scoped: { en0: {}, utun4: {} } })), { kind: 'none' });
  assert.equal(cursorRoute(CURSOR_URLS, { env: {}, systemProxy: () => macSystem(() => scutil({ scoped: { en1: { https: '127.0.0.1:1' } } })).settings })
    .block.reason, 'systemProxyScopedUnsure');
});

// Runs only on GitHub's macOS runners (or with VIBE_USAGE_STRICT_SCUTIL=1):
// it warns when a macOS release prints answers this reader cannot read in an
// ordinary session. A developer's own machine is never read.
const READS_OWN_SCUTIL = process.platform === 'darwin' && (Boolean(process.env.GITHUB_ACTIONS) || process.env.VIBE_USAGE_STRICT_SCUTIL === '1');
test('macOS: this machine\'s own `scutil --proxy cursor.com` reads (read-only)', { skip: !READS_OWN_SCUTIL && 'GitHub macOS runners only' }, () => {
  const text = execFileSync('/usr/sbin/scutil', ['--proxy', 'cursor.com'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(text.split('\n')[0], 'server = cursor.com');
  const config = systemProxyConfigFor('https://cursor.com/', systemProxySettings({ platform: 'darwin', env: {} }));
  assert.notEqual(config.kind, 'unreadable', text);
});

test('Windows: one address for every scheme, or one per scheme with SOCKS for the rest', () => {
  assert.deepEqual(win(reg({ server: '127.0.0.1:7890', override: 'localhost;127.*;10.*;172.16.*;192.168.*;<local>' })), {
    kind: 'fixed',
    proxies: { https: 'http://127.0.0.1:7890', http: 'http://127.0.0.1:7890' },
    bypass: { entries: ['localhost', '127.*', '10.*', '172.16.*', '192.168.*'], simpleHosts: true, globs: 'windows' },
  });
  assert.deepEqual(win(reg({ server: 'http=127.0.0.1:8080;https=127.0.0.1:8443;ftp=127.0.0.1:2121;gopher=127.0.0.1:70' })).proxies,
    { https: 'http://127.0.0.1:8443', http: 'http://127.0.0.1:8080' });
  assert.deepEqual(win(reg({ server: 'http=127.0.0.1:8080;socks=127.0.0.1:1080' })).proxies,
    { https: 'socks5://127.0.0.1:1080', http: 'http://127.0.0.1:8080' });
  assert.deepEqual(win(reg({ server: 'socks=127.0.0.1' })).proxies,
    { https: 'socks5://127.0.0.1:1080', http: 'socks5://127.0.0.1:1080' });
  assert.deepEqual(win(reg({ server: 'http=proxy.corp' })).proxies, { https: null, http: 'http://proxy.corp:80' });
  assert.deepEqual(win(reg({ server: 'http://proxy.corp:3128' })).proxies,
    { https: 'http://proxy.corp:3128', http: 'http://proxy.corp:3128' });
  assert.equal(win(reg({ server: '[::1]:7890' })).proxies.https, 'http://[::1]:7890');
  assert.deepEqual(win(reg({ server: '127.0.0.1:7890' })).bypass, { entries: [], simpleHosts: false, globs: 'windows' });
});

test('Windows: PAC, off, unreadable values, the machine-wide policy, a failed query', () => {
  assert.equal(win(reg({ server: '127.0.0.1:7890', pac: CLOSED_PAC })).kind, 'pac');
  assert.equal(win(reg({ enable: false, pac: CLOSED_PAC })).kind, 'pac');
  assert.deepEqual(win(reg({ enable: false, server: '127.0.0.1:7890' })), { kind: 'none' });
  assert.deepEqual(win(reg({ enable: null })), { kind: 'none' });
  for (const server of [undefined, '', 'https=https://127.0.0.1:1', 'http=a:1=2', '127.0.0.1:7890 10.0.0.1:1',
    '127.0.0.1:99999', 'socks5://127.0.0.1:1080',
    // A scheme name the Windows dialog never writes is not "no proxy for https".
    'http=127.0.0.1:8080;wss=127.0.0.1:8443', 'secure=127.0.0.1:8443']) {
    assert.equal(win(reg({ server })).kind, 'unreadable', String(server));
  }
  assert.equal(win('').kind, 'unreadable');
  // ProxySettingsPerUser = 0: the machine's settings, not the user's.
  const settingsWith = policy => systemProxySettings({ platform: 'win32', env: {}, run: (file, [, key]) => {
    if (key.includes('Policies')) return policy();
    return key.startsWith('HKLM') ? reg({ server: '10.1.1.1:8080' }) : reg({ enable: false });
  } });
  assert.equal(settingsWith(() => '    ProxySettingsPerUser    REG_DWORD    0x0').proxies.https, 'http://10.1.1.1:8080');
  assert.deepEqual(settingsWith(() => '    ProxySettingsPerUser    REG_DWORD    0x1'), { kind: 'none' });
  assert.deepEqual(settingsWith(NO_KEY), { kind: 'none' }, 'no policy key: per user');
  // The policy query itself failed: it cannot tell which settings apply.
  for (const failure of [{ code: 'ETIMEDOUT', signal: 'SIGTERM', status: null }, { code: 'ENOENT' }, { status: 5, signal: null }]) {
    assert.equal(settingsWith(() => { throw Object.assign(new Error('reg'), failure); }).kind, 'unreadable', JSON.stringify(failure));
  }
  assert.equal(systemProxySettings({ platform: 'win32', env: {}, run: () => { throw new Error('reg failed'); } }).kind, 'unreadable');
  // The apps' check keeps its 2026-11-25 reading (a failed policy query = per user).
  assert.equal(systemProxyConfigured({ platform: 'win32', env: {}, run: (file, [, key]) => {
    if (key.includes('Policies')) throw Object.assign(new Error('reg'), { code: 'ETIMEDOUT' });
    return reg({ enable: false });
  } }), false);
});

test('the test hook hands over a recorded answer; 0 / 1 keep their meaning', t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'scutil.txt'), scutil({ https: '127.0.0.1:7890' }));
  writeFileSync(join(dir, 'reg.txt'), reg({ server: '127.0.0.1:7891' }));
  const hosts = join(dir, 'hosts');
  mkdirSync(hosts);
  writeFileSync(join(hosts, 'cursor.com'), answer('cursor.com', dictionary({ https: '127.0.0.1:7892' })));
  writeFileSync(join(hosts, 'default'), dictionary({}));
  const hooked = value => systemProxySettings({ platform: 'linux', env: { VIBE_USAGE_SYSTEM_PROXY: value },
    run: () => assert.fail('the system is not asked') });
  const config = (value, url = 'https://cursor.com/') => systemProxyConfigFor(url, hooked(value));
  assert.equal(config(`scutil:${join(dir, 'scutil.txt')}`).proxies.https, 'http://127.0.0.1:7890');
  assert.equal(config(`scutil:${hosts}`).proxies.https, 'http://127.0.0.1:7892');
  assert.deepEqual(config(`scutil:${hosts}`, 'https://api2.cursor.sh/'), { kind: 'none' });
  assert.equal(config(`scutil:${join(dir, 'missing')}`).kind, 'unreadable');
  assert.equal(hooked(`reg:${join(dir, 'reg.txt')}`).proxies.https, 'http://127.0.0.1:7891');
  assert.equal(hooked(`reg:${join(dir, 'missing.txt')}`).kind, 'unreadable');
  assert.deepEqual(hooked('0'), { kind: 'none' });
  assert.deepEqual(hooked('1'), { kind: 'unreadable' });
  // The apps' check reads the same hook.
  assert.equal(systemProxyConfigured({ platform: 'linux', env: { VIBE_USAGE_SYSTEM_PROXY: `reg:${join(dir, 'reg.txt')}` } }), true);
  assert.equal(systemProxyConfigured({ platform: 'darwin', env: { VIBE_USAGE_SYSTEM_PROXY: '0' }, run: () => assert.fail() }), false);
});

// --- Which route a request takes ----------------------------------------------

const settingsWith = (entries, globs = 'mac', simpleHosts = false,
  proxies = { https: 'http://127.0.0.1:7890', http: 'http://127.0.0.1:7890' }) => ({ kind: 'fixed', proxies, bypass: { entries, simpleHosts, globs } });
const route = (url, settings) => {
  const answer = systemProxyRoute(url, settings);
  return answer.route === 'stop' ? `stop:${answer.reason}` : answer.route;
};
const CURSOR_URLS = ['https://cursor.com/api/dashboard/export-usage-events-csv', 'https://api2.cursor.sh/auth/poll'];

test('the bypass lists proxy tools write leave Cursor on the proxy', () => {
  const lists = [
    [['192.168.0.0/16', '10.0.0.0/8', '172.16.0.0/12', '127.0.0.1', 'localhost', '*.local', 'timestamp.apple.com',
      'sequoia.apple.com', 'seed-sequoia.siri.apple.com'], 'mac'], // ClashX
    [['*.local', '169.254/16'], 'mac'], // macOS default
    [['127.0.0.1', '192.168.0.0/16', '10.0.0.0/8', '172.16.0.0/12', 'localhost', '*.local', '*.crashlytics.com', '<local>'], 'mac'],
    [['localhost', '127.*', '10.*', '172.16.*', '172.17.*', '192.168.*', '*.cn'], 'windows'], // Clash for Windows, v2rayN
  ];
  for (const [entries, globs] of lists) {
    for (const url of CURSOR_URLS) {
      assert.deepEqual(systemProxyRoute(url, settingsWith(entries, globs)), { route: 'proxy', proxy: 'http://127.0.0.1:7890' }, url);
    }
  }
});

test('a host surely on the bypass list goes direct; one the readings disagree on is unsure', () => {
  assert.equal(route('https://cursor.com/', settingsWith(['cursor.com'])), 'direct');
  assert.equal(route('https://api2.cursor.sh/', settingsWith(['cursor.com'])), 'proxy');
  assert.equal(route('https://api2.cursor.sh/', settingsWith(['*.cursor.sh'])), 'direct');
  assert.equal(route('https://cursor.com/', settingsWith(['*'], 'windows')), 'direct');
  assert.equal(route('https://api2.cursor.sh/', settingsWith(['*cursor*'], 'windows')), 'direct');
  // macOS: a lone `*` covers nothing; the system still proxies Cursor's hosts with it.
  assert.equal(route('https://cursor.com/', settingsWith(['*'])), 'proxy');
  assert.equal(route('https://api2.cursor.sh/', settingsWith(['*', 'localhost'])), 'proxy');
  // A bare domain, a leading dot, `*.` over the domain itself, another
  // wildcard on macOS, a port or a scheme: the readings disagree.
  const unsure = 'stop:bypassUnsure';
  assert.equal(route('https://api2.cursor.sh/', settingsWith(['cursor.sh'])), unsure);
  assert.equal(route('https://cursor.com/', settingsWith(['.cursor.com'])), unsure);
  assert.equal(route('https://cursor.com/', settingsWith(['*.cursor.com'])), unsure);
  assert.equal(route('https://api2.cursor.sh/', settingsWith(['*cursor*'])), unsure);
  assert.equal(route('https://cursor.com/', settingsWith(['cursor.com:443'])), unsure);
  assert.equal(route('https://cursor.com/', settingsWith(['https://cursor.com'], 'windows')), unsure);
  // Whether macOS trims an entry is not documented; Windows splits and trims the list.
  assert.equal(route('https://cursor.com/', settingsWith([' cursor.com'])), unsure);
  assert.equal(route('https://cursor.com/', settingsWith(['cursor.com '])), unsure);
  assert.equal(route('https://cursor.com/', settingsWith([' other.example '])), 'proxy');
  assert.equal(route('https://cursor.com/', settingsWith([' cursor.com '], 'windows')), 'direct');
  assert.equal(route('https://cursor.com/', settingsWith(['notcursor.com', '.cursor.com.cn'])), 'proxy');
  // A sure entry wins over an unsure one.
  assert.equal(route('https://cursor.com/', settingsWith(['.cursor.com', 'cursor.com'])), 'direct');
  // IP literals and simple names.
  assert.equal(route('http://127.0.0.1:4000/', settingsWith(['127.0.0.0/8'])), 'direct');
  assert.equal(route('http://127.0.0.1:4000/', settingsWith(['10.0.0.0/8'])), 'proxy');
  assert.equal(route('http://127.0.0.1:4000/', settingsWith(['127.*'], 'windows')), 'direct');
  assert.equal(route('http://intranet/', settingsWith([], 'windows', true)), 'direct');
  assert.equal(systemProxyBypass('cursor.com', { entries: ['<local>'], simpleHosts: false, globs: 'mac' }), 'no');
  // No proxy for the scheme: direct, as the system sends it.
  assert.equal(route('https://cursor.com/', settingsWith([], 'mac', false, { https: null, http: 'http://127.0.0.1:1' })), 'direct');
});

test('cursorRoute: proxy variables first, then the system proxy; the apps keep their rule', () => {
  const at = settings => ({ systemProxy: () => settings });
  const fixed = settingsWith([]);
  assert.deepEqual(cursorRoute(CURSOR_URLS, { env: { HTTPS_PROXY: 'http://127.0.0.1:1' }, ...at({ kind: 'pac' }) }), {});
  assert.deepEqual(cursorRoute(CURSOR_URLS, { env: { ALL_PROXY: 'socks5://127.0.0.1:1' }, ...at({ kind: 'pac' }) }), {});
  assert.deepEqual(cursorRoute(CURSOR_URLS, { env: {}, ...at({ kind: 'none' }) }), {});
  assert.equal(typeof cursorRoute(CURSOR_URLS, { env: {}, ...at(fixed) }).fetch, 'function');
  for (const [kind, reason] of [['pac', 'systemProxyPac'], ['autoDiscovery', 'systemProxyAutoDiscovery'], ['unreadable', 'systemProxyUnreadable']]) {
    const { block } = cursorRoute(CURSOR_URLS, { env: {}, ...at({ kind }) });
    assert.equal(block.reason, reason);
    assert.match(block.message, /system proxy.*not sent.*HTTPS_PROXY/);
    assert.match(block.notice, /可在终端设置 HTTPS_PROXY，或交给桌面端同步/);
    assert.equal(classifyWarning(`cursor: ${PROXY_SKIP_NOTICE_PREFIX}${block.notice}，其他工具照常同步。`), 'proxy_unsupported');
  }
  assert.equal(cursorRoute(CURSOR_URLS, { env: {}, ...at(settingsWith(['cursor.sh'])) }).block.reason, 'systemProxyBypassUnsure');
  // Bun cannot host the tunnel: a proxied route stops, an all-direct one does not.
  assert.equal(cursorRoute(CURSOR_URLS, { env: {}, versions: { bun: '1.3.14' }, ...at(fixed) }).block.reason, 'systemProxyBun');
  assert.deepEqual(cursorRoute(CURSOR_URLS, { env: {}, versions: { bun: '1.3.14' }, ...at(settingsWith(['*'], 'windows')) }), {});
  // macOS: a lone `*` never sends Cursor direct.
  assert.equal(typeof cursorRoute(CURSOR_URLS, { env: {}, ...at(settingsWith(['*'])) }).fetch, 'function');
  // macOS, answered per host: no proxy for any of them, a proxy for one, several that differ.
  const perHost = answers => ({ systemProxy: () => macSystem(answers).settings });
  const proxied = dictionary({ https: '127.0.0.1:7890' });
  assert.deepEqual(cursorRoute(CURSOR_URLS, { env: {}, ...perHost(host => answer(host, dictionary({}))) }), {});
  assert.equal(typeof cursorRoute(CURSOR_URLS, { env: {},
    ...perHost({ 'cursor.com': answer('cursor.com', proxied), 'api2.cursor.sh': answer('api2.cursor.sh', dictionary({})) }) }).fetch, 'function');
  // Every host counts, not the first alone.
  assert.equal(typeof cursorRoute(CURSOR_URLS, { env: {},
    ...perHost({ 'cursor.com': answer('cursor.com', dictionary({})), 'api2.cursor.sh': answer('api2.cursor.sh', proxied) }) }).fetch, 'function');
  assert.equal(cursorRoute(CURSOR_URLS, { env: {}, ...perHost(host => answer(host, proxied, dictionary({ socks: '127.0.0.1:1' }))) })
    .block.reason, 'systemProxyDomainUnsure');
  // An environment proxy this process cannot follow still stops it first.
  assert.equal(cursorRoute(CURSOR_URLS, { env: {}, blockFor: () => ({ reason: 'socks' }), ...at(fixed) }).block.reason, 'socks');
  // Desktop apps hand the system proxy over as variables: unchanged since 2026-11-25.
  const notAsked = () => assert.fail('the apps never route by it');
  for (const surface of ['mac-app', 'windows-app']) {
    const env = { VIBE_USAGE_SURFACE: surface, VIBE_USAGE_SYSTEM_PROXY: '1' };
    assert.deepEqual(cursorRoute(CURSOR_URLS, { env, systemProxy: notAsked }), {});
    assert.deepEqual(cursorRoute(CURSOR_URLS, { env, signIn: 'provided', systemProxy: notAsked }), {});
    assert.match(cursorRoute(CURSOR_URLS, { env, signIn: 'stored' }).block.notice, /检测到系统代理，但这个进程没有收到代理环境变量/);
    assert.deepEqual(cursorRoute(CURSOR_URLS, { env: { ...env, VIBE_USAGE_SYSTEM_PROXY: '0' }, signIn: 'stored' }), {});
    assert.deepEqual(cursorRoute(CURSOR_URLS, { env: { ...env, HTTPS_PROXY: 'http://127.0.0.1:1' }, signIn: 'stored' }), {});
  }
  // Only an app hands its sign-in over on stdin (`--cursor-login-stdin`).
  assert.deepEqual(cursorRoute(CURSOR_URLS, { env: { VIBE_USAGE_SYSTEM_PROXY: '1' }, signIn: 'provided', systemProxy: notAsked }), {});
  assert.equal(cursorRoute(CURSOR_URLS, { env: {}, signIn: 'stored', ...at({ kind: 'pac' }) }).block.reason, 'systemProxyPac');
});

// --- End to end: the real parser, quota command and sign-in -------------------

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  return server.address().port;
}

function reply(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function pipeBoth(socket, upstream, greeting) {
  upstream.once('connect', () => {
    socket.write(greeting);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
}

/**
 * Stand-ins: cursor.com (HTTPS, only through a proxy), api2.cursor.sh
 * (loopback), a plain loopback cursor.com for the apps' direct route, an
 * HTTP proxy (CONNECT and absolute-form) and a SOCKS5 proxy. Every request
 * each one receives is recorded.
 */
async function harness(t) {
  const home = tempDir(t, 'vbu-system-proxy-home-');
  const seen = { web: [], api: [], plain: [], proxy: [] };
  const rows = [{ at: ROW_AT, model: 'fixture-model' }];
  const web = https.createServer({ key: readFileSync(new URL('key.pem', FIXTURE)), cert: readFileSync(new URL('cert.pem', FIXTURE)) }, (req, res) => {
    const url = new URL(req.url, 'https://stand-in');
    const path = url.pathname;
    seen.web.push({ path, cookie: Boolean(req.headers.cookie) });
    req.resume();
    if (path === '/api/dashboard/export-usage-events-csv') {
      res.writeHead(200, { 'content-type': 'text/csv' });
      res.end(CSV(rows, Number(url.searchParams.get('startDate')), Number(url.searchParams.get('endDate'))));
      return;
    }
    if (path === '/api/auth/me') return reply(res, 200, { email: 'fixture@example.com' });
    // Billing V2 has nothing; the web events fallback has one event.
    if (path === '/api/dashboard/v2/query-billing-items') return reply(res, 404, {});
    if (path === '/api/dashboard/get-filtered-usage-events') {
      return reply(res, 200, { totalUsageEventsCount: rows.length ? 0 : 1, usageEventsDisplay: rows.length ? [] : [{
        timestamp: String(ROW_AT), model: 'events-model', kind: 'USAGE_EVENT_KIND_INCLUDED_IN_PRO',
        tokenUsage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 } }] });
    }
    return reply(res, 404, {});
  });
  const webPort = await listen(t, web);
  const api = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://stand-in').pathname;
    seen.api.push({ path, authorization: Boolean(req.headers.authorization) });
    req.resume();
    if (path === '/auth/poll') return reply(res, 200, { accessToken: TOKEN, refreshToken: 'fixture-refresh' });
    if (path === '/oauth/token') return reply(res, 200, { access_token: TOKEN });
    if (path.endsWith('/GetCurrentPeriodUsage')) return reply(res, 200, { planUsage: { totalPercentUsed: 7 } });
    if (path.endsWith('/GetPlanInfo')) return reply(res, 200, { planInfo: { planName: 'Pro' } });
    return reply(res, 404, {});
  });
  const apiPort = await listen(t, api);
  const plain = http.createServer((req, res) => {
    seen.plain.push({ path: new URL(req.url, 'http://stand-in').pathname, cookie: Boolean(req.headers.cookie) });
    req.resume();
    res.writeHead(200, { 'content-type': 'text/csv' });
    res.end(CSV(rows));
  });
  const plainPort = await listen(t, plain);
  // Where a proxy delivers a request for `host:port`: the made-up cursor.com
  // name to its stand-in, anything else as asked (the loopback stand-ins).
  const target = (host, port) => (host === WEB_HOST ? [webPort, '127.0.0.1'] : [port, host]);
  const httpProxy = http.createServer((req, res) => {
    seen.proxy.push(`http ${req.method} ${req.url}`);
    const url = new URL(req.url);
    const [port, host] = target(url.hostname, Number(url.port || 80));
    const upstream = http.request({ host, port, method: req.method, path: url.pathname + url.search,
      headers: req.headers, agent: new http.Agent() }, response => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  httpProxy.on('connect', (req, socket) => {
    seen.proxy.push(`http CONNECT ${req.url}`);
    const [host, port] = req.url.split(/:(?=\d+$)/);
    pipeBoth(socket, net.connect(...target(host, Number(port))), 'HTTP/1.1 200 Connection Established\r\n\r\n');
  });
  const httpProxyPort = await listen(t, httpProxy);
  const socks = net.createServer(socket => {
    socket.on('error', () => {});
    socket.once('data', () => {
      socket.write(Buffer.from([5, 0]));
      socket.once('data', request => {
        let host;
        let offset;
        if (request[3] === 3) { host = request.subarray(5, 5 + request[4]).toString(); offset = 5 + request[4]; }
        else if (request[3] === 1) { host = [...request.subarray(4, 8)].join('.'); offset = 8; }
        else { socket.destroy(); return; }
        const port = request.readUInt16BE(offset);
        seen.proxy.push(`socks5 ${host}:${port}`);
        pipeBoth(socket, net.connect(...target(host, port)), Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
      });
    });
  });
  const socksPort = await listen(t, socks);
  await writeTokenDb(join(home, 'state.vscdb'));

  let fixtures = 0;
  /** A recorded `scutil --proxy` / `reg query` answer for the hook. */
  const system = (kind, text) => {
    const path = join(home, `system-proxy-${fixtures += 1}.txt`);
    writeFileSync(path, text);
    return `${kind}:${path}`;
  };
  /** macOS answers per host (`scutil --proxy <host>`), `default` for the rest. */
  const systemHosts = answers => {
    const dir = join(home, `system-proxy-${fixtures += 1}`);
    mkdirSync(dir);
    for (const [host, text] of Object.entries(answers)) writeFileSync(join(dir, host), text);
    return `scutil:${dir}`;
  };
  const baseEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(https?|all|no)_proxy$/i.test(key)
      && !['NODE_USE_ENV_PROXY', 'NODE_OPTIONS', 'VIBE_USAGE_SURFACE', 'VIBE_USAGE_SURFACE_VERSION'].includes(key))),
    HOME: home, USERPROFILE: home, VIBE_USAGE_DEV: '0', VIBE_USAGE_CONFIG_DIR: home, VIBE_USAGE_STATE_DIR: home,
    VIBE_USAGE_QUOTA_CACHE_DIR: home, VIBE_USAGE_CACHE_DIR: join(home, 'cache'),
    CURSOR_STATE_DB_PATH: join(home, 'state.vscdb'), CURSOR_WEB_BASE_URL: `https://${WEB_HOST}`,
    VIBE_USAGE_CURSOR_API_BASE_URL: `http://127.0.0.1:${apiPort}`,
    NODE_EXTRA_CA_CERTS: fileURLToPath(new URL('cert.pem', FIXTURE)),
  };
  const run = (args, extra = {}, input = '') => new Promise(resolve => {
    const child = execFile(process.execPath, args, { cwd: ROOT, env: { ...baseEnv, ...extra }, timeout: 60_000 },
      (error, stdout, stderr) => resolve({ code: error ? error.code ?? 1 : 0, stdout, stderr }));
    child.stdin.end(input);
  });
  const parse = async extra => {
    const { code, stdout, stderr } = await run(['--input-type=module', '-e', PARSE_SCRIPT], extra);
    assert.equal(code, 0, stderr);
    return JSON.parse(stdout.trim().split('\n').pop());
  };
  const clear = () => { for (const list of Object.values(seen)) list.length = 0; };
  return { home, seen, rows, apiPort, plainPort, httpProxyPort, socksPort, system, systemHosts, run, parse, clear };
}

async function writeTokenDb(dbPath) {
  const sql = `CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO ItemTable VALUES ('cursorAuth/accessToken', '${TOKEN}');`;
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* sqlite3 CLI below (Node 20) */ }
  if (DatabaseSync) {
    const db = new DatabaseSync(dbPath);
    try { db.exec(sql); } finally { db.close(); }
  } else {
    execFileSync('sqlite3', [dbPath, sql]);
  }
}

// The plan's reproduction: the real sync parser in its own process, set up
// the way `vibe-usage` sets itself up (`setupEnvProxy()` first).
const PARSE_SCRIPT = `
  const { setupEnvProxy } = await import(${JSON.stringify(new URL('../src/env-proxy.js', import.meta.url).href)});
  setupEnvProxy();
  const cursor = await import(${JSON.stringify(new URL('../src/parsers/cursor.js', import.meta.url).href)});
  const previousInfo = { account: cursor.cursorAccountLabel(${JSON.stringify(USER)}), syncedAt: new Date().toISOString() };
  const result = await cursor.parse({ previousInfo });
  console.log(JSON.stringify({ buckets: result.buckets.length, skipped: Boolean(result.skipped), warnings: result.warnings || [] }));
`;

// Cursor's result is always a partial view (`skipped: true`), so its state keys are never pruned.
const READ_ONE = Object.freeze({ buckets: 1, skipped: true, warnings: [] });
const csvRequests = seen => seen.web.filter(request => request.path === '/api/dashboard/export-usage-events-csv');

test('sync: a fixed system proxy is followed, macOS HTTPS proxy and SOCKS', async t => {
  const h = await harness(t);
  const http = `127.0.0.1:${h.httpProxyPort}`;
  for (const [hook, expected] of [
    // What `scutil --proxy <host>` answers for cursor.com's host.
    [h.systemHosts({ [WEB_HOST]: answer(WEB_HOST, dictionary({ http, https: http, exceptions: ['127.0.0.1', '*.local'] })) }),
      `http CONNECT ${WEB_HOST}:443`],
    [h.systemHosts({ [WEB_HOST]: answer(WEB_HOST, dictionary({ socks: `127.0.0.1:${h.socksPort}` })) }), `socks5 ${WEB_HOST}:443`],
    // An answer without the host line: the top level, as plain `scutil --proxy` prints it.
    [h.system('scutil', scutil({ https: http })), `http CONNECT ${WEB_HOST}:443`],
  ]) {
    h.clear();
    const result = await h.parse({ VIBE_USAGE_SYSTEM_PROXY: hook });
    assert.deepEqual(result, READ_ONE);
    assert.ok(csvRequests(h.seen).length > 0);
    assert.ok(csvRequests(h.seen).every(request => request.cookie), 'the Cursor login went along');
    // Every request cursor.com received came through the proxy; it has no other way in.
    assert.equal(h.seen.proxy.length, h.seen.web.length);
    assert.ok(h.seen.proxy.every(line => line === expected), h.seen.proxy.join('\n'));
  }
});

test('sync: a fixed system proxy is followed, Windows one address and per scheme', async t => {
  const h = await harness(t);
  for (const [server, expected] of [
    [`127.0.0.1:${h.httpProxyPort}`, `http CONNECT ${WEB_HOST}:443`],
    [`http=127.0.0.1:${h.httpProxyPort};https=127.0.0.1:${h.httpProxyPort}`, `http CONNECT ${WEB_HOST}:443`],
    [`socks=127.0.0.1:${h.socksPort}`, `socks5 ${WEB_HOST}:443`],
  ]) {
    h.clear();
    const answer = reg({ server, override: 'localhost;127.*;10.*;172.16.*;192.168.*;<local>' });
    const result = await h.parse({ VIBE_USAGE_SYSTEM_PROXY: h.system('reg', answer) });
    assert.deepEqual(result, READ_ONE, server);
    assert.ok(csvRequests(h.seen).length > 0);
    assert.equal(h.seen.proxy.length, h.seen.web.length);
    assert.ok(h.seen.proxy.every(line => line === expected), h.seen.proxy.join('\n'));
  }
});

test('sync: Billing V2 and the web events fallback go through the system proxy too', async t => {
  const h = await harness(t);
  // An empty CSV week: the parser asks Billing V2, then the web events.
  h.rows.length = 0;
  const result = await h.parse({ VIBE_USAGE_SYSTEM_PROXY: h.system('scutil', scutil({ https: `127.0.0.1:${h.httpProxyPort}` })) });
  assert.equal(result.buckets, 1, 'the event read through the proxy');
  assert.deepEqual(result.warnings.map(classifyWarning), ['fallback_used']);
  const paths = new Set(h.seen.web.map(({ path }) => path));
  for (const path of ['/api/dashboard/export-usage-events-csv', '/api/dashboard/v2/query-billing-items',
    '/api/dashboard/get-filtered-usage-events']) assert.ok(paths.has(path), path);
  assert.ok(h.seen.web.every(({ cookie }) => cookie));
  assert.equal(h.seen.proxy.length, h.seen.web.length);
  assert.ok(h.seen.proxy.every(line => line === `http CONNECT ${WEB_HOST}:443`), h.seen.proxy.join('\n'));
});

test('sync: a request the system sends direct does not blame the system proxy when it fails', async t => {
  const h = await harness(t);
  const port = await deadPort();
  const proxy = `127.0.0.1:${h.httpProxyPort}`;
  // https to a closed port; the system has a proxy, but not for this request.
  for (const answer of [scutil({ http: proxy }), scutil({ https: proxy, exceptions: ['127.0.0.1'] })]) {
    h.clear();
    const result = await h.parse({ CURSOR_WEB_BASE_URL: `https://127.0.0.1:${port}`, VIBE_USAGE_SYSTEM_PROXY: h.system('scutil', answer) });
    assert.equal(result.skipped, true);
    assert.equal(classifyWarning(result.warnings[0]), 'network_failed');
    assert.doesNotMatch(result.warnings[0], /已按系统代理连接/);
    assert.match(result.warnings[0], /请检查终端网络和代理配置/);
    assert.deepEqual(h.seen.proxy, []);
  }
});

test('sync: PAC, automatic discovery, unreadable settings or an unsure bypass send nothing and say why', async t => {
  const h = await harness(t);
  const proxy = `127.0.0.1:${h.httpProxyPort}`;
  // cursor.com on loopback here: a direct request would reach it and be counted.
  const web = `http://127.0.0.1:${h.plainPort}`;
  // What `scutil --proxy 127.0.0.1` answers (the stand-in's host).
  const macAnswer = dict => h.systemHosts({ '127.0.0.1': answer('127.0.0.1', dict) });
  for (const [hook, why] of [
    [macAnswer(dictionary({ http: proxy, https: proxy, pac: true })), /PAC 脚本/],
    [h.system('reg', reg({ server: proxy, pac: CLOSED_PAC })), /PAC 脚本/],
    [macAnswer(dictionary({ discovery: true })), /自动发现/],
    [macAnswer('<dictionary> {\n  HTTPEnable : 1\n'), /读不懂系统代理设置/],
    // A switch that is neither 0 nor 1: the system reads it as on.
    [macAnswer(`<dictionary> {\n  HTTPEnable : 2\n  HTTPPort : ${h.httpProxyPort}\n  HTTPProxy : 127.0.0.1\n}\n`), /读不懂系统代理设置/],
    [h.system('reg', reg({ server: 'https=https://127.0.0.1:1' })), /读不懂系统代理设置/],
    ['1', /读不懂系统代理设置/],
    // The system could not read its own settings: an empty answer (#265).
    [macAnswer('<dictionary> {\n}\n'), /读不懂系统代理设置/],
    [h.system('scutil', RECORDED_SANDBOXED_TOP), /读不懂系统代理设置/],
    // `host:port` may or may not mean this host.
    [macAnswer(dictionary({ http: proxy, https: proxy, exceptions: [`127.0.0.1:${h.plainPort}`] })), /例外列表/],
    // Plain `scutil --proxy` (no host line) with PAC.
    [h.system('scutil', scutil({ http: proxy, https: proxy, pac: true })), /PAC 脚本/],
  ]) {
    h.clear();
    const result = await h.parse({ VIBE_USAGE_SYSTEM_PROXY: hook, CURSOR_WEB_BASE_URL: web });
    assert.equal(result.buckets, 0);
    assert.equal(result.skipped, true);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], why);
    assert.match(result.warnings[0], /可在终端设置 HTTPS_PROXY，或交给桌面端同步/);
    assert.equal(classifyWarning(result.warnings[0]), 'proxy_unsupported');
    assert.deepEqual(h.seen, { web: [], api: [], plain: [], proxy: [] }, 'not a single request');
  }
});

test('sync: an empty answer goes direct where the system can read its settings (a full-tunnel VPN), pauses where it cannot (#265)', async t => {
  const h = await harness(t);
  // cursor.com on loopback: only a direct request reaches it.
  const web = `http://127.0.0.1:${h.plainPort}`;
  const empty = h.systemHosts({ '127.0.0.1': answer('127.0.0.1', '<dictionary> {\n}\n') });
  const store = text => {
    const path = join(h.home, `store-${Math.random().toString(36).slice(2)}.txt`);
    writeFileSync(path, text);
    return path;
  };
  for (const answerOfStore of [STORE_NO_KEY, STORE_SCOPED_ONLY]) {
    h.clear();
    const result = await h.parse({ VIBE_USAGE_SYSTEM_PROXY: empty, VIBE_USAGE_SYSTEM_PROXY_STORE: store(answerOfStore), CURSOR_WEB_BASE_URL: web });
    assert.deepEqual(result, READ_ONE, answerOfStore);
    assert.ok(h.seen.plain.length > 0);
    assert.deepEqual(h.seen.proxy, []);
  }
  h.clear();
  const paused = await h.parse({ VIBE_USAGE_SYSTEM_PROXY: empty, VIBE_USAGE_SYSTEM_PROXY_STORE: store(STORE_DENIED), CURSOR_WEB_BASE_URL: web });
  assert.equal(paused.skipped, true);
  assert.equal(paused.buckets, 0);
  assert.match(paused.warnings[0], /读不懂系统代理设置/);
  assert.deepEqual(h.seen, { web: [], api: [], plain: [], proxy: [] });
});

test('sync: proxy variables win over the system proxy; a proxy that is not running fails, never direct', async t => {
  const h = await harness(t);
  const pac = h.system('scutil', scutil({ pac: true }));
  const result = await h.parse({ VIBE_USAGE_SYSTEM_PROXY: pac, HTTPS_PROXY: `http://127.0.0.1:${h.httpProxyPort}` });
  assert.deepEqual(result, READ_ONE);
  assert.ok(h.seen.proxy.length > 0 && h.seen.proxy.every(line => line === `http CONNECT ${WEB_HOST}:443`), h.seen.proxy.join('\n'));

  // The system still names a proxy, but nothing listens there.
  h.clear();
  const closed = net.createServer();
  const deadPort = await new Promise(resolve => closed.listen(0, '127.0.0.1', () => resolve(closed.address().port)));
  await new Promise(resolve => closed.close(resolve));
  // cursor.com on loopback: a direct fallback would reach it and be counted.
  const down = await h.parse({ VIBE_USAGE_SYSTEM_PROXY: h.system('reg', reg({ server: `127.0.0.1:${deadPort}` })),
    CURSOR_WEB_BASE_URL: `http://127.0.0.1:${h.plainPort}` });
  assert.equal(down.skipped, true);
  assert.equal(down.buckets, 0);
  assert.match(down.warnings[0], /^cursor: /);
  assert.equal(classifyWarning(down.warnings[0]), 'network_failed', 'an ordinary network failure, retried next sync');
  assert.match(down.warnings[0], /已按系统代理连接 Cursor，但没有连上；请确认代理软件在运行/);
  assert.deepEqual(h.seen.plain, []);
});

test('sync: a desktop app\'s run is unchanged (the app hands the proxy over as variables)', async t => {
  const h = await harness(t);
  // Only a direct route reaches this loopback cursor.com.
  const env = { CURSOR_WEB_BASE_URL: `http://127.0.0.1:${h.plainPort}`, VIBE_USAGE_SURFACE: 'mac-app', VIBE_USAGE_SURFACE_VERSION: '0.10.2' };
  for (const answer of [scutil({ https: `127.0.0.1:${h.httpProxyPort}` }), scutil({ pac: true })]) {
    h.clear();
    const result = await h.parse({ ...env, VIBE_USAGE_SYSTEM_PROXY: h.system('scutil', answer) });
    assert.deepEqual(result, READ_ONE);
    assert.ok(h.seen.plain.length > 0);
    assert.deepEqual(h.seen.proxy, []);
  }
});

test('quota in a terminal: through the system proxy, or paused with the reason', async t => {
  const h = await harness(t);
  // SOCKS only: both cursor.com (https) and the loopback api2 stand-in (http) go through it.
  const fetchQuota = hook => h.run([CLI, 'quota', 'fetch', '--product', 'cursor', '--json'], { VIBE_USAGE_SYSTEM_PROXY: hook });
  const ok = await fetchQuota(h.system('scutil', scutil({ socks: `127.0.0.1:${h.socksPort}` })));
  assert.equal(ok.code, 0, ok.stderr);
  const [product] = JSON.parse(ok.stdout).products;
  assert.equal(product.status, 'ok');
  assert.equal(product.meters[0].utilization, 7);
  assert.deepEqual(h.seen.api.map(request => [request.path.split('/').pop(), request.authorization]),
    [['GetCurrentPeriodUsage', true], ['GetPlanInfo', true]]);
  assert.deepEqual(h.seen.proxy, [`socks5 127.0.0.1:${h.apiPort}`, `socks5 127.0.0.1:${h.apiPort}`]);

  h.clear();
  const paused = await fetchQuota(h.system('reg', reg({ pac: CLOSED_PAC })));
  const [pausedProduct] = JSON.parse(paused.stdout).products;
  assert.equal(pausedProduct.status, 'unsupported');
  assert.equal(pausedProduct.pauseReason, 'proxyUnsupported');
  assert.match(pausedProduct.message, /PAC script/);
  assert.deepEqual(h.seen, { web: [], api: [], plain: [], proxy: [] });
});

test('`login cursor` in a terminal: through the system proxy, or refused before any request', async t => {
  const h = await harness(t);
  const refused = await h.run([CLI, 'login', 'cursor', '--no-browser'],
    { VIBE_USAGE_SYSTEM_PROXY: h.system('scutil', scutil({ pac: true })) });
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /未发送任何请求：系统代理用的是 PAC 脚本/);
  assert.deepEqual(h.seen, { web: [], api: [], plain: [], proxy: [] });
  assert.equal(existsSync(join(h.home, 'cursor-login.json')), false);

  // Windows, one address: the poll (plain http to the loopback stand-in) as an
  // absolute-form request, the profile (https) through CONNECT.
  const login = await h.run([CLI, 'login', 'cursor', '--no-browser'],
    { VIBE_USAGE_SYSTEM_PROXY: h.system('reg', reg({ server: `127.0.0.1:${h.httpProxyPort}` })) });
  assert.equal(login.code, 0, login.stderr);
  assert.match(login.stdout, /已登录 Cursor：fixture@example\.com/);
  assert.equal(h.seen.proxy.length, 2, h.seen.proxy.join('\n'));
  assert.ok(h.seen.proxy[0].startsWith(`http GET http://127.0.0.1:${h.apiPort}/auth/poll?uuid=`), h.seen.proxy[0]);
  assert.equal(h.seen.proxy[1], `http CONNECT ${WEB_HOST}:443`);
  assert.deepEqual(h.seen.api.map(request => request.path), ['/auth/poll']);
  assert.deepEqual(h.seen.web.map(request => request.path), ['/api/auth/me']);
  assert.equal(JSON.parse(readFileSync(join(h.home, 'cursor-login.json'), 'utf8')).accessToken, TOKEN);
});

test('background-style sync: follows the system proxy, pauses on PAC while other tools sync, resumes after 7+ days', async t => {
  const h = await harness(t);
  const backend = { requests: 0, buckets: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const path = new URL(req.url, 'http://stand-in').pathname;
      if (path === '/api/usage/settings') return reply(res, 200, { uploadProject: true });
      if (path === '/api/usage/ingest') {
        backend.requests += 1;
        const raw = Buffer.concat(chunks);
        const payload = JSON.parse((req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw).toString('utf8'));
        backend.buckets.push(...payload.buckets.map(({ source, model }) => ({ source, model })));
        return reply(res, 200, { ingested: payload.buckets.length, sessions: payload.sessions?.length ?? 0 });
      }
      return reply(res, 404, {});
    });
  });
  const backendPort = await listen(t, server);
  const configDir = join(h.home, 'config');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ apiKey: 'vbu_system_proxy', apiUrl: `http://127.0.0.1:${backendPort}`, hostname: 'proxy-host' }));
  // Another tool, read from local transcripts: Claude Code.
  const claudeRoot = join(h.home, 'claude');
  const claude = (session, at) => {
    const dir = join(claudeRoot, 'projects', '-tmp-proxy-project');
    mkdirSync(dir, { recursive: true });
    const record = (type, offset, extra = {}) => JSON.stringify({ type, timestamp: new Date(at + offset).toISOString(),
      cwd: '/tmp/proxy-project', sessionId: session, uuid: `${session}-${type}`, ...extra });
    writeFileSync(join(dir, `${session}.jsonl`), `${[record('user', 0), record('assistant', 1000, { requestId: `req-${session}`,
      message: { id: `msg-${session}`, model: 'claude-fixture', usage: { input_tokens: 10, output_tokens: 5 } } })].join('\n')}\n`);
  };
  // What the background service runs: no proxy variables, no app surface.
  const sync = hook => h.run(['--input-type=module', '-e', `
    import { parsers } from './src/parsers/index.js';
    for (const source of Object.keys(parsers)) if (!['cursor', 'claude-code'].includes(source)) delete parsers[source];
    const { setupEnvProxy } = await import('./src/env-proxy.js');
    setupEnvProxy();
    const { runSync } = await import('./src/sync.js');
    await runSync({ throws: true, quiet: true, surface: 'daemon' });
  `], { VIBE_USAGE_CONFIG_DIR: configDir, VIBE_USAGE_SYSTEM_PROXY: hook, VIBE_USAGE_CLAUDE_DIRS: claudeRoot });
  const statePath = join(h.home, 'state.json');
  const state = () => JSON.parse(readFileSync(statePath, 'utf8'));
  // Every Cursor key with its full content hash.
  const cursorHashes = () => Object.fromEntries(Object.entries(state().buckets).filter(([key]) => key.startsWith('cursor|')));
  const sentSince = from => backend.buckets.slice(from);
  const fixed = h.system('scutil', scutil({ https: `127.0.0.1:${h.httpProxyPort}` }));
  const now = Date.now();
  claude('one', now - 2 * 60 * 60 * 1000);

  const first = await sync(fixed);
  assert.equal(first.code, 0, first.stderr);
  assert.deepEqual([...new Set(backend.buckets.map(({ source }) => source))].sort(), ['claude-code', 'cursor']);
  assert.ok(csvRequests(h.seen).length > 0);
  assert.equal(h.seen.proxy.length, h.seen.web.length);
  // Only Cursor follows the system proxy: uploads to our server and other tools do not.
  assert.ok(h.seen.proxy.every(line => line === `http CONNECT ${WEB_HOST}:443`), h.seen.proxy.join('\n'));
  const hashes = cursorHashes();
  const progress = state().parserMeta.cursor;
  assert.ok(Object.keys(hashes).length > 0 && progress.syncedAt);

  // PAC: Cursor pauses; Claude Code's new usage still goes up.
  h.clear();
  claude('two', now - 60 * 60 * 1000);
  h.rows.push({ at: now - 8 * DAY, model: 'gap-model' }); // Cursor usage nobody can read while paused
  let sent = backend.buckets.length;
  const paused = await sync(h.system('scutil', scutil({ pac: true })));
  assert.equal(paused.code, 0, paused.stderr);
  assert.match(paused.stderr, /Cursor 本次未同步：系统代理用的是 PAC 脚本/);
  assert.deepEqual(h.seen.web, []);
  assert.deepEqual(h.seen.proxy, []);
  assert.ok(sentSince(sent).length > 0 && sentSince(sent).every(({ source }) => source === 'claude-code'), JSON.stringify(sentSince(sent)));
  assert.deepEqual(cursorHashes(), hashes, 'Cursor keys and hashes kept');
  assert.deepEqual(state().parserMeta.cursor, progress, 'Cursor progress kept');
  const latest = JSON.parse(readFileSync(join(h.home, 'sync-history.json'), 'utf8')).entries.at(-1);
  assert.equal(latest.surface, 'daemon');
  assert.equal(latest.result, 'success');
  assert.deepEqual(latest.tools.cursor.warnings, { proxy_unsupported: 1 });
  assert.equal(latest.tools['claude-code'].warnings, undefined);

  // The pause lasted over 7 days: the last Cursor sync is 9 days back.
  const saved = state();
  saved.parserMeta.cursor.syncedAt = new Date(now - 9 * DAY).toISOString();
  writeFileSync(statePath, JSON.stringify(saved));
  h.clear();
  sent = backend.buckets.length;
  const resumed = await sync(fixed);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(h.seen.proxy.length, h.seen.web.length);
  assert.deepEqual(sentSince(sent), [{ source: 'cursor', model: 'gap-model' }], 'the paused week is filled, nothing else re-sent');
  const after = cursorHashes();
  for (const [key, hash] of Object.entries(hashes)) assert.equal(after[key], hash, key);
  assert.equal(Object.keys(after).length, Object.keys(hashes).length + 1);

  // Nothing new: nothing goes up.
  const requests = backend.requests;
  sent = backend.buckets.length;
  const quiet = await sync(fixed);
  assert.equal(quiet.code, 0, quiet.stderr);
  assert.equal(backend.buckets.length, sent);
  assert.equal(backend.requests, requests);
});

test('sync: macOS per-domain proxies follow the system\'s own answer for Cursor\'s host', async t => {
  const h = await harness(t);
  const proxy = `127.0.0.1:${h.httpProxyPort}`;
  // Only Cursor's domain has a proxy (a VPN's per-domain entry): the system
  // answers with it for cursor.com's host, with no proxy for anything else.
  const followed = await h.parse({ VIBE_USAGE_SYSTEM_PROXY: h.systemHosts({ [WEB_HOST]: answer(WEB_HOST, dictionary({ https: proxy })),
    default: dictionary({}) }) });
  assert.deepEqual(followed, READ_ONE);
  assert.ok(h.seen.proxy.length > 0 && h.seen.proxy.every(line => line === `http CONNECT ${WEB_HOST}:443`), h.seen.proxy.join('\n'));
  assert.equal(h.seen.proxy.length, h.seen.web.length);

  // The per-domain proxy is for another domain: no proxy for Cursor's host,
  // direct as the system sends it (the loopback stand-in counts it).
  h.clear();
  const web = `http://127.0.0.1:${h.plainPort}`;
  const direct = await h.parse({ CURSOR_WEB_BASE_URL: web,
    VIBE_USAGE_SYSTEM_PROXY: h.systemHosts({ '127.0.0.1': answer('127.0.0.1', dictionary({})), default: dictionary({}) }) });
  assert.deepEqual(direct, READ_ONE);
  assert.ok(h.seen.plain.length > 0);
  assert.deepEqual(h.seen.proxy, []);

  // Two matching settings that differ: nothing sent.
  h.clear();
  const unsure = await h.parse({ CURSOR_WEB_BASE_URL: web, VIBE_USAGE_SYSTEM_PROXY: h.systemHosts({
    '127.0.0.1': answer('127.0.0.1', dictionary({ http: proxy, https: proxy }), dictionary({ socks: '127.0.0.1:1' })) }) });
  assert.equal(unsure.skipped, true);
  assert.match(unsure.warnings[0], /多份按域名生效的设置/);
  assert.equal(classifyWarning(unsure.warnings[0]), 'proxy_unsupported');
  assert.deepEqual(h.seen, { web: [], api: [], plain: [], proxy: [] });
});

test('a cancelled request ends at once while the proxy has not answered', async t => {
  const sockets = [];
  const silent = net.createServer(socket => { sockets.push(socket); socket.on('error', () => {}); socket.on('data', () => {}); });
  const port = await listen(t, silent);
  for (const [proxy, url] of [[`http://127.0.0.1:${port}`, 'https://cursor-stand-in.invalid/'],
    [`socks5://127.0.0.1:${port}`, 'https://cursor-stand-in.invalid/'], [`socks5://127.0.0.1:${port}`, 'http://cursor-stand-in.invalid/']]) {
    const send = proxyFetch({ route: () => proxy });
    const started = Date.now();
    await assert.rejects(send(url, { signal: AbortSignal.timeout(300) }),
      error => error.name === 'TimeoutError' || error.cause?.name === 'TimeoutError', `${proxy} ${url}`);
    assert.ok(Date.now() - started < 3000, `${proxy} ${url}: ${Date.now() - started} ms`);
  }
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(sockets.length === 3 && sockets.every(socket => socket.destroyed), 'the half-open tunnels are closed');
});

// A port nothing listens on.
async function deadPort() {
  const probe = net.createServer();
  const port = await new Promise(resolve => probe.listen(0, '127.0.0.1', () => resolve(probe.address().port)));
  await new Promise(resolve => probe.close(resolve));
  return port;
}

test('a system proxy that is not running fails https through CONNECT and SOCKS, never direct', async t => {
  // The target counts every connection it gets, TLS or not.
  let direct = 0;
  const target = net.createServer(socket => { direct += 1; socket.destroy(); });
  const targetPort = await listen(t, target);
  const port = await deadPort();
  for (const proxy of [`http://127.0.0.1:${port}`, `socks5://127.0.0.1:${port}`]) {
    const settings = { kind: 'fixed', proxies: { https: proxy, http: proxy }, bypass: { entries: [], simpleHosts: false, globs: 'mac' } };
    const route = cursorRoute([`https://127.0.0.1:${targetPort}/`], { env: {}, systemProxy: () => settings });
    assert.equal(typeof route.fetch, 'function');
    await assert.rejects(route.fetch(`https://127.0.0.1:${targetPort}/api`, { signal: AbortSignal.timeout(5000) }), proxy);
  }
  assert.equal(direct, 0);
});

test('a redirect to a host the bypass list may or may not cover fails instead of choosing a route', async t => {
  const landed = [];
  const site = http.createServer((req, res) => {
    landed.push(`${req.headers.host} ${req.url}`);
    if (req.url === '/start') { res.writeHead(302, { location: 'http://hop.unsure.invalid/landed' }); res.end(); return; }
    res.end('landed');
  });
  const sitePort = await listen(t, site);
  // An HTTP proxy that delivers every request to `site`, whatever host it names.
  const asked = [];
  const proxy = http.createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    const upstream = http.request({ host: '127.0.0.1', port: sitePort, method: req.method, path: new URL(req.url).pathname,
      headers: req.headers, agent: new http.Agent() }, response => { res.writeHead(response.statusCode, response.headers); response.pipe(res); });
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  const proxyURL = `http://127.0.0.1:${await listen(t, proxy)}`;
  // `unsure.invalid` (a bare domain) may or may not cover `hop.unsure.invalid` on macOS.
  const settings = { kind: 'fixed', proxies: { https: proxyURL, http: proxyURL }, bypass: { entries: ['unsure.invalid'], simpleHosts: false, globs: 'mac' } };
  const route = cursorRoute(['http://start.invalid/start'], { env: {}, systemProxy: () => settings });
  await assert.rejects(route.fetch('http://start.invalid/start'), /bypass list may or may not cover/);
  assert.deepEqual(asked, ['GET http://start.invalid/start'], 'the hop went neither through the proxy nor direct');
  assert.deepEqual(landed, ['start.invalid /start']);
});

test('a request cancelled before the proxy even connects lets go of its socket and timers', async t => {
  // A connection to the proxy that never completes.
  const pending = [];
  t.mock.method(net, 'connect', () => { const socket = new net.Socket(); pending.push(socket); return socket; });
  const timers = () => process.getActiveResourcesInfo().filter(kind => kind === 'Timeout').length;
  const before = timers();
  for (const proxy of ['http://127.0.0.1:9', 'socks5://127.0.0.1:9']) {
    const send = proxyFetch({ route: () => proxy });
    const started = Date.now();
    await assert.rejects(send('https://cursor-stand-in.invalid/', { signal: AbortSignal.timeout(200) }),
      error => error.name === 'TimeoutError' || error.cause?.name === 'TimeoutError');
    assert.ok(Date.now() - started < 2000);
  }
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(pending.length, 2);
  assert.ok(pending.every(socket => socket.destroyed), 'the half-made connections are closed');
  // Two 10 s connect timers would be left without the fix; allow one unrelated timer.
  assert.ok(timers() < before + 2, `connect timers left: ${timers()} vs ${before}`);
});

test('an older app\'s quota read asks the system proxy twice, as before', async t => {
  const dir = tempDir(t);
  const dbPath = join(dir, 'state.vscdb');
  await writeTokenDb(dbPath);
  const answer = join(dir, 'scutil.txt');
  writeFileSync(answer, scutil({ https: '127.0.0.1:7890' }));
  let reads = 0;
  const original = fs.readFileSync;
  fs.readFileSync = function counting(path, ...rest) {
    if (path === answer) reads += 1;
    return original.call(this, path, ...rest);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.readFileSync = original; syncBuiltinESMExports(); });
  const environment = { CURSOR_STATE_DB_PATH: dbPath, VIBE_USAGE_CONFIG_DIR: dir, VIBE_USAGE_QUOTA_CACHE_DIR: dir,
    VIBE_USAGE_SURFACE: 'mac-app', VIBE_USAGE_SURFACE_VERSION: '0.8.0', VIBE_USAGE_SYSTEM_PROXY: `scutil:${answer}` };
  const { products: [product] } = await fetchQuotaProducts(['cursor'], { environment,
    fetchImpl: async () => Response.json({ membershipType: 'pro', individualUsage: { plan: { totalPercentUsed: 6 } } }) });
  assert.equal(product.status, 'ok');
  assert.equal(reads, 2);
});

test('a stored sign-in in a terminal follows the system proxy for its renewal and reads', async t => {
  const h = await harness(t);
  // Due for renewal (7 days or less left): api2.cursor.sh first, then cursor.com.
  writeStoredCursorLogin(cursorCredential({ accessToken: tokenFor(2 * DAY, 'near'), refreshToken: 'fixture-refresh' }),
    { VIBE_USAGE_CONFIG_DIR: h.home });
  const result = await h.parse({ VIBE_USAGE_SYSTEM_PROXY: h.system('scutil', scutil({ socks: `127.0.0.1:${h.socksPort}` })) });
  assert.deepEqual(result, READ_ONE);
  assert.deepEqual(h.seen.api.map(request => request.path), ['/oauth/token']);
  assert.equal(h.seen.proxy[0], `socks5 127.0.0.1:${h.apiPort}`);
  assert.ok(h.seen.proxy.slice(1).every(line => line === `socks5 ${WEB_HOST}:443`), h.seen.proxy.join('\n'));
  assert.equal(h.seen.proxy.length, h.seen.web.length + h.seen.api.length);
  assert.equal(JSON.parse(readFileSync(join(h.home, 'cursor-login.json'), 'utf8')).accessToken, TOKEN, 'renewed');

  // A stored sign-in on a PAC machine: neither renewal nor read.
  h.clear();
  writeStoredCursorLogin(cursorCredential({ accessToken: tokenFor(2 * DAY, 'near-again'), refreshToken: 'fixture-refresh' }),
    { VIBE_USAGE_CONFIG_DIR: h.home });
  const paused = await h.parse({ VIBE_USAGE_SYSTEM_PROXY: h.system('reg', reg({ pac: CLOSED_PAC })) });
  assert.equal(paused.skipped, true);
  assert.match(paused.warnings[0], /PAC 脚本/);
  assert.deepEqual(h.seen, { web: [], api: [], plain: [], proxy: [] });
});
