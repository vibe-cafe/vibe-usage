import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs, {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  antigravityBinary, antigravityDesktopPaths, asarPackageVersion, desktopVersion, fetchAntigravityQuota,
  readAntigravityQuota, requestAntigravityQuota, supportsAntigravityUsage, withAntigravitySession,
} from '../src/quotas/providers/antigravity.js';
import {
  findRunningAntigravityServers, LoginRequired, mirrorAgyDataDir, parseLsofPorts, parseUnixProcessList,
  parseWindowsServers, rejectsDataDirFlag, removeMirror, runAntigravityCommand, TimedOut,
} from '../src/quotas/providers/antigravity-process.js';
import {
  antigravityActivity, loadAntigravityState, saveAntigravityState,
} from '../src/quotas/providers/antigravity-state.js';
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
    answer = () => ({ status: 404 }), hub = rpc, onAttempt = () => {}, skipAgy, agyRetry, agyLoggedOut, agyVersion,
    discover = async () => structuredClone(running),
  } = {}) => {
    const calls = [];
    const record = (name, limit) => {
      calls.push(name);
      onAttempt(name, limit);
    };
    const outcome = await readAntigravityQuota({
      environment, platform, binary: cli ? agy : undefined, desktop: desktop ? engine : undefined,
      skipAgy, agyRetry, agyLoggedOut, agyVersion,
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
        if (!meters) throw new Error('fixture startup timed out');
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
    const { calls, result, agyVersion, agyUnusable } = await read();
    assert.deepEqual(calls, ['version', 'usage']);
    assert.equal(result.status, 'ok');
    assert.equal(result.source, 'live');
    assert.deepEqual(result.meters, usageMeters);
    assert.equal(agyUnusable, null);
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

test('agy sign-in failures fall through to the desktop and are reported for the caller to remember', async t => {
  const logins = [output('{"status":"ERROR","error":"UNAUTHENTICATED","email":"private@example.invalid"}'),
    output('{"status":"UNAUTHENTICATED"}'), output('', 1, noTerminal),
    output('', 1, 'I1121 08:59:49.787026  1 printmode.go:409] Print mode: not logged in'),
    output('https://accounts.google.com/o/oauth2/auth?private@example.invalid', 1), new LoginRequired()];
  for (const desktop of [true, false]) {
    const read = install(t, { desktop });
    for (const command of logins) {
      const { calls, result, agyUnusable } = await read({ command });
      assert.deepEqual(calls, desktop ? ['version', 'usage', 'desktop'] : ['version', 'usage']);
      assert.equal(result.status, desktop ? 'ok' : 'unauthorized');
      assert.equal(agyUnusable, 'login');
      assert.ok(!JSON.stringify(result).includes('private@example.invalid'));
    }
    const skipped = await read({ skipAgy: true, agyLoggedOut: true });
    assert.deepEqual(skipped.calls, desktop ? ['desktop'] : []);
    assert.equal(skipped.result.status, desktop ? 'ok' : 'unauthorized');
    assert.equal(skipped.agyUnusable, null);
    // agy skipped because it hung last time: that was never a sign-in answer.
    assert.equal((await read({ skipAgy: true, hub: { status: 503 } })).result.status, 'retryable_error');
    if (desktop) {
      // A desktop that merely failed: not a sign-in problem, whatever agy said.
      assert.equal((await read({ skipAgy: true, agyLoggedOut: true, hub: { status: 503 } })).result.status, 'retryable_error');
      assert.equal((await read({ command: new LoginRequired(), hub: { status: 503 } })).result.status, 'retryable_error');
      assert.equal((await read({ skipAgy: true, agyLoggedOut: true, hub: { status: 401 } })).result.status, 'unauthorized');
    }
  }
  // A /usage that hangs (an interactive login waits a minute) also retires agy until it is used again;
  // running out of time before agy even starts does not.
  const read = install(t, { desktop: false });
  const hung = await read({ command: new TimedOut() });
  assert.equal(hung.agyUnusable, 'hang');
  assert.equal(hung.result.status, 'retryable_error');
  assert.equal((await read({ command: new Error('exit 1') })).agyUnusable, null);
  assert.equal((await read({ version: new TimedOut() })).agyUnusable, null);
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
  t.mock.method(performance, 'now', () => elapsed);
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
      // A retry follows a round in which the desktop could not answer: /usage gets everything.
      [dual, { version: 500 }, [version, ['usage', readMs - 1000]], { running, agyRetry: true }],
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
  t.mock.method(performance, 'now', () => elapsed);
  for (const platform of ['win32', 'darwin']) {
    const read = install(t, { platform });
    for (const slowScan of [true, false]) {
      elapsed = 0;
      const scan = pendingScan([]);
      const limits = {};
      const { calls, result, agyUnusable } = await read({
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
      assert.equal(agyUnusable, null);
      assert.ok(limits.usage >= 10000, label);
    }
  }
});

test('a running desktop found while /usage hangs is still asked, inside the same 20s (#292)', async t => {
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  for (const [cleanup, expected] of [[600, ['https:1111', 2500]], [3100, null]]) {
    elapsed = 0;
    const scan = pendingScan([{ pid: '7', token: 'running-token', ports: [1111] }]);
    const attempts = [];
    const { result, agyUnusable } = await install(t)({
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
    assert.equal(agyUnusable, 'hang');
  }
});

test('cleanup that exhausts the shared deadline prevents another launch', async t => {
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const { calls, result } = await install(t)({ version: new TimedOut(), onAttempt() { elapsed = 20000; } });
  assert.deepEqual(calls, ['version']);
  assert.equal(result.status, 'retryable_error');
});

/** One machine for the read-only-after-use rules: a fake read, real records and conversation stores. */
function machine(t) {
  const home = mkdtempSync(join(tmpdir(), 'vbu-agy-gate-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const environment = { PATH: '', ANTIGRAVITY_CLI_PATH: process.execPath, VIBE_USAGE_QUOTA_CACHE_DIR: join(home, 'quota') };
  const stores = { desktop: join(home, '.gemini', 'antigravity', 'conversations'),
    cli: join(home, '.gemini', 'antigravity-cli', 'conversations'),
    ide: join(home, '.gemini', 'antigravity-ide', 'conversations') };
  for (const store of Object.values(stores)) mkdirSync(store, { recursive: true });
  writeFileSync(join(stores.desktop, 'earlier.db'), 'used before');
  const reads = [];
  let written = 0;
  const T0 = Date.parse('2026-11-24T10:00:00Z');
  const at = minutes => new Date(T0 + minutes * 60_000);
  const reading = (now = at(0)) => quotaResult({ id: 'antigravity', status: 'ok', fetchedAt: now, meters: [
    { id: 'gemini-5h', label: '5h', utilization: 40, resetsAt: new Date(T0 + 3_600_000).toISOString(), windowSeconds: 18000 },
    { id: 'gemini-weekly', label: '7d', utilization: 10, resetsAt: new Date(T0 + 3 * 86_400_000).toISOString(), windowSeconds: 604800 },
  ] });
  let respond = options => ({ result: reading(options.now) });
  return {
    home, environment, stores, reads, at, reading, T0,
    statePath: join(home, 'quota', 'antigravity-quota.json'),
    answer(next) { respond = next; },
    use(store = 'cli', name = 'conversation.db') { writeFileSync(join(stores[store], name), 'x'.repeat(++written)); },
    fetch(now, extra = {}) {
      return fetchAntigravityQuota({ environment, home, platform: 'linux', now, ...extra,
        readImpl: async options => { reads.push(options); return respond(options); } });
    },
  };
}

test('Google is asked only after Antigravity was used, at most once per 5 minutes', async t => {
  const m = machine(t);
  const first = await m.fetch(m.at(0));
  assert.equal(m.reads.length, 1);
  assert.equal(first.status, 'ok');
  for (const [minutes, store, expectedReads] of [[1, null, 1], [2, 'cli', 1], [5, null, 2], [11, null, 2],
    [12, 'desktop', 3], [30, 'ide', 4]]) {
    if (store) m.use(store);
    const result = await m.fetch(m.at(minutes));
    assert.equal(m.reads.length, expectedReads, `${minutes} min`);
    assert.equal(result.status, 'ok');
    assert.equal(result.source, 'live');
    assert.equal(result.fetchedAt, m.at(minutes).toISOString());
  }
  // A read-only open (our own sync) changes only `.db-shm`.
  writeFileSync(join(m.stores.cli, 'conversation.db-shm'), 'opened');
  const remembered = await m.fetch(m.at(59));
  assert.equal(m.reads.length, 4);
  assert.equal(remembered.dataAsOf, m.at(30).toISOString());
  assert.deepEqual(remembered.meters, m.reading().meters);
  const record = JSON.parse(readFileSync(m.statePath, 'utf8'));
  assert.deepEqual(Object.keys(record).sort(), ['agyLoginBlocked', 'agyVersion', 'attemptAt', 'desktopFirst',
    'failure', 'failures', 'reading', 'seen', 'version']);
  if (process.platform !== 'win32') assert.equal(statSync(m.statePath).mode & 0o777, 0o600);
});

test('windows that reset while Antigravity sat unused show as recovered', async t => {
  const m = machine(t);
  await m.fetch(m.at(0));
  const afterFiveHour = await m.fetch(m.at(120));
  assert.equal(m.reads.length, 1);
  assert.deepEqual(afterFiveHour.meters, [
    { id: 'gemini-5h', label: '5h', utilization: 0, windowSeconds: 18000 },
    m.reading().meters[1],
  ]);
  assert.equal(afterFiveHour.dataAsOf, new Date(m.T0 + 3_600_000).toISOString());
  const afterWeek = await m.fetch(m.at(4 * 24 * 60));
  assert.deepEqual(afterWeek.meters.map(meter => [meter.utilization, meter.resetsAt]), [[0, undefined], [0, undefined]]);
  assert.equal(afterWeek.dataAsOf, new Date(m.T0 + 3 * 86_400_000).toISOString());

  // Used after the reset: the new window's usage is unknown, so it is left out until the next read.
  const busy = machine(t);
  await busy.fetch(busy.at(0));
  busy.use();
  const unknown = await busy.fetch(busy.at(62), { egressGate: async () => ({ message: 'held back' }) });
  assert.equal(unknown.status, 'unsupported', 'used and due: it would ask now');
  const meanwhile = await busy.fetch(busy.at(3));
  assert.deepEqual(meanwhile.meters, busy.reading().meters, 'before the reset nothing changes');
  busy.answer(options => ({ result: quotaResult({ id: 'antigravity', status: 'retryable_error', fetchedAt: options.now }) }));
  const failed = await busy.fetch(busy.at(63));
  assert.equal(failed.source, 'cache');
  assert.deepEqual(failed.meters, [busy.reading().meters[1]]);
  assert.equal(failed.dataAsOf, new Date(busy.T0 + 3_600_000).toISOString());

  const shown = machine(t);
  await shown.fetch(shown.at(0));
  const recovered = await shown.fetch(shown.at(61));
  assert.equal(recovered.meters[0].utilization, 0);
  shown.use();
  const afterUse = await shown.fetch(shown.at(62), { egressGate: async () => null });
  assert.equal(afterUse.status, 'ok', 'asked again');
  const withinFloor = await shown.fetch(shown.at(63));
  assert.equal(withinFloor.dataAsOf, shown.at(62).toISOString());

  // A window without a reset time is over once its whole length has passed.
  const rolling = machine(t);
  rolling.answer(options => ({ result: quotaResult({ id: 'antigravity', status: 'ok', fetchedAt: options.now,
    meters: [{ id: 'gemini-5h', label: '5h', utilization: 70, windowSeconds: 18000 }] }) }));
  await rolling.fetch(rolling.at(0));
  assert.equal((await rolling.fetch(rolling.at(299))).meters[0].utilization, 70);
  assert.equal((await rolling.fetch(rolling.at(300))).meters[0].utilization, 0);
});

test('a computer where Antigravity was never used asks nothing until a conversation exists', async t => {
  const m = machine(t);
  rmSync(join(m.stores.desktop, 'earlier.db'));
  const never = await m.fetch(m.at(0));
  assert.equal(never.status, 'no_data');
  assert.equal(never.emptyReason, 'noLocalRecord');
  assert.equal(m.reads.length, 0);
  assert.equal(existsSync(m.statePath), false);
  m.use('ide');
  assert.equal((await m.fetch(m.at(1))).status, 'ok');
  assert.equal(m.reads.length, 1);
});

test('Antigravity used through T3 Code counts as use, like the official stores', async t => {
  // An explicit directory list turns T3 discovery off, as it does for sync.
  const previous = process.env.VIBE_USAGE_ANTIGRAVITY_DIRS;
  delete process.env.VIBE_USAGE_ANTIGRAVITY_DIRS;
  t.after(() => {
    if (previous === undefined) delete process.env.VIBE_USAGE_ANTIGRAVITY_DIRS;
    else process.env.VIBE_USAGE_ANTIGRAVITY_DIRS = previous;
  });
  const m = machine(t);
  rmSync(join(m.stores.desktop, 'earlier.db'));
  const officialOnly = antigravityActivity(m.home);
  const t3 = join(m.home, '.t3', 'userdata', 'providers', 'antigravity', 'profile', 'antigravity-acp', 'conversations');
  mkdirSync(t3, { recursive: true });
  // A T3 folder without a conversation changes nothing, and neither does a machine without T3.
  assert.deepEqual(antigravityActivity(m.home), officialOnly);
  assert.equal((await m.fetch(m.at(0))).emptyReason, 'noLocalRecord');
  assert.equal(m.reads.length, 0);
  // Used only through T3 Code: the first read. Here agy asks for sign-in.
  m.answer(options => ({ result: m.reading(options.now), agyUnusable: 'login' }));
  writeFileSync(join(t3, 'session.db'), 'one turn');
  assert.equal((await m.fetch(m.at(1))).status, 'ok');
  assert.equal(m.reads.length, 1);
  // Used again in T3 Code: read again once the 5 minutes are up. T3's store is
  // not agy's own, so agy stays skipped.
  m.answer(options => ({ result: m.reading(options.now) }));
  writeFileSync(join(t3, 'session.db'), 'two turns');
  await m.fetch(m.at(3));
  assert.equal(m.reads.length, 1);
  assert.equal((await m.fetch(m.at(6))).fetchedAt, m.at(6).toISOString());
  assert.equal(m.reads.length, 2);
  assert.equal(m.reads[1].skipAgy, true);
  // Unused since, or only opened read-only by our own sync: answered from the record.
  writeFileSync(join(t3, 'session.db-shm'), 'opened');
  assert.equal((await m.fetch(m.at(30))).dataAsOf, m.at(6).toISOString());
  assert.equal(m.reads.length, 2);
});

test('without T3 stores the fingerprint is the one earlier releases recorded, so upgrading asks nothing', t => {
  const home = mkdtempSync(join(tmpdir(), 'vbu-agy-fingerprint-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const files = { 'antigravity/conversations/a.db': 'abc', 'antigravity/conversations/a.db-wal': '',
    'antigravity/conversations/a.db-shm': 'x', 'antigravity/conversations/notes.json': '{}',
    'antigravity-cli/conversations/b.db': 'hello', 'antigravity-ide/conversations/c.pb': 'pb' };
  for (const [name, body] of Object.entries(files)) {
    const path = join(home, '.gemini', name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
    fs.utimesSync(path, 1795000000, 1795000000);
  }
  // Computed by 0.15.13 and 0.15.14 on the same files.
  assert.deepEqual(antigravityActivity(home), { files: 4,
    all: 'f431a298b217ac15e075099976abacec000b461851c9497e0deae81902cb13fa',
    cli: '3062f9147c5ba835896cbf45fcc94a3339a64ad7455b9dbc55c413127de8042c' });
});

test('failed reads back off from 5 minutes to an hour, with or without use', async t => {
  const m = machine(t);
  m.answer(options => ({ result: quotaResult({ id: 'antigravity', status: 'retryable_error', fetchedAt: options.now }) }));
  let minutes = 0;
  assert.equal((await m.fetch(m.at(minutes))).status, 'retryable_error');
  for (const wait of [5, 10, 20, 40, 60, 60]) {
    const reads = m.reads.length;
    assert.equal((await m.fetch(m.at(minutes + wait - 0.01))).status, 'retryable_error');
    assert.equal(m.reads.length, reads, `before ${wait} min`);
    minutes += wait;
    await m.fetch(m.at(minutes));
    assert.equal(m.reads.length, reads + 1, `after ${wait} min`);
  }
  // Success clears the backoff; from then on only use leads to another read.
  m.answer(options => ({ result: m.reading(options.now) }));
  minutes += 60;
  assert.equal((await m.fetch(m.at(minutes))).status, 'ok');
  const reads = m.reads.length;
  await m.fetch(m.at(minutes + 30));
  assert.equal(m.reads.length, reads);
  m.use();
  await m.fetch(m.at(minutes + 35));
  assert.equal(m.reads.length, reads + 1);
});

test('a failed read keeps the last numbers, marked as not from this read', async t => {
  const m = machine(t);
  await m.fetch(m.at(0));
  m.answer(options => ({ result: quotaResult({ id: 'antigravity', status: 'retryable_error', fetchedAt: options.now }) }));
  m.use();
  for (const minutes of [5, 6]) {
    const result = await m.fetch(m.at(minutes));
    assert.equal(result.status, 'ok');
    assert.equal(result.source, 'cache');
    assert.equal(result.failureReason, 'programNoAnswer');
    assert.equal(result.dataAsOf, m.at(0).toISOString());
    assert.deepEqual(result.meters, m.reading().meters);
  }
  assert.equal(m.reads.length, 2);
});

test('a sign-in failure is remembered and retried only after Antigravity is used again', async t => {
  const m = machine(t);
  m.answer(options => ({ result: quotaResult({ id: 'antigravity', status: 'unauthorized', fetchedAt: options.now }) }));
  assert.equal((await m.fetch(m.at(0))).status, 'unauthorized');
  assert.equal((await m.fetch(m.at(120))).status, 'unauthorized');
  assert.equal(m.reads.length, 1);
  m.use();
  m.answer(options => ({ result: m.reading(options.now) }));
  assert.equal((await m.fetch(m.at(121))).status, 'ok');
  assert.equal(m.reads.length, 2);

  // After a sign-in failure the old numbers may be another account's: never shown again.
  m.answer(options => ({ result: quotaResult({ id: 'antigravity', status: 'unauthorized', fetchedAt: options.now }) }));
  m.use('cli', 'switch.db');
  assert.equal((await m.fetch(m.at(130))).status, 'unauthorized');
  m.answer(options => ({ result: quotaResult({ id: 'antigravity', status: 'retryable_error', fetchedAt: options.now }) }));
  m.use('cli', 'other-account.db');
  assert.equal((await m.fetch(m.at(140))).status, 'retryable_error');
});

test('agy is skipped after it asked for sign-in until agy itself is used or replaced', async t => {
  const m = machine(t);
  const memo = { binary: 'fixture build', supported: true };
  m.answer(options => ({ result: m.reading(options.now), agyUnusable: 'login', agyVersion: memo }));
  await m.fetch(m.at(0));
  m.answer(options => ({ result: m.reading(options.now) }));
  m.use('desktop');
  await m.fetch(m.at(5));
  assert.equal(m.reads.at(-1).skipAgy, true);
  assert.equal(m.reads.at(-1).agyLoggedOut, true);
  assert.deepEqual(m.reads.at(-1).agyVersion, memo);
  m.use('desktop', 'second.db');
  await m.fetch(m.at(10));
  assert.equal(m.reads.at(-1).skipAgy, true);
  m.use('cli');
  await m.fetch(m.at(15));
  assert.equal(m.reads.at(-1).skipAgy, false);

  m.answer(options => ({ result: m.reading(options.now), agyUnusable: 'login' }));
  m.use('cli', 'again.db');
  await m.fetch(m.at(20));
  const replaced = join(m.home, 'agy-copy');
  copyFileSync(process.execPath, replaced);
  fs.chmodSync(replaced, 0o755);
  m.use('desktop', 'third.db');
  await m.fetch(m.at(25), { environment: { ...m.environment, ANTIGRAVITY_CLI_PATH: replaced } });
  assert.equal(m.reads.at(-1).skipAgy, false);

  // A hang in a round that still read the quota retires agy too, but is not remembered as a
  // sign-in answer, and a later failure keeps the numbers.
  m.answer(options => ({ result: m.reading(options.now), agyUnusable: 'hang' }));
  m.use('desktop', 'fourth.db');
  assert.equal((await m.fetch(m.at(30))).source, 'live');
  m.answer(options => ({ result: quotaResult({ id: 'antigravity', status: 'retryable_error', fetchedAt: options.now }) }));
  m.use('desktop', 'fifth.db');
  const next = await m.fetch(m.at(35));
  assert.equal(m.reads.at(-1).skipAgy, true);
  assert.equal(m.reads.at(-1).agyLoggedOut, false);
  assert.equal(next.status, 'ok');
  assert.equal(next.source, 'cache');
});

test('a round that could try nothing neither counts as an attempt nor lengthens the backoff', async t => {
  const m = machine(t);
  await m.fetch(m.at(0));
  m.use();
  // agy hung as often as it is asked in a row; nothing else to ask on this machine.
  m.answer(options => ({ result: quotaResult({ id: 'antigravity', status: 'retryable_error', fetchedAt: options.now }),
    agyUnusable: 'hang' }));
  for (const minutes of [5, 10, 20]) {
    await m.fetch(m.at(minutes));
    assert.equal(m.reads.at(-1).skipAgy, false);
  }
  m.answer(options => ({ result: quotaResult({ id: 'antigravity', status: 'retryable_error', fetchedAt: options.now }),
    tried: false }));
  for (const minutes of [40, 50, 80, 120]) {
    const result = await m.fetch(m.at(minutes));
    assert.equal(result.source, 'cache');
    assert.equal(m.reads.at(-1).skipAgy, true);
  }
  const record = JSON.parse(readFileSync(m.statePath, 'utf8'));
  assert.equal(record.failures, 3);
  assert.equal(record.attemptAt, m.at(20).toISOString());
  // Back online and agy used again: asked at once, not an hour later.
  m.answer(options => ({ result: m.reading(options.now) }));
  m.use('cli', 'back.db');
  const back = await m.fetch(m.at(121));
  assert.equal(m.reads.at(-1).skipAgy, false);
  assert.equal(back.source, 'live');

  // agy signed out, the desktop read worked, then the desktop was used and closed: nothing
  // can be tried, and the card says so instead of passing the old numbers off as current.
  const signedOut = machine(t);
  signedOut.answer(options => ({ result: signedOut.reading(options.now), agyUnusable: 'login' }));
  await signedOut.fetch(signedOut.at(0));
  signedOut.use('desktop');
  signedOut.answer(options => ({ result: quotaResult({ id: 'antigravity', status: 'unauthorized', fetchedAt: options.now }),
    tried: false }));
  assert.equal((await signedOut.fetch(signedOut.at(5))).status, 'unauthorized');
  const hungOnly = machine(t);
  await hungOnly.fetch(hungOnly.at(0));
  hungOnly.use('desktop');
  hungOnly.answer(options => ({ result: quotaResult({ id: 'antigravity', status: 'retryable_error', fetchedAt: options.now }),
    tried: false }));
  const stale = await hungOnly.fetch(hungOnly.at(5));
  assert.equal(stale.status, 'ok');
  assert.equal(stale.source, 'cache', 'marked as not from this read');

  // Through the real read: agy retired and no desktop installed tries nothing.
  const read = install(t, { desktop: false });
  const idle = await read({ skipAgy: true });
  assert.equal(idle.tried, false);
  assert.deepEqual(idle.calls, []);
  assert.equal((await read()).tried, true);
});

/** Whole rounds on one Windows machine: real record, backoff and read; only launches, requests and the clock are fake. */
function rounds(t, { desktop = true } = {}) {
  const m = machine(t);
  const environment = { ...m.environment, LOCALAPPDATA: m.home };
  const [engine] = antigravityDesktopPaths(environment, m.home, 'win32');
  const packageJson = join(dirname(engine), '..', 'app', 'package.json');
  if (desktop) {
    for (const [path, body] of [[engine, ''], [packageJson, '{"version":"2.42.0"}']]) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, body);
    }
  }
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const r = { ...m, packageJson, usageMs: Infinity, engine: { status: 503 }, engineMs: 0, running: [], calls: [] };
  r.fetch = async minutes => {
    elapsed = 0;
    r.calls = [];
    const result = await fetchAntigravityQuota({
      environment, home: m.home, platform: 'win32', now: m.at(minutes),
      discoverImpl: async () => structuredClone(r.running),
      commandImpl: async (_, args, { timeoutMs }) => {
        if (args[0] === '--version') return output('1.5.14');
        r.calls.push('agy');
        elapsed += Math.min(r.usageMs, timeoutMs);
        if (r.login) throw new LoginRequired();
        if (r.usageMs > timeoutMs) throw new TimedOut();
        return r.fails ? output('', 1) : output(JSON.stringify(usage));
      },
      sessionImpl: async (_, callback, { timeoutMs }) => {
        r.calls.push('engine');
        elapsed += Math.min(r.engineMs, timeoutMs);
        if (r.engineMs > timeoutMs) throw new TimedOut();
        const meters = await callback({ port: 1235, token: 'engine-token' });
        if (!meters) throw new TimedOut();
        return meters;
      },
      requestImpl: async ({ port }) => (port === 1235 ? r.engine : { status: 404 }),
    });
    assert.ok(elapsed <= 20000, `${elapsed}ms`);
    return result;
  };
  // A client that asks every 5 minutes: at which minutes each program was started.
  r.poll = async (from, to) => {
    const started = { agy: [], engine: [] };
    for (let minutes = from; minutes <= to; minutes += 5) {
      await r.fetch(minutes);
      for (const name of r.calls) started[name].push(minutes);
    }
    return started;
  };
  return r;
}

test('an agy that keeps hanging is asked three times in a row at most, inside the usual backoff (#292)', async t => {
  // With a desktop, every retry waits until the desktop alone could not read either.
  const both = rounds(t);
  assert.deepEqual(await both.poll(0, 300), { agy: [0, 15, 75], engine: [5, 35, 135, 195, 255] });
  // agy used again: it is asked again, and the count starts over.
  both.use('cli');
  assert.deepEqual((await both.poll(305, 700)).agy, [315, 435, 555]);

  const cliOnly = rounds(t, { desktop: false });
  assert.deepEqual(await cliOnly.poll(0, 600), { agy: [0, 5, 15], engine: [] });

  // A desktop that answers in its turn: agy is left alone, however long the desktop keeps working.
  const covered = rounds(t);
  covered.engine = rpc;
  assert.equal((await covered.fetch(0)).status, 'retryable_error');
  for (let minutes = 5; minutes <= 60; minutes += 5) {
    const result = await covered.fetch(minutes);
    assert.equal(result.status, 'ok');
    assert.equal(result.source, 'live');
    assert.ok(!covered.calls.includes('agy'));
    covered.use('desktop', `chat-${minutes}.db`);
  }
});

test('an agy that asked for sign-in is never retried by time alone (#292)', async t => {
  for (const desktop of [true, false]) {
    const r = rounds(t, { desktop });
    r.login = true;
    r.usageMs = 1000;
    // Without a desktop nothing is asked until Antigravity is used; with a failing one only the desktop is.
    assert.deepEqual((await r.poll(0, 600)).agy, [0]);
    r.use('desktop');
    assert.deepEqual((await r.poll(605, 1200)).agy, []);
    const { agyLoginBlocked } = JSON.parse(readFileSync(r.statePath, 'utf8'));
    assert.equal(agyLoginBlocked.reason, 'login');
  }
});

test('one slow /usage does not keep the quota away: the next chance reads it with all the time there is (#292)', async t => {
  for (const [desktop, recovered] of [[true, 15], [false, 5]]) {
    const r = rounds(t, { desktop });
    assert.equal((await r.fetch(0)).status, 'retryable_error');
    // Slow, not stuck. A desktop that opened meanwhile but has no quota service takes nothing away from the retry.
    r.usageMs = 14000;
    r.running = [{ pid: '7', token: 'running-token', ports: [1111] }];
    for (let minutes = 1; minutes < recovered; minutes += 1) {
      assert.equal((await r.fetch(minutes)).status, 'retryable_error');
      assert.ok(!r.calls.includes('agy'), `${minutes} min`);
    }
    const result = await r.fetch(recovered);
    assert.deepEqual(r.calls, ['agy']);
    assert.equal(result.status, 'ok');
    assert.equal(result.source, 'live');
    assert.deepEqual(result.meters, usageMeters);
    const record = JSON.parse(readFileSync(r.statePath, 'utf8'));
    assert.equal(record.agyLoginBlocked, null);
    assert.equal(record.failures, 0);
  }
});

test('a desktop engine that got no time goes first in the next round, whatever agy does (#292)', async t => {
  // One launch per round, in the rounds the backoff allows anyway.
  const turns = { agy: [0, 15, 75, 195], engine: [5, 35, 135] };

  // An agy that fails late is not a timeout, so nothing retires it.
  const failing = rounds(t);
  Object.assign(failing, { usageMs: 15000, fails: true });
  assert.deepEqual(await failing.poll(0, 195), turns);

  // An agy that is used between the rounds gets out of its block every time.
  const used = rounds(t);
  const started = { agy: [], engine: [] };
  for (let minutes = 0; minutes <= 195; minutes += 5) {
    used.use('cli');
    const { agy, engine } = await used.poll(minutes, minutes);
    started.agy.push(...agy);
    started.engine.push(...engine);
  }
  assert.deepEqual(started, turns);

  // The desktop's turn is over once it was started, also when it answers.
  const working = rounds(t);
  Object.assign(working, { usageMs: 15000, fails: true, engine: rpc });
  assert.equal((await working.fetch(0)).status, 'retryable_error');
  const read = await working.fetch(5);
  assert.deepEqual([working.calls, read.status, read.source], [['engine'], 'ok', 'live']);
  working.use('desktop');
  Object.assign(working, { usageMs: 9000, fails: false });
  assert.equal((await working.fetch(10)).status, 'ok');
  assert.deepEqual(working.calls, ['agy']);
});

test('a desktop engine that agy left too little time goes first in the next round too (#292)', async t => {
  // The engine starts with 3.9 s of its 5 s, needs 4 s, and agy's failure retires nothing.
  const r = rounds(t);
  Object.assign(r, { usageMs: 13000, fails: true, engine: rpc, engineMs: 4000 });
  assert.equal((await r.fetch(0)).status, 'retryable_error');
  assert.deepEqual(r.calls, ['agy', 'engine']);
  const read = await r.fetch(5);
  assert.deepEqual([r.calls, read.status, read.source], [['engine'], 'ok', 'live']);
  // An engine that fails with its full share is owed nothing: agy is asked again.
  r.use('desktop');
  Object.assign(r, { engine: { status: 503 } });
  await r.fetch(10);
  assert.deepEqual(r.calls, ['agy', 'engine']);
  await r.fetch(15);
  assert.deepEqual(r.calls, ['engine']);
  Object.assign(r, { usageMs: 9000, fails: false });
  assert.equal((await r.fetch(25)).status, 'ok');
  assert.deepEqual(r.calls, ['agy']);
});

test('a late agy sign-in answer is not hidden by a desktop that never started (#292)', async t => {
  for (const [store, next] of [['cli', 'agy'], ['desktop', 'engine']]) {
    const r = rounds(t);
    r.usageMs = 9000;
    assert.equal((await r.fetch(0)).status, 'ok');
    r.use('desktop');
    Object.assign(r, { usageMs: 15000, login: true });
    const result = await r.fetch(5);
    assert.deepEqual([r.calls, result.status, result.meters], [['agy'], 'unauthorized', []]);
    // Asked again only after use: agy when agy was used (it has an account again), else the desktop.
    assert.deepEqual(await r.poll(10, 60), { agy: [], engine: [] });
    Object.assign(r, { usageMs: 9000, login: false, engine: rpc });
    r.use(store, 'later.db');
    assert.equal((await r.fetch(65)).status, 'ok');
    assert.deepEqual(r.calls, [next]);
  }
});

test('a signed-out desktop takes nothing away from an agy that only failed or hung (#296)', async t => {
  // One failed /usage: the last numbers stay, and agy is asked again without any use.
  const failing = Object.assign(rounds(t), { engine: signedOut, usageMs: 1000 });
  assert.equal((await failing.fetch(0)).status, 'ok');
  failing.use('desktop');
  failing.fails = true;
  const kept = await failing.fetch(5);
  assert.deepEqual(failing.calls, ['agy', 'engine']);
  // The 5-hour window of the sample is over by now.
  assert.deepEqual([kept.status, kept.source, kept.meters.map(meter => meter.id)], ['ok', 'cache', ['gemini-weekly']]);
  failing.fails = false;
  const recovered = await failing.fetch(10);
  assert.deepEqual([failing.calls, recovered.status, recovered.source], [['agy'], 'ok', 'live']);

  // A late failure leaves the engine 3.9 s of its 5 s: it answered, so it is owed no turn.
  const late = Object.assign(rounds(t), { engine: signedOut, usageMs: 13000, fails: true });
  for (const minutes of [0, 5]) {
    assert.equal((await late.fetch(minutes)).status, 'retryable_error');
    assert.deepEqual(late.calls, ['agy', 'engine']);
  }

  // A hang: the desktop has its turn, then agy its usual retries.
  const hanging = Object.assign(rounds(t), { engine: signedOut });
  assert.deepEqual(await hanging.poll(0, 5), { agy: [0], engine: [5] });
  assert.equal((await hanging.fetch(6)).status, 'retryable_error');
  assert.deepEqual(await hanging.poll(10, 70), { agy: [15], engine: [35] });
  hanging.usageMs = 14000;
  const answered = await hanging.fetch(75);
  assert.deepEqual([hanging.calls, answered.status, answered.source], [['agy'], 'ok', 'live']);
});

test('agy and the desktop both signed out ask for sign-in, also when agy said so earlier (#296)', async t => {
  const r = Object.assign(rounds(t), { engine: signedOut, usageMs: 1000, login: true });
  const first = await r.fetch(0);
  assert.deepEqual([r.calls, first.status, first.meters], [['agy', 'engine'], 'unauthorized', []]);
  assert.deepEqual(await r.poll(5, 60), { agy: [], engine: [] });
  r.use('desktop');
  const later = await r.fetch(65);
  assert.deepEqual([r.calls, later.status], [['engine'], 'unauthorized']);
});

test('a desktop that cannot be asked gives its turn back to agy (#292)', async t => {
  // No engine starts without a readable version, and here no desktop is running. Either agy timed
  // out and waits for the desktop's turn, or it failed late and the engine is owed a turn.
  for (const first of [{ usageMs: Infinity }, { usageMs: 15000, fails: true }]) {
    const r = Object.assign(rounds(t), first);
    assert.equal((await r.fetch(0)).status, 'retryable_error');
    rmSync(r.packageJson);
    assert.equal((await r.fetch(5)).status, 'retryable_error');
    assert.deepEqual(r.calls, []);
    Object.assign(r, { usageMs: 9000, fails: false });
    assert.equal((await r.fetch(10)).status, 'ok');
    assert.deepEqual(r.calls, ['agy']);
  }
});

test('a machine an earlier release left without agy after a timeout recovers by itself (#292)', async t => {
  const r = rounds(t);
  r.usageMs = 9400;
  const { cli, all } = antigravityActivity(r.home);
  const stat = statSync(process.execPath);
  const record = { version: 1, reading: null, seen: all, attemptAt: r.at(0).toISOString(), failures: 6, failure: 'retryable',
    agyVersion: null,
    agyLoginBlocked: { cli, binary: `${process.execPath}\0${stat.size}\0${stat.mtimeMs}`, reason: 'hang' } };
  mkdirSync(dirname(r.statePath), { recursive: true });
  writeFileSync(r.statePath, JSON.stringify(record));
  assert.equal((await r.fetch(59)).status, 'retryable_error');
  assert.deepEqual(r.calls, [], 'the hour of backoff still counts');
  assert.equal((await r.fetch(60)).status, 'ok');
  assert.deepEqual(r.calls, ['agy']);

  // The desktop has been answering for it since: agy stays retired.
  writeFileSync(r.statePath, JSON.stringify({ ...record, failures: 0, failure: null }));
  r.engine = rpc;
  assert.equal((await r.fetch(120)).status, 'ok');
  assert.deepEqual(r.calls, ['engine']);
});

test('the egress check runs only when Google would be asked, and a pause records no attempt', async t => {
  const m = machine(t);
  const checks = [];
  const pause = { message: 'Paused', pauseReason: 'egressRegionUnsupported', region: 'CN' };
  let paused = pause;
  const egressGate = async () => { checks.push(paused); return paused; };
  const first = await m.fetch(m.at(0), { egressGate });
  assert.equal(first.status, 'unsupported');
  assert.equal(m.reads.length, 0);
  assert.equal(existsSync(m.statePath), false);
  paused = null;
  assert.equal((await m.fetch(m.at(1), { egressGate })).status, 'ok');
  assert.equal(m.reads.length, 1);
  await m.fetch(m.at(2), { egressGate });
  assert.equal(checks.length, 2, 'an answer from the record checks nothing');
});

test('nothing is asked when the attempt cannot be recorded', async t => {
  const m = machine(t);
  const file = join(m.home, 'not-a-directory');
  writeFileSync(file, '');
  const result = await m.fetch(m.at(0), { environment: { ...m.environment, VIBE_USAGE_QUOTA_CACHE_DIR: file } });
  assert.equal(m.reads.length, 0);
  assert.equal(result.status, 'retryable_error');
  assert.equal(result.failureReason, 'programNoAnswer');
});

test('a window that ended after use is omitted while the next read is waiting', async t => {
  const m = machine(t);
  m.answer(({ now }) => ({ result: quotaResult({ id: 'antigravity', status: 'ok', fetchedAt: now,
    meters: [{ id: 'short', label: '5h', utilization: 25, resetsAt: m.at(1).toISOString() }] }) }));
  await m.fetch(m.at(0));
  m.use();
  const result = await m.fetch(m.at(2));
  assert.equal(result.status, 'no_data');
  assert.equal(result.emptyReason, 'periodEnded');
  assert.equal(m.reads.length, 1);
});

test('two processes at the same moment ask only once', async t => {
  const m = machine(t);
  m.answer(async options => { await delay(50); return { result: m.reading(options.now) }; });
  const [one, two] = await Promise.all([m.fetch(m.at(0)), m.fetch(m.at(0))]);
  assert.equal(m.reads.length, 1);
  assert.deepEqual([one.status, two.status].sort(), ['no_data', 'ok']);
  assert.equal([one, two].find(result => result.status === 'no_data').emptyReason, 'noLocalRecord');
  // Also while the egress check keeps both waiting before the attempt is recorded.
  m.use();
  const egressGate = async () => { await delay(20); return null; };
  await Promise.all([m.fetch(m.at(10), { egressGate }), m.fetch(m.at(10), { egressGate })]);
  assert.equal(m.reads.length, 2);
});

test('a clock set back, a corrupt record or a missing installation do not block or fake a read', async t => {
  const m = machine(t);
  await m.fetch(m.at(60));
  m.use();
  await m.fetch(m.at(0));
  assert.equal(m.reads.length, 2);
  for (const content of ['{', '[]', JSON.stringify({ version: 99, attemptAt: m.at(0).toISOString() }),
    JSON.stringify({ version: 1, reading: { readAt: 'never', meters: [] }, failures: -3, failure: 'odd' })]) {
    writeFileSync(m.statePath, content);
    await m.fetch(m.at(1));
  }
  assert.equal(m.reads.length, 6);
  const missing = await m.fetch(m.at(2), { environment: { PATH: '', VIBE_USAGE_QUOTA_CACHE_DIR: join(m.home, 'other') } });
  assert.equal(missing.status, 'missing_credentials');
  assert.equal(existsSync(join(m.home, 'other')), false);
});

test('the registry passes the reading through without its own cache', async t => {
  const m = machine(t);
  const options = { environment: m.environment, home: m.home, platform: 'linux', now: m.at(0),
    egressPause: async () => null, readImpl: async ({ now }) => ({ result: m.reading(now) }) };
  const { products: [result] } = await fetchQuotaProducts(['antigravity'], options);
  assert.equal(result.status, 'ok');
  assert.equal(result.cacheScope, undefined);
  assert.equal(existsSync(join(m.home, 'quota', 'quota-cache.json')), false);
  assert.ok(existsSync(m.statePath));
});

test('the registry isolates a thrown provider error and returns only its fixed reason', async t => {
  const m = machine(t);
  const { products: [failed, grok] } = await fetchQuotaProducts(['antigravity', 'grok'], {
    environment: m.environment, home: m.home, platform: 'linux', now: m.at(0),
    activityImpl: () => { throw new Error('private vendor details'); },
    egressPause: () => assert.fail('unexpected check'),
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

test('a desktop engine that opens only an HTTP port is read, and its last answer tells a missing sign-in (#296)', async t => {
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
    // Time runs out on the fourth question: the answer before it still counts.
    [[signedOut, signedOut, signedOut, null], 'unauthorized'],
  ].map(async ([answers, expected]) => {
    let questions = 0;
    const { result, desktopOwed } = await readAntigravityQuota({
      environment, platform: 'win32', desktop, discoverImpl: async () => [],
      sessionImpl: (binary, callback, options) => withAntigravitySession(binary, callback, {
        ...options, timeoutMs: 4000,
        spawnImpl: (_, args, spawnOptions) => spawn(process.execPath,
          ['-e', engine, '--', JSON.stringify(answers), ...args], spawnOptions),
      }),
      requestImpl: endpoint => { questions += 1; return requestAntigravityQuota(endpoint); },
    });
    assert.equal(result.status, expected, JSON.stringify(answers));
    assert.deepEqual(result.meters.map(meter => meter.id), expected === 'ok' ? ['gemini-5h'] : []);
    assert.equal(desktopOwed, false);
    // Each question makes the engine ask Google: 0.3, 0.6, 1.2, then 2 s apart, so four fit into 4 s.
    assert.ok(questions <= 4, `${questions} questions: ${JSON.stringify(answers)}`);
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
  test('the quota CLI asks agy once, answers from its record until agy is used again, and never opens a browser', t => {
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
      const used = join(home, '.gemini', 'antigravity-cli', 'conversations');
      mkdirSync(used, { recursive: true });
      writeFileSync(join(used, 'earlier.db'), 'used before');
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
    const again = ok.run().products[0];
    assert.equal(again.status, 'ok');
    assert.equal(again.dataAsOf, first.products[0].dataAsOf);
    assert.equal(ok.calls(), 'version usage ');
    writeFileSync(join(ok.home, '.gemini', 'antigravity-cli', 'conversations', 'session.db'), 'used');
    ok.run();
    assert.equal(ok.calls(), 'version usage ', 'used, but within 5 minutes');
    const record = JSON.parse(readFileSync(ok.record, 'utf8'));
    record.attemptAt = new Date(Date.now() - 6 * 60_000).toISOString();
    writeFileSync(ok.record, JSON.stringify(record));
    assert.equal(ok.run().products[0].status, 'ok');
    assert.equal(ok.calls(), 'version usage usage ');
    assert.equal(existsSync(join(ok.home, '.vibe-usage', 'quota-cache.json')), false);
    assert.equal(existsSync(join(ok.home, '.gemini', 'antigravity')), false);

    for (const mode of ['login', 'browser']) {
      const signedOut = machineFor(mode);
      assert.equal(signedOut.run().products[0].status, 'unauthorized');
      assert.equal(signedOut.run().products[0].status, 'unauthorized');
      assert.equal(signedOut.calls(), 'version usage ');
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
