// `daemon check-update`: what it accepts from a registry, what it leaves alone
// when something is wrong, and that its requests follow the user's proxy or
// are not sent. The real command against stand-ins on loopback, in temporary
// homes; the machine's own npm and proxy settings are never read.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { COLLECTOR_VERSION } from '../src/client-meta.js';
import { preparedVersions } from '../src/daemon-cli.js';
import { download, unpack } from '../src/daemon-update.js';
import { npmSettings } from '../src/npm-settings.js';
import { windowsAutoDetectOff } from '../src/system-proxy.js';
import { unfollowedProxy, windowsAutoDetect } from '../src/unfollowed-proxy.js';
import { daemonHome, fakeRegistry, packPackage, sha512, tarball, writePackage, writePrepared } from '../test-support/daemon-packages.js';
import {
  deadPort, proxyStandIns, regQuery, RESOLVE_SECURE_HOST, scutilTop, SECURE_HOST, systemProxyHook, TEST_CA_FILE,
} from '../test-support/proxy-stand-ins.js';

const DAY = 24 * 60 * 60_000;

// This release with the checks on, also in the one that calls them off.
const COPY = mkdtempSync(join(tmpdir(), 'vibe-usage-update-'));
after(() => rmSync(COPY, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
const BIN = join(writePackage(COPY, COLLECTOR_VERSION), 'bin', 'vibe-usage.js');

/** `daemon check-update` as the service runs it. */
function checkUpdate(env, ...args) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [BIN, 'daemon', 'check-update', ...args], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
    child.on('close', code => resolve({ code, output }));
  });
}

async function setup(t) {
  const registry = await fakeRegistry(t);
  const home = daemonHome(t);
  const env = { ...home.env, VIBE_USAGE_DAEMON_REGISTRY: registry.url };
  const prepared = () => preparedVersions(home.dir).map(({ version }) => version);
  const yesterday = () => writeFileSync(join(home.dir, 'check.json'), JSON.stringify({ ...home.check(), attemptAt: new Date(Date.now() - DAY).toISOString() }));
  return { ...home, env, registry, prepared, yesterday, run: (...args) => checkUpdate(env, ...args) };
}

const release = (home, version, options) => {
  const root = writePackage(join(home.root, 'releases', version), version, options);
  return { version, bytes: packPackage(root) };
};

test('a newer release is verified, tried and put in place; nothing about the user is in the requests', async t => {
  const h = await setup(t);
  h.registry.latest = release(h, '0.91.0');
  const { code, output } = await h.run();
  assert.equal(code, 0, output);
  assert.match(output, /update check: 0\.91\.0 is ready, the next sync uses it/);
  assert.deepEqual(h.prepared(), ['0.91.0']);
  const { attemptAt, ...result } = h.check();
  assert.deepEqual(result, { result: 'installed', version: '0.91.0' });
  assert.ok(Math.abs(Date.parse(attemptAt) - Date.now()) < 60_000);
  assert.deepEqual(readdirSync(h.dir).sort(), ['0.91.0', 'check.json']);

  assert.deepEqual(h.registry.requests.map(({ path }) => path), ['/@vibe-cafe/vibe-usage/latest', '/tarball/0.91.0.tgz']);
  for (const { method, headers } of h.registry.requests) {
    assert.equal(method, 'GET');
    assert.deepEqual(Object.keys(headers).sort(), ['accept', 'accept-encoding', 'connection', 'host', 'user-agent']);
    assert.equal(headers['user-agent'], 'node');
    assert.doesNotMatch(JSON.stringify(headers), new RegExp(`vbu_|daemon-test-host|${hostname().replace(/\W/g, '.')}|${COLLECTOR_VERSION.replaceAll('.', '\\.')}`));
  }
});

test('at most once a day, unless the service needs a version back; never when switched off or when it cannot be recorded', async t => {
  const h = await setup(t);
  h.registry.latest = { version: COLLECTOR_VERSION, bytes: Buffer.from('not needed') };
  await h.run();
  assert.deepEqual(h.registry.paths(), ['/@vibe-cafe/vibe-usage/latest']);
  assert.deepEqual([h.check().result, h.check().version], ['current', COLLECTOR_VERSION]);
  await h.run();
  assert.deepEqual(h.registry.paths(), []);
  await h.run('--now');
  assert.equal(h.registry.paths().length, 1);
  h.yesterday();
  writeFileSync(h.switchFile, 'off\n');
  await h.run();
  await h.run('--now');
  assert.deepEqual(h.registry.paths(), []);
  rmSync(h.switchFile);
  await h.run();
  assert.equal(h.registry.paths().length, 1);
  rmSync(h.dir, { recursive: true });
  writeFileSync(h.dir, 'a file where the directory belongs');
  assert.deepEqual(await h.run(), { code: 0, output: '' });
  assert.deepEqual(h.registry.paths(), []);
});

test('whatever is wrong with an offer, the version in use stays and the next try is a day later', async t => {
  const h = await setup(t);
  writePrepared(h.dir, '0.90.0');
  const good = release(h, '0.91.0').bytes;
  const root = version => join(h.root, 'releases', version);
  const packed = (options, version = '0.91.0') => {
    rmSync(root(version), { recursive: true, force: true });
    return release(h, version, options).bytes;
  };
  const answer = (status, text) => (req, res) => { res.statusCode = status; res.end(text); return true; };
  const redirect = location => (req, res) => { res.writeHead(302, { location }); res.end(); return true; };
  const source = text => ({ 'src/daemon-update.js': before => before + text });
  const cases = [
    // [what, expected result, tarball bytes, manifest fields, answer, requests]
    ['HTTP 500', 'registry', good, {}, answer(500, 'oops'), 1],
    ['an HTML page', 'registry', good, {}, answer(200, '<html>sign in</html>'), 1],
    ['JSON without a release', 'registry', good, {}, answer(200, 'null'), 1],
    ['a prerelease', 'registry', good, { version: '0.92.0-beta.1' }, null, 1],
    ['an endless answer', 'registry', good, { readme: 'x'.repeat(1024 * 1024) }, null, 1],
    ['a redirect loop', 'registry', good, {}, redirect('/again'), 4],
    ['a redirect to plain http elsewhere', 'registry', good, {}, redirect('http://registry.invalid/x'), 1],
    ['an older release', 'current', good, { version: '0.89.0' }, null, 1],
    ['a Node this one is too old for', 'node', good, { engines: { node: '>=99' } }, null, 1],
    ['no sha512', 'download', good, { dist: { tarball: `${h.registry.url}/x.tgz`, shasum: 'abc' } }, null, 1],
    ['another sha512', 'download', good, { dist: { tarball: `${h.registry.url}/x.tgz`, integrity: sha512(Buffer.from('x')) } }, null, 2],
    ['a tarball on plain http elsewhere', 'download', good, { dist: { tarball: 'http://registry.invalid/x.tgz', integrity: sha512(good) } }, null, 1],
    ['a tarball cut off on the way', 'download', good, {}, (req, res) => {
      if (!req.url.startsWith('/tarball')) return false;
      res.setHeader('content-length', good.length);
      res.write(good.subarray(0, 1000), () => res.destroy());
      return true;
    }, 2],
    ['a tarball too large', 'download', Buffer.alloc(21 * 1024 * 1024), {}, null, 2],
    ['a package that is not one', 'install', Buffer.from('not gzip'), {}, null, 2],
    ['a package of another version', 'install', packed({}, '0.95.0'), {}, null, 2],
    ['a path outside the package', 'install', tarball([['package/../../../evil.js', 'x']]), {}, null, 2],
    ['a version that does not start', 'probe', packed({ edit: source('\n;)') }), {}, null, 2],
    ['a version of another protocol', 'probe', packed({ edit: { 'src/daemon-cli.js': text => text.replace('DAEMON_PROTOCOL = 1', 'DAEMON_PROTOCOL = 2') } }), {}, null, 2],
  ];
  for (const [what, result, bytes, manifest, reply, requests] of cases) {
    if (existsSync(join(h.dir, 'check.json'))) h.yesterday();
    h.registry.latest = { version: '0.91.0', bytes, manifest };
    h.registry.answer = reply;
    const { code, output } = await h.run();
    assert.equal(code, 0, `${what}: ${output}`);
    assert.equal(h.check().result, result, `${what}: ${output}`);
    assert.equal(h.registry.paths().length, requests, what);
    assert.deepEqual(h.prepared(), ['0.90.0'], what);
    assert.deepEqual(readdirSync(h.dir).sort(), ['0.90.0', 'check.json'], `${what}: nothing left behind`);
    await h.run();
    assert.deepEqual(h.registry.paths(), [], `${what}: not again the same day`);
  }
  assert.equal(existsSync(join(h.root, 'evil.js')) || existsSync(join(h.config, 'evil.js')), false);

  // And once the offer is good again, it is taken.
  h.yesterday();
  h.registry.latest = { version: '0.91.0', bytes: good };
  h.registry.answer = null;
  await h.run();
  assert.deepEqual(h.prepared(), ['0.91.0', '0.90.0']);
});

test('a registry that never finishes its answer is given up on', async t => {
  const server = http.createServer((req, res) => { if (req.url === '/half') res.write('{'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  process.env.VIBE_USAGE_DAEMON_REGISTRY = url;
  t.after(() => { delete process.env.VIBE_USAGE_DAEMON_REGISTRY; });
  for (const path of ['/silent', '/half']) {
    const started = Date.now();
    await assert.rejects(download(url + path, { proxy: null, maxBytes: 100, timeoutMs: 300 }));
    assert.ok(Date.now() - started < 5000);
  }
  // The hook is for loopback only.
  process.env.VIBE_USAGE_DAEMON_REGISTRY = 'http://registry.invalid';
  await assert.rejects(download(url, { proxy: null, maxBytes: 100, timeoutMs: 300 }), /not an https address/);
});

test('a redirect within the limit and a path instead of an address, as mirrors answer', async t => {
  const h = await setup(t);
  const latest = release(h, '0.91.0');
  h.registry.latest = { ...latest, manifest: { dist: { tarball: '/@vibe-cafe/vibe-usage/-/vibe-usage-0.91.0.tgz', integrity: `sha1-abc ${sha512(latest.bytes)}` } } };
  h.registry.answer = (req, res) => {
    if (!req.url.endsWith('-0.91.0.tgz') || req.url.startsWith('/cdn')) return false;
    res.writeHead(302, { location: `${h.registry.url}/cdn${req.url}` });
    res.end();
    return true;
  };
  const { output } = await h.run();
  assert.deepEqual(h.prepared(), ['0.91.0'], output);
  assert.deepEqual(h.registry.paths(), ['/@vibe-cafe/vibe-usage/latest', '/@vibe-cafe/vibe-usage/-/vibe-usage-0.91.0.tgz',
    '/cdn/@vibe-cafe/vibe-usage/-/vibe-usage-0.91.0.tgz']);
});

test('the two newest versions and the one running are kept', async t => {
  const h = await setup(t);
  for (const version of ['0.87.0', '0.88.0', '0.89.0', COLLECTOR_VERSION]) writePrepared(h.dir, version);
  mkdirSync(join(h.dir, '.staging-old'));
  utimesSync(join(h.dir, '.staging-old'), new Date(0), new Date(0));
  mkdirSync(join(h.dir, '.staging-now'));
  writeFileSync(join(h.dir, 'something else'), '');
  h.registry.latest = release(h, '0.90.0');
  const { output } = await h.run();
  assert.deepEqual(readdirSync(h.dir).sort(), ['.staging-now', '0.89.0', '0.90.0', COLLECTOR_VERSION, 'check.json', 'something else'].sort(), output);
});

test('an unusable leftover of the same version is replaced', async t => {
  const h = await setup(t);
  mkdirSync(join(h.dir, '0.91.0', 'package'), { recursive: true });
  h.registry.latest = release(h, '0.91.0');
  const { output } = await h.run();
  assert.deepEqual(h.prepared(), ['0.91.0'], output);
});

test('unpacking writes regular files and directories only, inside its directory', t => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-unpack-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const into = join(root, 'into');
  unpack(tarball([['package/', '', '5'], ['package/a/b.js', 'text'], ['package/link', '', '2'], ['pax', 'x', 'x'], ['package/hard', '', '1'], ['package/empty']]), into);
  assert.deepEqual(readdirSync(into), ['package']);
  assert.deepEqual(readdirSync(join(into, 'package')).sort(), ['a', 'empty']);
  assert.equal(readFileSync(join(into, 'package', 'a', 'b.js'), 'utf8'), 'text');
  assert.ok(statSync(join(into, 'package', 'empty')).isFile());
  for (const name of ['../out.js', 'package/../../out.js', '/out.js', 'C:\\out.js', 'package\\..\\..\\out.js']) {
    assert.throws(() => unpack(tarball([[name, 'x']]), into), /outside itself/, name);
  }
  assert.deepEqual(readdirSync(root), ['into']);
});

// ---- Network ----

/** A home whose npm uses a registry that only the stand-in proxies can reach. */
async function proxied(t) {
  let latest;
  const stand = await proxyStandIns(t, (req, res) => {
    if (req.headers.authorization || req.headers.cookie) res.statusCode = 400;
    if (stand.redirect && req.url.endsWith('.tgz')) { res.writeHead(302, { location: stand.redirect }); res.end(); return; }
    res.end(req.url.endsWith('/latest') ? JSON.stringify({ version: latest.version,
      dist: { tarball: 'x.tgz', integrity: sha512(latest.bytes) } }) : latest.bytes);
  });
  const home = daemonHome(t);
  latest = release(home, '0.91.0');
  const npmrc = (extra, base = stand.secureBase) => home.writeFile('.npmrc', `registry=${base}/npm/ ; mirror\n${extra ?? ''}`);
  npmrc();
  const env = { ...home.env, NODE_EXTRA_CA_CERTS: TEST_CA_FILE };
  /** The result, and what the proxies and the registry saw. */
  const run = async extra => {
    rmSync(home.dir, { recursive: true, force: true });
    stand.clear();
    const { output } = await checkUpdate({ ...env, ...extra });
    return { result: home.check().result, output, proxy: stand.seen.proxy.slice(), registry: stand.seen.secure.map(({ path }) => path) };
  };
  return { ...home, stand, npmrc, run, hook: (kind, text) => systemProxyHook(home.root, kind, text) };
}

const REGISTRY_PATHS = ['/npm/@vibe-cafe/vibe-usage/latest', '/npm/x.tgz'];

test('the requests go through the environment proxy, the system proxy, or the one npm is set to', async t => {
  const h = await proxied(t);
  const http = `http CONNECT ${SECURE_HOST}:443`;
  const socks = `socks5 ${SECURE_HOST}:443`;
  const { httpProxy, socks: socksProxy } = h.stand;
  for (const [what, env, npmrc, expected] of [
    ['HTTPS_PROXY', { HTTPS_PROXY: `http://${httpProxy}` }, '', http],
    ['ALL_PROXY, SOCKS', { ALL_PROXY: `socks5://${socksProxy}` }, '', socks],
    ['macOS', { VIBE_USAGE_SYSTEM_PROXY: h.hook('scutil', scutilTop({ https: httpProxy })) }, '', http],
    ['macOS, SOCKS', { VIBE_USAGE_SYSTEM_PROXY: h.hook('scutil', scutilTop({ socks: socksProxy })) }, '', socks],
    ['Windows', { VIBE_USAGE_SYSTEM_PROXY: h.hook('reg', regQuery({ server: httpProxy })) }, '', http],
    ['npm', {}, `https-proxy=http://${httpProxy}`, http],
    ['npm before the environment, as npm does it', { HTTPS_PROXY: 'http://127.0.0.1:9' }, `proxy = "socks5://${socksProxy}"`, socks],
    ['npm, from its other files', { npm_config_https_proxy: `http://${httpProxy}/` }, '', http],
    ['npm, from the user\'s environment', { NPM_CONFIG_HTTPS_PROXY: `http://${httpProxy}` }, '', http],
    ['npm, both schemes, before HTTPS_PROXY', { NPM_CONFIG_PROXY: `socks5://${socksProxy}`, HTTPS_PROXY: 'http://127.0.0.1:9' }, '', socks],
    ['npm, off in ~/.npmrc and set in the environment', { NPM_CONFIG_PROXY: `http://${httpProxy}` }, 'proxy=null', http],
    ['npm, a new address in ~/.npmrc since the service started', { npm_config_https_proxy: 'http://127.0.0.1:9' }, `proxy=http://${httpProxy}`, http],
    // npm's own proxy is a route even where the system's cannot be worked out.
    ['npm over an unreadable system proxy', { VIBE_USAGE_SYSTEM_PROXY: '1' }, `proxy=http://${httpProxy}`, http],
  ]) {
    h.npmrc(npmrc);
    const seen = await h.run(env);
    assert.equal(seen.result, 'installed', `${what}: ${seen.output}`);
    assert.deepEqual(seen.registry, REGISTRY_PATHS, what);
    // Newer Node keeps the tunnel for the second request; there is no other way in.
    assert.ok(seen.proxy.length > 0 && seen.proxy.every(line => line === expected), `${what}: ${seen.proxy.join('\n')}`);
  }
});

test('without a route that can be followed nothing is sent', async t => {
  const h = await proxied(t);
  // Here the registry can be reached without a proxy too: a direct request would be seen.
  const direct = { NODE_OPTIONS: RESOLVE_SECURE_HOST };
  h.npmrc('', h.stand.secureDirectBase);
  const none = await h.run(direct);
  assert.deepEqual([none.result, none.proxy, none.registry], ['installed', [], REGISTRY_PATHS], none.output);
  for (const [what, env, npmrc] of [
    ['a system proxy that cannot be read', { VIBE_USAGE_SYSTEM_PROXY: '1' }],
    ['automatic discovery', { VIBE_USAGE_SYSTEM_PROXY: h.hook('scutil', scutilTop({ discovery: true })) }],
    ['SOCKS4', { ALL_PROXY: `socks4://${h.stand.socks}` }],
    ['an npm proxy with a variable', {}, 'proxy=http://${CORP_PROXY}'],
    ['an npm proxy of an unknown kind', {}, `https-proxy=socks4://${h.stand.socks}`],
  ]) {
    h.npmrc(npmrc, h.stand.secureDirectBase);
    const seen = await h.run({ ...direct, ...env });
    assert.equal(seen.result, 'route', `${what}: ${seen.output}`);
    assert.deepEqual([seen.proxy, seen.registry], [[], []], what);
  }
  // A proxy that is set but not running is a failure, never a direct request.
  h.npmrc('', h.stand.secureDirectBase);
  const dead = await h.run({ ...direct, VIBE_USAGE_SYSTEM_PROXY: h.hook('scutil', scutilTop({ https: `127.0.0.1:${await deadPort()}` })) });
  assert.equal(dead.result, 'network', dead.output);
  assert.deepEqual(dead.registry, []);
});

test('a redirect to another host has its own route worked out', async t => {
  const h = await proxied(t);
  h.stand.redirect = 'https://cdn.vibe-usage-proxy-test.invalid/x.tgz';
  // The system answers per host: the mirror's CDN has settings the CLI cannot follow.
  mkdirSync(join(h.root, 'scutil'));
  writeFileSync(join(h.root, 'scutil', 'default'), scutilTop({ https: h.stand.httpProxy }));
  writeFileSync(join(h.root, 'scutil', 'cdn.vibe-usage-proxy-test.invalid'), scutilTop({ discovery: true }));
  const system = await h.run({ VIBE_USAGE_SYSTEM_PROXY: `scutil:${join(h.root, 'scutil')}` });
  assert.equal(system.result, 'route', system.output);
  assert.deepEqual(system.registry, REGISTRY_PATHS);
  assert.ok(system.proxy.every(line => line.endsWith(`${SECURE_HOST}:443`)), system.proxy.join('\n'));
  // npm's proxy takes every hop.
  h.npmrc(`proxy=http://${h.stand.httpProxy}`);
  const npm = await h.run();
  assert.equal(npm.result, 'download');
  assert.equal(npm.proxy.at(-1), 'http CONNECT cdn.vibe-usage-proxy-test.invalid:443');
});

test('the registry and the proxy are read from ~/.npmrc as npm reads them', t => {
  const home = daemonHome(t);
  const read = (text, env = {}) => {
    home.writeFile('.npmrc', text);
    return npmSettings({ home: home.root, env });
  };
  const official = 'https://registry.npmjs.org';
  assert.deepEqual(npmSettings({ home: join(home.root, 'none'), env: {} }), { registry: official, proxy: null });
  for (const [text, registry] of [
    ['registry=https://registry.npmmirror.com/ # 国内镜像', 'https://registry.npmmirror.com'],
    ['registry=https://a.example/\n@vibe-cafe:registry = "https://b.example/npm/"', 'https://b.example/npm'],
    ['; registry=https://a.example/\n#registry=https://b.example', official],
    ['registry=http://a.example/', official],
    ['registry=https://me:pw@a.example/', official],
    ['registry=https://${HOST}/', official],
    ['registry=https://a.example/\n//a.example/:_authToken=t', official],
    ['registry=https://a.example/\n//other.example/:_authToken=t', 'https://a.example'],
    ['registry=https://a.example/\n_auth=t', official],
  ]) assert.equal(read(text).registry, registry, text);

  assert.equal(read('proxy=http://a:1\nhttps-proxy=http://b:2').proxy, 'http://b:2');
  assert.equal(read('proxy=null\nhttps-proxy=false\n').proxy, null);
  assert.equal(read('https-proxy=null\nproxy=http://a:1').proxy, 'http://a:1');
  for (const name of ['npm_config_https_proxy', 'NPM_CONFIG_HTTPS_PROXY', 'npm_config_HTTPS_PROXY', 'NPM_CONFIG_PROXY']) {
    assert.equal(read('', { [name]: 'http://a:1' }).proxy, 'http://a:1', name);
    assert.equal(read('proxy=http://b:2', { [name]: 'http://a:1' }).proxy, 'http://b:2', name);
    // Off in the file, on in the environment: npm goes through the proxy, so nothing may go direct.
    assert.equal(read('proxy=null\nhttps-proxy=null', { [name]: 'http://a:1' }).proxy, 'http://a:1', name);
    assert.equal(read('', { [name]: '' }).proxy, null, name);
    assert.equal(read('', { [name]: 'null' }).proxy, null, name);
  }
  assert.equal(read('', { NPM_CONFIG_PROXY: 'http://a:1', NPM_CONFIG_HTTPS_PROXY: 'http://b:2' }).proxy, 'http://b:2');
  assert.throws(() => read('', { NPM_CONFIG_HTTPS_PROXY: 'socks4://a:1' }), /cannot be followed/);
  for (const text of ['proxy=http://${X}', 'https-proxy=socks4://a:1']) assert.throws(() => read(text), /cannot be followed/);
});

// ---- Proxies the CLI cannot follow ----

test('Linux: a proxy in the desktop settings is noticed, a server without a desktop is not in the way', t => {
  const home = daemonHome(t);
  const failing = (code, stderr = '') => () => { throw Object.assign(new Error('x'), { code, status: 1, stderr }); };
  const noGsettings = failing('ENOENT');
  const linux = (run, env = {}) => unfollowedProxy({ platform: 'linux', env, home: home.root, run });
  assert.equal(linux(() => "'none'\n"), false);
  assert.equal(linux(() => "'manual'\n"), true);
  assert.equal(linux(() => "'auto'\n"), true);
  assert.equal(linux(noGsettings), false);
  assert.equal(linux(failing(undefined, 'No such schema “org.gnome.system.proxy”')), false);
  assert.equal(linux(failing('ETIMEDOUT')), true, 'cannot tell');
  // Proxy variables are followed, whatever the desktop says.
  assert.equal(linux(() => assert.fail('not asked'), { https_proxy: 'http://127.0.0.1:1' }), false);

  for (const [text, expected] of [
    ['[Proxy Settings]\nProxyType=0\nhttpProxy=http://a 1\n', false],
    ['[$Version]\nupdate_info=x\n\n[Proxy Settings]\nNoProxyFor=\nProxyType=1\n', true],
    ['[Proxy Settings][$i]\nProxyType[$i]=2\n', true],
    ['[Proxy Settings]\nhttpProxy=x\n[Other]\nProxyType=1\n', false],
    ['', false],
  ]) {
    home.writeFile('.config/kioslaverc', text);
    assert.equal(linux(noGsettings), expected, text);
  }
  home.writeFile('xdg/kioslaverc', '[Proxy Settings]\nProxyType=1');
  assert.equal(linux(noGsettings, { XDG_CONFIG_HOME: join(home.root, 'xdg') }), true);
});

test('Linux: the check itself asks the desktop settings first', { skip: process.platform === 'win32' }, async t => {
  const h = await setup(t);
  h.registry.latest = { version: COLLECTOR_VERSION, bytes: Buffer.from('not needed') };
  h.writeFile('bin/gsettings', '#!/bin/sh\ncat "$HOME/mode"\n');
  chmodSync(join(h.root, 'bin', 'gsettings'), 0o755);
  const env = { ...h.env, PATH: `${join(h.root, 'bin')}:/usr/bin:/bin`,
    // Also on macOS, where the hook would otherwise have to answer for the system.
    NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent("Object.defineProperty(process, 'platform', { value: 'linux' })")}` };
  delete env.VIBE_USAGE_SYSTEM_PROXY;
  for (const [mode, result, requests] of [["'manual'", 'route', 0], ["'none'", 'current', 1]]) {
    rmSync(h.dir, { recursive: true, force: true });
    h.writeFile('mode', `${mode}\n`);
    const { output } = await checkUpdate(env);
    assert.equal(h.check().result, result, output);
    assert.equal(h.registry.paths().length, requests, mode);
  }
});

test('Windows: automatic detection stops the check only when the system finds a proxy or cannot tell', () => {
  const connections = flags => `\r\nHKEY_CURRENT_USER\\…\\Connections\r\n    DefaultConnectionSettings    REG_BINARY    4600000005000000${flags}0000000000000000\r\n\r\n`;
  const windows = ({ settings = regQuery({ enable: false }), flags = '09', answer = 'ERROR 12180' }) => {
    const asked = [];
    const run = (command, args) => {
      asked.push(command);
      if (command === 'powershell.exe') {
        if (answer instanceof Error) throw answer;
        return answer;
      }
      if (args[1].startsWith('HKLM')) throw Object.assign(new Error('no policy'), { status: 1 });
      if (!args[1].endsWith('\\Connections')) return settings;
      if (flags === null) throw Object.assign(new Error('no such value'), { status: 1 });
      return connections(flags);
    };
    return [unfollowedProxy({ platform: 'win32', env: {}, run }), asked.includes('powershell.exe')];
  };
  // [stops, asked the system]
  assert.deepEqual(windows({}), [false, true], 'on by default, and the network offers none');
  assert.deepEqual(windows({ answer: 'FOUND' }), [true, true]);
  assert.deepEqual(windows({ answer: 'ERROR 12005' }), [true, true]);
  assert.deepEqual(windows({ answer: new Error('timed out') }), [true, true]);
  assert.deepEqual(windows({ flags: '01', answer: 'FOUND' }), [false, false], 'switched off');
  assert.deepEqual(windows({ flags: null }), [false, true]);
  // Whether a machine-wide policy applies is unknown: not surely off.
  assert.equal(windowsAutoDetectOff((command, [, key]) => {
    if (key.startsWith('HKLM')) throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
    return connections('01');
  }), false);
  // A proxy the settings name is followed (or refused) by its route.
  assert.deepEqual(windows({ settings: regQuery({ server: '127.0.0.1:7890' }), answer: 'FOUND' }), [false, false]);
  assert.deepEqual(windows({ settings: regQuery({ enable: false, pac: 'http://127.0.0.1/p.pac' }), answer: 'FOUND' }), [false, false]);
  // One for http only sends https direct, unless the detection finds another.
  assert.deepEqual(windows({ settings: regQuery({ server: 'http=127.0.0.1:7890' }), answer: 'FOUND' }), [true, true]);
  assert.deepEqual(windows({ settings: regQuery({ server: 'http=127.0.0.1:7890' }) }), [false, true]);
  assert.deepEqual(windows({ settings: regQuery({ server: '???' }) }), [true, false], 'unreadable');
});

test('Windows: the check itself sends nothing where automatic detection finds a proxy or the settings cannot be read', { skip: process.platform === 'win32' }, async t => {
  const h = await setup(t);
  h.registry.latest = { version: COLLECTOR_VERSION, bytes: Buffer.from('not needed') };
  // Stand-ins for the two Windows programs, which a shell script can only be elsewhere.
  h.writeFile('bin/reg', `#!/bin/sh
case "$2" in
  HKLM*) exit 1 ;;
  *Connections) echo '    DefaultConnectionSettings    REG_BINARY    460000000500000009000000' ;;
  *) if [ -f "$HOME/fail-once" ]; then rm "$HOME/fail-once"; exit 1; fi; cat "$HOME/settings" ;;
esac
`);
  h.writeFile('bin/powershell.exe', '#!/bin/sh\ncat "$HOME/detected"\n');
  for (const name of ['reg', 'powershell.exe']) chmodSync(join(h.root, 'bin', name), 0o755);
  const env = { ...h.env, PATH: `${join(h.root, 'bin')}:/usr/bin:/bin`,
    NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent("Object.defineProperty(process, 'platform', { value: 'win32' })")}` };
  delete env.VIBE_USAGE_SYSTEM_PROXY;
  const none = regQuery({ enable: false });
  for (const [what, settings, detected, failOnce, result, requests] of [
    ['no proxy, none detected', none, 'ERROR 12180', false, 'current', 1],
    ['no proxy, one detected', none, 'FOUND', false, 'route', 0],
    ['a proxy for http only, another detected', regQuery({ server: 'http=127.0.0.1:9' }), 'FOUND', false, 'route', 0],
    ['settings that can be read only the second time', none, 'ERROR 12180', true, 'route', 0],
  ]) {
    rmSync(h.dir, { recursive: true, force: true });
    h.writeFile('settings', settings);
    h.writeFile('detected', detected);
    if (failOnce) h.writeFile('fail-once', '');
    const { output } = await checkUpdate(env);
    assert.equal(h.check().result, result, `${what}: ${output}`);
    assert.equal(h.registry.paths().length, requests, what);
  }
});

test('Windows: the system answers the detection', { skip: process.platform !== 'win32' }, () => {
  assert.match(windowsAutoDetect(), /^(FOUND|ERROR \d+)$/);
});
