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
import { systemProxyBypass, systemProxyConfigured, systemProxyRoute, systemProxySettings } from '../src/system-proxy.js';
import { proxyFetch } from '../src/proxy-tunnel.js';
import { cursorCredential, cursorRoute, writeStoredCursorLogin } from '../src/cursor-login.js';
import { PROXY_SKIP_NOTICE_PREFIX, cursorAccountLabel } from '../src/parsers/cursor.js';
import { classifyWarning } from '../src/warning-codes.js';
import { fetchQuotaProducts } from '../src/quotas/registry.js';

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
  if (pac) lines.push(`${pad}ProxyAutoConfigURLString : http://127.0.0.1:33331/proxy.pac`);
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

const mac = text => systemProxySettings({ platform: 'darwin', env: {}, run: () => text });
// `reg` exits 1 when a key does not exist.
const NO_KEY = () => { throw Object.assign(new Error('Command failed: reg query'), { status: 1, signal: null }); };
const win = text => systemProxySettings({ platform: 'win32', env: {}, run: (file, [, key]) => (key.includes('Policies') ? NO_KEY() : text) });

test('macOS: the secure web proxy for https, else SOCKS; a web proxy alone leaves https direct', () => {
  const exceptions = ['192.168.0.0/16', '10.0.0.0/8', '127.0.0.1', 'localhost', '*.local'];
  // ClashX / Clash Verge "system proxy": one mixed port for all three.
  assert.deepEqual(mac(scutil({ http: '127.0.0.1:7890', https: '127.0.0.1:7890', socks: '127.0.0.1:7890', exceptions, simple: true })), {
    kind: 'fixed',
    proxies: { https: 'http://127.0.0.1:7890', http: 'http://127.0.0.1:7890' },
    // Only the top-level list: __SCOPED__ holds per-interface copies.
    bypass: { entries: exceptions, simpleHosts: true, globs: 'mac' },
  });
  assert.deepEqual(mac(scutil({ socks: '127.0.0.1:7891' })).proxies,
    { https: 'socks5://127.0.0.1:7891', http: 'socks5://127.0.0.1:7891' });
  assert.deepEqual(mac(scutil({ http: '10.0.0.2:3128' })).proxies, { https: null, http: 'http://10.0.0.2:3128' });
  assert.deepEqual(mac(scutil({ https: 'proxy.example:8443', socks: '127.0.0.1:1080' })).proxies,
    { https: 'http://proxy.example:8443', http: 'socks5://127.0.0.1:1080' });
  assert.deepEqual(mac('<dictionary> {\n  HTTPSEnable : 1\n  HTTPSPort : 7890\n  HTTPSProxy : ::1\n}\n').proxies,
    { https: 'http://[::1]:7890', http: null });
});

test('macOS: PAC, automatic discovery, nothing, and answers that cannot be read', () => {
  // PAC wins even with a fixed proxy also switched on.
  assert.equal(mac(scutil({ https: '127.0.0.1:7890', pac: true })).kind, 'pac');
  assert.equal(mac(scutil({ discovery: true })).kind, 'autoDiscovery');
  assert.deepEqual(mac(scutil({})), { kind: 'none' });
  assert.deepEqual(mac('<dictionary> {\n}\n'), { kind: 'none' });
  // On, but without a usable address: unreadable, never "none".
  assert.equal(mac('<dictionary> {\n  HTTPSEnable : 1\n  HTTPSProxy : 127.0.0.1\n}\n').kind, 'unreadable');
  assert.equal(mac('<dictionary> {\n  HTTPSEnable : 1\n  HTTPSPort : 7890\n  HTTPSProxy :\n}\n').kind, 'unreadable');
  assert.equal(mac('<dictionary> {\n  HTTPSEnable : 1\n').kind, 'unreadable');
  assert.equal(mac('Proxy settings unavailable').kind, 'unreadable');
  assert.equal(systemProxySettings({ platform: 'darwin', env: {}, run: () => { throw new Error('no scutil'); } }).kind, 'unreadable');
  assert.deepEqual(systemProxySettings({ platform: 'linux', env: {}, run: () => assert.fail('not asked') }), { kind: 'none' });
});

test('macOS: per-domain settings (__SUPPLEMENTAL__) apply to their domain, the top level to the rest', () => {
  const vpn = { domain: 'corp.example', http: '10.8.0.1:3128', https: '10.8.0.1:3128' };
  // Several network services: Wi-Fi and Ethernet differ (per-interface copies,
  // not used), a VPN adds a proxy for its own domain.
  const answer = mac(scutil({ https: '127.0.0.1:7890', socks: '127.0.0.1:7891',
    scoped: { en0: { https: '127.0.0.1:7890' }, en1: { https: '192.168.1.2:8080' } },
    supplemental: [vpn, { domain: 'cursor.sh', socks: '127.0.0.1:1080', exceptions: [] }] }));
  assert.equal(answer.kind, 'fixed');
  assert.deepEqual(answer.domains.map(({ domain, config }) => [domain, config.proxies]), [
    ['corp.example', { https: 'http://10.8.0.1:3128', http: 'http://10.8.0.1:3128' }],
    ['cursor.sh', { https: 'socks5://127.0.0.1:1080', http: 'socks5://127.0.0.1:1080' }],
  ]);
  assert.deepEqual(systemProxyRoute('https://cursor.com/', answer), { route: 'proxy', proxy: 'http://127.0.0.1:7890' });
  assert.deepEqual(systemProxyRoute('https://api2.cursor.sh/', answer), { route: 'proxy', proxy: 'socks5://127.0.0.1:1080' });
  assert.deepEqual(systemProxyRoute('https://wiki.corp.example/', answer), { route: 'proxy', proxy: 'http://10.8.0.1:3128' });

  // Nothing at the top level, a proxy only for Cursor's domain: the
  // system sends cursor.com through it (the case review found going direct).
  const only = mac(scutil({ supplemental: [{ domain: 'cursor.com', https: '127.0.0.1:7890', exceptions: [] }] }));
  assert.deepEqual(systemProxyRoute('https://cursor.com/api', only), { route: 'proxy', proxy: 'http://127.0.0.1:7890' });
  assert.deepEqual(systemProxyRoute('https://www.CURSOR.com/api', only), { route: 'proxy', proxy: 'http://127.0.0.1:7890' });
  assert.deepEqual(systemProxyRoute('https://api2.cursor.sh/', only), { route: 'direct' });
  // A domain that does not match leaves the top-level settings in charge.
  const other = mac(scutil({ supplemental: [vpn] }));
  assert.deepEqual(systemProxyRoute('https://cursor.com/', other), { route: 'direct' });
  assert.deepEqual(systemProxyRoute('https://cursor.com/', mac(scutil({ https: '127.0.0.1:7890', supplemental: [vpn] }))),
    { route: 'proxy', proxy: 'http://127.0.0.1:7890' });
  // Top-level PAC, a fixed proxy for one domain: that domain is followed.
  const pacElsewhere = mac(scutil({ pac: true, supplemental: [{ domain: 'cursor.com', https: '127.0.0.1:7890', exceptions: [] }] }));
  assert.equal(systemProxyRoute('https://cursor.com/', pacElsewhere).route, 'proxy');
  assert.deepEqual(systemProxyRoute('https://api2.cursor.sh/', pacElsewhere), { route: 'stop', reason: 'pac' });
});

test('macOS: a per-domain setting whose reach cannot be worked out stops the request', () => {
  const stop = (entries, url = 'https://cursor.com/') => systemProxyRoute(url, mac(scutil({ supplemental: entries })));
  // Two entries for one host with different proxies.
  assert.deepEqual(stop([{ domain: 'cursor.com', https: '127.0.0.1:1', exceptions: [] }, { domain: 'com', https: '127.0.0.1:2', exceptions: [] }]),
    { route: 'stop', reason: 'domainUnsure' });
  // A suffix without the dot, a wildcard, or no domain at all.
  assert.deepEqual(stop([{ domain: 'sor.com', https: '127.0.0.1:1' }]), { route: 'stop', reason: 'domainUnsure' });
  assert.deepEqual(stop([{ domain: '*cursor.com', https: '127.0.0.1:1' }]), { route: 'stop', reason: 'domainUnsure' });
  assert.deepEqual(stop([{ https: '127.0.0.1:1' }]), { route: 'stop', reason: 'domainUnsure' });
  // A PAC for Cursor's domain.
  assert.deepEqual(stop([{ domain: 'cursor.com', pac: true }]), { route: 'stop', reason: 'pac' });
  // No list of its own: whether the top-level list applies is not documented.
  const inherited = mac(scutil({ exceptions: ['cursor.com'], supplemental: [{ domain: 'cursor.com', https: '127.0.0.1:1' }] }));
  assert.deepEqual(systemProxyRoute('https://cursor.com/', inherited), { route: 'stop', reason: 'bypassUnsure' });
  const ownList = mac(scutil({ exceptions: ['cursor.com'], supplemental: [{ domain: 'cursor.com', https: '127.0.0.1:1', exceptions: [] }] }));
  assert.deepEqual(systemProxyRoute('https://cursor.com/', ownList), { route: 'proxy', proxy: 'http://127.0.0.1:1' });
  // An empty domain covers every host.
  assert.equal(stop([{ domain: '', https: '127.0.0.1:1', exceptions: [] }], 'https://api2.cursor.sh/').route, 'proxy');
});

test('macOS: the domain is read from __MATCH_DOMAIN__, as scutil prints it', () => {
  // Shaped like `scutil --proxy` with a VPN that proxies one domain.
  const recorded = ['<dictionary> {', '  ExceptionsList : <array> {', '    0 : *.local', '    1 : 169.254/16', '  }',
    '  FTPPassive : 1', '  HTTPEnable : 0', '  HTTPSEnable : 0', '  ProxyAutoConfigEnable : 0', '  SOCKSEnable : 1',
    '  SOCKSPort : 7891', '  SOCKSProxy : 127.0.0.1', '  __SCOPED__ : <dictionary> {', '    en0 : <dictionary> {',
    '      ExceptionsList : <array> {', '        0 : *.local', '        1 : 169.254/16', '      }', '      FTPPassive : 1',
    '      HTTPEnable : 0', '      HTTPSEnable : 0', '      ProxyAutoConfigEnable : 0', '      SOCKSEnable : 1',
    '      SOCKSPort : 7891', '      SOCKSProxy : 127.0.0.1', '    }', '  }', '  __SUPPLEMENTAL__ : <array> {',
    '    0 : <dictionary> {', '      HTTPEnable : 1', '      HTTPPort : 3128', '      HTTPProxy : 10.8.0.1', '      HTTPSEnable : 1',
    '      HTTPSPort : 3128', '      HTTPSProxy : 10.8.0.1', '      __MATCH_DOMAIN__ : corp.example', '    }', '  }', '}', ''].join('\n');
  const settings = mac(recorded);
  assert.deepEqual(settings.domains.map(({ domain }) => domain), ['corp.example']);
  assert.equal(settings.scoped, undefined, 'en0 equals the top level');
  assert.deepEqual(systemProxyRoute('https://cursor.com/', settings), { route: 'proxy', proxy: 'socks5://127.0.0.1:7891' });
  assert.deepEqual(systemProxyRoute('https://git.corp.example/', settings), { route: 'proxy', proxy: 'http://10.8.0.1:3128' });
  // Any other key is not a domain: such an entry may cover any host.
  const otherKey = mac(recorded.replace('__MATCH_DOMAIN__', 'SupplementalMatchDomain'));
  assert.deepEqual(systemProxyRoute('https://cursor.com/', otherKey), { route: 'stop', reason: 'domainUnsure' });
});

test('macOS: per-interface settings (__SCOPED__) that would proxy what the top level sends direct stop it', () => {
  // The primary service has no proxy, another interface does: not sure which is used.
  const split = mac(scutil({ scoped: { en0: {}, en1: { https: '127.0.0.1:7890' } } }));
  assert.equal(split.kind, 'none');
  assert.deepEqual(systemProxyRoute('https://cursor.com/', split), { route: 'stop', reason: 'scopedUnsure' });
  assert.equal(cursorRoute(CURSOR_URLS, { env: {}, systemProxy: () => split }).block.reason, 'systemProxyScopedUnsure');
  // Every interface as the top level: followed.
  const same = mac(scutil({ https: '127.0.0.1:7890', scoped: { en0: { https: '127.0.0.1:7890' }, en1: { https: '127.0.0.1:7890' } } }));
  assert.equal(same.scoped, undefined);
  assert.equal(systemProxyRoute('https://cursor.com/', same).route, 'proxy');
  // The top level proxies; an interface without one cannot make that a direct request.
  const vpn = mac(scutil({ https: '127.0.0.1:7890', scoped: { en0: { https: '127.0.0.1:7890' }, utun4: { http: '10.8.0.1:3128' } } }));
  assert.equal(vpn.scoped.length, 1);
  assert.deepEqual(systemProxyRoute('https://cursor.com/', vpn), { route: 'proxy', proxy: 'http://127.0.0.1:7890' });
  // The top level surely bypasses it, an interface would proxy it.
  const bypassed = mac(scutil({ https: '127.0.0.1:7890', exceptions: ['cursor.com'],
    scoped: { en0: { https: '127.0.0.1:7890', exceptions: ['cursor.com'] }, en1: { https: '127.0.0.1:7891' } } }));
  assert.deepEqual(systemProxyRoute('https://cursor.com/', bypassed), { route: 'stop', reason: 'scopedUnsure' });
  // An interface with no proxy at all is no reason to stop.
  assert.deepEqual(systemProxyRoute('https://cursor.com/', mac(scutil({ scoped: { en0: {}, utun4: {} } }))), { route: 'direct' });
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
  assert.equal(win(reg({ server: '127.0.0.1:7890', pac: 'http://127.0.0.1/proxy.pac' })).kind, 'pac');
  assert.equal(win(reg({ enable: false, pac: 'http://127.0.0.1/proxy.pac' })).kind, 'pac');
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
  const hooked = value => systemProxySettings({ platform: 'linux', env: { VIBE_USAGE_SYSTEM_PROXY: value },
    run: () => assert.fail('the system is not asked') });
  assert.equal(hooked(`scutil:${join(dir, 'scutil.txt')}`).proxies.https, 'http://127.0.0.1:7890');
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
  // A bare domain, a leading dot, `*.` over the domain itself, a wildcard on
  // macOS other than a leading `*.` (a lone `*` included: macOS still proxies
  // Cursor's hosts with it), a port or a scheme: the readings disagree.
  const unsure = 'stop:bypassUnsure';
  assert.equal(route('https://cursor.com/', settingsWith(['*'])), unsure);
  assert.equal(route('https://api2.cursor.sh/', settingsWith(['*', 'localhost'])), unsure);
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
  // macOS: a lone `*` stops it rather than sending Cursor direct.
  assert.equal(cursorRoute(CURSOR_URLS, { env: {}, ...at(settingsWith(['*'])) }).block.reason, 'systemProxyBypassUnsure');
  // A per-domain setting that may or may not cover Cursor.
  const domainUnsure = { kind: 'none', domains: [{ domain: 'sor.com', config: fixed }] };
  assert.equal(cursorRoute(CURSOR_URLS, { env: {}, ...at(domainUnsure) }).block.reason, 'systemProxyDomainUnsure');
  // Proxies only for another domain: nothing to follow for Cursor.
  assert.equal(typeof cursorRoute(CURSOR_URLS, { env: {}, ...at({ kind: 'none', domains: [{ domain: 'corp.example', config: fixed }] }) }).fetch,
    'function');
  assert.deepEqual(cursorRoute(CURSOR_URLS, { env: {}, ...at({ kind: 'none', domains: [{ domain: 'corp.example', config: { kind: 'none' } }] }) }),
    {});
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
  return { home, seen, rows, apiPort, plainPort, httpProxyPort, socksPort, system, run, parse, clear };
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
  for (const [answer, expected] of [
    [scutil({ http: `127.0.0.1:${h.httpProxyPort}`, https: `127.0.0.1:${h.httpProxyPort}`, exceptions: ['127.0.0.1', '*.local'] }),
      `http CONNECT ${WEB_HOST}:443`],
    [scutil({ socks: `127.0.0.1:${h.socksPort}` }), `socks5 ${WEB_HOST}:443`],
  ]) {
    h.clear();
    const result = await h.parse({ VIBE_USAGE_SYSTEM_PROXY: h.system('scutil', answer) });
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

test('sync: PAC, automatic discovery, unreadable settings or an unsure bypass send nothing and say why', async t => {
  const h = await harness(t);
  const proxy = `127.0.0.1:${h.httpProxyPort}`;
  // cursor.com on loopback here: a direct request would reach it and be counted.
  const web = `http://127.0.0.1:${h.plainPort}`;
  for (const [hook, why] of [
    [h.system('scutil', scutil({ http: proxy, https: proxy, pac: true })), /PAC 脚本/],
    [h.system('reg', reg({ server: proxy, pac: 'http://127.0.0.1/proxy.pac' })), /PAC 脚本/],
    [h.system('scutil', scutil({ discovery: true })), /自动发现/],
    [h.system('scutil', '<dictionary> {\n  HTTPEnable : 1\n'), /读不懂系统代理设置/],
    [h.system('reg', reg({ server: 'https=https://127.0.0.1:1' })), /读不懂系统代理设置/],
    ['1', /读不懂系统代理设置/],
    // `host:port` may or may not mean this host.
    [h.system('scutil', scutil({ http: proxy, https: proxy, exceptions: [`127.0.0.1:${h.plainPort}`] })), /例外列表/],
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
  const paused = await fetchQuota(h.system('reg', reg({ pac: 'http://127.0.0.1/proxy.pac' })));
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

test('sync: a macOS proxy set only for Cursor\'s domain is followed; one for another domain is not', async t => {
  const h = await harness(t);
  const proxy = `127.0.0.1:${h.httpProxyPort}`;
  const cursorDomain = WEB_HOST.split('.').slice(1).join('.');
  // Nothing at the top level; the per-domain entry covers cursor.com's stand-in.
  const followed = await h.parse({ VIBE_USAGE_SYSTEM_PROXY: h.system('scutil',
    scutil({ supplemental: [{ domain: 'corp.example', https: '10.8.0.1:3128', exceptions: [] }, { domain: cursorDomain, https: proxy, exceptions: [] }] })) });
  assert.deepEqual(followed, READ_ONE);
  assert.ok(h.seen.proxy.length > 0 && h.seen.proxy.every(line => line === `http CONNECT ${WEB_HOST}:443`), h.seen.proxy.join('\n'));
  assert.equal(h.seen.proxy.length, h.seen.web.length);

  // Another domain only: direct, as the system sends it (the loopback stand-in counts it).
  h.clear();
  const web = `http://127.0.0.1:${h.plainPort}`;
  const direct = await h.parse({ CURSOR_WEB_BASE_URL: web,
    VIBE_USAGE_SYSTEM_PROXY: h.system('scutil', scutil({ supplemental: [{ domain: 'corp.example', http: proxy, https: proxy, exceptions: [] }] })) });
  assert.deepEqual(direct, READ_ONE);
  assert.ok(h.seen.plain.length > 0);
  assert.deepEqual(h.seen.proxy, []);

  // A domain that may or may not cover it (a suffix without the dot): nothing sent.
  h.clear();
  const unsure = await h.parse({ CURSOR_WEB_BASE_URL: web,
    VIBE_USAGE_SYSTEM_PROXY: h.system('scutil', scutil({ supplemental: [{ domain: '7.0.0.1', http: proxy, https: proxy, exceptions: [] }] })) });
  assert.equal(unsure.skipped, true);
  assert.match(unsure.warnings[0], /按域名生效的设置/);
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
  const paused = await h.parse({ VIBE_USAGE_SYSTEM_PROXY: h.system('reg', reg({ pac: 'http://127.0.0.1/proxy.pac' })) });
  assert.equal(paused.skipped, true);
  assert.match(paused.warnings[0], /PAC 脚本/);
  assert.deepEqual(h.seen, { web: [], api: [], plain: [], proxy: [] });
});
