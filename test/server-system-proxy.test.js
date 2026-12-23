// Requests to our own server from a terminal or the background service follow
// the system proxy, and a PAC script is evaluated by the system (#261,
// approved by the maintainer 2026-12-16). Synthetic keys, a temporary HOME and
// local stand-ins only: the server is a local HTTPS server under a made-up
// name that only the stand-in proxies can reach. The machine's own proxy
// settings are never read: every case hands the CLI a recorded `scutil` /
// `reg` answer; a PAC case serves its own script on loopback. The system's
// PAC evaluation itself runs only where the system has one (macOS
// `osascript`, Windows PowerShell + WinHTTP).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { daemonLoop, proxyRetryDelay, PROXY_RETRY_DELAYS_MS } from '../src/daemon.js';
import { lastPacServedPortForTests, pacEvaluator, resetPacRound, rewritePacScript } from '../src/pac.js';
import { installRoutedTunnel, proxyFetch } from '../src/proxy-tunnel.js';
import { systemProxyRoute, systemProxySettings } from '../src/system-proxy.js';
import { beginSystemProxyRound, resetSystemProxyForTests, setupSystemProxy, systemProxyServerBlock } from '../src/system-route.js';
import { syncFailureFromError } from '../src/sync-history.js';
import { deadPort, proxyStandIns, regQuery, RESOLVE_SECURE_HOST, scutilTop, SECURE_HOST, systemProxyHook, TEST_CA_FILE } from '../test-support/proxy-stand-ins.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(ROOT, 'bin', 'vibe-usage.js');
const SYSTEM_PAC = process.platform === 'darwin' || process.platform === 'win32';

/** Our server: settings, ingest, the account and `summary`'s usage read. */
function server(received) {
  return (req, res, body) => {
    const path = new URL(req.url, 'http://stand-in').pathname;
    const send = value => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (path === '/api/usage/settings') return send({ uploadProject: true, codexUltrafast: { startAt: null } });
    if (path === '/api/usage/ingest') {
      received.push(...JSON.parse(String(req.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body)).buckets);
      return send({ ingested: 1, sessions: 0 });
    }
    if (path === '/api/usage') return send({ totals: {}, byTool: [], byModel: [], byProject: [] });
    if (path === '/api/auth/me' || path === '/api/account') return send({ handle: 'fixture' });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  };
}

// The sync in its own process, set up the way `vibe-usage` sets itself up
// (`setupEnvProxy()`, then `setupSystemProxy()`), with one stand-in parser.
const SYNC = `
  const { setupEnvProxy } = await import('./src/env-proxy.js');
  const { setupSystemProxy } = await import('./src/system-route.js');
  setupEnvProxy();
  setupSystemProxy();
  const { parsers } = await import('./src/parsers/index.js');
  for (const source of Object.keys(parsers)) delete parsers[source];
  parsers['system-proxy-test'] = async () => ({
    buckets: Number(process.env.TEST_BUCKETS) > 0 ? Array.from({ length: Number(process.env.TEST_BUCKETS) }, (_, index) => ({
      source: 'system-proxy-test', model: 'model-' + index, project: 'project', bucketStart: '2026-12-15T00:00:00.000Z',
      inputTokens: 1, outputTokens: 0, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 1,
    })) : [],
    sessions: [],
  });
  const { runSync } = await import('./src/sync.js');
  await runSync({ throws: true, quiet: true, surface: 'daemon' });
`;

async function harness(t) {
  const root = mkdtempSync(join(tmpdir(), 'vbu-server-system-proxy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const received = [];
  const stand = await proxyStandIns(t, server(received));
  writeFileSync(join(root, 'config.json'), JSON.stringify({ apiKey: 'vbu_system_proxy_test', apiUrl: stand.secureBase, hostname: 'proxy-test' }));
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(https?|all|no)_proxy$/i.test(key)
      && !['NODE_USE_ENV_PROXY', 'NODE_OPTIONS', 'VIBE_USAGE_SURFACE', 'VIBE_USAGE_SURFACE_VERSION'].includes(key))),
    HOME: root, USERPROFILE: root, VIBE_USAGE_DEV: '0', VIBE_USAGE_CONFIG_DIR: root, VIBE_USAGE_STATE_DIR: root,
    VIBE_USAGE_CACHE_DIR: join(root, 'cache'), NODE_EXTRA_CA_CERTS: TEST_CA_FILE,
    npm_config_registry: `${stand.secureBase}/registry/`,
  };
  const settle = (args, extra) => new Promise(resolve => {
    execFile(process.execPath, args, { cwd: ROOT, env: { ...env, ...extra }, timeout: 60_000 },
      (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }));
  });
  const sync = (extra, buckets = 3) => settle(['--input-type=module', '-e', SYNC], { TEST_BUCKETS: String(buckets), ...extra });
  const cli = (args, extra) => settle([CLI, ...args], extra);
  const stateKeys = () => {
    const path = join(root, 'state.json');
    return existsSync(path) ? Object.keys(JSON.parse(readFileSync(path, 'utf8')).buckets || {}).length : 0;
  };
  const lastFailure = () => JSON.parse(readFileSync(join(root, 'sync-history.json'), 'utf8')).entries.at(-1)?.failure?.code ?? null;
  const hook = (kind, text) => systemProxyHook(root, kind, text);
  return { ...stand, root, received, settle, sync, cli, stateKeys, lastFailure, hook };
}

/** A PAC script served on loopback, as proxy tools serve theirs; `script` may be changed later. */
async function pacServer(t, script) {
  const served = { script, requests: 0 };
  const pac = http.createServer((req, res) => {
    served.requests += 1;
    res.writeHead(200, { 'content-type': 'application/x-ns-proxy-autoconfig' });
    res.end(served.script);
  });
  await new Promise(resolve => pac.listen(0, '127.0.0.1', resolve));
  t.after(() => { pac.closeAllConnections?.(); pac.close(); });
  served.url = `http://127.0.0.1:${pac.address().port}/proxy.pac`;
  return served;
}

const proxyPac = answer => `function FindProxyForURL(url, host) {\n  if (host == "${SECURE_HOST}") return "${answer}";\n  return "DIRECT";\n}\n`;

test('settings, upload, summary and doctor follow a fixed system proxy (macOS HTTPS / SOCKS, Windows one address)', async t => {
  const h = await harness(t);
  for (const [system, expected] of [
    [h.hook('scutil', scutilTop({ http: h.httpProxy, https: h.httpProxy, exceptions: ['127.0.0.1', '*.local'] })), `http CONNECT ${SECURE_HOST}:443`],
    [h.hook('scutil', scutilTop({ socks: h.socks })), `socks5 ${SECURE_HOST}:443`],
    [h.hook('reg', regQuery({ server: h.httpProxy, override: 'localhost;127.*;<local>' })), `http CONNECT ${SECURE_HOST}:443`],
  ]) {
    h.clear();
    rmSync(join(h.root, 'state.json'), { force: true });
    const synced = await h.sync({ VIBE_USAGE_SYSTEM_PROXY: system });
    assert.equal(synced.code, 0, synced.stderr);
    // Settings, the Codex Ultrafast registration (no cut yet) and the upload.
    assert.deepEqual(h.seen.secure.map(({ path }) => path).sort(),
      ['/api/usage/codex-ultrafast-start', '/api/usage/ingest', '/api/usage/settings']);
    assert.equal(h.stateKeys(), 3);
    // The server has no other way in than the proxy.
    assert.equal(h.seen.proxy.length, h.seen.secure.length);
    assert.ok(h.seen.proxy.every(line => line === expected), h.seen.proxy.join('\n'));

    h.clear();
    const summary = await h.cli(['summary', '--days', '1'], { VIBE_USAGE_SYSTEM_PROXY: system });
    assert.equal(summary.code, 0, summary.stderr);
    assert.deepEqual(h.seen.secure.map(({ path }) => path), ['/api/usage']);
    assert.ok(h.seen.proxy.length === 1 && h.seen.proxy[0] === expected, h.seen.proxy.join('\n'));

    h.clear();
    const doctor = await h.cli(['doctor', '--json'], { VIBE_USAGE_SYSTEM_PROXY: system });
    const report = JSON.parse(doctor.stdout);
    assert.equal(report.network.server.reachable, true, doctor.stdout);
    assert.equal(report.network.npmRegistry.reachable, true, doctor.stdout);
    assert.equal(h.seen.proxy.length, h.seen.secure.length);
    assert.ok(h.seen.proxy.length >= 2 && h.seen.proxy.every(line => line === expected), h.seen.proxy.join('\n'));
  }
});

test('where the route cannot be worked out nothing is sent, and the next sync uploads it once', async t => {
  const h = await harness(t);
  for (const [system, label] of [
    [h.hook('scutil', scutilTop({ discovery: true })), '自动发现'],
    ['1', '设置读不懂'],
    [h.hook('scutil', '<dictionary> {\n}\n'), '设置读不懂'],
    // A PAC script nothing serves: the system cannot evaluate it (no system evaluator on Linux either).
    [h.hook('scutil', scutilTop({ pac: `http://127.0.0.1:${await deadPort()}/proxy.pac` })), 'PAC'],
  ]) {
    h.clear();
    const paused = await h.sync({ VIBE_USAGE_SYSTEM_PROXY: system });
    assert.equal(paused.code, 1);
    assert.match(paused.stderr, new RegExp(`读不到系统代理（${label}）的线路，本次未上传，下次自动重试；可在终端设置 HTTPS_PROXY`));
    assert.equal(h.lastFailure(), 'proxy_unresolved');
    assert.equal(h.stateKeys(), 0, 'nothing committed');
    assert.deepEqual(h.seen, { secure: [], plain: [], proxy: [] }, 'not a single request');
  }
  // `summary`, `status` and `doctor` say why too, without a request.
  const summary = await h.cli(['summary'], { VIBE_USAGE_SYSTEM_PROXY: '1' });
  assert.notEqual(summary.code, 0);
  assert.match(`${summary.stdout}${summary.stderr}`, /读不到系统代理（设置读不懂）的线路，没有连接服务器；可在终端设置 HTTPS_PROXY/);
  const status = await h.cli(['status'], { VIBE_USAGE_SYSTEM_PROXY: '1' });
  assert.match(status.stdout, /账号: 读不到系统代理（设置读不懂）的线路，没有连接服务器/);
  assert.match(status.stdout, /最近一次同步: 按代理设置找不到发往服务器的线路，本次未上传（下次自动重试；/);
  const doctor = JSON.parse((await h.cli(['doctor', '--json'], { VIBE_USAGE_SYSTEM_PROXY: '1' })).stdout);
  assert.equal(doctor.network.server.error, 'proxy_unresolved');
  assert.equal(doctor.network.npmRegistry.error, 'proxy_unresolved');
  assert.deepEqual(h.seen, { secure: [], plain: [], proxy: [] });
  // The proxy back: everything not sent goes up, once.
  const resumed = await h.sync({ VIBE_USAGE_SYSTEM_PROXY: h.hook('scutil', scutilTop({ https: h.httpProxy })) });
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(h.received.length, 3);
  assert.equal(h.stateKeys(), 3);
  const quiet = await h.sync({ VIBE_USAGE_SYSTEM_PROXY: h.hook('scutil', scutilTop({ https: h.httpProxy })) });
  assert.equal(quiet.code, 0, quiet.stderr);
  assert.equal(h.received.length, 3, 'nothing sent twice');
});

test('a proxy variable the CLI cannot follow (SOCKS4) stops requests to our server too, never direct (#290)', async t => {
  const h = await harness(t);
  // Here a direct request would arrive: the server's name resolves to this machine.
  writeFileSync(join(h.root, 'config.json'), JSON.stringify({ apiKey: 'vbu_system_proxy_test', apiUrl: h.secureDirectBase, hostname: 'proxy-test' }));
  const direct = { NODE_OPTIONS: RESOLVE_SECURE_HOST, npm_config_registry: `${h.secureDirectBase}/registry/` };
  const socks4 = { ...direct, HTTPS_PROXY: `socks4://${h.socks}` };
  const nothing = { secure: [], plain: [], proxy: [] };

  const paused = await h.sync(socks4);
  assert.deepEqual(h.seen, nothing, 'not a single request');
  assert.equal(paused.code, 1);
  assert.match(paused.stderr, /设置的 SOCKS 代理无法照着走（只支持 SOCKS5，Bun 下不支持），本次未上传，下次自动重试；请把 HTTPS_PROXY 和 HTTP_PROXY 都设成 http:\/\/ 代理地址/);
  assert.equal(h.lastFailure(), 'proxy_unresolved');
  assert.equal(h.stateKeys(), 0, 'nothing committed');

  const summary = await h.cli(['summary'], socks4);
  assert.notEqual(summary.code, 0);
  assert.match(`${summary.stdout}${summary.stderr}`, /设置的 SOCKS 代理无法照着走（只支持 SOCKS5，Bun 下不支持），没有连接服务器；请把 HTTPS_PROXY 和 HTTP_PROXY 都设成 http:\/\/ 代理地址/);
  const status = await h.cli(['status'], socks4);
  assert.match(status.stdout, /账号: 设置的 SOCKS 代理无法照着走（只支持 SOCKS5，Bun 下不支持），没有连接服务器/);
  assert.match(status.stdout, /最近一次同步: 按代理设置找不到发往服务器的线路，本次未上传/);
  const doctor = JSON.parse((await h.cli(['doctor', '--json'], socks4)).stdout);
  assert.equal(doctor.network.server.error, 'proxy_unresolved');
  assert.equal(doctor.network.npmRegistry.error, 'proxy_unresolved');
  assert.deepEqual(h.seen, nothing);

  // An address the user listed in NO_PROXY stays the user's own direct rule.
  const listed = await h.sync({ ...socks4, NO_PROXY: SECURE_HOST });
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal(h.received.length, 3, 'everything not sent before goes up, once');
  assert.deepEqual(h.seen.proxy, []);

  // The remedy the line names works whatever ALL_PROXY says; HTTPS_PROXY alone leaves http to it.
  h.clear();
  const http = `http://${h.httpProxy}`;
  const half = await h.sync({ ...direct, ALL_PROXY: `socks4://${h.socks}`, HTTPS_PROXY: http });
  assert.equal(half.code, 1);
  assert.deepEqual(h.seen, nothing);
  const both = await h.sync({ ...direct, ALL_PROXY: `socks4://${h.socks}`, HTTPS_PROXY: http, HTTP_PROXY: http });
  assert.equal(both.code, 0, both.stderr);
  assert.ok(h.seen.proxy.length > 0 && h.seen.proxy.every(line => line.startsWith('http CONNECT ')), h.seen.proxy.join('\n'));

  // A SOCKS5 proxy the CLI can follow carries it too, nothing sent twice.
  h.clear();
  const followed = await h.sync({ ...direct, HTTPS_PROXY: `socks5://${h.socks}` });
  assert.equal(followed.code, 0, followed.stderr);
  assert.ok(h.seen.proxy.length > 0 && h.seen.proxy.length === h.seen.secure.length, h.seen.proxy.join('\n'));
  assert.equal(h.received.length, 3);
});

test('ALL_PROXY=socks:// without a version goes through a SOCKS5 proxy; one that speaks only SOCKS4 fails, never direct (#290)', async t => {
  const h = await harness(t);
  // Here a direct request would arrive: the server's name resolves to this machine.
  writeFileSync(join(h.root, 'config.json'), JSON.stringify({ apiKey: 'vbu_system_proxy_test', apiUrl: h.secureDirectBase, hostname: 'proxy-test' }));
  // A SOCKS4 server answers anything but version 4 with "request rejected".
  const received = [];
  const socks4 = net.createServer(socket => {
    socket.on('error', () => {});
    socket.on('data', data => { received.push(...data); socket.end(Buffer.from([0, 91, 0, 0, 0, 0, 0, 0])); });
  });
  await new Promise(resolve => socks4.listen(0, '127.0.0.1', resolve));
  t.after(() => socks4.close());
  const failed = await h.sync({ NODE_OPTIONS: RESOLVE_SECURE_HOST, ALL_PROXY: `socks://127.0.0.1:${socks4.address().port}/` });
  assert.equal(failed.code, 1);
  assert.deepEqual(h.seen, { secure: [], plain: [], proxy: [] }, 'not a single request');
  assert.ok(received.length > 0 && received.length % 3 === 0, `${received}`);
  assert.deepEqual([...new Set(received)].sort(), [0, 1, 5], 'only the SOCKS5 greeting, no host name');
  assert.equal(h.lastFailure(), 'settings_unavailable');
  assert.equal(h.stateKeys(), 0);

  const followed = await h.sync({ NODE_OPTIONS: RESOLVE_SECURE_HOST, ALL_PROXY: `socks://${h.socks}/` });
  assert.equal(followed.code, 0, followed.stderr);
  assert.equal(h.received.length, 3);
  assert.equal(h.seen.proxy.length, h.seen.secure.length);
  assert.ok(h.seen.proxy.every(line => line === `socks5 ${new URL(h.secureDirectBase).host}`), h.seen.proxy.join('\n'));
});

test('a server on this machine is reached whatever the proxy variable says (#290)', async t => {
  const h = await harness(t);
  writeFileSync(join(h.root, 'config.json'), JSON.stringify({ apiKey: 'vbu_system_proxy_test', apiUrl: h.plainBase, hostname: 'proxy-test' }));
  const local = await h.sync({ HTTPS_PROXY: `socks4://${h.socks}`, HTTP_PROXY: `socks4://${h.socks}` });
  assert.equal(local.code, 0, local.stderr);
  assert.equal(h.received.length, 3);
  assert.deepEqual(h.seen.proxy, []);
});

// Two syncs in one process, as the background service runs them: the system
// proxy is read again for the second, and a tunnel that failed in the first
// is the round's trouble that the service retries soon for.
const TWO_ROUNDS = `
  const { writeFileSync } = await import('node:fs');
  const { setupEnvProxy } = await import('./src/env-proxy.js');
  const { setupSystemProxy, systemProxyRoundTrouble } = await import('./src/system-route.js');
  setupEnvProxy();
  setupSystemProxy();
  const { parsers } = await import('./src/parsers/index.js');
  for (const source of Object.keys(parsers)) delete parsers[source];
  let round = 0;
  parsers['system-proxy-test'] = async () => ({
    buckets: [{ source: 'system-proxy-test', model: 'model-' + round, project: 'project', bucketStart: '2026-12-15T00:00:00.000Z',
      inputTokens: 1, outputTokens: 0, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 1 }],
    sessions: [],
  });
  const { runSync } = await import('./src/sync.js');
  const out = [];
  for (const text of JSON.parse(process.env.TEST_ROUNDS)) {
    round += 1;
    writeFileSync(process.env.TEST_HOOK_FILE, text);
    try {
      await runSync({ throws: true, quiet: true, surface: 'daemon' });
      out.push({ ok: true, trouble: systemProxyRoundTrouble() });
    } catch (err) {
      out.push({ ok: false, code: err.code ?? err.message, trouble: systemProxyRoundTrouble() });
    }
  }
  console.log(JSON.stringify(out));
`;

test('two syncs in one process read the system proxy again, and remember a failed tunnel as the round\'s trouble', async t => {
  const h = await harness(t);
  const hookFile = join(h.root, 'rounds-scutil.txt');
  const rounds = async texts => {
    const { code, stdout, stderr } = await h.settle(['--input-type=module', '-e', TWO_ROUNDS], {
      VIBE_USAGE_SYSTEM_PROXY: `scutil:${hookFile}`, TEST_HOOK_FILE: hookFile, TEST_ROUNDS: JSON.stringify(texts) });
    assert.equal(code, 0, stderr);
    return JSON.parse(stdout.trim().split('\n').pop());
  };
  // Automatic discovery, then a fixed proxy: the second sync follows it.
  const first = await rounds([scutilTop({ discovery: true }), scutilTop({ https: h.httpProxy })]);
  assert.deepEqual(first, [{ ok: false, code: 'EPROXYUNRESOLVED', trouble: true }, { ok: true, trouble: false }]);
  assert.ok(h.seen.proxy.length > 0 && h.seen.proxy.every(line => line === `http CONNECT ${SECURE_HOST}:443`), h.seen.proxy.join('\n'));
  // A proxy that is not running (the tool not started yet): the tunnel failed,
  // which is trouble whatever the sync reports; then the proxy is up.
  h.clear();
  rmSync(join(h.root, 'state.json'), { force: true });
  const second = await rounds([scutilTop({ https: `127.0.0.1:${await deadPort()}` }), scutilTop({ https: h.httpProxy })]);
  assert.equal(second[0].ok, false);
  assert.equal(second[0].trouble, true);
  assert.deepEqual(second[1], { ok: true, trouble: false });
});

test('a system proxy that is not running fails the sync, never direct; proxy variables win', async t => {
  const h = await harness(t);
  const down = await h.sync({ VIBE_USAGE_SYSTEM_PROXY: h.hook('reg', regQuery({ server: `127.0.0.1:${await deadPort()}` })) });
  assert.equal(down.code, 1);
  assert.ok(['network_failed', 'settings_unavailable'].includes(h.lastFailure()), h.lastFailure());
  assert.equal(h.stateKeys(), 0);
  assert.deepEqual(h.seen.secure, []);

  // HTTPS_PROXY over settings the CLI could not follow.
  h.clear();
  const viaVariable = await h.sync({ VIBE_USAGE_SYSTEM_PROXY: '1', HTTPS_PROXY: `http://${h.httpProxy}` });
  assert.equal(viaVariable.code, 0, viaVariable.stderr);
  assert.equal(h.stateKeys(), 3);
  // Node 24's own proxy support may carry several requests over one tunnel; the server has no other way in.
  assert.ok(h.seen.secure.length > 0 && h.seen.proxy.length > 0, h.seen.proxy.join('\n'));
  assert.ok(h.seen.proxy.every(line => line === `http CONNECT ${SECURE_HOST}:443`), h.seen.proxy.join('\n'));
});

test('PAC: the system evaluates the script; its first answer is the route', { skip: !SYSTEM_PAC && 'no system PAC evaluator here' }, async t => {
  const h = await harness(t);
  const pac = await pacServer(t, proxyPac(`PROXY ${h.httpProxy}; DIRECT`));
  // A new address for every script: WinHTTP keeps a script it read for a
  // while per address, as the system's own requests do.
  let scripts = 0;
  const pacHook = () => {
    const url = `${pac.url}?script=${scripts += 1}`;
    return process.platform === 'win32' ? h.hook('reg', regQuery({ enable: false, pac: url })) : h.hook('scutil', scutilTop({ pac: url }));
  };
  for (const [answer, expected] of [
    [`PROXY ${h.httpProxy}; DIRECT`, `http CONNECT ${SECURE_HOST}:443`],
    // SOCKS only: the answer the older Windows interface reads as "direct".
    [`SOCKS5 ${h.socks}; SOCKS ${h.socks}`, `socks5 ${SECURE_HOST}:443`],
  ]) {
    h.clear();
    pac.script = proxyPac(answer);
    rmSync(join(h.root, 'state.json'), { force: true });
    const synced = await h.sync({ VIBE_USAGE_SYSTEM_PROXY: pacHook() });
    assert.equal(synced.code, 0, `${answer}: ${synced.stderr}`);
    assert.equal(h.stateKeys(), 3);
    assert.equal(h.seen.proxy.length, h.seen.secure.length);
    assert.ok(h.seen.proxy.length > 0 && h.seen.proxy.every(line => line === expected), h.seen.proxy.join('\n'));
  }
  // A broken script: not worked out, nothing sent.
  h.clear();
  pac.script = 'function FindProxyForURL(url, host) { return "PROXY';
  const broken = await h.sync({ VIBE_USAGE_SYSTEM_PROXY: pacHook() });
  assert.equal(broken.code, 1);
  assert.match(broken.stderr, /读不到系统代理（PAC）的线路，本次未上传/);
  assert.equal(h.lastFailure(), 'proxy_unresolved');
  assert.deepEqual(h.seen, { secure: [], plain: [], proxy: [] });
});

test('PAC on macOS: the system\'s own answers, read from a file the CLI reads directly', { skip: process.platform !== 'darwin' && 'macOS only' }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'vbu-pac-file-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'proxy.pac');
  const config = { kind: 'pac', url: `file://${file}` };
  writeFileSync(file, `function FindProxyForURL(url, host) {
    if (host == "proxied.example") return "PROXY 127.0.0.1:7890; DIRECT";
    if (host == "socks.example") return "SOCKS5 127.0.0.1:7891; SOCKS 127.0.0.1:7891";
    if (isPlainHostName(host)) return "PROXY 127.0.0.1:1";
    return "DIRECT";
  }`);
  const pac = pacEvaluator({ platform: 'darwin' });
  pac.prepare(config, ['https://proxied.example/', 'https://socks.example/', 'https://direct.example/', 'http://intranet/']);
  assert.deepEqual(pac.route(config, 'https://proxied.example/'), { route: 'proxy', proxy: 'http://127.0.0.1:7890' });
  assert.deepEqual(pac.route(config, 'https://socks.example/'), { route: 'proxy', proxy: 'socks5://127.0.0.1:7891' });
  assert.deepEqual(pac.route(config, 'https://direct.example/'), { route: 'direct' });
  assert.deepEqual(pac.route(config, 'http://intranet/'), { route: 'proxy', proxy: 'http://127.0.0.1:1' });
  // A broken script, an empty one, a file that is not there: not worked out.
  for (const [name, text] of [['broken.pac', 'function FindProxyForURL(url, host) { return "PROXY'], ['empty.pac', '']]) {
    writeFileSync(join(dir, name), text);
    assert.deepEqual(pacEvaluator({ platform: 'darwin' }).route({ kind: 'pac', url: `file://${join(dir, name)}` }, 'https://a.example/'),
      { route: 'stop', reason: 'pac' }, name);
  }
  assert.deepEqual(pacEvaluator({ platform: 'darwin' }).route({ kind: 'pac', url: `file://${join(dir, 'missing.pac')}` }, 'https://a.example/'),
    { route: 'stop', reason: 'pac' });
});

test('PAC: a terminal quota read (ZCode) carries its key only through the proxy the script names, `SOCKS5 a; DIRECT` and `proxies.https ||` included', { skip: !SYSTEM_PAC && 'no system PAC evaluator here' }, async t => {
  const h = await harness(t);
  const pac = await pacServer(t, '');
  let scripts = 0;
  const read = async body => {
    pac.script = body;
    // A new address per script (WinHTTP keeps a script per address).
    const url = `${pac.url}?script=${scripts += 1}`;
    const system = process.platform === 'win32' ? h.hook('reg', regQuery({ enable: false, pac: url })) : h.hook('scutil', scutilTop({ pac: url }));
    const script = `
      const { setupEnvProxy } = await import('./src/env-proxy.js');
      setupEnvProxy();
      const { fetchQuotaProducts } = await import('./src/quotas/registry.js');
      const { products: [product] } = await fetchQuotaProducts(['zcode'], { usageURL: '${h.secureBase}/api/monitor/usage/quota/limit' });
      console.log(JSON.stringify(product));
    `;
    h.clear();
    const result = await new Promise(resolve => execFile(process.execPath, ['--input-type=module', '-e', script], {
      cwd: ROOT, timeout: 60_000, env: { ...process.env, HOME: h.root, USERPROFILE: h.root, VIBE_USAGE_QUOTA_CACHE_DIR: join(h.root, `quota-${scripts}`),
        VIBE_USAGE_SYSTEM_PROXY: system, BIGMODEL_API_KEY: 'synthetic-key', NODE_EXTRA_CA_CERTS: TEST_CA_FILE,
        HTTPS_PROXY: '', https_proxy: '', HTTP_PROXY: '', http_proxy: '', ALL_PROXY: '', all_proxy: '' },
    }, (error, stdout, stderr) => resolve({ error, stdout, stderr })));
    assert.equal(result.error, null, result.stderr);
    return JSON.parse(result.stdout.trim().split('\n').pop());
  };
  for (const [body, expected] of [
    // genpac's template: the system alone answers DIRECT (it skips SOCKS5),
    // which sent the key direct before the rewrite (cross-review, #261).
    [proxyPac(`SOCKS5 ${h.socks}; DIRECT`), `socks5 ${SECURE_HOST}:443`],
    // Keywords in property names are code, not entries (GPT-6.3 Astra's review):
    // rewriting them made the script answer DIRECT.
    [`var proxies = { https: "PROXY ${h.httpProxy}", socks5: "SOCKS5 ${h.socks}" };\n`
      + `function FindProxyForURL(url, host) { return host == "${SECURE_HOST}" ? proxies.https || "DIRECT" : "DIRECT"; }`, `http CONNECT ${SECURE_HOST}:443`],
    [`var proxies = { https: "PROXY ${h.httpProxy}", socks5: "SOCKS5 ${h.socks}; DIRECT" };\n`
      + `function FindProxyForURL(url, host) { return host == "${SECURE_HOST}" ? proxies.socks5 || "DIRECT" : "DIRECT"; }`, `socks5 ${SECURE_HOST}:443`],
  ]) {
    const product = await read(body);
    // The stand-in answers `{}` here: what matters is the route the key took.
    assert.notEqual(product.status, 'unsupported', product.message);
    assert.deepEqual(h.seen.secure.map(({ path, authorization }) => [path, authorization]),
      [['/api/monitor/usage/quota/limit', 'Bearer synthetic-key']], body);
    assert.deepEqual(h.seen.proxy, [expected], body);
    assert.deepEqual(h.seen.plain, []);
  }
  // An `HTTPS` address built at run time, whole or only its port: the read pauses, nothing is sent.
  const [proxyHost, proxyPort] = h.httpProxy.split(':');
  for (const body of [
    `function FindProxyForURL(url, host) { var a = "${h.httpProxy}"; return "HTTPS " + a + "; DIRECT"; }`,
    `function FindProxyForURL(url, host) { var port = ${proxyPort}; return "HTTPS ${proxyHost}:" + port + "; DIRECT"; }`,
    `function FindProxyForURL(url, host) { var port = ${proxyPort}; return \`HTTPS ${proxyHost}:\${port}; DIRECT\`; }`,
  ]) {
    const paused = await read(body);
    assert.equal(paused.status, 'unsupported', body);
    assert.equal(paused.pauseReason, 'proxyUnsupported');
    assert.deepEqual(h.seen, { secure: [], plain: [], proxy: [] }, body);
  }
});

test('the system evaluator: first answer, SOCKS, DIRECT, and anything else not worked out', () => {
  const evaluated = answers => pacEvaluator({ evaluate: (config, urls) => urls.map(url => answers[url]) });
  const config = { kind: 'pac', url: 'http://127.0.0.1:1/proxy.pac' };
  const pac = evaluated({
    'https://a.example/': [{ kind: 'http', host: '127.0.0.1', port: 7890 }, { kind: 'direct' }],
    'https://b.example/': [{ kind: 'socks', host: '127.0.0.1', port: 7891 }],
    'https://c.example/': [{ kind: 'direct' }, { kind: 'http', host: '127.0.0.1', port: 7890 }],
    'https://d.example/': [],
    'https://e.example/': [{ kind: 'other', host: 'x', port: 1 }],
    'https://f.example/': [{ kind: 'http', host: '[', port: 0 }],
    'https://g.example/': null,
    'https://h.example/': [{ kind: 'http', host: '::1', port: 8080 }],
  });
  assert.deepEqual(pac.route(config, 'https://a.example/'), { route: 'proxy', proxy: 'http://127.0.0.1:7890' });
  assert.deepEqual(pac.route(config, 'https://b.example/'), { route: 'proxy', proxy: 'socks5://127.0.0.1:7891' });
  assert.deepEqual(pac.route(config, 'https://c.example/'), { route: 'direct' });
  for (const url of ['https://d.example/', 'https://e.example/', 'https://f.example/', 'https://g.example/']) {
    assert.deepEqual(pac.route(config, url), { route: 'stop', reason: 'pac' }, url);
  }
  assert.deepEqual(pac.route(config, 'https://h.example/'), { route: 'proxy', proxy: 'http://[::1]:8080' });
  // One call for every URL of a decision; answers are kept for these settings only.
  const calls = [];
  const batch = pacEvaluator({ evaluate: (_, urls) => { calls.push(urls); return urls.map(() => [{ kind: 'direct' }]); } });
  const settings = { kind: 'pac', url: config.url, pac: batch };
  batch.prepare(settings, ['https://a.example/', 'https://b.example/']);
  assert.deepEqual(systemProxyRoute('https://a.example/x', settings), { route: 'direct' });
  assert.deepEqual(systemProxyRoute('https://b.example/y', settings), { route: 'direct' });
  assert.deepEqual(calls, [['https://a.example/', 'https://b.example/']]);
  // A thrown evaluation, no address, no evaluator: not worked out.
  assert.deepEqual(pacEvaluator({ evaluate: () => { throw new Error('x'); } }).route(config, 'https://a.example/'), { route: 'stop', reason: 'pac' });
  assert.deepEqual(systemProxyRoute('https://a.example/', { kind: 'pac', pac: batch }), { route: 'stop', reason: 'pac' });
  assert.deepEqual(systemProxyRoute('https://a.example/', { kind: 'pac', url: config.url }), { route: 'stop', reason: 'pac' });
  assert.deepEqual(pacEvaluator({ platform: 'linux' }).route(config, 'https://a.example/'), { route: 'stop', reason: 'pac' });
  // The PAC address comes with the settings, macOS and Windows.
  const hooked = (kind, text) => {
    const dir = mkdtempSync(join(tmpdir(), 'vbu-pac-hook-'));
    try {
      return systemProxySettings({ platform: 'linux', env: { VIBE_USAGE_SYSTEM_PROXY: systemProxyHook(dir, kind, text) } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  assert.equal(hooked('reg', regQuery({ enable: false, pac: 'http://127.0.0.1:7890/pac' })).url, 'http://127.0.0.1:7890/pac');
  assert.equal(typeof hooked('reg', regQuery({ enable: false, pac: 'http://127.0.0.1:7890/pac' })).pac.route, 'function');
});

test('the global route: off for proxy variables, desktop apps and Linux; Bun keeps our server from going direct', () => {
  try {
    const none = () => ({ kind: 'none' });
    const install = () => () => {};
    const notInstalled = () => assert.fail('not installed');
    assert.equal(setupSystemProxy({ env: { HTTPS_PROXY: 'http://127.0.0.1:1' }, platform: 'darwin', install: notInstalled }).mode, 'off');
    assert.equal(setupSystemProxy({ env: { VIBE_USAGE_SURFACE: 'mac-app' }, platform: 'darwin', install: notInstalled }).mode, 'off');
    assert.equal(setupSystemProxy({ env: {}, platform: 'linux', install: notInstalled }).mode, 'off');
    assert.equal(systemProxyServerBlock('https://vibefriends.com/api/usage/ingest'), null);
    assert.equal(setupSystemProxy({ env: {}, platform: 'darwin', systemProxy: none, install }).mode, 'routed');
    assert.equal(setupSystemProxy({ env: { VIBE_USAGE_SYSTEM_PROXY: '0' }, platform: 'linux', install }).mode, 'routed');
    // Unreadable settings: our server's requests fail with the reason, loopback is never routed.
    setupSystemProxy({ env: {}, platform: 'win32', systemProxy: () => ({ kind: 'unreadable' }), install });
    const blocked = systemProxyServerBlock('https://vibefriends.com/api/usage/ingest');
    assert.equal(blocked.code, 'EPROXYUNRESOLVED');
    assert.match(blocked.message, /读不到系统代理（设置读不懂）的线路，没有连接服务器；可在终端设置 HTTPS_PROXY/);
    assert.deepEqual(syncFailureFromError(blocked), { code: 'proxy_unresolved' });
    assert.equal(systemProxyServerBlock('http://127.0.0.1:3000/api/usage/ingest'), null);
    // Bun: a proxied route is not sent; a direct one is.
    const fixed = () => ({ kind: 'fixed', proxies: { https: 'http://127.0.0.1:7890', http: null }, bypass: { entries: [], simpleHosts: false, globs: 'mac' } });
    assert.equal(setupSystemProxy({ env: {}, platform: 'darwin', versions: { bun: '1.3.14' }, systemProxy: fixed, install: notInstalled }).mode, 'bun');
    assert.match(systemProxyServerBlock('https://vibefriends.com/').message, /Bun 下跟不了/);
    setupSystemProxy({ env: {}, platform: 'darwin', versions: { bun: '1.3.14' }, systemProxy: none, install: notInstalled });
    assert.equal(systemProxyServerBlock('https://vibefriends.com/'), null);
  } finally {
    resetSystemProxyForTests();
  }
});

test('the background service retries after 1, 2 and 5 minutes when the system proxy failed it, then every 30', async () => {
  assert.deepEqual(PROXY_RETRY_DELAYS_MS, [60_000, 120_000, 300_000]);
  assert.deepEqual([0, 1, 2, 3].map(quickRetries => proxyRetryDelay({ quickRetries, trouble: true })), [60_000, 120_000, 300_000, null]);
  assert.equal(proxyRetryDelay({ quickRetries: 0, trouble: false }), null);
  // The loop itself: syncs failing for the system proxy, a success, a failure
  // that is not the proxy's (a server error), a 401, then the proxy again.
  const HALF_HOUR = 30 * 60_000;
  const rounds = [
    { fails: 'proxy' }, { fails: 'proxy' }, { fails: 'proxy' }, { fails: 'proxy' }, { fails: 'proxy' },
    { fails: null }, { fails: 'server' }, { fails: 'unauthorized' }, { fails: 'unauthorized', trouble: true }, { fails: 'proxy' },
  ];
  let current;
  const delays = [];
  const done = new Error('done');
  await assert.rejects(daemonLoop({
    sync: async () => {
      current = rounds.shift();
      if (!current) throw done;
      if (current.fails === 'proxy') throw Object.assign(new Error('x'), { code: 'EPROXYUNRESOLVED' });
      if (current.fails === 'server') throw Object.assign(new Error('HTTP 500'), { statusCode: 500 });
      if (current.fails === 'unauthorized') throw new Error('UNAUTHORIZED');
    },
    // The second to last round: a tunnel failed in it, then the server rejected the key.
    trouble: () => current?.fails === 'proxy' || current?.trouble === true,
    sleep: async ms => { delays.push(ms); if (!rounds.length) throw done; },
    log: () => {},
    exit: () => assert.fail('no exit'),
  }), done);
  assert.deepEqual(delays, [60_000, 120_000, 300_000, HALF_HOUR, HALF_HOUR, HALF_HOUR, HALF_HOUR, HALF_HOUR, HALF_HOUR, 60_000]);
});

test('a plain-http request whose route cannot be worked out fails as a request error, not a throw', async () => {
  const { installRoutedTunnel } = await import('../src/proxy-tunnel.js');
  const uninstall = installRoutedTunnel({ route: () => { throw Object.assign(new Error('unresolved'), { code: 'EPROXYUNRESOLVED' }); } });
  try {
    const error = await new Promise(resolve => {
      const request = http.request('http://unresolved.example/', () => resolve(null));
      request.on('error', resolve);
      request.end();
    });
    assert.equal(error?.code, 'EPROXYUNRESOLVED');
  } finally {
    uninstall();
  }
});

test('a proxy that fails the tunnel is a network failure (code EPROXY), not an unexpected error', async t => {
  const refusing = http.createServer();
  refusing.on('connect', (req, socket) => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
  await new Promise(resolve => refusing.listen(0, '127.0.0.1', resolve));
  t.after(() => { refusing.closeAllConnections?.(); refusing.close(); });
  const fetch = proxyFetch({ route: () => `http://127.0.0.1:${refusing.address().port}` });
  const error = await fetch('https://unreachable.example/').then(() => null, err => err);
  assert.equal(error?.code, 'EPROXY', String(error));
  assert.deepEqual(syncFailureFromError(error), { code: 'network_failed' });
});

test('the global route keeps direct connections for the next request, never a tunnel, and a new round closes them', async t => {
  const stand = await proxyStandIns(t, (req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); });
  let connections = 0;
  const plain = http.createServer((req, res) => res.end('ok'));
  plain.on('connection', () => { connections += 1; });
  await new Promise(resolve => plain.listen(0, '127.0.0.1', resolve));
  t.after(() => { plain.closeAllConnections?.(); plain.close(); });
  let viaProxy = false;
  const uninstall = installRoutedTunnel({ route: () => (viaProxy ? `socks5://${stand.socks}` : null) });
  t.after(() => uninstall());
  const get = () => new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${plain.address().port}/`, res => { res.resume(); res.on('end', resolve); }).on('error', reject);
  });
  await get();
  await get();
  assert.equal(connections, 1, 'one direct connection for both');
  uninstall.flush();
  await get();
  assert.equal(connections, 2, 'a new round opens a new one');
  viaProxy = true;
  uninstall.flush();
  await get();
  await get();
  assert.equal(stand.seen.proxy.length, 2, 'one tunnel per request');
  assert.equal(connections, 4);
});

test('a round reads a PAC script once and asks the system once per address, whoever asks', () => {
  const calls = [];
  const run = (file, args, options) => {
    calls.push(file.split('/').pop());
    if (file.endsWith('curl')) return 'function FindProxyForURL(url, host) { return "DIRECT"; }';
    return JSON.stringify(JSON.parse(options.input).urls.map(() => [{ type: 'kCFProxyTypeNone' }]));
  };
  const config = { kind: 'pac', url: 'http://127.0.0.1:1/proxy.pac' };
  try {
    resetPacRound();
    pacEvaluator({ platform: 'darwin', run }).prepare(config, ['https://vibefriends.com/', 'https://cursor.com/']);
    // Another decision in the same round (another settings object): nothing read or asked again.
    assert.deepEqual(pacEvaluator({ platform: 'darwin', run }).route(config, 'https://cursor.com/'), { route: 'direct' });
    assert.deepEqual(calls, ['curl', 'osascript']);
    // A new address: asked, the script not read again.
    pacEvaluator({ platform: 'darwin', run }).route(config, 'https://api.kimi.com/');
    assert.deepEqual(calls, ['curl', 'osascript', 'osascript']);
    // The next round reads both again.
    beginSystemProxyRound();
    pacEvaluator({ platform: 'darwin', run }).route(config, 'https://cursor.com/');
    assert.deepEqual(calls, ['curl', 'osascript', 'osascript', 'curl', 'osascript']);
  } finally {
    resetPacRound();
  }
});

// One set of PAC cases for both systems' evaluators (#261, keyword rewrite):
// the system skips `SOCKS5` and `HTTPS`, so the CLI hands it a rewritten copy.
const KEYWORD_CASES = [
  ['SOCKS5 127.0.0.1:1080; DIRECT', { route: 'proxy', proxy: 'socks5://127.0.0.1:1080' }],
  ['socks5 127.0.0.1:1080; DIRECT', { route: 'proxy', proxy: 'socks5://127.0.0.1:1080' }],
  ['SOCKS5 127.0.0.1:1080; SOCKS 127.0.0.1:1080; DIRECT', { route: 'proxy', proxy: 'socks5://127.0.0.1:1080' }],
  ['HTTPS 127.0.0.1:8443; DIRECT', { route: 'proxy', proxy: 'https://127.0.0.1:8443' }],
  ['PROXY 127.0.0.1:7890; DIRECT', { route: 'proxy', proxy: 'http://127.0.0.1:7890' }],
  ['PROXY 127.0.0.1:7890; SOCKS5 127.0.0.1:1080; DIRECT', { route: 'proxy', proxy: 'http://127.0.0.1:7890' }],
  ['SOCKS5 127.0.0.1:1080', { route: 'proxy', proxy: 'socks5://127.0.0.1:1080' }],
  ['https 127.0.0.1:8443; DIRECT', { route: 'proxy', proxy: 'https://127.0.0.1:8443' }],
  ['DIRECT', { route: 'direct' }],
];

test('the keyword rewrite: SOCKS5 and HTTPS entries, `https:` left alone, addresses remembered', () => {
  const { script, marks } = rewritePacScript([
    'function FindProxyForURL(url, host) {',
    '  if (url.substring(0, 6) == "https:") return "SOCKS5 a:1080; socks5 b:1080; DIRECT";',
    "  if (host == 'x') return 'HTTPS p.example:443; PROXY q:3128';",
    '  return "HTTPS [::1]:8443";',
    '}',
  ].join('\n'));
  assert.match(script, /"https:"/);
  assert.match(script, /"SOCKS a:1080; SOCKS b:1080; DIRECT"/);
  assert.match(script, /'PROXY p\.example:443; PROXY q:3128'/);
  assert.match(script, /"PROXY \[::1\]:8443"/);
  assert.doesNotMatch(script, /SOCKS5|HTTPS /i);
  assert.deepEqual(marks, { tls: ['p.example:443', '[::1]:8443'], plain: ['q:3128'], tlsUnknown: false });
  // Only string literals: identifiers, property names, comments and regular
  // expressions are left as they are; template text is rewritten around `${…}`.
  const code = [
    'var proxies = { https: "PROXY 127.0.0.1:7890", socks5: \'SOCKS5 a:1\' };',
    '/* HTTPS b:1 */ // SOCKS5 c:1',
    'function FindProxyForURL(url, host) {',
    '  if (/HTTPS d:1"/.test(url)) return proxies.https || proxies.socks5 || "DIRECT";',
    '  if (typeof /SOCKS5 e:1/ == "object") return `HTTPS ${host}:443`;',
    '  return "say \\"SOCKS5 f:1\\"" && "HTTPS " + host;',
    '}',
  ].join('\n');
  const kept = rewritePacScript(code);
  assert.equal(kept.script, code
    .replace("'SOCKS5 a:1'", "'SOCKS a:1'")
    .replace('`HTTPS ${host}', '`PROXY ${host}')
    .replace('\\"SOCKS5 f:1', '\\"SOCKS f:1')
    .replace('"HTTPS " + host', '"PROXY " + host'));
  assert.deepEqual(kept.marks, { tls: [], plain: ['127.0.0.1:7890'], tlsUnknown: true });
  // An address ending in `:`, or one that ends the literal while the script adds to it, is not whole.
  for (const source of ['return "HTTPS 127.0.0.1:" + port;', 'return `HTTPS 127.0.0.1:${port}; DIRECT`;',
    'return "HTTPS proxy" + ".example:443";']) {
    assert.deepEqual(rewritePacScript(source).marks, { tls: [], plain: [], tlsUnknown: true }, source);
  }
  // A whole address, or one without a port that ends the script's answer: as written.
  assert.deepEqual(rewritePacScript('return "HTTPS proxy.example";').marks, { tls: ['proxy.example'], plain: [], tlsUnknown: false });
  assert.deepEqual(rewritePacScript('return "HTTPS p:443; DIRECT" + x;').marks, { tls: ['p:443'], plain: [], tlsUnknown: false });
  // An address the script builds after `HTTPS`: no HTTP proxy answer can be trusted.
  assert.deepEqual(pacEvaluator({ evaluate: (_, urls) => ({ answers: urls.map(() => [{ kind: 'http', host: 'q', port: 3128 }]),
    marks: { tls: [], plain: ['q:3128'], tlsUnknown: true } }) }).route({ kind: 'pac', url: 'x' }, 'https://a.example/'),
  { route: 'stop', reason: 'pac' });
  // The first answer, with what the script said about its address.
  const marked = (entry, marksOf) => pacEvaluator({ evaluate: (_, urls) => ({ answers: urls.map(() => [entry]), marks: marksOf }) })
    .route({ kind: 'pac', url: 'x' }, 'https://a.example/');
  assert.deepEqual(marked({ kind: 'http', host: 'p.example', port: 443 }, marks), { route: 'proxy', proxy: 'https://p.example:443' });
  assert.deepEqual(marked({ kind: 'http', host: '::1', port: 8443 }, marks), { route: 'proxy', proxy: 'https://[::1]:8443' });
  assert.deepEqual(marked({ kind: 'http', host: 'q', port: 3128 }, marks), { route: 'proxy', proxy: 'http://q:3128' });
  // An address named both ways cannot be told apart.
  assert.deepEqual(marked({ kind: 'http', host: 'p.example', port: 443 }, { tls: ['p.example:443'], plain: ['p.example:443'] }),
    { route: 'stop', reason: 'pac' });
  assert.deepEqual(marked({ kind: 'http', host: 'p.example', port: 443 }, { tls: ['p.example'], plain: [] }),
    { route: 'proxy', proxy: 'https://p.example:443' }, 'no port in the script: any port of that host');
});

// Whole scripts: keywords live in string literals only; identifiers such as
// `proxies.https` are code (GPT-6.3 Astra's review), and an `HTTPS` address
// built at run time cannot be told from a plain one.
const SCRIPT_CASES = [
  ['var proxies = { https: "PROXY 127.0.0.1:7890", socks5: "SOCKS5 127.0.0.1:1080; DIRECT" };\n'
    + 'function FindProxyForURL(url, host) { return proxies.https || "DIRECT"; }', { route: 'proxy', proxy: 'http://127.0.0.1:7890' }],
  ['var proxies = { https: "PROXY 127.0.0.1:7890", socks5: "SOCKS5 127.0.0.1:1080; DIRECT" };\n'
    + 'function FindProxyForURL(url, host) { return proxies.socks5 || "DIRECT"; }', { route: 'proxy', proxy: 'socks5://127.0.0.1:1080' }],
  ['function FindProxyForURL(url, host) { var a = "127.0.0.1:1080"; return "SOCKS5 " + a + "; DIRECT"; }',
    { route: 'proxy', proxy: 'socks5://127.0.0.1:1080' }],
  ['function FindProxyForURL(url, host) { var a = "127.0.0.1:8443"; return "HTTPS " + a + "; DIRECT"; }', { route: 'stop', reason: 'pac' }],
  // Only the port built at run time: the address is not whole either (GPT-6.3 Astra).
  ['function FindProxyForURL(url, host) { var port = 8443; return "HTTPS 127.0.0.1:" + port + "; DIRECT"; }', { route: 'stop', reason: 'pac' }],
  ['function FindProxyForURL(url, host) { var port = 8443; return `HTTPS 127.0.0.1:${port}; DIRECT`; }', { route: 'stop', reason: 'pac' }],
  ['function FindProxyForURL(url, host) {\n  // HTTPS 10.0.0.1:443 in a comment is not an entry\n'
    + '  if (/^https? "x/.test(url)) return "DIRECT";\n  return `SOCKS5 127.0.0.1:${1000 + 80}; DIRECT`;\n}', { route: 'proxy', proxy: 'socks5://127.0.0.1:1080' }],
];

test('PAC keywords the system skips: both systems follow the rewritten script', { skip: !SYSTEM_PAC && 'no system PAC evaluator here' }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'vbu-pac-keywords-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let files = 0;
  const pacFile = body => {
    const path = join(dir, `case-${files += 1}.pac`);
    writeFileSync(path, body);
    return { kind: 'pac', url: process.platform === 'win32' ? `file:///${path.replace(/\\/g, '/')}` : `file://${path}` };
  };
  const route = (config, url = 'https://a.example/') => {
    resetPacRound();
    return pacEvaluator().route(config, url);
  };
  for (const [answer, expected] of KEYWORD_CASES) {
    assert.deepEqual(route(pacFile(`function FindProxyForURL(url, host) { return "${answer}"; }`)), expected, answer);
  }
  for (const [script, expected] of SCRIPT_CASES) assert.deepEqual(route(pacFile(script)), expected, script);
  // The same address named with HTTPS and with PROXY: not worked out.
  const both = pacFile('function FindProxyForURL(url, host) {\n  if (host == "a.example") return "HTTPS 127.0.0.1:8443; DIRECT";\n'
    + '  return "PROXY 127.0.0.1:8443";\n}\n');
  assert.deepEqual(route(both), { route: 'stop', reason: 'pac' });
  assert.deepEqual(route(both, 'https://b.example/'), { route: 'stop', reason: 'pac' });
  // `https:` in the script is not a keyword.
  const scheme = pacFile('function FindProxyForURL(url, host) {\n  if (url.substring(0, 6) == "https:") return "PROXY 127.0.0.1:7890; DIRECT";\n'
    + '  return "DIRECT";\n}\n');
  assert.deepEqual(route(scheme), { route: 'proxy', proxy: 'http://127.0.0.1:7890' });
  assert.deepEqual(route(scheme, 'http://a.example/'), { route: 'direct' });
  // A script that cannot be read, is too big, or does not come within 3 s: not worked out.
  assert.deepEqual(route({ kind: 'pac', url: pacFile('').url.replace(/case-\d+\.pac$/, 'missing.pac') }), { route: 'stop', reason: 'pac' });
  const big = `function FindProxyForURL(url, host) { return "DIRECT"; }\n//${'x'.repeat(1024 * 1024)}\n`;
  assert.deepEqual(route(pacFile(big)), { route: 'stop', reason: 'pac' });
  const silent = net.createServer(() => {});
  await new Promise(resolve => silent.listen(0, '127.0.0.1', resolve));
  t.after(() => silent.close());
  const started = Date.now();
  assert.deepEqual(route({ kind: 'pac', url: `http://127.0.0.1:${silent.address().port}/proxy.pac` }), { route: 'stop', reason: 'pac' });
  assert.ok(Date.now() - started < 12_000, `gave up after ${Date.now() - started} ms`);
});

test('Windows: the rewritten copy is served on loopback only while the call runs', { skip: process.platform !== 'win32' && 'Windows only' }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'vbu-pac-served-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'proxy.pac');
  writeFileSync(path, 'function FindProxyForURL(url, host) { return "SOCKS5 127.0.0.1:1080; DIRECT"; }');
  resetPacRound();
  assert.deepEqual(pacEvaluator().route({ kind: 'pac', url: `file:///${path.replace(/\\/g, '/')}` }, 'https://a.example/'),
    { route: 'proxy', proxy: 'socks5://127.0.0.1:1080' });
  const port = lastPacServedPortForTests();
  assert.ok(port > 0, 'served on a port');
  const error = await new Promise(resolve => {
    const socket = net.connect(port, '127.0.0.1', () => { socket.destroy(); resolve(null); });
    socket.on('error', resolve);
  });
  assert.equal(error?.code, 'ECONNREFUSED', 'the listener is closed once PowerShell is done');
});

test('Windows: the PowerShell command line and each variable stay far below the 32,767-character limit', () => {
  // A fake system call on every platform: what would be handed to powershell.exe.
  let call;
  pacEvaluator({ platform: 'win32', env: {}, run: (file, args, options) => { call = { file, args, options }; return ''; } })
    .route({ kind: 'pac', url: 'http://127.0.0.1:1/proxy.pac' }, 'https://a.example/');
  assert.equal(call.file, 'powershell.exe');
  const commandLine = [call.file, ...call.args].join(' ');
  assert.ok(commandLine.length < 16_000, `command line ${commandLine.length} characters`);
  for (const [name, value] of Object.entries(call.options.env)) {
    assert.ok(String(value).length < 16_000, `${name} ${String(value).length} characters`);
  }
  assert.ok(call.options.env.VIBE_USAGE_PAC_CS.includes('public static class VibeUsagePac'));
  assert.ok(!commandLine.includes('VibeUsagePac') && !Buffer.from(call.args.at(-1), 'base64').toString('utf16le').includes('class VibeUsagePac'));
});
