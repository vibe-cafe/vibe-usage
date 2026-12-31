import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs, {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import timers, { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  antigravityBinary, antigravityDesktopPaths, asarPackageVersion, desktopVersion, fetchAntigravityQuota,
  readAntigravityQuota, requestAntigravityQuota, supportsAntigravityUsage, withAntigravitySession,
} from '../src/quotas/providers/antigravity.js';
import {
  cleanupAllowanceMs, findRunningAntigravityServers, LoginRequired, mirrorAgyDataDir, parseLsofPorts, parseUnixProcessList,
  parseWindowsServers, rejectsDataDirFlag, removeMirror, runAntigravityCommand, TimedOut,
} from '../src/quotas/providers/antigravity-process.js';
import { loadAntigravityState, saveAntigravityState } from '../src/quotas/providers/antigravity-state.js';
import { discoverQuotaProducts, fetchQuotaProducts } from '../src/quotas/registry.js';
import { quotaResult } from '../src/quotas/schema.js';

// Allow-listed fields from the sanitized agy 1.5.13 /usage sample.
const usage = { status: 'SUCCESS', num_turns: 0, command: { name: 'usage', data: { groups: [
  { name: 'Gemini Models', buckets: [
    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.4239039123058319, reset_time: '2026-11-26T02:30:47Z' },
    { id: 'gemini-5h', window: '5h', remaining_fraction: 0.05826606601476669, reset_time: '2026-11-20T17:15:03Z' },
  ] },
  { name: 'Claude and GPT models', buckets: [
    { id: '3p-weekly', window: 'weekly', remaining_fraction: 1 },
    { id: '3p-5h', window: '5h', remaining_fraction: 1 },
  ] },
  { name: 'Gemini 4 Argon', buckets: [
    { id: 'gemini-argon-wtu-weekly', window: 'weekly', remaining_fraction: 0.9968332052230835 },
  ] },
] } } };
const usageMeters = [
  { id: 'gemini-5h', label: '5h', utilization: (1 - 0.05826606601476669) * 100,
    resetsAt: '2026-11-20T17:15:03.000Z', windowSeconds: 18000 },
  { id: 'gemini-weekly', label: '7d', utilization: (1 - 0.4239039123058319) * 100,
    resetsAt: '2026-11-26T02:30:47.000Z', windowSeconds: 604800 },
];
const output = (stdout, code = 0, stderr = '') => ({ code, stdout, stderr });
const rpc = { status: 200, payload: { groups: [
  { displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-5h', remainingFraction: 0 }] },
] } };
// What the engine of Desktop 2.42.0 answers without a sign-in (#296).
const signedOut = { status: 500, payload: { code: 'internal', message: 'internal: failed to get load code assist '
  + 'response: error getting token source: You are not logged into Antigravity. (error ID: 0f3a)' } };
const silentAuth = 'Print mode: not authenticated, trying silent auth';
const noTerminal = 'Print mode: not logged in and no controlling terminal; cannot complete interactive login';

/**
 * The clock of one test, however often it sets it. Mocks would not do: one that replaced another
 * restores that one, and every later test would run on a clock that stands still.
 */
function fakeClock(t, now) {
  performance.now = now;
  t.after(() => { delete performance.now; });
}

test('only a confirmed agy release with read-only slash commands can receive /usage', () => {
  for (const version of ['1.1.11', '1.1.110', '1.2.0-beta.1', '1.10.0', '2.0.0', 'agy version v1.5.13\n']) {
    assert.equal(supportsAntigravityUsage(version), true, version);
  }
  for (const version of ['0.99.99', '1.0.111', '1.1.10', '1.1.11-rc.1', '', 'unknown',
    'upgrade available: 1.5.13', '1.1.10\nlatest: 1.5.13']) {
    assert.equal(supportsAntigravityUsage(version), false, version);
  }
});

test('quota discovery and fetch find both Mac system CLIs and prefer agy on PATH', t => {
  const paths = ['/opt/homebrew/bin/agy', '/usr/local/bin/agy'];
  const installed = new Set();
  const exists = t.mock.method(fs, 'existsSync', path => installed.has(path));
  const access = t.mock.method(fs, 'accessSync', path => {
    if (!installed.has(path)) throw new Error('fixture missing');
  });
  const stat = t.mock.method(fs, 'statSync', () => ({ isFile: () => true }));
  syncBuiltinESMExports();
  try {
    const environment = { PATH: '' };
    const detected = () => discoverQuotaProducts({ environment, home: '/fixture', platform: 'darwin' })
      .products.find(p => p.id === 'antigravity').detected;
    assert.equal(detected(), false);
    for (const path of paths) {
      installed.add(path);
      assert.equal(detected(), true);
      assert.equal(antigravityBinary(environment, '/fixture', 'darwin'), path);
      installed.delete(path);
    }
    installed.add(paths[0]);
    const onPath = join('/fixture', 'bin', 'agy');
    installed.add(onPath);
    assert.equal(antigravityBinary({ PATH: dirname(onPath) }, '/fixture', 'darwin'), onPath);
  } finally {
    exists.mock.restore();
    access.mock.restore();
    stat.mock.restore();
    syncBuiltinESMExports();
  }
});

test('desktop executable paths use the system and user Mac bundles or the Windows per-user install', () => {
  assert.deepEqual(antigravityDesktopPaths(), antigravityDesktopPaths(process.env, homedir(), process.platform));
  const home = '/fixture';
  const suffix = join('Antigravity.app', 'Contents', 'Resources', 'bin', 'language_server');
  assert.deepEqual(antigravityDesktopPaths({}, home, 'darwin'), [
    join('/Applications', suffix), join(home, 'Applications', suffix),
  ]);
  assert.deepEqual(antigravityDesktopPaths({ LOCALAPPDATA: home }, home, 'win32'), [
    join(home, 'Programs', 'antigravity', 'resources', 'bin', 'language_server.exe'),
  ]);
  assert.deepEqual(antigravityDesktopPaths({}, home, 'win32'), []);
  assert.deepEqual(antigravityDesktopPaths({}, home, 'linux'), []);
});

test('discovery recognizes each desktop engine as the only installation signal', t => {
  const home = '/fixture';
  const environment = { PATH: '', LOCALAPPDATA: home };
  let installed;
  const exists = t.mock.method(fs, 'existsSync', path => path === installed);
  syncBuiltinESMExports();
  try {
    for (const platform of ['darwin', 'win32']) {
      for (installed of antigravityDesktopPaths(environment, home, platform)) {
        const { products } = discoverQuotaProducts({ home, environment, platform });
        assert.equal(products.find(p => p.id === 'antigravity').detected, true, installed);
      }
    }
  } finally {
    exists.mock.restore();
    syncBuiltinESMExports();
  }
});

/** A temporary installation and one read through the three steps, every launch and request faked. */
function install(t, { cli = true, desktop = true, platform = 'win32', version: installedVersion = '2.40.1' } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'vbu-agy-install-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const environment = { LOCALAPPDATA: home, PATH: '' };
  const agy = platform === 'win32' ? join(home, 'agy', 'bin', 'agy.exe') : join(home, '.local', 'bin', 'agy');
  const engine = antigravityDesktopPaths(environment, home, platform).at(-1);
  for (const path of [...(cli ? [agy] : []), ...(desktop ? [engine] : [])]) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '', { mode: 0o700 });
  }
  if (desktop && installedVersion) {
    if (platform === 'win32') {
      const manifest = join(dirname(engine), '..', 'app', 'package.json');
      mkdirSync(dirname(manifest), { recursive: true });
      writeFileSync(manifest, JSON.stringify({ name: 'antigravity', version: installedVersion }));
    } else {
      writeFileSync(join(dirname(engine), '..', '..', 'Info.plist'),
        `<key>CFBundleShortVersionString</key><string>${installedVersion}</string>`);
    }
  }
  const read = async ({
    version = output('1.5.13'), command = output(JSON.stringify(usage)), running = [],
    answer = () => ({ status: 404 }), hub = rpc, onAttempt = () => {}, turn, agyVersion,
    discover = async () => structuredClone(running),
  } = {}) => {
    const calls = [];
    const record = (name, limit) => {
      calls.push(name);
      onAttempt(name, limit);
    };
    const outcome = await readAntigravityQuota({
      environment, platform, binary: cli ? agy : undefined, desktop: desktop ? engine : undefined,
      turn, agyVersion,
      discoverImpl: discover,
      commandImpl: async (binary, args, options) => {
        assert.equal(binary, agy);
        const probe = args[0] === '--version';
        assert.deepEqual(args, probe ? ['--version'] : ['-p', '/usage', '--output-format', 'json']);
        record(probe ? 'version' : 'usage', options.timeoutMs);
        const response = probe ? version : command;
        if (response instanceof Error) throw response;
        return response;
      },
      sessionImpl: async (binary, callback, options) => {
        assert.equal(binary, engine);
        assert.equal(options.desktopVersion, installedVersion);
        record('desktop', options.timeoutMs);
        const meters = await callback({ port: 1235, token: 'engine-token' });
        if (!meters) throw new TimedOut('fixture startup timed out');
        return meters;
      },
      requestImpl: async ({ port, scheme, token, timeoutMs }) => {
        if (port === 1235) return hub;
        record(`${scheme}:${port}`, timeoutMs);
        const response = answer({ port, scheme, token });
        if (response instanceof Error) throw response;
        return response;
      },
    });
    return { ...outcome, calls };
  };
  return Object.assign(read, { home, agy, engine, environment });
}

test('the official command comes first and needs nothing else when it works', async t => {
  for (const desktop of [true, false]) {
    const read = install(t, { desktop });
    const { calls, result, agyVersion, turn } = await read();
    assert.deepEqual(calls, ['version', 'usage']);
    assert.equal(result.status, 'ok');
    assert.equal(result.source, 'live');
    assert.deepEqual(result.meters, usageMeters);
    assert.equal(turn, null);
    const stat = statSync(read.agy);
    assert.deepEqual(agyVersion, { binary: `${read.agy}\0${stat.size}\0${stat.mtimeMs}`, supported: true });
  }
});

test('a remembered version check skips the extra launch until agy changes', async t => {
  const read = install(t);
  const { agyVersion } = await read();
  assert.deepEqual((await read({ agyVersion })).calls, ['usage']);
  assert.deepEqual((await read({ agyVersion: { ...agyVersion, binary: 'another build' } })).calls, ['version', 'usage']);
  const old = await read({ agyVersion: { ...agyVersion, supported: false } });
  assert.deepEqual(old.calls, ['desktop']);
  assert.equal(old.result.status, 'ok');
});

test('old, missing, failed and timed-out version probes never send a slash command', async t => {
  for (const desktop of [false, true]) {
    const read = install(t, { desktop });
    for (const [version, remembered] of [[output('1.1.10'), false], [output('unknown'), false],
      [output('1.5.13', 1), undefined], [output('', 1, noTerminal), undefined], [new TimedOut(), undefined]]) {
      const { calls, result, agyVersion } = await read({ version });
      assert.deepEqual(calls, desktop ? ['version', 'desktop'] : ['version']);
      assert.equal(result.status, desktop ? 'ok' : 'retryable_error');
      assert.equal(agyVersion?.supported, remembered);
    }
  }
});

test('a failed /usage asks a running desktop before starting an engine of our own', async t => {
  const read = install(t);
  const running = [{ pid: '42', token: 'running-token', ports: [1111, 2222] }];
  const answer = ({ port, scheme, token }) => {
    assert.equal(token, 'running-token');
    if (port === 1111) return scheme === 'https' ? new Error('wrong version number') : { status: 404 };
    return rpc;
  };
  const invalid = structuredClone(usage);
  invalid.command.data.groups[1].buckets[0].remaining_fraction = 1.01;
  for (const command of [new TimedOut(), new Error('spawn failed'), output('{'), output('{"status":"FAILURE"}'),
    output('{"status":"SUCCESS","response":"Please sign in to view quota"}'),
    output('{"status":"ERROR","error":"Print mode: not authenticated, trying silent auth"}'),
    output('', 1, silentAuth), output(JSON.stringify(invalid)), output(JSON.stringify(usage), 1)]) {
    const { calls, result } = await read({ command, running, answer });
    assert.deepEqual(calls, ['version', 'usage', 'https:1111', 'http:1111', 'https:2222']);
    assert.equal(result.status, 'ok');
    assert.deepEqual(result.meters.map(m => [m.id, m.utilization]), [['gemini-5h', 100]]);
  }
  for (const response of [{ status: 401, payload: { code: 'unauthenticated' } },
    { status: 200, payload: { code: 'unauthenticated' } }]) {
    const { calls, result } = await read({ command: new TimedOut(), running, answer: () => response });
    assert.deepEqual(calls, ['version', 'usage', 'https:1111']);
    assert.equal(result.status, 'unauthorized');
  }
  // Another port of the same process refusing the token is not the account.
  const refused = await read({ command: new TimedOut(), running,
    answer: ({ port }) => (port === 1111 ? { status: 403 } : rpc) });
  assert.deepEqual(refused.calls, ['version', 'usage', 'https:1111', 'https:2222']);
  assert.equal(refused.result.status, 'ok');
  for (const response of [new Error('refused'), { status: 401 }, { status: 503 }, { status: 200, payload: { groups: [] } }]) {
    const { calls, result } = await read({ command: new TimedOut(), running, answer: () => response });
    assert.equal(calls.at(-1), 'desktop');
    assert.equal(result.status, 'ok');
  }
  const failed = await read({ command: output(''), hub: { status: 503 } });
  assert.deepEqual(failed.calls, ['version', 'usage', 'desktop']);
  assert.equal(failed.result.status, 'retryable_error');
});

test('agy sign-in failures fall through to the desktop, whose answer decides', async t => {
  const logins = [output('{"status":"ERROR","error":"UNAUTHENTICATED","email":"private@example.invalid"}'),
    output('{"status":"UNAUTHENTICATED"}'), output('', 1, noTerminal),
    output('', 1, 'I1121 08:59:49.787026  1 printmode.go:409] Print mode: not logged in'),
    output('https://accounts.google.com/o/oauth2/auth?private@example.invalid', 1), new LoginRequired()];
  for (const desktop of [true, false]) {
    const read = install(t, { desktop });
    for (const command of logins) {
      const { calls, result, turn } = await read({ command });
      assert.deepEqual(calls, desktop ? ['version', 'usage', 'desktop'] : ['version', 'usage']);
      assert.equal(result.status, desktop ? 'ok' : 'unauthorized');
      // It answers at once, so it is asked first again next time.
      assert.equal(turn, null);
      assert.ok(!JSON.stringify(result).includes('private@example.invalid'));
    }
  }
  const read = install(t);
  const command = new LoginRequired();
  // A desktop that merely failed: not a sign-in problem, whatever agy said.
  assert.equal((await read({ command, hub: { status: 503 } })).result.status, 'retryable_error');
  assert.equal((await read({ command, hub: { status: 401 } })).result.status, 'unauthorized');
});

test('a read that starts with the desktop asks agy as well when the desktop has no quota', async t => {
  const read = install(t);
  const running = [{ pid: '42', token: 'running-token', ports: [1111] }];
  const unauthenticated = { status: 401, payload: { code: 'unauthenticated' } };
  const command = new LoginRequired();
  for (const [options, calls, status, turn] of [
    [{}, ['desktop'], 'ok', 'desktop'],
    [{ running, answer: () => rpc }, ['https:1111'], 'ok', 'desktop'],
    // Whatever keeps the desktop from answering, a signed-in agy still gives the numbers.
    [{ hub: { status: 503 } }, ['desktop', 'version', 'usage'], 'ok', 'agy'],
    [{ hub: { status: 401 } }, ['desktop', 'version', 'usage'], 'ok', 'agy'],
    [{ running, answer: () => unauthenticated }, ['https:1111', 'version', 'usage'], 'ok', 'agy'],
    [{ hub: { status: 404 }, command }, ['desktop', 'version', 'usage'], 'retryable_error', null],
    // The desktop ran out of time (503 to the end): the next read is agy's.
    [{ hub: { status: 503 }, command }, ['desktop', 'version', 'usage'], 'retryable_error', 'agy'],
    [{ hub: { status: 401 }, command }, ['desktop', 'version', 'usage'], 'unauthorized', null],
  ]) {
    const outcome = await read({ turn: 'desktop', ...options });
    assert.deepEqual([outcome.calls, outcome.result.status, outcome.turn], [calls, status, turn]);
  }
  // Where there is no desktop to take turns with, the next read is agy's again.
  assert.equal((await install(t, { desktop: false })({ command: new TimedOut() })).turn, 'agy');
});

test('desktop-only installations can return quota or a sign-in status', async t => {
  const read = install(t, { cli: false });
  for (const [hub, expected] of [[rpc, 'ok'], [{ status: 401 }, 'unauthorized'],
    [{ status: 200, payload: { code: 'unauthenticated' } }, 'unauthorized']]) {
    const { calls, result } = await read({ hub });
    assert.deepEqual(calls, ['desktop']);
    assert.equal(result.status, expected);
  }
});

test('our desktop engine starts only under the version the installed package reports', async t => {
  for (const platform of ['win32', 'darwin']) {
    const read = install(t, { cli: false, platform, version: null });
    const missing = await read();
    assert.deepEqual(missing.calls, []);
    assert.equal(missing.result.status, 'retryable_error');
    assert.equal(desktopVersion(read.engine, platform), undefined);
  }
  const home = mkdtempSync(join(tmpdir(), 'vbu-agy-version-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const resources = join(home, 'resources');
  const engine = join(resources, 'bin', 'language_server.exe');
  mkdirSync(join(resources, 'bin'), { recursive: true });
  writeFileSync(join(resources, 'app.asar'), asar({ 'package.json': JSON.stringify({ version: '2.41.0' }) }));
  assert.equal(desktopVersion(engine, 'win32'), '2.41.0');
  mkdirSync(join(resources, 'app'));
  writeFileSync(join(resources, 'app', 'package.json'), '{ not json');
  assert.equal(desktopVersion(engine, 'win32'), '2.41.0');
  writeFileSync(join(resources, 'app', 'package.json'), JSON.stringify({ version: '2.42.3' }));
  assert.equal(desktopVersion(engine, 'win32'), '2.42.3');
  writeFileSync(join(resources, 'app', 'package.json'), JSON.stringify({ version: '2.42.3; rm -rf' }));
  assert.equal(desktopVersion(engine, 'win32'), '2.41.0');
  assert.equal(desktopVersion(engine, 'linux'), undefined);
  for (const plist of ['<key>CFBundleVersion</key><string>99.9.9</string>',
    '<key>CFBundleShortVersionString</key>\n  <string>2.45.1</string>']) {
    const macEngine = join(home, 'Antigravity.app', 'Contents', 'Resources', 'bin', 'language_server');
    mkdirSync(dirname(macEngine), { recursive: true });
    writeFileSync(join(home, 'Antigravity.app', 'Contents', 'Info.plist'), plist);
    assert.equal(desktopVersion(macEngine, 'darwin'), plist.includes('Short') ? '2.45.1' : undefined);
  }
});

/** A minimal Electron asar archive: pickled header length, JSON index, then the files. */
function asar(files) {
  const index = { files: {} };
  const bodies = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const body = Buffer.from(text);
    index.files[name] = { size: body.length, offset: String(offset) };
    bodies.push(body);
    offset += body.length;
  }
  const json = Buffer.from(JSON.stringify(index));
  const padded = Math.ceil(json.length / 4) * 4;
  const header = Buffer.alloc(16 + padded);
  header.writeUInt32LE(4, 0);
  header.writeUInt32LE(8 + padded, 4);
  header.writeUInt32LE(4 + padded, 8);
  header.writeUInt32LE(json.length, 12);
  json.copy(header, 16);
  return Buffer.concat([header, ...bodies]);
}

test('asar reading rejects archives it cannot index safely', t => {
  const root = mkdtempSync(join(tmpdir(), 'vbu-agy-asar-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'app.asar');
  for (const [content, expected] of [
    [asar({ 'package.json': '{"version":"3.0.1"}', 'main.js': 'x' }), '3.0.1'],
    [asar({ 'main.js': 'x' }), undefined],
    [asar({ 'package.json': '{"version":"latest"}' }), undefined],
    [Buffer.from('not an archive at all'), undefined],
    [Buffer.alloc(8), undefined],
  ]) {
    writeFileSync(file, content);
    assert.equal(asarPackageVersion(file), expected);
  }
  assert.equal(asarPackageVersion(join(root, 'missing.asar')), undefined);
});

test('all steps share one deadline, including version detection and cleanup', async t => {
  let elapsed = 0;
  fakeClock(t, () => elapsed);
  for (const [platform, readMs, cleanupMs] of [['darwin', 18150, 1850], ['win32', 16900, 3100]]) {
    const dual = install(t, { platform });
    const cli = install(t, { platform, desktop: false });
    const desktop = install(t, { platform, cli: false });
    const reserve = 4000 + 5000 + cleanupMs;
    // With no running desktop found, the engine keeps its 5s only if /usage still has 10s.
    const idle = budget => (budget - 5000 - cleanupMs >= 10000
      ? [['usage', budget - 5000 - cleanupMs], ['desktop', 5000]] : [['usage', budget]]);
    const running = [{ pid: '7', token: 'running-token', ports: [1111] }];
    const version = ['version', 2000];
    for (const [read, spent, expected, extra = {}] of [
      [desktop, {}, [['desktop', readMs]]],
      [cli, { version: 500 }, [version, ['usage', readMs - 1000]]],
      [dual, { version: 500 }, [version, ...idle(readMs - 1000)]],
      // A hanging desktop port still leaves the engine its 5s.
      [dual, { version: 500 }, [version, ['usage', readMs - 1000 - reserve], ['https:1111', 4000], ['desktop', 5000]],
        { running }],
      // agy's turn: nothing is kept back from /usage.
      [dual, { version: 500 }, [version, ['usage', readMs - 1000]], { running, turn: 'agy' }],
      // The desktop's turn: it gets all the time there is.
      [dual, {}, [['https:1111', 4000], ['http:1111', 4000], ['desktop', readMs - 8000]], { running, turn: 'desktop' }],
      [dual, {}, [version, ...idle(readMs - 2000 - cleanupMs)]],
      // A slow version check: /usage only if 3s remain beyond the running desktop's share.
      [dual, {}, readMs - 2000 - cleanupMs - reserve >= 3000
        ? [version, ['usage', readMs - 2000 - cleanupMs - reserve], ['https:1111', 4000], ['desktop', 5000]]
        // No time for /usage: the running desktop gets what the engine does not need, over both schemes.
        : [version, ['https:1111', 4000], ['http:1111', readMs - 2000 - cleanupMs - 4000 - 5000], ['desktop', 5000]],
        { running }],
    ]) {
      elapsed = 0;
      const attempts = [];
      const { result } = await read({
        command: new TimedOut(), hub: { status: 503 }, answer: () => new TimedOut(), ...extra,
        onAttempt(name, limit) {
          attempts.push([name, limit]);
          const used = spent[name] ?? limit;
          // Requests to a running desktop launch nothing; our own processes pay the worst cleanup.
          elapsed += used + (name.includes(':') ? 0 : used === limit ? cleanupMs : 500);
        },
      });
      assert.deepEqual(attempts, expected, platform);
      assert.ok(elapsed <= 20000, `${platform} exceeded deadline at ${elapsed}ms`);
      assert.equal(result.status, 'retryable_error');
    }
  }
});

/** A process scan still running (as on Windows, about 2 s) until `finish()`; the timer stands in for its child process. */
function pendingScan(servers) {
  const scan = { finish() {} };
  scan.discover = () => new Promise(resolve => {
    const alive = setInterval(() => {}, 1000);
    scan.finish = () => { clearInterval(alive); resolve(servers); };
  });
  return scan;
}

test('a /usage that takes 9s is read when no running desktop is found, however long the scan takes (#292)', async t => {
  let elapsed = 0;
  fakeClock(t, () => elapsed);
  for (const platform of ['win32', 'darwin']) {
    const read = install(t, { platform });
    for (const slowScan of [true, false]) {
      elapsed = 0;
      const scan = pendingScan([]);
      const limits = {};
      const { calls, result, turn } = await read({
        discover: slowScan ? scan.discover : async () => [],
        onAttempt(name, limit) {
          limits[name] = limit;
          const needs = { version: 500, usage: 9400 }[name] ?? 0;
          elapsed += Math.min(needs, limit);
          if (elapsed >= 2000) scan.finish();
          if (needs > limit) throw new TimedOut();
        },
      });
      const label = `${platform}, scan ${slowScan ? 'takes 2s' : 'done'}: ${JSON.stringify(limits)}`;
      assert.deepEqual(calls, ['version', 'usage'], label);
      assert.equal(result.status, 'ok', label);
      assert.deepEqual(result.meters, usageMeters);
      assert.equal(turn, null);
      assert.ok(limits.usage >= 10000, label);
    }
  }
});

test('a running desktop found while /usage hangs is still asked, inside the same 20s (#292)', async t => {
  let elapsed = 0;
  fakeClock(t, () => elapsed);
  for (const [cleanup, expected] of [[600, ['https:1111', 2500]], [3100, null]]) {
    elapsed = 0;
    const scan = pendingScan([{ pid: '7', token: 'running-token', ports: [1111] }]);
    const attempts = [];
    const { result, turn } = await install(t)({
      command: new TimedOut(), answer: () => rpc, discover: scan.discover,
      onAttempt(name, limit) {
        attempts.push([name, limit]);
        elapsed += name === 'version' ? 500 : name === 'usage' ? limit + cleanup : limit;
        if (name === 'usage') scan.finish();
      },
    });
    assert.deepEqual(attempts, [['version', 2000], ['usage', 16400], ...(expected ? [expected] : [])]);
    assert.ok(elapsed <= 20000, `${elapsed}ms`);
    assert.equal(result.status, expected ? 'ok' : 'retryable_error');
    assert.equal(turn, 'desktop');
  }
});

test('cleanup that exhausts the shared deadline prevents another launch', async t => {
  let elapsed = 0;
  fakeClock(t, () => elapsed);
  const { calls, result } = await install(t)({ version: new TimedOut(), onAttempt() { elapsed = 20000; } });
  assert.deepEqual(calls, ['version']);
  assert.equal(result.status, 'retryable_error');
});

/** One machine: a fake read and real records. Nothing here ever used Antigravity: no conversation file exists. */
function machine(t) {
  const home = mkdtempSync(join(tmpdir(), 'vbu-agy-machine-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const environment = { PATH: '', ANTIGRAVITY_CLI_PATH: process.execPath, VIBE_USAGE_QUOTA_CACHE_DIR: join(home, 'quota'),
    VIBE_USAGE_SYSTEM_PROXY: '0' };
  const reads = [];
  const T0 = Date.parse('2026-11-24T10:00:00Z');
  const at = minutes => new Date(T0 + minutes * 60_000);
  const reading = (now = at(0)) => quotaResult({ id: 'antigravity', status: 'ok', fetchedAt: now, meters: [
    { id: 'gemini-5h', label: '5h', utilization: 40, resetsAt: at(60).toISOString(), windowSeconds: 18000 },
    { id: 'gemini-weekly', label: '7d', utilization: 10, resetsAt: at(3 * 24 * 60).toISOString(), windowSeconds: 604800 },
  ] });
  let respond = options => ({ result: reading(options.now) });
  return {
    home, environment, reads, at, reading,
    statePath: join(home, 'quota', 'antigravity-quota.json'),
    answer(next) { respond = next; },
    breaks(status = 'retryable_error') {
      respond = ({ now }) => ({ result: quotaResult({ id: 'antigravity', status, fetchedAt: now,
        ...(status === 'retryable_error' ? { failureReason: 'programNoAnswer' } : {}) }) });
    },
    works() { respond = options => ({ result: reading(options.now) }); },
    fetch(now, extra = {}) {
      return fetchAntigravityQuota({ environment, home, platform: 'linux', now,
        readImpl: async options => { reads.push(options); return respond(options); }, ...extra });
    },
  };
}

test('every call asks: with nothing used here, right after an answer and right after a failure', async t => {
  const m = machine(t);
  let expected = 0;
  for (const [minutes, status] of [[0, 'ok'], [0, 'ok'], [0.1, 'ok'], [1, 'retryable_error'], [1.1, 'retryable_error'],
    [1.2, 'retryable_error'], [2, 'unauthorized'], [2.1, 'unauthorized'], [2.2, 'ok'], [2.3, 'ok']]) {
    if (status === 'ok') m.works(); else m.breaks(status);
    const result = await m.fetch(m.at(minutes));
    assert.equal(m.reads.length, expected += 1, `${minutes} min`);
    if (status !== 'ok') continue;
    assert.deepEqual([result.status, result.source, result.dataAsOf], ['ok', 'live', m.at(minutes).toISOString()]);
    assert.deepEqual(result.meters, m.reading().meters);
  }
  // The whole record. `version`, `reading` and `agyVersion` keep the shape of 0.15.x, which a
  // downgraded CLI reads; it takes the missing fingerprint as "used since" and asks.
  const agyVersion = { binary: 'fixture build', supported: true, dataDirFlag: false };
  m.answer(({ now }) => ({ result: m.reading(now), agyVersion, turn: 'agy' }));
  await m.fetch(m.at(3));
  assert.deepEqual(JSON.parse(readFileSync(m.statePath, 'utf8')), {
    version: 1, reading: { readAt: m.at(3).toISOString(), meters: m.reading().meters }, agyVersion, turn: 'agy',
    turnSince: null, failedPoll: null,
  });
  if (process.platform !== 'win32') assert.equal(statSync(m.statePath).mode & 0o777, 0o600);
});

test('a failed read shows the last numbers only of windows that have not reset, and why', async t => {
  const m = machine(t);
  await m.fetch(m.at(0));
  m.breaks();
  const [fiveHour, weekly] = m.reading().meters;
  for (const [minutes, meters] of [[5, [fiveHour, weekly]], [59, [fiveHour, weekly]], [60, [weekly]], [24 * 60, [weekly]]]) {
    const result = await m.fetch(m.at(minutes));
    assert.deepEqual([result.status, result.source, result.failureReason], ['ok', 'cache', 'programNoAnswer']);
    assert.equal(result.dataAsOf, m.at(0).toISOString());
    assert.deepEqual(result.meters, meters, `${minutes} min`);
  }
  // Every window has reset: no number is made up, only the failure is left.
  const none = await m.fetch(m.at(3 * 24 * 60));
  assert.deepEqual([none.status, none.failureReason, none.meters], ['retryable_error', 'programNoAnswer', []]);

  // A window without a reset time is over once its whole length has passed.
  m.answer(({ now }) => ({ result: quotaResult({ id: 'antigravity', status: 'ok', fetchedAt: now,
    meters: [{ id: 'gemini-5h', label: '5h', utilization: 70, windowSeconds: 18000 }] }) }));
  await m.fetch(m.at(5000));
  m.breaks();
  assert.equal((await m.fetch(m.at(5299))).meters[0].utilization, 70);
  assert.equal((await m.fetch(m.at(5300))).status, 'retryable_error');
});

test('a sign-in answer drops the last numbers, and the first call after signing in shows the new ones', async t => {
  const m = machine(t);
  await m.fetch(m.at(0));
  m.breaks('unauthorized');
  assert.deepEqual((await m.fetch(m.at(1))).meters, []);
  // They may be another account's: not shown again by a later failure either.
  m.breaks();
  const failed = await m.fetch(m.at(2));
  assert.deepEqual([failed.status, failed.meters], ['retryable_error', []]);
  m.works();
  assert.equal((await m.fetch(m.at(3))).status, 'ok');
});

test('a Windows app that asks every minute gets one attempt per 5 minutes and its last answer in between', async t => {
  const app = (m, surface, version) => ({ environment: { ...m.environment,
    VIBE_USAGE_SURFACE: surface, VIBE_USAGE_SURFACE_VERSION: version } });
  const works = machine(t);
  let checks = 0;
  const egressGate = async () => { checks += 1; return null; };
  for (const [minutes, reads] of [[0, 1], [1, 1], [4.9, 1], [5, 2], [6, 2]]) {
    const result = await works.fetch(works.at(minutes), { ...app(works, 'windows-app', '0.7.8'), egressGate });
    assert.equal(works.reads.length, reads, `${minutes} min`);
    assert.equal(checks, reads, 'an answer from the record checks nothing');
    assert.deepEqual([result.status, result.source, result.dataAsOf], ['ok', 'live', works.at(minutes < 5 ? 0 : 5).toISOString()]);
  }

  // The same after a failure, with and without numbers to show, and after a sign-in answer.
  for (const [before, status] of [[true, 'retryable_error'], [false, 'retryable_error'], [true, 'unauthorized']]) {
    const m = machine(t);
    const old = app(m, 'windows-app', '0.7.8');
    if (before) await m.fetch(m.at(0));
    m.breaks(status);
    const { fetchedAt: _, ...first } = await m.fetch(m.at(10), old);
    assert.deepEqual([first.status, first.source, first.meters.length],
      before && status === 'retryable_error' ? ['ok', 'cache', 2] : [status, 'live', 0]);
    const reads = m.reads.length;
    m.works();
    for (const minutes of [11, 12, 14.9]) {
      const { fetchedAt, ...again } = await m.fetch(m.at(minutes), old);
      assert.equal(fetchedAt, m.at(minutes).toISOString());
      // `dataAsOf` of an answer without a reading is its own time.
      assert.deepEqual({ ...again, dataAsOf: null }, { ...first, dataAsOf: null });
    }
    assert.equal(m.reads.length, reads);
    assert.equal((await m.fetch(m.at(15), old)).dataAsOf, m.at(15).toISOString());

    // Nobody else waits, and their answer is the old app's next one.
    for (const [index, extra] of [app(m, 'windows-app', '0.7.9'), app(m, 'mac-app', '0.5.5'), {}].entries()) {
      m.breaks(status);
      await m.fetch(m.at(30 + 10 * index), old);
      const asked = m.reads.length;
      m.works();
      const time = m.at(31 + 10 * index);
      assert.equal((await m.fetch(time, extra)).dataAsOf, time.toISOString());
      assert.equal(m.reads.length, asked + 1);
      assert.equal((await m.fetch(m.at(32 + 10 * index), old)).dataAsOf, time.toISOString());
      assert.equal(m.reads.length, asked + 1);
    }
    m.breaks(status);
    await m.fetch(m.at(70));
    assert.equal(loadAntigravityState(m.statePath).failedPoll, null, 'kept only for the app that polls');
  }
});

/**
 * Whole reads on one Windows machine: real record and read; only launches, requests and the clock are fake.
 * A program that runs out of time also takes the longest cleanup there is.
 */
function rounds(t, { desktop = true } = {}) {
  const m = machine(t);
  const environment = { ...m.environment, LOCALAPPDATA: m.home };
  const [engine] = antigravityDesktopPaths(environment, m.home, 'win32');
  const manifest = join(dirname(engine), '..', 'app', 'package.json');
  if (desktop) {
    for (const [path, body] of [[engine, ''], [manifest, '{"version":"2.42.0"}']]) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, body);
    }
  }
  let elapsed = 0, minutes = 0;
  fakeClock(t, () => elapsed);
  const runOut = () => { elapsed += cleanupAllowanceMs('win32'); throw new TimedOut(); };
  const r = { ...m, manifest, usageMs: Infinity, engine: { status: 503 }, engineMs: 0, calls: [] };
  // One call a minute; `r.calls` says which programs it started.
  r.fetch = async (extra = {}) => {
    elapsed = 0;
    r.calls = [];
    const result = await fetchAntigravityQuota({
      environment: { ...environment, ...extra }, home: m.home, platform: 'win32', now: m.at(minutes += 1),
      discoverImpl: async () => [],
      commandImpl: async (_, args, { timeoutMs }) => {
        if (args[0] === '--version') { elapsed += 500; return output('1.5.14'); }
        r.calls.push('agy');
        elapsed += Math.min(r.usageMs, timeoutMs);
        if (r.usageMs > timeoutMs) runOut();
        if (r.login) throw new LoginRequired();
        return r.fails ? output('', 1) : output(JSON.stringify(usage));
      },
      // Asks its engine about once a second, like the real one, until it has the quota or no time.
      sessionImpl: async (_, callback, { timeoutMs }) => {
        r.calls.push('engine');
        const end = elapsed + timeoutMs;
        elapsed += Math.min(r.engineMs, timeoutMs);
        for (; elapsed < end; elapsed = Math.min(end, elapsed + 1000)) {
          const meters = await callback({ port: 1235, token: 'engine-token' });
          if (meters) return meters;
        }
        return runOut();
      },
      requestImpl: async () => r.engine,
    });
    assert.ok(elapsed <= 20000, `${elapsed}ms`);
    return result;
  };
  /** The programs each of the next `count` calls started. */
  r.started = async count => {
    const started = [];
    for (let call = 0; call < count; call += 1) {
      await r.fetch();
      started.push(r.calls);
    }
    return started;
  };
  r.set = changes => Object.assign(r, changes);
  /** Moves the clock before the next call; negative: it was set back. */
  r.wait = more => { minutes += more; };
  return r;
}

const agyVersionOf = binary => {
  const stat = statSync(binary);
  return { binary: `${binary}\0${stat.size}\0${stat.mtimeMs}`, supported: true };
};

/**
 * What a call does with the record around its read, through the real one: `record` is `{ turn, timed,
 * known }` (`timed`: the turn has a time, `gap` ago). Returns what the read is asked, and the record
 * after it had `outcome`. The same on every machine, so each case is tried once.
 */
function recorder(t) {
  const m = machine(t);
  const tried = new Map();
  return async (record, gap, installed, { status = 'retryable_error', turn = null, known = false } = {}) => {
    const key = [record.turn, record.timed && gap, record.known, installed, status, turn, known].join();
    if (!tried.has(key)) {
      const agyVersion = agyVersionOf(process.execPath);
      // Without agy only a desktop is found.
      const environment = { ...m.environment, LOCALAPPDATA: m.home, ...(installed ? {} : { ANTIGRAVITY_CLI_PATH: '' }) };
      const [engine] = antigravityDesktopPaths(environment, m.home, 'win32');
      mkdirSync(dirname(engine), { recursive: true });
      writeFileSync(engine, '');
      saveAntigravityState(m.statePath, { turn: record.turn, agyVersion: record.known ? agyVersion : null,
        turnSince: record.timed ? new Date(m.at(0) - gap).toISOString() : null });
      let asked;
      await m.fetch(m.at(0), { environment, platform: 'win32', readImpl: async options => {
        asked = { turn: options.turn, known: Boolean(options.agyVersion) };
        return { result: quotaResult({ id: 'antigravity', status, fetchedAt: m.at(0) }), turn, agyVersion: known ? agyVersion : null };
      } });
      const next = loadAntigravityState(m.statePath);
      tried.set(key, { asked, next: { turn: next.turn, timed: Boolean(next.turnSince), known: Boolean(next.agyVersion) } });
    }
    return tried.get(key);
  };
}

/**
 * One machine on which every program, request, process scan and cleanup only moves a fake clock.
 * `agy` / `engine` / `running`: `{ ms, says }`, what they say after how long (`Infinity`: never). An
 * engine may also say it is signed out for its first `signedOutFor`, and take `takes` for an answer.
 */
function simulation(t, platform) {
  const { engine: desktop, environment } = install(t, { platform });
  const binary = process.execPath;
  // `ps` and `lsof` take about 50 ms, the PowerShell query about 2 s.
  const scanMs = platform === 'win32' ? 2000 : 50;
  let now = 0, scanned = () => {};
  const spend = ms => {
    now += ms;
    if (now >= scanMs) scanned();
  };
  fakeClock(t, () => now);
  const pause = t.mock.method(timers, 'setTimeout', async ms => spend(ms));
  syncBuiltinESMExports();
  t.after(() => { pause.mock.restore(); syncBuiltinESMExports(); });
  const engineAnswers = { quota: rpc, signedOut, noService: { status: 404 } };
  const runningAnswers = { quota: rpc, noService: { status: 404 },
    signedOut: { status: 401, payload: { code: 'unauthenticated' } } };

  /** One whole read; `known`: agy's version check is remembered. */
  async function read({ turn, known }, { agy, engine, running, cleanupMs }) {
    now = 0;
    let idle, opened;
    const stopped = error => { spend(cleanupMs); throw error; };
    const within = (ms, limit) => {
      spend(Math.min(ms, limit));
      return ms <= limit;
    };
    const outcome = await readAntigravityQuota({
      environment, platform, turn, agyVersion: known ? agyVersionOf(binary) : null,
      binary: agy && binary, desktop: engine && desktop,
      discoverImpl: () => new Promise(resolve => {
        scanned = () => resolve(running ? [{ pid: '7', token: 'running-token', ports: [1111] }] : []);
        // Everything else here is a microtask, so by now the read waits for nothing but the scan.
        idle = setImmediate(() => { now = Math.max(now, scanMs); scanned(); });
      }),
      commandImpl: async (_, args, { timeoutMs }) => {
        if (args[0] === '--version') { spend(500); return output('1.5.13'); }
        if (!within(agy.ms, timeoutMs)) stopped(new TimedOut());
        if (agy.says === 'signedOut') stopped(new LoginRequired());
        return agy.says === 'error' ? output('', 1) : output(JSON.stringify(usage));
      },
      // Asks as `withAntigravitySession` does: once the port is open, then 0.3 s to 2 s apart.
      sessionImpl: async (_, callback, { timeoutMs }) => {
        const end = now + timeoutMs;
        within(engine.ms, timeoutMs);
        opened = now;
        for (let wait = 300; now < end; wait = Math.min(2000, wait * 2)) {
          let meters;
          try { meters = await callback({ port: 1235, timeoutMs: Math.min(2000, end - now) }); } catch (error) { stopped(error); }
          if (meters) return meters;
          spend(Math.min(wait, end - now));
        }
        return stopped(new TimedOut());
      },
      requestImpl: async ({ port, scheme, timeoutMs }) => {
        if (port === 1235) {
          if (now - opened < engine.signedOutFor) return signedOut;
          if (!within(engine.takes ?? 0, timeoutMs)) throw new TimedOut();
          return engineAnswers[engine.says];
        }
        // An HTTP port, the last way it is asked: no later request can notice that time ran out.
        if (scheme === 'https') throw new Error('wrong version number');
        if (!within(running.ms, timeoutMs)) throw new TimedOut();
        return runningAnswers[running.says];
      },
    });
    clearImmediate(idle);
    return { status: outcome.result.status, turn: outcome.turn, known: Boolean(outcome.agyVersion), elapsed: now };
  }

  /** Could one of the two alone answer in a whole read? */
  function able({ agy, engine, running }) {
    const budget = 20000 - cleanupAllowanceMs(platform);
    if (agy?.says === 'quota' && agy.ms <= budget) return true;
    if (running?.says === 'quota' && running.ms <= 4000) return true;
    if (engine?.says !== 'quota' || running?.says === 'signedOut') return false;
    const asked = [0, 300, 900, 2100, 4100].find(ms => ms >= (engine.signedOutFor ?? 0));
    return scanMs + Math.min(running?.ms ?? 0, 4000) + engine.ms + asked + (engine.takes ?? 0) <= budget;
  }
  return { read, able };
}

test('numbers come within three calls and then keep coming, whenever agy or the desktop alone could give them', async t => {
  const quota = (ms, more) => ({ ms, says: 'quota', ...more });
  const silent = quota(Infinity);
  const named = (list, name, value) => Object.fromEntries(list.map(ms => [`${name} ${ms}`, value(ms)]));
  const agys = { missing: undefined, hangs: silent, ...named([5000, 9000, 14000, 16000], 'answers after', quota),
    ...named([100, 9000, 14000], 'asks for sign-in after', ms => ({ ms, says: 'signedOut' })),
    ...named([300, 9000], 'fails after', ms => ({ ms, says: 'error' })) };
  const good = named([1000, 4000, 8000, 12000], 'ready after', quota);
  const useless = { hangs: silent, 'signed out': { ms: 700, says: 'signedOut' }, 'answers 404': { ms: 700, says: 'noService' } };
  const engines = { ...good, ...useless,
    ...named([500, 4000], 'signed out for 2 s, ready after', ms => quota(ms, { signedOutFor: 2000 })),
    'signed out for 2 s, ready after 1000, slow to answer': quota(1000, { signedOutFor: 2000, takes: 1900 }) };
  const services = { ...named([200, 2100, 3100, 3900], 'answers after', quota), hangs: silent,
    'has no quota': { ms: 100, says: 'noService' }, 'is signed out': { ms: 100, says: 'signedOut' } };
  const desktops = [['none', {}], ...Object.entries(engines).map(([name, engine]) => [`engine ${name}`, { engine }])];
  for (const [name, running] of Object.entries(services)) {
    // Installed where we do not look: no engine to start.
    desktops.push([`open ${name}, installed elsewhere`, { running }]);
    // Where the open one gives no numbers, an engine still can.
    const others = running.says === 'quota' && running.ms < Infinity ? useless : { ...useless, ...good };
    for (const [other, engine] of Object.entries(others)) desktops.push([`open ${name}, engine ${other}`, { running, engine }]);
  }
  // A first call, and whatever an earlier state of this machine can have left.
  const starts = [{ turn: null, timed: false, known: false }, ...[[null, false], ['agy', false], ['desktop', false], ['desktop', true]]
    .map(([turn, timed]) => ({ turn, timed, known: true }))];
  const minute = 60_000;
  for (const [platform, fastMs] of [['darwin', 150], ['win32', 300]]) {
    await t.test(platform, async t => {
      const machine = simulation(t, platform);
      const call = recorder(t);
      const wrong = [];
      for (const [agyName, agy] of Object.entries(agys)) {
        for (const [desktopName, desktop] of desktops) {
          const able = machine.able({ agy, ...desktop });
          for (const cleanupMs of [fastMs, cleanupAllowanceMs(platform)]) {
            // A read depends on nothing but what it is asked, so each is made once and then followed.
            const reads = new Map();
            for (const gap of [15 * minute, 25 * 60 * minute]) {
              for (const start of starts) {
                const label = `agy ${agyName}; desktop ${desktopName}; cleanup ${cleanupMs}; every ${gap / minute} min; from ${JSON.stringify(start)}`;
                const calls = [];
                for (let record = start; calls.length < 9;) {
                  const { asked } = await call(record, gap, Boolean(agy));
                  const key = `${asked.turn} ${asked.known}`;
                  if (!reads.has(key)) reads.set(key, await machine.read(asked, { agy, ...desktop, cleanupMs }));
                  const read = reads.get(key);
                  assert.ok(read.elapsed <= 20000, `${label}: ${read.elapsed} ms`);
                  calls.push(read.status);
                  record = (await call(record, gap, Boolean(agy), read)).next;
                }
                if (!able) continue;
                const shown = calls.map(status => ({ ok: '+', unauthorized: '!' }[status] ?? '-')).join('');
                // The desktop's turn ends after a day: once a day a call may start over with agy.
                const kept = gap < 24 * 60 * minute ? /^[^+]{0,2}[+]+$/ : /^[^+]{0,2}([+]+[^+]?)+$/;
                // Only an open desktop that itself says so may have the last word on the sign-in.
                if (!kept.test(shown) || (shown.includes('!') && desktop.running?.says !== 'signedOut')) wrong.push(`${label}: ${shown}`);
              }
            }
          }
        }
      }
      assert.deepEqual(wrong, []);
    });
  }
});

test('a question the engine had no time to answer is no answer, whatever it said before', async t => {
  // Signed out for 5 s, which counts; then it has loaded the sign-in, but this answer is cut short.
  const { status, turn } = await simulation(t, 'win32').read({ turn: null, known: true }, { cleanupMs: 300,
    agy: { ms: 9000, says: 'error' }, engine: { ms: 700, says: 'quota', signedOutFor: 5000, takes: 1900 } });
  assert.deepEqual([status, turn], ['retryable_error', 'desktop']);
});

test('a local request that is cut short says so, unlike one that is refused', async t => {
  const silent = createServer(() => {});
  await new Promise(resolve => silent.listen(0, '127.0.0.1', resolve));
  const { port } = silent.address();
  t.after(() => silent.close());
  const ask = () => requestAntigravityQuota({ port, token: 'token', scheme: 'http', timeoutMs: 50 });
  await assert.rejects(ask(), TimedOut);
  silent.closeAllConnections();
  await new Promise(resolve => silent.close(resolve));
  await assert.rejects(ask(), error => !(error instanceof TimedOut));
});

test('an agy that keeps running out of time is asked again, and the first good answer is shown (#292)', async t => {
  const recovers = async (r, calls) => {
    const result = await r.fetch();
    assert.deepEqual([r.calls, result.status, result.source, result.meters], [calls, 'ok', 'live', usageMeters]);
  };
  // Without a desktop every call is agy's, also after more than three timeouts.
  const alone = rounds(t, { desktop: false });
  assert.deepEqual(await alone.started(4), Array(4).fill(['agy']));
  alone.set({ usageMs: 14000 });
  await recovers(alone, ['agy']);

  // With an installed desktop that is signed out: agy still has its time after the desktop's turn.
  const signedOutDesktop = rounds(t).set({ engine: signedOut });
  assert.deepEqual(await signedOutDesktop.started(5),
    [['agy'], ['engine', 'agy'], ['agy'], ['engine', 'agy'], ['agy']]);
  signedOutDesktop.set({ usageMs: 9400 });
  await recovers(signedOutDesktop, ['engine', 'agy']);
  await recovers(signedOutDesktop, ['agy']);

  // With one that fails for as long as it is asked: the two take turns.
  const failingDesktop = rounds(t);
  assert.deepEqual(await failingDesktop.started(5), [['agy'], ['engine'], ['agy'], ['engine'], ['agy']]);
  failingDesktop.set({ usageMs: 14000 });
  assert.deepEqual(await failingDesktop.started(1), [['engine']]);
  await recovers(failingDesktop, ['agy']);
});

test('while the desktop answers, an agy that ran out of time is not waited for again (#292)', async t => {
  const r = rounds(t).set({ engine: rpc });
  assert.equal((await r.fetch()).status, 'retryable_error');
  assert.deepEqual(r.calls, ['agy']);
  for (let call = 0; call < 5; call += 1) {
    const result = await r.fetch();
    assert.deepEqual([r.calls, result.status, result.source], [['engine'], 'ok', 'live']);
  }
  // Once it cannot answer, agy is asked in the same call and is first again.
  r.set({ engine: signedOut, usageMs: 5000 });
  const result = await r.fetch();
  assert.deepEqual([r.calls, result.status, result.source], [['engine', 'agy'], 'ok', 'live']);
  assert.deepEqual(await r.started(1), [['agy']]);

  // So is a new agy: here an update replaced the one that ran out of time.
  r.set({ engine: rpc, usageMs: Infinity });
  assert.deepEqual(await r.started(2), [['agy'], ['engine']]);
  const replaced = join(r.home, 'agy-copy');
  copyFileSync(process.execPath, replaced);
  chmodSync(replaced, 0o755);
  r.set({ usageMs: 5000 });
  assert.equal((await r.fetch({ ANTIGRAVITY_CLI_PATH: replaced })).status, 'ok');
  assert.deepEqual(r.calls, ['agy']);
});

test('the desktop keeps the turn for a day at most, then the official agy goes first again', async t => {
  const day = 24 * 60;
  const live = async (r, calls) => {
    const { status, source } = await r.fetch();
    assert.deepEqual([r.calls, status, source], [calls, 'ok', 'live']);
  };
  // One outage: agy fails at once, the engine until its time is up. Then both work again. The turn
  // the desktop is only handed waits for its first answer, however long.
  const outage = async () => {
    const r = rounds(t).set({ usageMs: 1000, engine: rpc });
    await live(r, ['agy']);
    r.set({ fails: true, engine: { status: 503 } });
    await r.fetch();
    r.set({ fails: false, engine: rpc });
    r.wait(3 * day);
    await live(r, ['engine']);
    return r;
  };
  const r = await outage();
  // The day began with the first answer, and the later ones do not renew it.
  r.wait(day / 2);
  await live(r, ['engine']);
  r.wait(day / 2 - 3);
  await live(r, ['engine']);
  await live(r, ['agy']);
  r.wait(3 * day);
  for (let call = 0; call < 3; call += 1) await live(r, ['agy']);
  assert.equal(loadAntigravityState(r.statePath).turnSince, null);

  // A clock set back does not keep it longer.
  const back = await outage();
  back.wait(-60);
  await live(back, ['agy']);

  // agy's own turn does not end: it may need all the time there is every time.
  const slow = rounds(t).set({ engine: signedOut });
  await slow.started(2);
  slow.set({ usageMs: 14000 });
  for (let call = 0; call < 3; call += 1) {
    await live(slow, ['agy']);
    assert.equal(loadAntigravityState(slow.statePath).turn, 'agy');
    slow.wait(2 * day);
  }
});

test('an agy that never answers costs one failed read a day while the desktop works', async t => {
  const r = rounds(t).set({ engine: rpc });
  const failed = [];
  // Every 10 minutes for three days.
  for (let minute = 0; minute < 3 * 24 * 60; minute += 10) {
    const { source, status } = await r.fetch();
    if (status !== 'ok' || source !== 'live') failed.push(minute);
    r.wait(9);
  }
  // Each day begins with the answer after the failed read.
  assert.deepEqual(failed, [0, 10 + 24 * 60, 2 * (10 + 24 * 60)]);
});

test('signing in to agy is enough: the next call shows its numbers, with or without a desktop', async t => {
  for (const [desktop, asked] of [[true, ['agy', 'engine']], [false, ['agy']]]) {
    const r = rounds(t, { desktop }).set({ login: true, usageMs: 1000, engine: signedOut });
    for (let call = 0; call < 4; call += 1) {
      const result = await r.fetch();
      assert.deepEqual([r.calls, result.status, result.meters], [asked, 'unauthorized', []]);
    }
    r.set({ login: false });
    const result = await r.fetch();
    assert.deepEqual([r.calls, result.status, result.meters], [['agy'], 'ok', usageMeters]);
  }
});

test('a desktop engine that got no time goes first in the next call, whatever agy does (#292)', async t => {
  // An agy that fails late, or says late that it needs a sign-in, leaves the engine no time either.
  // Neither says that the user has to sign in: the engine was not asked.
  for (const trouble of [{ fails: true }, { login: true }]) {
    const r = rounds(t).set({ usageMs: 1000, engine: rpc });
    await r.fetch();
    r.set({ usageMs: 15000, ...trouble });
    const kept = await r.fetch();
    assert.deepEqual([r.calls, kept.status, kept.source, kept.meters.length], [['agy'], 'ok', 'cache', 1]);
    const read = await r.fetch();
    assert.deepEqual([r.calls, read.status, read.source], [['engine'], 'ok', 'live']);
    // Its turn is over once it was started and could not answer.
    r.set({ engine: { status: 503 } });
    assert.deepEqual(await r.started(4), [['engine'], ['agy'], ['engine'], ['agy']]);
  }
});

test('a desktop engine that agy left too little time goes first in the next call too (#292)', async t => {
  // The engine starts with 3.9 s of its 5 s, needs 4 s, and agy only failed.
  const r = rounds(t).set({ usageMs: 13000, fails: true, engine: rpc, engineMs: 4000 });
  assert.equal((await r.fetch()).status, 'retryable_error');
  assert.deepEqual(r.calls, ['agy', 'engine']);
  const read = await r.fetch();
  assert.deepEqual([r.calls, read.status, read.source], [['engine'], 'ok', 'live']);
  // So does one that ran out of time with its full share; then it is agy's turn again.
  const full = rounds(t).set({ usageMs: 1000, fails: true });
  assert.deepEqual(await full.started(4), [['agy', 'engine'], ['engine'], ['agy', 'engine'], ['engine']]);
});

test('a signed-out desktop takes nothing away from an agy that only failed or hung (#296)', async t => {
  // One failed /usage: the last numbers stay, and agy is first again.
  const failing = rounds(t).set({ engine: signedOut, usageMs: 1000 });
  assert.equal((await failing.fetch()).status, 'ok');
  failing.set({ fails: true });
  const kept = await failing.fetch();
  assert.deepEqual(failing.calls, ['agy', 'engine']);
  // The 5-hour window of the sample is over by now.
  assert.deepEqual([kept.status, kept.source, kept.meters.map(meter => meter.id)], ['ok', 'cache', ['gemini-weekly']]);
  failing.set({ fails: false });
  const recovered = await failing.fetch();
  assert.deepEqual([failing.calls, recovered.status, recovered.source], [['agy'], 'ok', 'live']);

  // A late failure leaves the engine 3.9 s, too short to be sure: it may only be starting up.
  const late = rounds(t).set({ engine: signedOut, usageMs: 13000, fails: true });
  assert.deepEqual(await late.started(2), [['agy', 'engine'], ['engine', 'agy']]);

  // A hang, in the usual order and after the desktop's turn: never a sign-in problem.
  const hanging = rounds(t).set({ engine: signedOut });
  for (const calls of [['agy'], ['engine', 'agy'], ['agy']]) {
    assert.equal((await hanging.fetch()).status, 'retryable_error');
    assert.deepEqual(hanging.calls, calls);
  }
  // It is one once agy asks for it too.
  hanging.set({ login: true, usageMs: 1000 });
  assert.equal((await hanging.fetch()).status, 'unauthorized');
  assert.deepEqual(hanging.calls, ['engine', 'agy']);
});

test('a desktop that cannot be asked gives its turn back to agy at once (#292)', async t => {
  // No engine starts without a readable version, and here no desktop is running. Either agy timed
  // out, or it failed late; the engine is owed a turn after both.
  for (const first of [{ usageMs: Infinity }, { usageMs: 15000, fails: true }]) {
    const r = rounds(t).set(first);
    assert.equal((await r.fetch()).status, 'retryable_error');
    rmSync(r.manifest);
    r.set({ usageMs: 9000, fails: false });
    assert.equal((await r.fetch()).status, 'ok');
    assert.deepEqual(r.calls, ['agy']);
  }
});

test('a record of an earlier release loads, and nothing in it holds a read back', async t => {
  const stat = statSync(process.execPath);
  const binary = `${process.execPath}\0${stat.size}\0${stat.mtimeMs}`;
  const hash = 'a'.repeat(64);
  for (const agyLoginBlocked of [null, { cli: hash, binary, reason: 'login' }, { cli: hash, binary, reason: 'hang' },
    { cli: hash, binary, reason: 'hang', hangs: 3, retry: true }]) {
    for (const failure of [null, 'retryable', 'unauthorized']) {
      const r = rounds(t);
      const reading = { readAt: r.at(0).toISOString(), meters: r.reading().meters, seen: hash };
      const agyVersion = { binary, supported: true, dataDirFlag: false };
      mkdirSync(dirname(r.statePath), { recursive: true });
      writeFileSync(r.statePath, JSON.stringify({ version: 1, reading: failure === 'unauthorized' ? null : reading,
        seen: hash, attemptAt: r.at(0.9).toISOString(), failures: failure ? 6 : 0, failure, agyVersion, agyLoginBlocked,
        desktopFirst: true }));
      assert.deepEqual(loadAntigravityState(r.statePath), { agyVersion, turn: null, turnSince: null, failedPoll: null,
        reading: failure === 'unauthorized' ? null : { readAt: reading.readAt, meters: reading.meters } });
      r.set({ usageMs: 9400 });
      assert.equal((await r.fetch()).source, 'live');
      assert.deepEqual(r.calls, ['agy']);
      assert.deepEqual(Object.keys(JSON.parse(readFileSync(r.statePath, 'utf8'))).sort(),
        ['agyVersion', 'failedPoll', 'reading', 'turn', 'turnSince', 'version']);
    }
  }
});

test('an egress pause starts nothing, records nothing, and is checked before every read', async t => {
  const m = machine(t);
  let checks = 0;
  let paused = { message: 'Paused', pauseReason: 'egressRegionUnsupported', region: 'CN' };
  const egressGate = async () => { checks += 1; return paused; };
  const first = await m.fetch(m.at(0), { egressGate });
  assert.deepEqual([first.status, first.pauseReason, first.egressRegion], ['unsupported', 'egressRegionUnsupported', 'CN']);
  assert.equal(m.reads.length, 0);
  assert.equal(existsSync(m.statePath), false);
  paused = null;
  for (const minutes of [1, 2]) assert.equal((await m.fetch(m.at(minutes), { egressGate })).status, 'ok');
  assert.deepEqual([checks, m.reads.length], [3, 2]);
});

test('a record that cannot be written does not cost the reading', async t => {
  const m = machine(t);
  const file = join(m.home, 'not-a-directory');
  writeFileSync(file, '');
  const result = await m.fetch(m.at(0), { environment: { ...m.environment, VIBE_USAGE_QUOTA_CACHE_DIR: file } });
  assert.deepEqual([m.reads.length, result.status, result.meters], [1, 'ok', m.reading().meters]);
});

test('two processes at the same moment both get their answer', async t => {
  const m = machine(t);
  m.answer(async options => { await delay(50); return { result: m.reading(options.now) }; });
  const results = await Promise.all([m.fetch(m.at(0)), m.fetch(m.at(0))]);
  assert.deepEqual(results.map(result => [result.status, result.source]), [['ok', 'live'], ['ok', 'live']]);
  assert.deepEqual(loadAntigravityState(m.statePath).reading.meters, m.reading().meters);
});

test('a failed read that finishes last never brings back what the record held when it started', async t => {
  for (const [between, expected] of [['unauthorized', ['retryable_error', []]], ['ok', ['ok', [88]]]]) {
    const m = machine(t);
    await m.fetch(m.at(0));
    let finish;
    m.answer(() => new Promise(resolve => { finish = resolve; }));
    const slow = m.fetch(m.at(1));
    await delay(0);
    // Another call starts later and is done first: signed out, or another account's numbers.
    m.answer(({ now }) => ({ result: quotaResult({ id: 'antigravity', status: between, fetchedAt: now,
      meters: between === 'ok' ? [{ ...m.reading().meters[1], utilization: 88 }] : [] }) }));
    await m.fetch(m.at(2));
    const held = readFileSync(m.statePath, 'utf8');
    finish({ result: quotaResult({ id: 'antigravity', status: 'retryable_error', fetchedAt: m.at(1),
      failureReason: 'programNoAnswer' }) });
    const result = await slow;
    assert.deepEqual([result.status, result.meters.map(meter => meter.utilization)], expected);
    assert.equal(result.failureReason, 'programNoAnswer');
    if (between === 'ok') assert.equal(result.dataAsOf, m.at(2).toISOString());
    assert.equal(readFileSync(m.statePath, 'utf8'), held);
  }
});

test('a corrupt record is a first run, and a missing installation asks nothing', async t => {
  const m = machine(t);
  m.breaks();
  for (const content of ['{', '[]', JSON.stringify({ version: 99, reading: { readAt: m.at(0).toISOString(), meters: m.reading().meters } }),
    JSON.stringify({ version: 1, reading: { readAt: 'never', meters: [] }, turn: 'yes', turnSince: 'never', agyVersion: {}, failedPoll: { at: 'never', status: 'ok' } }),
    JSON.stringify({ version: 1, reading: { readAt: m.at(0).toISOString(), meters: [{ id: 'gemini-5h' }] } })]) {
    mkdirSync(dirname(m.statePath), { recursive: true });
    writeFileSync(m.statePath, content);
    assert.deepEqual(loadAntigravityState(m.statePath), { reading: null, agyVersion: null, turn: null, turnSince: null, failedPoll: null });
    const reads = m.reads.length;
    assert.equal((await m.fetch(m.at(1))).status, 'retryable_error');
    assert.equal(m.reads.length, reads + 1);
  }
  const reads = m.reads.length;
  const missing = await m.fetch(m.at(2), { environment: { PATH: '', VIBE_USAGE_QUOTA_CACHE_DIR: join(m.home, 'other') } });
  assert.equal(missing.status, 'missing_credentials');
  assert.equal(m.reads.length, reads);
  assert.equal(existsSync(join(m.home, 'other')), false);
});

test('the registry passes every answer through and never brings a reading back from its own cache', async t => {
  const m = machine(t);
  const fetch = async minutes => (await fetchQuotaProducts(['antigravity'], { environment: m.environment, home: m.home,
    platform: 'linux', now: m.at(minutes), egressPause: async () => null,
    readImpl: async ({ now }) => ({ result: quotaResult({ id: 'antigravity', status: statuses.shift(), fetchedAt: now,
      meters: minutes ? [] : m.reading().meters }) }) })).products[0];
  const statuses = ['ok', 'unauthorized', 'retryable_error'];
  const result = await fetch(0);
  assert.deepEqual([result.status, result.meters, result.cacheScope], ['ok', m.reading().meters, undefined]);
  // Signed out, then a failure: the first account's numbers are gone.
  for (const [minutes, status] of [[1, 'unauthorized'], [2, 'retryable_error']]) {
    const { status: shown, meters } = await fetch(minutes);
    assert.deepEqual([shown, meters], [status, []]);
  }
  assert.equal(existsSync(join(m.home, 'quota', 'quota-cache.json')), false);
  assert.ok(existsSync(m.statePath));
});

test('the registry isolates a thrown provider error and returns only its fixed reason', async t => {
  const m = machine(t);
  const { products: [failed, grok] } = await fetchQuotaProducts(['antigravity', 'grok'], {
    environment: m.environment, home: m.home, platform: 'linux', now: m.at(0), egressPause: async () => null,
    readImpl: () => { throw new Error('private vendor details'); },
  });
  assert.equal(failed.status, 'retryable_error');
  assert.equal(failed.failureReason, 'internalError');
  assert.doesNotMatch(JSON.stringify(failed), /private vendor details/);
  assert.equal(grok.emptyReason, 'noLocalRecord');
});

test('running desktop servers come only from this user\'s Antigravity language servers', async () => {
  const ps = [
    '  101   501 /Applications/Antigravity.app/Contents/Resources/bin/language_server --csrf_token 1234abcd-ef00-4a1b --app_data_dir antigravity',
    '  102   502 /Applications/Antigravity.app/Contents/Resources/bin/language_server --csrf_token aaaabbbbcccc',
    '  103   501 /Applications/Antigravity.app/Contents/Resources/bin/language_server --csrf_token ccccdddd --gemini_dir /tmp/vibe-usage-agy-quota-x',
    '  104   501 /usr/local/bin/language_server --csrf_token eeeeffff0000',
    '  105   501 /Applications/Antigravity.app/Contents/Resources/bin/language_server --app_data_dir antigravity',
    '  106   501 /Applications/Antigravity IDE.app/Contents/Resources/app/extensions/antigravity/bin/language_server_macos_arm --csrf_token=99998888-7777',
  ].join('\n');
  assert.deepEqual(parseUnixProcessList(ps, 501), [{ pid: '101', token: '1234abcd-ef00-4a1b' },
    { pid: '106', token: '99998888-7777' }]);
  assert.deepEqual(parseLsofPorts('p101\nf12\nn127.0.0.1:52345\nf13\nn[::1]:52346\nf14\nn*:52345\nn127.0.0.1:99999\n'),
    [52345, 52346]);
  const windows = [
    '---', 'ProcessId=201', 'Ports=50001,50002,50001',
    'CommandLine="C:\\Users\\Ada\\AppData\\Local\\Programs\\antigravity\\resources\\bin\\language_server.exe" --csrf_token 0a0b0c0d-1111\r',
    '---', 'ProcessId=202', 'Ports=', 'CommandLine=C:\\x\\antigravity\\language_server.exe --csrf_token 0a0b0c0d2222',
    '---', 'ProcessId=203', 'Ports=50003', 'CommandLine=C:\\tools\\language_server.exe --csrf_token 0a0b0c0d3333',
  ].join('\n');
  assert.deepEqual(parseWindowsServers(windows), [{ pid: '201', token: '0a0b0c0d-1111', ports: [50001, 50002] }]);

  const calls = [];
  const execImpl = async (file, args) => {
    calls.push(file);
    if (file === '/bin/ps') return ps;
    if (/lsof$/.test(file)) return args.includes('101') ? 'p101\nn127.0.0.1:52345\n' : '';
    if (file === 'powershell.exe') throw new Error('blocked by policy');
    if (file === 'pwsh.exe') return windows;
    throw new Error(`unexpected ${file}`);
  };
  assert.deepEqual(await findRunningAntigravityServers({ platform: 'darwin', execImpl, uid: 501 }),
    [{ pid: '101', token: '1234abcd-ef00-4a1b', ports: [52345] }]);
  assert.deepEqual(await findRunningAntigravityServers({ platform: 'win32', execImpl }),
    [{ pid: '201', token: '0a0b0c0d-1111', ports: [50001, 50002] }]);
  calls.length = 0;
  assert.deepEqual(await findRunningAntigravityServers({ platform: 'linux', execImpl }), []);
  assert.deepEqual(calls, []);
  assert.deepEqual(await findRunningAntigravityServers({ platform: 'darwin', execImpl: async () => { throw new Error('no ps'); } }), []);
});

test('agy children turn off agy\'s self-update and get browser stubs first on PATH, only for themselves', async t => {
  const stopAtSpawn = new Error('fixture stopped at spawn');
  for (const platform of ['darwin', 'win32']) {
    const seen = [];
    // Windows keeps its own spelling of the PATH name; there is only ever one.
    const pathKey = platform === 'win32' ? 'Path' : 'PATH';
    const environment = Object.freeze({ [pathKey]: platform === 'win32' ? 'C:\\Windows\\System32' : '/usr/bin',
      agy_cli_disable_auto_update: 'false', BIGMODEL_API_KEY: 'fixture-domestic', HTTPS_PROXY: 'http://proxy.invalid' });
    for (const args of [['--version'], ['-p', '/usage', '--output-format', 'json']]) {
      await assert.rejects(runAntigravityCommand('fixture-agy', args, { environment, platform, timeoutMs: 3000,
        spawnImpl(binary, received, { env, cwd }) {
          seen.push(env);
          assert.deepEqual(received, args);
          const stubs = join(cwd, 'browser-stubs');
          assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
          assert.equal(env.agy_cli_disable_auto_update, undefined);
          assert.equal(env.BIGMODEL_API_KEY, undefined);
          assert.equal(env.HTTPS_PROXY, 'http://proxy.invalid');
          assert.deepEqual(Object.keys(env).filter(key => key.toUpperCase() === 'PATH'), [pathKey]);
          const sep = platform === 'win32' ? ';' : delimiter;
          assert.equal(env[pathKey], `${stubs}${sep}${environment[pathKey]}`);
          if (platform === 'win32') {
            for (const name of ['rundll32.bat', 'browser.bat']) {
              assert.match(readFileSync(join(stubs, name), 'utf8'), /exit \/b 1/);
            }
            assert.equal(env.BROWSER, join(stubs, 'browser.bat'));
          } else {
            for (const name of ['open', 'xdg-open', 'browser']) {
              assert.match(readFileSync(join(stubs, name), 'utf8'), /^#!\/bin\/sh\n/);
              // Windows hosts have no POSIX permission bits to check.
              if (process.platform !== 'win32') assert.equal(statSync(join(stubs, name)).mode & 0o777, 0o700);
            }
            assert.equal(env.BROWSER, join(stubs, 'browser'));
          }
          throw stopAtSpawn;
        } }), stopAtSpawn);
    }
    assert.equal(seen.length, 2);
  }
  // The desktop engine is not agy: no stubs, its own temporary data root.
  const inherited = { PATH: '/fixture/bin', ANTIGRAVITY_GEMINI_DIR: '/fixture/custom-login' };
  await assert.rejects(withAntigravitySession('fixture-engine', null, {
    environment: { ...inherited, Z_AI_API_KEY: 'fixture-overseas' }, desktopVersion: '2.40.1', timeoutMs: 3000,
    spawnImpl(binary, args, { env, cwd }) {
      assert.equal(args[args.indexOf('--gemini_dir') + 1], cwd);
      assert.deepEqual(env, { ...inherited, ANTIGRAVITY_GEMINI_DIR: cwd, ANTIGRAVITY_VSCODE_HOST: '1' });
      throw stopAtSpawn;
    },
  }), stopAtSpawn);
  await assert.rejects(withAntigravitySession('fixture-engine', null, { environment: {} }), /unavailable/);
});

// agy's data directory as #229 found it: 70 skill links into a synced cloud
// folder beside the sign-in, settings and plugin files agy needs for /usage.
// `migrated: false` is a layout agy has not moved into config/ yet.
function agyDataFixture(t, { migrated = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'vbu-agy-data-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const gemini = join(home, '.gemini');
  const files = {
    'antigravity-cli/settings.json': '{"fixture":true}',
    'antigravity-cli/conversations/earlier.db': 'used before',
    'sign-in-file': 'file-backed sign-in',
    'GEMINI.md': 'global rules',
    'skills/legacy/SKILL.md': 'legacy skill',
    'Extensions/fixture/gemini-extension.json': '{}',
    'config/config.json': '{"userSettings":{}}',
    'config/keyring-marker-fixture': 'marker',
    'config/projects/p.json': '{}',
    'config/plugins/tasks/plugin.json': '{}',
    'config/mcp_config.json': '{"mcpServers":{}}',
    'config/hooks.json': '{}',
    'config/skills.json': '[]',
    'config/AGENTS.md': 'rules',
    'config/rules/r.md': 'rule',
    'config/workflows/w.md': 'workflow',
    'config/agents/a.md': 'agent',
    'config/sidecars/s/sidecar.json': '{}',
    // Where agy kept customizations before moving them into config/.
    'antigravity-cli/skills/old/SKILL.md': 'an original the user wrote',
    'antigravity-cli/global_workflows/w.md': 'another original',
    ...(migrated ? { 'config/.migrated': '' } : {}),
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(gemini, path)), { recursive: true });
    writeFileSync(join(gemini, path), text);
  }
  const cloud = join(root, 'cloud');
  mkdirSync(cloud);
  if (migrated) {
    mkdirSync(join(gemini, 'config', 'skills'));
    for (let i = 0; i < 70; i++) {
      mkdirSync(join(cloud, `skill-${i}`));
      writeFileSync(join(cloud, `skill-${i}`, 'SKILL.md'), `skill ${i}`);
      symlinkSync(join(cloud, `skill-${i}`), join(gemini, 'config', 'skills', `skill-${i}`));
    }
  }
  return { root, home, gemini, cloud, migrated };
}

// Every original is still where the user (or agy's own migration on ~/.gemini) put it.
const intact = ({ gemini, cloud, migrated }) => {
  if (migrated) {
    assert.equal(readdirSync(join(gemini, 'config', 'skills')).length, 70);
    assert.equal(readdirSync(cloud).length, 70);
    assert.equal(readFileSync(join(gemini, 'config', 'skills', 'skill-0', 'SKILL.md'), 'utf8'), 'skill 0');
  }
  for (const [path, text] of [['antigravity-cli/skills/old/SKILL.md', 'an original the user wrote'],
    ['antigravity-cli/global_workflows/w.md', 'another original'], ['sign-in-file', 'file-backed sign-in'],
    ['GEMINI.md', 'global rules'], ['config/rules/r.md', 'rule'], ['config/plugins/tasks/plugin.json', '{}']]) {
    assert.equal(readFileSync(join(gemini, path), 'utf8'), text, path);
    assert.ok(realpathSync(join(gemini, path)).startsWith(realpathSync(gemini)), `${path} stays in ~/.gemini`);
  }
};

const asRoot = process.getuid?.() === 0;

// Plain `agy -p` as far as #229 is concerned: Go's flag check, the data directory
// from --gemini_dir (else ~/.gemini; ANTIGRAVITY_GEMINI_DIR is not read), the
// startup migration into config/, the file-backed sign-in, and the skill scan.
const FAKE_AGY = `const fs = require('node:fs');
  const { join } = require('node:path');
  const argv = process.argv.slice(1);
  const mode = process.env.FIXTURE_AGY_MODE || 'current';
  const trace = seen => fs.appendFileSync(process.env.FIXTURE_TRACE, JSON.stringify(seen) + '\\n');
  const at = argv.indexOf('--gemini_dir');
  const rest = at < 0 ? argv : argv.filter((_, i) => i !== at && i !== at + 1);
  if (at >= 0 && mode.startsWith('old')) {
    trace({ args: rest.join(' '), dataDirFlag: true, rejected: true });
    // Go's flag package, or the parser agy's CLI uses, which lists every unknown flag.
    process.stderr.write(mode === 'old' ? 'flag provided but not defined: -gemini_dir\\nUsage of agy:\\n'
      : 'flags provided but not defined: -gemini_dir\\n');
    process.exit(2);
  }
  const data = at < 0 ? join(process.env.HOME, '.gemini') : argv[at + 1];
  let migration = 'none';
  if (mode === 'migrate-anyway' || !fs.existsSync(join(data, 'config', '.migrated'))) {
    try {
      for (const name of ['skills', 'global_workflows']) {
        const from = join(data, 'antigravity-cli', name);
        if (!fs.existsSync(from) || fs.lstatSync(from).isSymbolicLink()) continue;
        fs.renameSync(from, join(data, 'config', name));
        fs.symlinkSync(join(data, 'config', name), from);
      }
      fs.writeFileSync(join(data, 'config', '.migrated'), '');
      migration = 'done';
    } catch (error) { migration = error.code; }
  }
  const read = path => { try { return fs.readFileSync(join(data, path), 'utf8'); } catch { return null; } };
  const count = path => { try { return fs.readdirSync(join(data, path)).length; } catch { return 0; } };
  const seen = { args: rest.join(' '), dataDirFlag: at >= 0, signIn: read('sign-in-file'),
    settings: read('antigravity-cli/settings.json'), skills: count('config/skills') + count('skills'),
    rules: count('config/rules'), migration };
  trace(seen);
  if (seen.signIn !== 'file-backed sign-in') {
    process.stderr.write('Print mode: not logged in\\n');
    setInterval(() => {}, 1000);
  } else console.log(seen.args === '--version' ? '1.5.13' : process.env.FIXTURE_USAGE);`;

function fakeAgy(fixture, mode = 'current') {
  const trace = join(fixture.root, `trace-${mode}`);
  writeFileSync(trace, '');
  const binary = join(fixture.root, 'agy');
  writeFileSync(binary, 'fixture');
  const spawnImpl = (_, args, options) => spawn(process.execPath, ['-e', FAKE_AGY, '--', ...args], options);
  const read = (platform, extra = {}) => readAntigravityQuota({
    environment: { HOME: fixture.home, PATH: '/usr/bin:/bin', FIXTURE_TRACE: trace, FIXTURE_AGY_MODE: mode,
      FIXTURE_USAGE: JSON.stringify(usage) },
    platform, binary, discoverImpl: async () => [], ...extra,
    commandImpl: (file, args, options) => runAntigravityCommand(file, args, { ...options, spawnImpl }),
  });
  const seen = () => {
    const lines = readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    writeFileSync(trace, '');
    return lines;
  };
  const stat = statSync(binary);
  // A version check already remembered for this binary: only /usage runs.
  const remembered = { binary: `${binary}\0${stat.size}\0${stat.mtimeMs}`, supported: true };
  return { read, seen, remembered };
}
const USAGE_ARGS = '-p /usage --output-format json';

test('on macOS /usage gets --gemini_dir on a read-only mirror of ~/.gemini without the user\'s skills, rules, hooks and MCP servers (#229)',
  { skip: process.platform === 'win32' }, async t => {
    const fixture = agyDataFixture(t);
    const { home, gemini } = fixture;
    const stopAtSpawn = new Error('fixture stopped at spawn');
    const environment = Object.freeze({ HOME: home, PATH: '/usr/bin', HTTPS_PROXY: 'http://proxy.invalid' });
    const listing = t.mock.method(fs, 'readdirSync');
    syncBuiltinESMExports();
    try {
      let mirror, listed;
      const args = ['-p', '/usage', '--output-format', 'json'];
      await assert.rejects(runAntigravityCommand('fixture-agy', args, {
        environment, platform: 'darwin', timeoutMs: 3000, isolate: true,
        spawnImpl(binary, received, { env, cwd }) {
          // Only ~/.gemini and its config were listed; no link was followed.
          listed = listing.mock.calls.map(call => String(call.arguments[0]));
          mirror = received[1];
          assert.deepEqual(received, ['--gemini_dir', mirror, ...args]);
          // The flag is the only change: plain agy -p does not read ANTIGRAVITY_GEMINI_DIR.
          assert.equal(env.ANTIGRAVITY_GEMINI_DIR, undefined);
          assert.equal(env.HOME, home);
          assert.equal(env.HTTPS_PROXY, 'http://proxy.invalid');
          assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
          assert.match(basename(mirror), /^vibe-usage-agy-quota-data-/);
          assert.ok(!mirror.startsWith(cwd) && !cwd.startsWith(mirror), 'outside the child\'s workspace');
          assert.deepEqual(readdirSync(mirror).sort(), ['antigravity-cli', 'config', 'sign-in-file']);
          assert.ok(lstatSync(join(mirror, 'config')).isDirectory());
          assert.ok(!lstatSync(join(mirror, 'config')).isSymbolicLink());
          assert.deepEqual(readdirSync(join(mirror, 'config')).sort(),
            ['.migrated', 'config.json', 'keyring-marker-fixture', 'plugins', 'projects']);
          // The sign-in, settings and plugins agy reads are the very same files.
          assert.equal(readFileSync(join(mirror, 'sign-in-file'), 'utf8'), 'file-backed sign-in');
          assert.equal(realpathSync(join(mirror, 'antigravity-cli')), realpathSync(join(gemini, 'antigravity-cli')));
          assert.equal(realpathSync(join(mirror, 'config', 'plugins')), realpathSync(join(gemini, 'config', 'plugins')));
          if (!asRoot) {
            // Nothing can be created in, or moved into, the folders we remove afterwards.
            assert.throws(() => writeFileSync(join(mirror, 'new-file'), 'x'), { code: 'EACCES' });
            assert.throws(() => renameSync(join(mirror, 'antigravity-cli', 'skills'), join(mirror, 'config', 'skills')),
              { code: 'EACCES' });
            // An atomic replace of a setting fails instead of leaving the original behind.
            assert.throws(() => writeFileSync(join(mirror, 'config', 'config.json.tmp'), '{}'), { code: 'EACCES' });
            assert.throws(() => renameSync(join(mirror, 'config', 'keyring-marker-fixture'), join(mirror, 'config', 'x')),
              { code: 'EACCES' });
          }
          // A write into an existing setting still reaches it, as it always has.
          writeFileSync(join(mirror, 'config', 'config.json'), '{"saved":true}');
          throw stopAtSpawn;
        },
      }), stopAtSpawn);
      assert.deepEqual(listed, [gemini, join(gemini, 'config')]);
      assert.equal(existsSync(mirror), false, 'the mirror is removed with the child');
      assert.equal(readFileSync(join(gemini, 'config', 'config.json'), 'utf8'), '{"saved":true}');
      intact(fixture);

      // `--version`, or /usage without `isolate`, runs on ~/.gemini exactly as before.
      for (const [command, isolate] of [[['--version'], true], [args, false]]) {
        listing.mock.resetCalls();
        await assert.rejects(runAntigravityCommand('fixture-agy', command, {
          environment, platform: 'darwin', timeoutMs: 3000, ...(command === args ? { isolate } : {}),
          spawnImpl(binary, received, { env }) {
            assert.deepEqual(received, command);
            assert.equal(env.ANTIGRAVITY_GEMINI_DIR, undefined);
            throw stopAtSpawn;
          },
        }), stopAtSpawn);
        assert.deepEqual(listing.mock.calls.map(call => String(call.arguments[0])).filter(path => path.startsWith(home)), []);
      }
    } finally {
      listing.mock.restore();
      syncBuiltinESMExports();
    }
  });

test('a mirror is made only on macOS, for a migrated ~/.gemini, and never when the user chose another data directory',
  { skip: process.platform === 'win32' }, t => {
    const fixture = agyDataFixture(t);
    const { root, home, gemini } = fixture;
    for (const [env, platform] of [[{ HOME: home }, 'linux'], [{ HOME: home }, 'win32'], [{}, 'darwin'],
      [{ HOME: 'relative/home' }, 'darwin'], [{ HOME: join(root, 'nobody') }, 'darwin'],
      [{ HOME: home, ANTIGRAVITY_GEMINI_DIR: join(root, 'chosen') }, 'darwin']]) {
      const before = { ...env };
      assert.equal(mirrorAgyDataDir(env, platform), null, JSON.stringify([env, platform]));
      assert.deepEqual(env, before);
    }
    // Not migrated yet (a dangling marker link is no marker either, as agy stats it), config a plain file or a
    // dangling link, or a config we may not list: agy keeps ~/.gemini.
    const unmigrated = agyDataFixture(t, { migrated: false });
    assert.equal(mirrorAgyDataDir({ HOME: unmigrated.home }, 'darwin'), null);
    symlinkSync(join(root, 'no-marker'), join(unmigrated.gemini, 'config', '.migrated'));
    assert.equal(mirrorAgyDataDir({ HOME: unmigrated.home }, 'darwin'), null);
    // A marker that is a link to a real file is one.
    writeFileSync(join(root, 'no-marker'), '');
    const linked = mirrorAgyDataDir({ HOME: unmigrated.home }, 'darwin');
    assert.ok(linked);
    removeMirror(linked);
    rmSync(join(root, 'no-marker'));
    rmSync(join(unmigrated.gemini, 'config', '.migrated'));
    for (const make of [path => writeFileSync(path, 'not a folder'), path => symlinkSync(join(root, 'gone'), path)]) {
      const odd = mkdtempSync(join(root, 'odd-'));
      mkdirSync(join(odd, '.gemini'));
      make(join(odd, '.gemini', 'config'));
      assert.equal(mirrorAgyDataDir({ HOME: odd }, 'darwin'), null);
    }
    if (!asRoot) {
      chmodSync(join(gemini, 'config'), 0o000);
      try { assert.equal(mirrorAgyDataDir({ HOME: home }, 'darwin'), null); }
      finally { chmodSync(join(gemini, 'config'), 0o755); }
    }
    const env = { HOME: home };
    const mirror = mirrorAgyDataDir(env, 'darwin');
    assert.ok(mirror);
    assert.deepEqual(env, { HOME: home });
    if (!asRoot) {
      assert.equal(statSync(mirror).mode & 0o777, 0o500);
      assert.equal(statSync(join(mirror, 'config')).mode & 0o777, 0o500);
    }
    removeMirror(mirror);
    assert.equal(existsSync(mirror), false);
    intact(fixture);
    // Removal takes only our links and folders; anything else found inside stays.
    const other = mirrorAgyDataDir({ HOME: home }, 'darwin');
    chmodSync(join(other, 'config'), 0o700);
    writeFileSync(join(other, 'config', 'not-ours'), 'kept');
    removeMirror(other);
    assert.deepEqual(readdirSync(other), ['config']);
    assert.deepEqual(readdirSync(join(other, 'config')), ['not-ours']);
    rmSync(other, { recursive: true, force: true });
    intact(fixture);
  });

test('on macOS a read through the mirror keeps agy\'s file-backed sign-in and parses the same quota (#229)',
  { skip: process.platform === 'win32' }, async t => {
    const fixture = agyDataFixture(t);
    const { read, seen } = fakeAgy(fixture);
    const signedIn = { signIn: 'file-backed sign-in', settings: '{"fixture":true}', migration: 'none' };
    const mirrored = await read('darwin');
    assert.equal(mirrored.result.status, 'ok');
    assert.deepEqual(mirrored.result.meters, usageMeters);
    assert.deepEqual(seen(), [
      // The version check is not mirrored; it is remembered per binary.
      { args: '--version', dataDirFlag: false, ...signedIn, skills: 71, rules: 1 },
      { args: USAGE_ARGS, dataDirFlag: true, ...signedIn, skills: 0, rules: 0 },
    ]);
    assert.equal(mirrored.agyVersion.dataDirFlag, undefined);
    // Elsewhere agy keeps reading ~/.gemini, as before.
    const direct = await read('linux', { agyVersion: mirrored.agyVersion });
    assert.deepEqual(direct.result.meters, usageMeters);
    assert.deepEqual(seen(), [{ args: USAGE_ARGS, dataDirFlag: false, ...signedIn, skills: 71, rules: 1 }]);
    intact(fixture);
  });

for (const mode of ['old', 'old-plural']) {
  test(`an agy that refuses --gemini_dir is asked without it in the same read, and that is remembered (${mode})`,
    { skip: process.platform === 'win32' }, async t => {
      const fixture = agyDataFixture(t);
      const { read, seen } = fakeAgy(fixture, mode);
      const first = await read('darwin');
      assert.equal(first.result.status, 'ok');
      assert.deepEqual(first.result.meters, usageMeters);
      assert.deepEqual(seen().map(({ args, dataDirFlag, rejected = false }) => [args, dataDirFlag, rejected]), [
        ['--version', false, false], [USAGE_ARGS, true, true], [USAGE_ARGS, false, false],
      ]);
      assert.equal(first.agyVersion.dataDirFlag, false);
      // The same binary is not offered the flag again.
      const again = await read('darwin', { agyVersion: first.agyVersion });
      assert.equal(again.result.status, 'ok');
      assert.deepEqual(seen().map(({ args, dataDirFlag }) => [args, dataDirFlag]), [[USAGE_ARGS, false]]);
      assert.equal(again.agyVersion.dataDirFlag, false);
      // The record keeps that answer, and nothing else it does not know.
      const statePath = join(fixture.root, 'antigravity-quota.json');
      saveAntigravityState(statePath, { agyVersion: { ...first.agyVersion, extra: 'dropped' } });
      assert.deepEqual(loadAntigravityState(statePath).agyVersion, first.agyVersion);
      intact(fixture);
    });
}

test('no time left to ask an agy again that refused --gemini_dir counts as out of time', async t => {
  let elapsed = 0;
  fakeClock(t, () => elapsed);
  const { calls, result, turn } = await install(t, { platform: 'darwin', desktop: false })({
    command: { ...output('', 2, 'flag provided but not defined: -gemini_dir'), isolated: true },
    onAttempt(name) { if (name === 'usage') elapsed += 16000; },
  });
  assert.deepEqual([calls, result.status, turn], [['version', 'usage'], 'retryable_error', 'agy']);
});

test('only an unknown-flag error that names gemini_dir itself counts as a refusal', () => {
  const refused = stderr => rejectsDataDirFlag({ code: 2, stderr });
  for (const text of ['flag provided but not defined: -gemini_dir', 'flags provided but not defined: -gemini_dir',
    'flags provided but not defined: -print_timeout -gemini_dir', 'flags provided but not defined: --gemini_dir=/tmp/x',
    'Usage of agy:\nflags provided but not defined: -gemini_dir\n  -p string']) {
    assert.equal(refused(text), true, text);
  }
  for (const text of ['flags provided but not defined: -print_timeout', 'flag provided but not defined: -gemini_dirs',
    'flags provided but not defined: -my_gemini_dir', 'flags provided but not defined: -print_timeout\n-gemini_dir',
    'invalid value "x" for flag -gemini_dir: bad', '']) {
    assert.equal(refused(text), false, text);
  }
  assert.equal(rejectsDataDirFlag({ code: 0, stderr: 'flags provided but not defined: -gemini_dir' }), false);
  assert.equal(rejectsDataDirFlag({ code: 2, stdout: 'flags provided but not defined: -gemini_dir' }), true);
});

test('a ~/.gemini agy has not migrated is never mirrored, so its originals cannot leave it (#229)',
  { skip: process.platform === 'win32' }, async t => {
    const fixture = agyDataFixture(t, { migrated: false });
    const { read, seen, remembered } = fakeAgy(fixture);
    const first = await read('darwin', { agyVersion: remembered });
    assert.equal(first.result.status, 'ok');
    // No mirror: agy migrates ~/.gemini itself, in place, as it does whenever it starts.
    assert.deepEqual(seen().map(({ args, dataDirFlag, migration }) => [args, dataDirFlag, migration]), [
      [USAGE_ARGS, false, 'done'],
    ]);
    assert.ok(existsSync(join(fixture.gemini, 'config', '.migrated')));
    assert.ok(lstatSync(join(fixture.gemini, 'antigravity-cli', 'skills')).isSymbolicLink());
    intact(fixture);
    // Once it has, the next read uses a mirror, which hides the moved skills too.
    await read('darwin', { agyVersion: remembered });
    assert.deepEqual(seen().map(({ args, dataDirFlag, migration, skills }) => [args, dataDirFlag, migration, skills]),
      [[USAGE_ARGS, true, 'none', 0]]);
    intact(fixture);
  });

test('even an agy that tried to move files into the mirror could not, and nothing of the user\'s is lost (#229)',
  { skip: process.platform === 'win32' || asRoot }, async t => {
    const fixture = agyDataFixture(t);
    const { read, seen } = fakeAgy(fixture, 'migrate-anyway');
    const { result } = await read('darwin');
    assert.equal(result.status, 'ok');
    const usageRun = seen().find(({ args }) => args === USAGE_ARGS);
    assert.equal(usageRun.dataDirFlag, true);
    assert.equal(usageRun.migration, 'EACCES');
    assert.ok(!lstatSync(join(fixture.gemini, 'antigravity-cli', 'skills')).isSymbolicLink());
    intact(fixture);
  });

test('agy -p waits through silent auth but stops at a sign-in diagnostic', async () => {
  for (const [lines, expected] of [
    [[silentAuth, JSON.stringify(usage)], 'output'],
    [[noTerminal], LoginRequired], [['Print mode: not logged in'], LoginRequired],
    [['https://accounts.google.com/o/oauth2/auth?private'], LoginRequired],
  ]) {
    const script = `const lines = JSON.parse(process.argv[1]);
      for (const line of lines.slice(0, -1)) process.stderr.write(line + '\\n');
      setTimeout(() => { process.stdout.write(lines.at(-1)); if (lines.length === 1) setInterval(() => {}, 1000); }, 100);`;
    const action = runAntigravityCommand('fixture-agy', ['-p', '/usage', '--output-format', 'json'], {
      environment: {}, timeoutMs: 3000,
      spawnImpl: (_, _args, options) => spawn(process.execPath, ['-e', script, JSON.stringify(lines)], options),
    });
    if (expected === 'output') assert.equal((await action).stdout, JSON.stringify(usage));
    else await assert.rejects(action, expected);
  }
});

if (process.platform !== 'win32') {
  test('a browser launcher reached through PATH or BROWSER is a stub, and agy stops right away', async t => {
    const root = mkdtempSync(join(tmpdir(), 'vbu-agy-browser-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const system = join(root, 'system');
    mkdirSync(system);
    for (const name of ['open', 'xdg-open']) {
      writeFileSync(join(system, name), `#!/bin/sh\necho "$@" >> '${join(root, 'real-browser')}'\n`, { mode: 0o755 });
    }
    for (const launcher of ['open', 'xdg-open', '$BROWSER']) {
      const started = Date.now();
      const script = `require('node:child_process').spawnSync('/bin/sh', ['-c', ${JSON.stringify(`${launcher} https://accounts.google.com/o/oauth2/auth`)}]);
        setInterval(() => {}, 1000);`;
      await assert.rejects(runAntigravityCommand('fixture-agy', ['-p', '/usage', '--output-format', 'json'], {
        environment: { PATH: `${system}${delimiter}/usr/bin${delimiter}/bin`, BROWSER: join(system, 'open') },
        timeoutMs: 5000, spawnImpl: (_, _args, options) => spawn(process.execPath, ['-e', script], options),
      }), LoginRequired);
      assert.ok(Date.now() - started < 3000, launcher);
    }
    assert.equal(existsSync(join(root, 'real-browser')), false);
  });
}

test('the owned desktop engine uses a temporary data root, closes stdin and stops on login URLs', async () => {
  const tokens = new Set();
  for (const mode of ['quota', 'marker', 'oauth']) {
    let child, cwd, endpoint, printedToken;
    const action = withAntigravitySession('fixture-engine', async ep => {
      endpoint = ep;
      if (mode === 'oauth') return new Promise(() => {}); // login while an RPC is in flight
      return 'quota';
    }, { desktopVersion: '2.40.1', timeoutMs: 4000, environment: {}, spawnImpl: (_, args, options) => {
      cwd = options.cwd;
      printedToken = args[args.indexOf('--csrf_token') + 1];
      assert.deepEqual(args, ['--standalone', '--override_ide_name', 'antigravity', '--subclient_type', 'hub',
        '--override_ide_version', '2.40.1', '--override_user_agent_name', 'antigravity',
        '--https_server_port', '0', '--csrf_token', printedToken, '--app_data_dir', 'antigravity',
        '--api_server_url', 'https://generativelanguage.googleapis.com',
        '--cloud_code_endpoint', 'https://daily-cloudcode-pa.googleapis.com', '--gemini_dir', cwd]);
      assert.match(printedToken, /^[0-9a-f]{64}$/);
      tokens.add(printedToken);
      assert.equal(options.env.ANTIGRAVITY_VSCODE_HOST, '1');
      const script = `process.stdin.resume(); process.stdin.on('end', () => {
        const mode = process.argv[1];
        if (mode === 'marker') {
          process.stderr.write('ANTIGRAVITY_OPEN_');
          setTimeout(() => process.stderr.write('URL: https://example.invalid/private'), 20);
        } else {
          process.stdout.write('Print mode: not logged in\\n');
          process.stdout.write('listening on dynamic port at ');
          setTimeout(() => process.stdout.write('12345 for HTTPS\\n'), 20);
          if (mode === 'oauth') setTimeout(() => process.stderr.write('https://accounts.google.com/o/oauth2/auth?private'), 500);
        }
      }); setInterval(() => {}, 1000);`;
      child = spawn(process.execPath, ['-e', script, mode], options);
      return child;
    } });
    if (mode === 'quota') {
      assert.equal(await action, 'quota');
      assert.equal(endpoint.port, 12345);
      assert.equal(endpoint.token, printedToken);
    } else {
      await assert.rejects(action, LoginRequired);
      assert.equal(Boolean(endpoint), mode === 'oauth');
    }
    assert.ok(child.exitCode !== null || child.signalCode !== null);
    assert.equal(existsSync(cwd), false);
  }
  assert.equal(tokens.size, 3);
});

test('the engine is asked over the protocol its log reports, however the line arrives (#296)', async () => {
  // Desktop 2.42.0 on Windows 11, on stderr; earlier versions report HTTPS.
  const http = 'ERROR: logging before google.Init: I1222 12:54:23.299555       1 server.go:1727] '
    + 'Language server listening on random port at 55808 for HTTP\n';
  const https = 'I1121 08:59:49.787026 1 server.go:1211] Language server listening on random port at 55809 for HTTPS (gRPC)\n';
  const split = (line, after) => [line.slice(0, line.indexOf(after) + after.length), line.slice(line.indexOf(after) + after.length)];
  await Promise.all([
    ['stderr', [http], 'http', 55808],
    ['stdout', [https], 'https', 55809],
    ['stderr', [http + https], 'https', 55809],
    ['stderr', [https + http], 'https', 55809],
    ['stderr', split(http, 'port at 55'), 'http', 55808],
    ['stderr', split(http, 'for HT'), 'http', 55808],
    ['stderr', split(https, 'for HTTP'), 'https', 55809],
  ].map(async ([stream, chunks, scheme, port]) => {
    // The pause is longer than the engine poll, so a protocol taken too early would be asked.
    const script = `const chunks = JSON.parse(process.argv[1]);
      const write = () => { process.${stream}.write(chunks.shift()); if (chunks.length) setTimeout(write, 500); };
      write(); setInterval(() => {}, 1000);`;
    const endpoint = await withAntigravitySession('fixture-engine', async asked => asked, {
      desktopVersion: '2.42.0', timeoutMs: 5000, environment: {},
      spawnImpl: (_, _args, options) => spawn(process.execPath, ['-e', script, JSON.stringify(chunks)], options),
    });
    assert.deepEqual([endpoint.scheme, endpoint.port], [scheme, port], JSON.stringify(chunks));
  }));
});

test('a desktop engine that opens only an HTTP port is read, and what it keeps answering tells a missing sign-in (#296)', async t => {
  const engine = `const [answers, ...args] = process.argv.slice(1);
    const queue = JSON.parse(answers);
    const server = require('node:http').createServer((request, response) => {
      const known = request.headers['x-codeium-csrf-token'] === args[args.indexOf('--csrf_token') + 1];
      const answer = known ? queue.length > 1 ? queue.shift() : queue[0] : { status: 403, payload: {} };
      if (!answer) return;
      const { status, payload } = answer;
      response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload));
    }).listen(0, '127.0.0.1', () => process.stderr.write(
      'Language server listening on random port at ' + server.address().port + ' for HTTP\\n'));`;
  const otherError = { status: 500, payload: { code: 'internal', message: 'internal: failed to get load code assist '
    + 'response: error getting token source: context deadline exceeded (error ID: 0f3a)' } };
  const { engine: desktop, environment } = install(t, { cli: false, version: '2.42.0' });
  await Promise.all([
    [[rpc], 'ok'],
    [[signedOut, signedOut, rpc], 'ok'],
    [[signedOut], 'unauthorized'],
    [[otherError], 'retryable_error'],
    [[signedOut, otherError], 'retryable_error'],
    // Cut short from the fourth question on: what it said while starting up is not its answer.
    [[signedOut, signedOut, signedOut, null], 'retryable_error'],
  ].map(async ([answers, expected]) => {
    let questions = 0;
    const { result, turn } = await readAntigravityQuota({
      environment, platform: 'win32', desktop, discoverImpl: async () => [],
      sessionImpl: (binary, callback, options) => withAntigravitySession(binary, callback, {
        ...options, timeoutMs: 7000,
        spawnImpl: (_, args, spawnOptions) => spawn(process.execPath,
          ['-e', engine, '--', JSON.stringify(answers), ...args], spawnOptions),
      }),
      requestImpl: endpoint => { questions += 1; return requestAntigravityQuota(endpoint); },
    });
    assert.equal(result.status, expected, JSON.stringify(answers));
    assert.deepEqual(result.meters.map(meter => meter.id), expected === 'ok' ? ['gemini-5h'] : []);
    // Running out of time is the one failure that is not an answer.
    assert.equal(turn, expected === 'retryable_error' ? 'desktop' : null);
    // Each question makes the engine ask Google: 0.3, 0.6, 1.2, then 2 s apart, so six fit into 7 s.
    assert.ok(questions <= 6, `${questions} questions: ${JSON.stringify(answers)}`);
  }));
});

test('print-mode commands bound output and clean their process and cwd on timeout or success', async () => {
  for (const mode of ['timeout', 'oversize', 'success']) {
    let child, cwd;
    const action = runAntigravityCommand('fixture-agy', ['-p', '/usage', '--output-format', 'json'], {
      timeoutMs: mode === 'timeout' ? 300 : 3000, environment: {}, spawnImpl: (_, args, options) => {
        cwd = options.cwd;
        const script = mode === 'timeout' ? 'setInterval(() => {}, 1000)'
          : mode === 'oversize' ? 'process.stdout.write(Buffer.alloc(1024 * 1024 + 1))' : 'console.log("ok")';
        child = spawn(process.execPath, ['-e', script, '--', ...args], options);
        return child;
      },
    });
    if (mode === 'success') assert.deepEqual(await action, output('ok\n'));
    else await assert.rejects(action, mode === 'timeout' ? TimedOut : /unavailable/);
    assert.ok(child.exitCode !== null || child.signalCode !== null);
    assert.equal(existsSync(cwd), false);
  }
});

test('a locked temporary directory leaves the command result intact', async t => {
  let leftover;
  let retryOptions;
  const remove = t.mock.method(fs, 'rmSync', (path, options) => {
    leftover = path;
    retryOptions = options;
    throw Object.assign(new Error('directory in use'), { code: 'EBUSY' });
  });
  syncBuiltinESMExports();
  try {
    const response = await runAntigravityCommand(process.execPath, ['-e', 'console.log("ok")'],
      { timeoutMs: 3000, environment: {} });
    assert.deepEqual(response, output('ok\n'));
    assert.deepEqual(retryOptions, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    assert.ok(existsSync(leftover));
  } finally {
    remove.mock.restore();
    syncBuiltinESMExports();
    if (leftover) rmSync(leftover, { recursive: true, force: true });
  }
});

if (process.platform !== 'win32') {
  test('the quota CLI asks agy on every call, signed in or not, and never opens a browser', t => {
    const cli = fileURLToPath(new URL('../bin/vibe-usage.js', import.meta.url));
    // A regression in the fake CLI path must never launch a system-wide Mac install or scan processes.
    const isolate = "data:text/javascript,Object.defineProperty(process,'platform',{value:'linux'})";
    function machineFor(mode) {
      const home = mkdtempSync(join(tmpdir(), 'vbu-agy-cli-'));
      t.after(() => rmSync(home, { recursive: true, force: true }));
      const binary = join(home, 'agy');
      writeFileSync(binary, `#!/usr/bin/env node
        const args = process.argv.slice(2).join(' ');
        const { appendFileSync, realpathSync } = require('node:fs');
        if ('ANTIGRAVITY_GEMINI_DIR' in process.env || process.cwd() === realpathSync(process.env.HOME)) process.exit(1);
        if (process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== 'true') process.exit(1);
        if (args === '--version') {
          appendFileSync(process.env.FIXTURE_TRACE, 'version ');
          console.log('1.5.13');
        } else if (args === '-p /usage --output-format json') {
          appendFileSync(process.env.FIXTURE_TRACE, 'usage ');
          if (process.env.FIXTURE_MODE === 'login') {
            process.stderr.write('Print mode: not logged in and no controlling terminal');
            setInterval(() => {}, 1000);
          } else if (process.env.FIXTURE_MODE === 'browser') {
            require('node:child_process').spawnSync('open', ['https://accounts.google.com/o/oauth2/auth']);
            setInterval(() => {}, 1000);
          } else console.log(process.env.FIXTURE_USAGE);
        } else process.exit(1);\n`, { mode: 0o700 });
      const system = join(home, 'system');
      mkdirSync(system);
      writeFileSync(join(system, 'open'), `#!/bin/sh\ntouch '${join(home, 'real-browser')}'\n`, { mode: 0o755 });
      const trace = join(home, 'calls');
      writeFileSync(trace, '');
      const run = () => JSON.parse(execFileSync(process.execPath,
        ['--import', isolate, cli, 'quota', 'fetch', '--product', 'antigravity', '--json'], {
          timeout: 8000, env: { HOME: home, PATH: `${dirname(process.execPath)}${delimiter}${system}`,
            ANTIGRAVITY_CLI_PATH: binary, VIBE_USAGE_EGRESS_CHECK: '0', TMPDIR: tmpdir(), FIXTURE_USAGE: JSON.stringify(usage),
            FIXTURE_MODE: mode, FIXTURE_TRACE: trace },
        }));
      return { home, run, calls: () => readFileSync(trace, 'utf8'),
        record: join(home, '.vibe-usage', 'antigravity-quota.json') };
    }

    const ok = machineFor('ok');
    const first = ok.run();
    assert.equal(first.schemaVersion, 1);
    assert.equal(first.products[0].status, 'ok');
    assert.equal(ok.calls(), 'version usage ');
    // The version check is remembered; the quota is asked again at once.
    const again = ok.run().products[0];
    assert.equal(again.status, 'ok');
    assert.ok(again.dataAsOf > first.products[0].dataAsOf);
    assert.equal(ok.calls(), 'version usage usage ');
    assert.ok(existsSync(ok.record));
    assert.equal(existsSync(join(ok.home, '.vibe-usage', 'quota-cache.json')), false);
    assert.equal(existsSync(join(ok.home, '.gemini', 'antigravity')), false);

    for (const mode of ['login', 'browser']) {
      const signedOut = machineFor(mode);
      assert.equal(signedOut.run().products[0].status, 'unauthorized');
      assert.equal(signedOut.run().products[0].status, 'unauthorized');
      assert.equal(signedOut.calls(), 'version usage usage ');
      assert.equal(existsSync(join(signedOut.home, 'real-browser')), false);
    }
  });

  test('cleanup kills a stubborn helper in the owned group after the fake CLI exits', async () => {
    const helper = "process.on('SIGTERM', () => {}); console.log(process.pid); setInterval(() => {}, 1000);";
    const parent = `const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(helper)}],
      { stdio: ['ignore', 'pipe', 'ignore'] });
      child.stdout.once('data', data => process.stdout.write(data, () => process.exit(0)));`;
    const { stdout } = await runAntigravityCommand(process.execPath, ['-e', parent], { timeoutMs: 3000, environment: {} });
    const pid = Number(stdout.trim());
    assert.ok(Number.isInteger(pid) && pid > 0);
    try {
      for (let i = 0; i < 40; i++) {
        try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return; throw error; }
        await delay(25);
      }
      assert.fail('owned helper is still alive');
    } finally {
      try { process.kill(pid, 'SIGKILL'); } catch { /* Already reaped. */ }
    }
  });
}
