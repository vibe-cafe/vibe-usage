// Terminal quota reads of Kimi, ZCode and OpenCode Go follow the system proxy
// (#260, approved by the maintainer 2026-12-16), as Cursor does since #218.
// Synthetic keys and tokens, a temporary HOME and local stand-ins only: the
// vendor is a local HTTPS server under a made-up name that only the stand-in
// proxies can reach, or a loopback server where a direct request would be
// counted. The machine's own proxy settings are never read: every case hands
// the CLI a recorded `scutil --proxy` / `reg query` answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { vendorRoute, VENDOR_SYSTEM_PROXY_BLOCKS } from '../src/system-route.js';
import { deadPort, proxyStandIns, regQuery, scutilTop, systemProxyHook, TEST_CA_FILE } from '../test-support/proxy-stand-ins.js';

// A PAC address nothing serves (the CLI reads it since #261): a port taken and let go.
const CLOSED_PAC = `http://127.0.0.1:${await deadPort()}/proxy.pac`;

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const NOW = Date.now();
const KIMI_USAGE = { usage: { name: 'Weekly', used: 25, limit: 100, reset_at: new Date(NOW + 86400000).toISOString() } };
const ZAI_USAGE = { code: 200, success: true, data: { limits: [{ type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 25,
  nextResetTime: NOW + 3600000 }] } };
const GO_USAGE = { usage: { rolling: { status: 'ok', percent: 3, resetsAt: new Date(NOW + 3600000).toISOString() } } };
const PRODUCTS = ['kimi-code', 'zcode', 'opencode-go'];

/** The three vendors' endpoints, on whichever stand-in the route reaches. */
function vendor(req, res) {
  const path = new URL(req.url, 'http://stand-in').pathname;
  const send = body => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (path === '/api/oauth/token') return send({ access_token: 'fresh-access', refresh_token: 'rotated-refresh', expires_in: 900 });
  if (path === '/coding/v1/usages') return send(KIMI_USAGE);
  if (path === '/api/monitor/usage/quota/limit') return send(ZAI_USAGE);
  if (path === '/zen/go/v1/usage') return send(GO_USAGE);
  res.writeHead(404);
  res.end();
}

const USAGE_PATH = { 'kimi-code': '/coding/v1/usages', zcode: '/api/monitor/usage/quota/limit', 'opencode-go': '/zen/go/v1/usage' };

// The reader in its own process, set up the way `vibe-usage` sets itself up
// (`setupEnvProxy()` first); the stand-in URLs come in as options.
const SCRIPT = `
  const { setupEnvProxy } = await import(${JSON.stringify(new URL('../src/env-proxy.js', import.meta.url).href)});
  setupEnvProxy();
  const { fetchQuotaProducts } = await import(${JSON.stringify(new URL('../src/quotas/registry.js', import.meta.url).href)});
  const { id, ...options } = JSON.parse(process.env.QUOTA_TEST_OPTIONS);
  const { products: [product] } = await fetchQuotaProducts([id], { ...options, now: new Date() });
  console.log(JSON.stringify(product));
`;

async function harness(t) {
  const home = mkdtempSync(join(tmpdir(), 'vbu-quota-system-proxy-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const stand = await proxyStandIns(t, vendor);
  const kimiFile = join(home, '.kimi-code', 'credentials', 'kimi-code.json');
  mkdirSync(join(home, '.kimi-code', 'credentials'), { recursive: true });
  // An access token past its expiry: the read renews it first, then reads.
  const writeKimi = () => writeFileSync(kimiFile, JSON.stringify({
    access_token: 'expired-access', refresh_token: 'original-refresh', expires_at: 1, expires_in: 900,
  }), { mode: 0o600 });
  const goDir = join(home, 'opencode');
  mkdirSync(goDir);
  writeFileSync(join(goDir, 'auth.json'), JSON.stringify({ 'opencode-go': { type: 'api', key: 'sk-synthetic-go' } }));
  const baseEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(https?|all|no)_proxy$/i.test(key)
      && !['NODE_USE_ENV_PROXY', 'NODE_OPTIONS', 'VIBE_USAGE_SURFACE', 'VIBE_USAGE_SURFACE_VERSION'].includes(key))),
    HOME: home, USERPROFILE: home, VIBE_USAGE_CONFIG_DIR: home, VIBE_USAGE_QUOTA_CACHE_DIR: home,
    KIMI_CODE_HOME: join(home, '.kimi-code'), KIMI_SHARE_DIR: join(home, 'no-legacy-kimi'),
    BIGMODEL_API_KEY: 'synthetic-bigmodel-key', VIBE_USAGE_OPENCODE_DIRS: goDir,
    NODE_EXTRA_CA_CERTS: TEST_CA_FILE,
  };
  /** One product's quota read against `base`, with `extra` in its environment; Kimi's login expired unless `keepLogin`. */
  const read = (id, base, extra = {}, { keepLogin = false, oauthBase = base } = {}) => {
    if (id === 'kimi-code' && !keepLogin) writeKimi();
    const options = { id, home, usageURL: `${base}${USAGE_PATH[id]}`, oauthURL: `${oauthBase}/api/oauth/token` };
    return new Promise((resolve, reject) => {
      execFile(process.execPath, ['--input-type=module', '-e', SCRIPT], {
        cwd: ROOT, env: { ...baseEnv, ...extra, QUOTA_TEST_OPTIONS: JSON.stringify(options) }, timeout: 60_000,
      }, (error, stdout, stderr) => {
        if (error) reject(new Error(`${error.message}\n${stderr}`));
        else resolve(JSON.parse(stdout.trim().split('\n').pop()));
      });
    });
  };
  const hook = (kind, text) => systemProxyHook(home, kind, text);
  return { ...stand, home, kimiFile, read, hook };
}

test('a fixed system proxy is followed by all three, Kimi\'s login renewal included', async t => {
  const h = await harness(t);
  for (const [system, expected] of [
    [h.hook('scutil', scutilTop({ http: h.httpProxy, https: h.httpProxy, exceptions: ['127.0.0.1', '*.local'] })),
      'http CONNECT tunnel-target.vibe-usage-proxy-test.invalid:443'],
    [h.hook('reg', regQuery({ server: `socks=${h.socks}`, override: 'localhost;127.*;10.*;<local>' })),
      'socks5 tunnel-target.vibe-usage-proxy-test.invalid:443'],
  ]) {
    for (const id of PRODUCTS) {
      h.clear();
      const product = await h.read(id, h.secureBase, { VIBE_USAGE_SYSTEM_PROXY: system });
      assert.equal(product.status, 'ok', `${id}: ${product.message}`);
      // The vendor stand-in has no other way in than the proxy.
      assert.equal(h.seen.proxy.length, h.seen.secure.length, id);
      assert.ok(h.seen.proxy.every(line => line === expected), h.seen.proxy.join('\n'));
      assert.ok(h.seen.secure.every(request => request.authorization || request.path === '/api/oauth/token'), id);
      if (id === 'kimi-code') {
        assert.deepEqual(h.seen.secure.map(request => request.path), ['/api/oauth/token', '/coding/v1/usages']);
        assert.equal(h.seen.secure[1].authorization, 'Bearer fresh-access');
        const saved = JSON.parse(readFileSync(h.kimiFile, 'utf8'));
        assert.equal(saved.access_token, 'fresh-access');
        assert.equal(saved.refresh_token, 'rotated-refresh');
      } else {
        assert.deepEqual(h.seen.secure.map(request => request.path), [USAGE_PATH[id]]);
      }
    }
  }
});

test('PAC, automatic discovery, unreadable settings, an empty answer or an unsure bypass send nothing', async t => {
  const h = await harness(t);
  // The vendor on loopback here: a direct request would reach it and be counted.
  for (const [system, why] of [
    [h.hook('scutil', scutilTop({ https: h.httpProxy, pac: CLOSED_PAC })), /PAC script/],
    [h.hook('reg', regQuery({ server: h.httpProxy, pac: CLOSED_PAC })), /PAC script/],
    [h.hook('scutil', scutilTop({ discovery: true })), /automatic discovery/],
    ['1', /could not be read/],
    // #265: the system could not read its own settings.
    [h.hook('scutil', '<dictionary> {\n}\n'), /could not be read/],
    // `host:port` may or may not mean this host.
    [h.hook('scutil', scutilTop({ http: h.httpProxy, https: h.httpProxy, exceptions: [`127.0.0.1:${h.plainPort}`] })), /bypass list/],
  ]) {
    for (const id of PRODUCTS) {
      h.clear();
      const product = await h.read(id, h.plainBase, { VIBE_USAGE_SYSTEM_PROXY: system });
      assert.equal(product.status, 'unsupported', id);
      assert.equal(product.pauseReason, 'proxyUnsupported');
      assert.equal(product.failureReason, undefined);
      assert.match(product.message, why);
      assert.match(product.message, /not sent.*Set HTTPS_PROXY in the terminal, or let the desktop app read it/);
      assert.deepEqual(h.seen, { secure: [], plain: [], proxy: [] }, `${id}: not a single request`);
    }
    // Kimi's login was not renewed either.
    assert.equal(JSON.parse(readFileSync(h.kimiFile, 'utf8')).access_token, 'expired-access');
  }
});

test('Kimi\'s renewal and usage read are routed by host: each through the proxy the system names for it', async t => {
  const h = await harness(t);
  // macOS answers per host (`scutil --proxy <host>`): the login server (here
  // the loopback stand-in) through SOCKS, the usage host through the HTTPS proxy.
  const dir = join(h.home, 'per-host');
  mkdirSync(dir);
  const perHost = (host, settings) => writeFileSync(join(dir, host), `server = ${host}\n\nproxy #1\n${settings}`);
  perHost('127.0.0.1', scutilTop({ socks: h.socks }));
  perHost('tunnel-target.vibe-usage-proxy-test.invalid', scutilTop({ https: h.httpProxy }));
  const product = await h.read('kimi-code', h.secureBase, { VIBE_USAGE_SYSTEM_PROXY: `scutil:${dir}` }, { oauthBase: h.plainBase });
  assert.equal(product.status, 'ok', product.message);
  assert.deepEqual(h.seen.proxy, [`socks5 127.0.0.1:${h.plainPort}`, 'http CONNECT tunnel-target.vibe-usage-proxy-test.invalid:443']);
  assert.deepEqual(h.seen.plain.map(request => request.path), ['/api/oauth/token']);
  assert.deepEqual(h.seen.secure.map(request => [request.path, request.authorization]), [['/coding/v1/usages', 'Bearer fresh-access']]);
});

test('a cached reading does not stand in for a pause', async t => {
  const h = await harness(t);
  const pac = h.hook('scutil', scutilTop({ pac: CLOSED_PAC }));
  for (const id of PRODUCTS) {
    assert.equal((await h.read(id, h.plainBase, { VIBE_USAGE_SYSTEM_PROXY: '0' })).status, 'ok', id);
    h.clear();
    const paused = await h.read(id, h.plainBase, { VIBE_USAGE_SYSTEM_PROXY: pac }, { keepLogin: true });
    assert.equal(paused.status, 'unsupported', id);
    assert.equal(paused.pauseReason, 'proxyUnsupported');
    assert.notEqual(paused.source, 'cache');
    assert.deepEqual(paused.meters, []);
    assert.deepEqual(h.seen, { secure: [], plain: [], proxy: [] }, id);
  }
});

test('no system proxy goes direct; proxy variables win; a desktop app\'s run is unchanged', async t => {
  const h = await harness(t);
  const pac = h.hook('scutil', scutilTop({ pac: CLOSED_PAC }));
  for (const id of PRODUCTS) {
    h.clear();
    const direct = await h.read(id, h.plainBase, { VIBE_USAGE_SYSTEM_PROXY: '0' });
    assert.equal(direct.status, 'ok', id);
    assert.ok(h.seen.plain.length > 0);
    assert.deepEqual(h.seen.proxy, []);

    h.clear();
    const viaVariable = await h.read(id, h.secureBase, { VIBE_USAGE_SYSTEM_PROXY: pac, HTTPS_PROXY: `http://${h.httpProxy}` });
    assert.equal(viaVariable.status, 'ok', `${id}: ${viaVariable.message}`);
    // Node 24's own proxy support may carry several requests over one tunnel; the vendor has no other way in.
    assert.ok(h.seen.secure.length > 0 && h.seen.proxy.length > 0, h.seen.proxy.join('\n'));
    assert.ok(h.seen.proxy.every(line => line === 'http CONNECT tunnel-target.vibe-usage-proxy-test.invalid:443'), h.seen.proxy.join('\n'));

    h.clear();
    const app = await h.read(id, h.plainBase, { VIBE_USAGE_SYSTEM_PROXY: pac, VIBE_USAGE_SURFACE: 'mac-app' });
    assert.equal(app.status, 'ok', id);
    assert.ok(h.seen.plain.length > 0);
    assert.deepEqual(h.seen.proxy, []);
  }
});

test('a system proxy that is not running fails the read, never direct, and the cached reading is shown', async t => {
  const h = await harness(t);
  const down = h.hook('reg', regQuery({ server: `127.0.0.1:${await deadPort()}` }));
  for (const id of PRODUCTS) {
    // A first reading with no system proxy fills the cache.
    assert.equal((await h.read(id, h.plainBase, { VIBE_USAGE_SYSTEM_PROXY: '0' })).status, 'ok');
    h.clear();
    // Kimi keeps the login the first read renewed (the cache is scoped to it).
    const product = await h.read(id, h.plainBase, { VIBE_USAGE_SYSTEM_PROXY: down }, { keepLogin: true });
    assert.equal(product.status, 'ok', `${id}: ${product.message}`);
    assert.equal(product.source, 'cache');
    assert.ok(product.failureReason, id);
    assert.deepEqual(h.seen, { secure: [], plain: [], proxy: [] }, `${id}: nothing direct`);
  }
});

test('vendorRoute: an environment proxy it cannot follow first, the apps unchanged, Bun', () => {
  const urls = ['https://api.kimi.com/coding/v1/usages', 'https://auth.kimi.com/api/oauth/token'];
  const fixed = { kind: 'fixed', proxies: { https: 'http://127.0.0.1:7890', http: null }, bypass: { entries: [], simpleHosts: false, globs: 'mac' } };
  const at = settings => () => settings;
  const notAsked = () => assert.fail('not asked');
  assert.equal(vendorRoute(urls, { env: {}, blockFor: () => ({ reason: 'socks' }), systemProxy: notAsked }).block.reason, 'socks');
  assert.deepEqual(vendorRoute(urls, { env: { VIBE_USAGE_SURFACE: 'windows-app' }, blockFor: () => null, systemProxy: notAsked }), {});
  assert.deepEqual(vendorRoute(urls, { env: { HTTPS_PROXY: 'http://127.0.0.1:1' }, blockFor: () => null, systemProxy: notAsked }), {});
  assert.deepEqual(vendorRoute(urls, { env: {}, blockFor: () => null, systemProxy: at({ kind: 'none' }) }), {});
  assert.equal(typeof vendorRoute(urls, { env: {}, blockFor: () => null, systemProxy: at(fixed) }).fetch, 'function');
  for (const [kind, reason] of [['pac', 'systemProxyPac'], ['autoDiscovery', 'systemProxyAutoDiscovery'], ['unreadable', 'systemProxyUnreadable']]) {
    const { block } = vendorRoute(urls, { env: {}, blockFor: () => null, systemProxy: at({ kind }) });
    assert.equal(block.reason, reason);
    assert.match(block.notice, /可在终端设置 HTTPS_PROXY，或交给桌面端读取/);
  }
  // Bun cannot host the tunnel: a proxied route stops, an all-direct one does not.
  assert.equal(vendorRoute(urls, { env: {}, blockFor: () => null, versions: { bun: '1.3.14' }, systemProxy: at(fixed) }).block,
    VENDOR_SYSTEM_PROXY_BLOCKS.bun);
  const bypassed = { ...fixed, bypass: { entries: ['*.kimi.com'], simpleHosts: false, globs: 'mac' } };
  assert.deepEqual(vendorRoute(urls, { env: {}, blockFor: () => null, versions: { bun: '1.3.14' }, systemProxy: at(bypassed) }), {});
});
