// Terminal quota reads of Antigravity and Grok hand the official program the
// system proxy, or do not start it (approved by the maintainer 2026-12-31).
// Fake programs, a temporary HOME and recorded `scutil --proxy` / `reg query`
// answers only: no `agy`, `grok` or desktop engine is started, the machine's
// own proxy settings are never read, and the egress check's request is a stub
// that only notes which host it was asked for.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { EGRESS_GATED_PRODUCTS, egressPauseFor } from '../src/egress-check.js';
import { antigravityDesktopPaths } from '../src/quotas/providers/antigravity.js';
import { runAntigravityCommand } from '../src/quotas/providers/antigravity-process.js';
import { fetchQuotaProducts } from '../src/quotas/registry.js';
import { programRoute, VENDOR_SYSTEM_PROXY_BLOCKS } from '../src/system-route.js';
import { deadPort, regQuery, scutilTop, systemProxyHook } from '../test-support/proxy-stand-ins.js';

const { antigravity: AGY, grok: GROK } = EGRESS_GATED_PRODUCTS;
const PRODUCTS = ['antigravity', 'grok'];
const PROXY = '127.0.0.1:7890';
const LOOPBACK = 'localhost,127.0.0.1,::1,[::1]';
// A PAC address nothing serves.
const CLOSED_PAC = `http://127.0.0.1:${await deadPort()}/proxy.pac`;
const NOW = new Date('2026-12-31T12:00:00Z');
const PERIOD = { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-12-28T00:00:00Z', end: '2027-01-04T00:00:00Z' };
const BUCKET = { id: 'gemini-5h', window: '5h', remaining_fraction: 0.75, reset_time: '2026-12-31T15:00:00Z' };

// Both programs in one: note how it was started, then answer as `agy` or as `grok agent stdio`.
const FAKE_PROGRAM = `
  const { appendFileSync } = require('node:fs');
  const args = process.argv.slice(1);
  appendFileSync(process.env.TRACE, JSON.stringify({ args, env: process.env }) + '\\n');
  if (args[0] === '--version') console.log('1.5.13');
  else if (args[0] === '-p') console.log(process.env.AGY_USAGE);
  else require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method } = JSON.parse(line);
    const result = method === 'initialize' ? { protocolVersion: 1 } : { config: JSON.parse(process.env.GROK_CONFIG) };
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
`;
const spawnImpl = (_, args, options) => spawn(process.execPath, ['-e', FAKE_PROGRAM, '--', ...args], options);
const proxyNames = env => Object.keys(env).filter(name => /^(https?|all|no)_proxy$/i.test(name)).sort();

function harness(t) {
  const home = mkdtempSync(join(tmpdir(), 'vbu-program-proxy-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const grokBinary = join(home, 'grok');
  const logPath = join(home, '.grok', 'logs', 'unified.jsonl');
  const trace = join(home, 'started');
  mkdirSync(dirname(logPath), { recursive: true });
  const base = {
    HOME: home, USERPROFILE: home, PATH: home, VIBE_USAGE_QUOTA_CACHE_DIR: home, ANTIGRAVITY_CLI_PATH: process.execPath,
    TRACE: trace, GROK_CONFIG: JSON.stringify({ currentPeriod: PERIOD, creditUsagePercent: 17 }),
    AGY_USAGE: JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini', buckets: [BUCKET] }] } } }),
  };
  /** One read with `extra` in its environment, and every host the egress check asked (answering `region`). */
  const read = async (id, extra, { region = 'US', ...options } = {}) => {
    rmSync(trace, { force: true });
    const environment = { ...base, ...extra };
    const before = { ...environment };
    const checked = [];
    const { products: [product] } = await fetchQuotaProducts([id], {
      home, environment, platform: 'linux', now: NOW, grokBinary, spawnImpl, discoverImpl: async () => [],
      commandImpl: (binary, args, given) => runAntigravityCommand(binary, args, { ...given, spawnImpl }),
      egressPause: (product, given) => egressPauseFor(product, {
        ...given, fingerprint: 'net', trace: async host => { checked.push(host); return region; },
      }),
      ...options,
    });
    rmSync(join(home, 'egress-checks.json'), { force: true });
    assert.deepEqual(environment, before, 'the caller\'s environment stays as it was');
    const started = existsSync(trace)
      ? readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    return { product, checked, started };
  };
  return {
    home, base, read,
    hook: (kind, text) => systemProxyHook(home, kind, text),
    perHost: answers => {
      const dir = mkdtempSync(join(home, 'per-host-'));
      for (const [host, text] of Object.entries(answers)) {
        writeFileSync(join(dir, host), host === 'default' ? text : `server = ${host}\n\nproxy #1\n${text}`);
      }
      return `scutil:${dir}`;
    },
    writeGrokLog: () => appendFileSync(logPath, `${JSON.stringify({ ts: '2026-12-30T00:00:00.000Z',
      msg: 'billing: fetched credits config', ctx: { config: { currentPeriod: PERIOD, creditUsagePercent: 81 } } })}\n`),
  };
}

test('programRoute: one proxy for every address is handed over, all direct changes nothing, anything else stops', t => {
  const h = harness(t);
  const route = (product, system, env = {}) => programRoute(product, { env: { ...env, VIBE_USAGE_SYSTEM_PROXY: system } });
  const reason = answer => answer.block?.reason;
  const http = scutilTop({ http: PROXY, https: PROXY, exceptions: ['127.0.0.1', '*.local'] });
  for (const product of [AGY, GROK]) {
    for (const system of [h.hook('scutil', http), h.hook('reg', regQuery({ server: PROXY, override: 'localhost;127.*;<local>' }))]) {
      assert.deepEqual(route(product, system), { proxy: `http://${PROXY}` });
    }
    const hosts = product.urls.map(url => new URL(url).hostname);
    for (const direct of ['0', h.hook('scutil', scutilTop()), h.hook('scutil', scutilTop({ http: PROXY })),
      h.hook('scutil', scutilTop({ https: PROXY, exceptions: hosts }))]) {
      assert.deepEqual(route(product, direct), {});
    }
    for (const [system, why] of [
      ['1', 'systemProxyUnreadable'],
      [h.hook('scutil', '<dictionary> {\n}\n'), 'systemProxyUnreadable'],
      [h.hook('scutil', scutilTop({ https: PROXY, pac: CLOSED_PAC })), 'systemProxyPac'],
      [h.hook('scutil', scutilTop({ discovery: true })), 'systemProxyAutoDiscovery'],
      [h.hook('scutil', scutilTop({ https: PROXY, exceptions: [`${hosts[1]}:443`] })), 'systemProxyBypassUnsure'],
      // One address direct, or through another proxy.
      [h.hook('scutil', scutilTop({ https: PROXY, exceptions: [hosts[1]] })), 'systemProxySplitRoute'],
      [h.hook('scutil', scutilTop({ https: PROXY, exceptions: [hosts[0]] })), 'systemProxySplitRoute'],
      [h.perHost({ default: http, [hosts[1]]: scutilTop({ https: '127.0.0.1:7891' }) }), 'systemProxySplitRoute'],
    ]) {
      assert.equal(reason(route(product, system)), why);
      // Proxy variables and a desktop app's run already say the route: the system is not asked.
      for (const env of [{ HTTPS_PROXY: 'http://127.0.0.1:1' }, { HTTP_PROXY: 'http://127.0.0.1:1' }, { ALL_PROXY: 'http://127.0.0.1:1' },
        { VIBE_USAGE_SURFACE: 'mac-app' }, { VIBE_USAGE_SURFACE: 'windows-app' }]) {
        assert.deepEqual(route(product, system, env), {});
      }
    }
  }
  // SOCKS: Go programs follow it; nobody has seen Grok do so.
  for (const system of [h.hook('scutil', scutilTop({ socks: PROXY })), h.hook('reg', regQuery({ server: `socks=${PROXY}` }))]) {
    assert.deepEqual(route(AGY, system), { proxy: `socks5://${PROXY}` });
    assert.deepEqual(route(GROK, system), { block: VENDOR_SYSTEM_PROXY_BLOCKS.programProxy });
  }
  // The system's answers for a PAC script count as a fixed proxy does.
  const pac = answer => ({ systemProxy: () => ({ kind: 'pac', url: 'http://pac.invalid/', pac: { prepare() {}, route: (_, url) => answer(url) } }) });
  const via = proxy => () => ({ route: 'proxy', proxy });
  assert.deepEqual(programRoute(GROK, { env: {}, ...pac(via(`http://${PROXY}`)) }), { proxy: `http://${PROXY}` });
  assert.deepEqual(programRoute(AGY, { env: {}, ...pac(via('https://proxy.invalid:443')) }), { proxy: 'https://proxy.invalid:443' });
  assert.equal(reason(programRoute(GROK, { env: {}, ...pac(via('https://proxy.invalid:443')) })), 'systemProxyProgramProxy');
  assert.deepEqual(programRoute(AGY, { env: {}, ...pac(() => ({ route: 'direct' })) }), {});
  assert.equal(reason(programRoute(AGY, { env: {}, ...pac(url => (url.includes('generativelanguage')
    ? { route: 'direct' } : { route: 'proxy', proxy: `http://${PROXY}` })) })), 'systemProxySplitRoute');
});

test('the program alone is handed the system proxy, and no direct check request is sent', async t => {
  const h = harness(t);
  const processBefore = proxyNames(process.env).map(name => [name, process.env[name]]);
  for (const system of [h.hook('scutil', scutilTop({ https: PROXY })), h.hook('reg', regQuery({ server: PROXY }))]) {
    for (const id of PRODUCTS) {
      // "This machine relies on a local proxy" is satisfied: there is one, and it is used.
      for (const setting of [{}, { VIBE_USAGE_REQUIRE_PROXY: '1' }]) {
        const { product, checked, started } = await h.read(id, { VIBE_USAGE_SYSTEM_PROXY: system, ...setting }, { region: 'CN' });
        assert.equal(product.status, 'ok', `${id}: ${product.message}`);
        assert.equal(product.source, 'live');
        assert.deepEqual(checked, [], id);
        // `agy --version` and `/usage` alike; the version is remembered afterwards.
        assert.ok(started.length > 0);
        for (const { env } of started) {
          assert.deepEqual(proxyNames(env), ['HTTPS_PROXY', 'NO_PROXY']);
          assert.deepEqual([env.HTTPS_PROXY, env.NO_PROXY], [`http://${PROXY}`, LOOPBACK]);
        }
      }
    }
  }
  const socks = await h.read('antigravity', { VIBE_USAGE_SYSTEM_PROXY: h.hook('scutil', scutilTop({ socks: PROXY })) });
  assert.equal(socks.product.status, 'ok');
  assert.ok(socks.started.every(({ env }) => env.HTTPS_PROXY === `socks5://${PROXY}`));
  assert.deepEqual(proxyNames(process.env).map(name => [name, process.env[name]]), processBefore);
});

test('a bypass list of the user\'s own stays beside loopback, and a vendor host on it is still checked', async t => {
  const h = harness(t);
  const system = h.hook('scutil', scutilTop({ https: PROXY }));
  const kept = await h.read('grok', { VIBE_USAGE_SYSTEM_PROXY: system, no_proxy: 'intranet.example' }, { region: 'CN' });
  assert.equal(kept.product.source, 'live');
  assert.deepEqual(proxyNames(kept.started[0].env), ['HTTPS_PROXY', 'NO_PROXY']);
  assert.equal(kept.started[0].env.NO_PROXY, `intranet.example,${LOOPBACK}`);
  const direct = await h.read('grok', { VIBE_USAGE_SYSTEM_PROXY: system, NO_PROXY: 'api.x.ai' }, { region: 'CN' });
  assert.equal(direct.product.pauseReason, 'egressRegionUnsupported');
  assert.deepEqual([direct.checked, direct.started], [['api.x.ai'], []]);
});

test('a route that cannot be handed over starts nothing and sends nothing, the egress check included', async t => {
  const h = harness(t);
  const never = () => assert.fail('nothing of Antigravity is asked');
  const cases = [
    ['1', /could not be read/],
    [h.hook('scutil', scutilTop({ https: PROXY, pac: CLOSED_PAC })), /PAC script/],
    [h.hook('scutil', scutilTop({ https: PROXY, exceptions: ['daily-cloudcode-pa.googleapis.com', 'auth.x.ai'] })), /different routes/],
  ];
  const paused = async (id, system, why, extra = {}) => {
    const { product, checked, started } = await h.read(id, { VIBE_USAGE_SYSTEM_PROXY: system, ...extra },
      { discoverImpl: never, sessionImpl: never });
    assert.deepEqual([checked, started], [[], []], id);
    assert.equal(product.pauseReason, 'proxyUnsupported', id);
    assert.equal(product.egressRegion, undefined);
    assert.equal(product.failureReason, undefined);
    if (product.status === 'unsupported') {
      assert.match(product.message, why);
      assert.match(product.message, /not sent.*Set HTTPS_PROXY( to an HTTP proxy)? in the terminal, or let the desktop app read it/);
    }
    return product;
  };
  for (const [system, why] of cases) {
    for (const id of PRODUCTS) {
      // Switching the check off does not vouch for a route nobody knows.
      for (const extra of [{}, { VIBE_USAGE_EGRESS_CHECK: '0' }]) {
        assert.equal((await paused(id, system, why, extra)).status, 'unsupported');
      }
    }
  }
  await paused('grok', h.hook('scutil', scutilTop({ socks: PROXY })), /not known to follow.*Set HTTPS_PROXY to an HTTP proxy/);
  // Grok's own record still answers, as in any other pause.
  h.writeGrokLog();
  const local = await paused('grok', '1');
  assert.deepEqual([local.status, local.source, local.meters[0].utilization, local.dataAsOf],
    ['ok', 'local', 81, '2026-12-30T00:00:00.000Z']);
  // Nothing installed is said first: there is nothing to route.
  const missing = await h.read('antigravity', { VIBE_USAGE_SYSTEM_PROXY: '1', ANTIGRAVITY_CLI_PATH: '' });
  assert.equal(missing.product.status, 'missing_credentials');
});

test('no system proxy for these addresses: checked direct and started exactly as before', async t => {
  const h = harness(t);
  const bypassed = h.hook('reg', regQuery({ server: PROXY, override: '*.googleapis.com;*.grok.com;*.x.ai' }));
  for (const system of ['0', bypassed]) {
    for (const [id, host] of [['antigravity', 'chatgpt.com'], ['grok', 'cli-chat-proxy.grok.com']]) {
      const direct = await h.read(id, { VIBE_USAGE_SYSTEM_PROXY: system });
      assert.equal(direct.product.status, 'ok', id);
      assert.deepEqual(direct.checked, [host]);
      assert.ok(direct.started.length > 0 && direct.started.every(({ env }) => proxyNames(env).length === 0));
      const cn = await h.read(id, { VIBE_USAGE_SYSTEM_PROXY: system }, { region: 'CN' });
      assert.deepEqual([cn.product.pauseReason, cn.started], ['egressRegionUnsupported', []]);
      const required = await h.read(id, { VIBE_USAGE_SYSTEM_PROXY: system, VIBE_USAGE_REQUIRE_PROXY: '1' });
      assert.deepEqual([required.product.pauseReason, required.checked, required.started], ['proxyNotDetected', [], []]);
      const unchecked = await h.read(id, { VIBE_USAGE_SYSTEM_PROXY: system, VIBE_USAGE_EGRESS_CHECK: '0' }, { region: 'CN' });
      assert.deepEqual([unchecked.product.status, unchecked.checked], ['ok', []]);
    }
  }
});

test('a desktop app\'s run and proxy variables keep the route they came with', async t => {
  const h = harness(t);
  // Settings that would stop or redirect a terminal read.
  for (const system of ['1', h.hook('scutil', scutilTop({ https: PROXY }))]) {
    for (const id of PRODUCTS) {
      for (const surface of ['mac-app', 'windows-app']) {
        const app = { VIBE_USAGE_SYSTEM_PROXY: system, VIBE_USAGE_SURFACE: surface, VIBE_USAGE_SURFACE_VERSION: '99.0.0' };
        const direct = await h.read(id, app);
        assert.equal(direct.product.status, 'ok', `${id} under ${surface}`);
        assert.equal(direct.checked.length, 1);
        assert.ok(direct.started.length > 0 && direct.started.every(({ env }) => proxyNames(env).length === 0));
        assert.equal((await h.read(id, app, { region: 'CN' })).product.pauseReason, 'egressRegionUnsupported');
      }
      for (const surface of [{}, { VIBE_USAGE_SURFACE: 'mac-app', VIBE_USAGE_SURFACE_VERSION: '99.0.0' }]) {
        const own = { HTTPS_PROXY: 'socks5://127.0.0.1:1080', NO_PROXY: 'intranet.example' };
        const { product, checked, started } = await h.read(id, { VIBE_USAGE_SYSTEM_PROXY: system, ...surface, ...own }, { region: 'CN' });
        assert.equal(product.status, 'ok', id);
        assert.deepEqual(checked, []);
        assert.ok(started.length > 0 && started.every(({ env }) => env.HTTPS_PROXY === own.HTTPS_PROXY && env.NO_PROXY === own.NO_PROXY));
      }
    }
  }
});

test('handed the system proxy, our own engine takes it and an open desktop, whose route is its own, is not asked', async t => {
  const h = harness(t);
  const local = { LOCALAPPDATA: h.home };
  const [engine] = antigravityDesktopPaths(local, h.home, 'win32');
  const manifest = join(dirname(engine), '..', 'app', 'package.json');
  for (const path of [engine, manifest]) mkdirSync(dirname(path), { recursive: true });
  writeFileSync(engine, '', { mode: 0o700 });
  writeFileSync(manifest, JSON.stringify({ version: '2.40.1' }));
  const groups = [{ buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.5 }] }];
  const read = async extra => {
    const asked = [];
    const { product } = await h.read('antigravity', { ...local, ...extra }, {
      platform: 'win32',
      commandImpl: async () => ({ code: 1, stdout: '', stderr: 'no answer' }),
      discoverImpl: async () => [{ pid: '1', token: 'open-desktop', ports: [4321] }],
      requestImpl: async ({ port }) => { asked.push(port); return { status: 200, payload: { groups } }; },
      sessionImpl: async (_, callback, { environment }) => {
        asked.push(environment.HTTPS_PROXY ?? 'engine without a proxy');
        return callback({ port: 1235, token: 'engine' });
      },
    });
    assert.equal(product.status, 'ok');
    return asked;
  };
  const proxied = { VIBE_USAGE_SYSTEM_PROXY: h.hook('scutil', scutilTop({ https: PROXY })) };
  assert.deepEqual(await read(proxied), [`http://${PROXY}`, 1235]);
  // Everywhere else the open desktop is asked first, as before.
  for (const extra of [{ VIBE_USAGE_SYSTEM_PROXY: '0' }, { ...proxied, HTTPS_PROXY: 'http://127.0.0.1:1' },
    { ...proxied, VIBE_USAGE_SURFACE: 'windows-app', VIBE_USAGE_SURFACE_VERSION: '99.0.0' }]) {
    assert.deepEqual(await read(extra), [4321]);
  }
});
