// The npx-mode background service as an alarm clock: which processes take that
// path, the sync processes it starts, and what it does when a version fails,
// hangs or disappears. Runs copies of this package under made-up versions
// against a server on loopback, in temporary homes; no service is installed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkDue, compareVersions, DAEMON_PROTOCOL, newestCli, nodeSatisfies, readSyncReport, syncReport } from '../src/daemon-cli.js';
import { createLauncher, findNode, isAutoUpdatingService } from '../src/daemon-launcher.js';
import { daemonLoop } from '../src/daemon.js';
import {
  generateLaunchdPlist, generateSystemdUnit, generateWindowsTaskCmd, latestNpxFromText, parseWindowsTaskInvocation,
  windowsDaemonProcessExpression,
} from '../src/daemon-service.js';
import { daemonHome, fakeRegistry, fakeServer, packPackage, writePackage, writePrepared } from '../test-support/daemon-packages.js';
import { handEditedUnits } from './fixtures/service-units.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIN = join(ROOT, 'bin', 'vibe-usage.js');
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const npxPackage = root => join(root, 'npm', '_npx', 'abc', 'node_modules', '@vibe-cafe', 'vibe-usage');

/** A home whose npx copy is `own`, a server, a registry and the launcher of the service, on a clock the test moves. */
async function service(t, own = '0.90.0', options = {}) {
  const server = await fakeServer(t);
  const registry = await fakeRegistry(t);
  const home = daemonHome(t, { apiUrl: server.url });
  const ownRoot = writePackage(npxPackage(home.root), own, options);
  const env = { ...home.env, VIBE_USAGE_DAEMON_REGISTRY: registry.url };
  const clock = { now: Date.now() };
  const lines = [];
  // The last resorts, only counted: the check would read this process's own home and ask the real registry.
  const inProcess = { runs: 0, checks: [] };
  const launcher = createLauncher({
    syncInProcess: async () => { inProcess.runs += 1; }, checkInProcess: async options => { inProcess.checks.push(options); }, ownVersion: own, ownRoot, dir: home.dir, switchFile: home.switchFile,
    env, now: () => clock.now, node: () => process.execPath, log: line => lines.push(line), ...options.launcher,
  });
  let tokens = 0;
  return {
    ...home, server, registry, ownRoot, env, clock, lines, inProcess, launcher,
    /** One round with new usage: the versions that ran, or the error the loop gets. */
    round: async () => {
      env.TEST_TOKENS = String(tokens += 1);
      const error = await launcher.sync().then(() => null, err => err);
      return error ?? home.trace().map(({ version }) => version);
    },
    /** `version` becomes the registry's latest. */
    release: (version, packageOptions, manifest) => {
      const root = writePackage(join(home.root, 'releases', version), version, packageOptions);
      registry.latest = { version, bytes: packPackage(root), manifest };
    },
  };
}

// ---- Contract ----

test('the protocol between a service and the sync processes it starts never changes', () => {
  // A service keeps the release it was started with for weeks: these literals
  // are what the ones already running send and expect. Do not update them.
  assert.equal(DAEMON_PROTOCOL, 1);
  assert.deepEqual(syncReport('ok', false), { protocol: 1, result: 'ok', proxyTrouble: false });
  assert.deepEqual(syncReport('failed', true), { protocol: 1, result: 'failed', proxyTrouble: true });
  assert.deepEqual(readSyncReport({ protocol: 1, result: 'unauthorized', proxyTrouble: true, later: 'field' }),
    { result: 'unauthorized', proxyTrouble: true });
  for (const other of [null, undefined, 'ok', {}, { protocol: 2, result: 'ok' }, { protocol: 1, result: 'done' }]) {
    assert.equal(readSyncReport(other), null);
  }
});

test('the hidden commands: --probe answers without config, files or network; the others need the service', t => {
  const home = daemonHome(t);
  rmSync(home.config, { recursive: true });
  const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  // A system proxy that cannot be read and a dead registry: nothing may ask either.
  const env = { ...home.env, VIBE_USAGE_SYSTEM_PROXY: '1' };
  const run = (...args) => spawnSync(process.execPath, [BIN, 'daemon', ...args], { env, encoding: 'utf8' });
  const probe = run('run-once', '--probe');
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(probe.stdout, `${JSON.stringify({ protocol: 1, version })}\n`);
  for (const command of ['run-once', 'check-update']) {
    const byHand = run(command);
    assert.equal(byHand.status, 1);
    assert.match(byHand.stderr, /这条命令由后台服务自己调用，不用手动运行/);
    assert.equal(byHand.stdout, '');
  }
  assert.equal(existsSync(home.config), false, 'nothing was written');
  assert.doesNotMatch(spawnSync(process.execPath, [BIN, 'help', '--all'], { env, encoding: 'utf8' }).stdout, /run-once|check-update/);
});

test('Windows `daemon stop`, also an older one, matches the processes the service starts', () => {
  const invocation = parseWindowsTaskInvocation(generateWindowsTaskCmd('C:\\nodejs\\node.exe', 'x', undefined, {},
    { mode: 'npx', npxPath: 'C:\\nodejs\\npx.cmd', nodeDir: 'C:\\nodejs' }));
  const [, runtime, pattern] = /ExecutablePath -ieq '([^']+)' -and \$_\.CommandLine -like '([^']+)'/.exec(windowsDaemonProcessExpression(invocation));
  // They run `process.execPath`, which is the registered runtime.
  assert.equal(runtime, 'C:\\nodejs\\node.exe');
  assert.doesNotMatch(pattern, /[[\]?]/, 'only * to translate');
  const like = new RegExp(`^${pattern.split('*').map(text => text.replace(/[.\\]/g, '\\$&')).join('.*')}$`, 'i');
  for (const other of ['C:\\x\\bin\\vibe-usage.js sync',
    // The npx around a `daemon restart`, which has to live until that is done.
    '"C:\\nodejs\\node_modules\\npm\\bin\\npx-cli.js" --yes @vibe-cafe/vibe-usage daemon restart']) {
    assert.doesNotMatch(`C:\\nodejs\\node.exe ${other}`, like);
  }
  for (const args of ['run-once', 'run-once --probe', 'check-update', 'check-update --now']) {
    const line = `C:\\nodejs\\node.exe C:\\Users\\a\\.vibe-usage\\daemon-cli\\0.91.0\\package\\bin\\vibe-usage.js daemon ${args}`;
    assert.match(line, like);
  }
});

// ---- Who takes this path ----

test('only the service registered as npx @latest starts versions of its own', () => {
  const yes = {
    versions: { node: '22.0.0' }, stdout: { isTTY: undefined }, env: { NODE_ENV: 'production' },
    root: '/home/a/.npm/_npx/abc/node_modules/@vibe-cafe/vibe-usage', version: '0.90.0', registeredNpx: () => '/usr/bin/npx',
  };
  assert.equal(isAutoUpdatingService(yes), true);
  assert.equal(isAutoUpdatingService({ ...yes, root: 'C:\\Users\\a\\AppData\\Local\\npm-cache\\_npx\\abc\\node_modules\\@vibe-cafe\\vibe-usage' }), true);
  for (const [why, change] of Object.entries({
    'a terminal': { stdout: { isTTY: true } },
    'no NODE_ENV': { env: {} },
    'a global install': { root: '/usr/local/lib/node_modules/@vibe-cafe/vibe-usage' },
    'another or no registration': { registeredNpx: () => null },
    Bun: { versions: { node: '22.0.0', bun: '1.3.0' } },
    'a prerelease': { version: '0.90.0-beta.1' },
  })) assert.equal(isAutoUpdatingService({ ...yes, ...change }), false, why);
});

test('a registration counts only in the form `daemon install` writes, with @latest', () => {
  const launcher = { mode: 'npx', npxPath: '/opt/bin/npx', nodeDir: '/opt/bin' };
  const args = ['/opt/bin/node', '/x/bin.js', undefined, {}];
  assert.equal(latestNpxFromText('launchd', generateLaunchdPlist(...args, launcher)), '/opt/bin/npx');
  assert.equal(latestNpxFromText('systemd', generateSystemdUnit(...args, launcher)), '/opt/bin/npx');
  const cmd = generateWindowsTaskCmd('C:\\n\\node.exe', 'x', undefined, {}, { mode: 'npx', npxPath: 'C:\\n\\npx.cmd', nodeDir: 'C:\\n' });
  assert.equal(latestNpxFromText('taskscheduler', cmd), 'C:\\n\\npx.cmd');

  assert.equal(latestNpxFromText('taskscheduler', cmd.replace('@latest', '@0.15.0')), null);
  assert.equal(latestNpxFromText('taskscheduler', cmd.replace('@latest daemon', '@latest daemon --extra-codex-home C:\\c')), null);
  assert.equal(latestNpxFromText('launchd', generateLaunchdPlist(...args)), null);
  assert.equal(latestNpxFromText('systemd', generateSystemdUnit(...args)), null);
  assert.equal(latestNpxFromText('taskscheduler', generateWindowsTaskCmd('C:\\n\\node.exe', 'C:\\x\\bin.js', undefined, {})), null);
  const edited = handEditedUnits({ node: '/opt/bin/node', script: '/x/bin.js', npx: '/opt/bin/npx', spacedScript: '/x y/bin.js', goneScript: '/gone.js' });
  for (const plat of ['launchd', 'systemd']) {
    for (const [name, text] of Object.entries(edited[plat])) assert.equal(latestNpxFromText(plat, text), null, `${plat}: ${name}`);
  }
});

const servicePlatform = { darwin: 'launchd', win32: 'taskscheduler' }[process.platform]
  ?? (process.platform === 'linux' && existsSync('/run/systemd/system') ? 'systemd' : null);

/** Runs `<root>/bin/vibe-usage.js daemon` until its first sync; what that sync saw. */
async function firstSync(t, home, root, { args = [], env = {} } = {}) {
  const daemon = spawn(process.execPath, [join(root, 'bin', 'vibe-usage.js'), 'daemon', ...args],
    { env: { ...home.env, NODE_ENV: 'production', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [daemon.stdout, daemon.stderr]) stream.on('data', chunk => { output += chunk; });
  t.after(() => daemon.kill('SIGKILL'));
  for (let i = 0; i < 300 && !existsSync(home.env.TEST_TRACE); i += 1) await new Promise(resolve => setTimeout(resolve, 100));
  const [seen] = home.trace();
  daemon.kill('SIGKILL');
  await new Promise(resolve => (daemon.exitCode ?? daemon.signalCode) === null ? daemon.once('close', resolve) : resolve());
  return { seen, daemon, output };
}

test('the real command: a registered npx service syncs in another process, every other one in its own', { skip: !servicePlatform }, async t => {
  const home = daemonHome(t, { apiUrl: (await fakeServer(t)).url });
  const npx = join(home.root, 'node', process.platform === 'win32' ? 'npx.cmd' : 'npx');
  const register = (spec = '@vibe-cafe/vibe-usage@latest') => {
    const args = [process.execPath, 'x', undefined, {}, { mode: 'npx', npxPath: npx, nodeDir: dirname(npx) }];
    const [file, text] = {
      launchd: () => ['Library/LaunchAgents/ai.vibecafe.vibe-usage.plist', generateLaunchdPlist(...args)],
      systemd: () => ['.config/systemd/user/vibe-usage.service', generateSystemdUnit(...args)],
      taskscheduler: () => ['.vibe-usage/daemon-task.cmd', generateWindowsTaskCmd(...args)],
    }[servicePlatform]();
    home.writeFile(file, text.replace('@vibe-cafe/vibe-usage@latest', spec));
  };
  const cached = writePackage(npxPackage(home.root), '0.90.0');
  const installed = writePackage(join(home.root, 'lib', 'node_modules', '@vibe-cafe', 'vibe-usage'), '0.90.0');

  register();
  const auto = await firstSync(t, home, cached);
  assert.deepEqual(auto.seen.args, ['daemon', 'run-once'], auto.output);
  assert.equal(auto.seen.ppid, auto.daemon.pid);
  assert.match(auto.output, /daemon started \(sync every 30m, Ctrl\+C to stop\)/);

  const codexHome = join(home.root, 'codex');
  home.writeFile('codex/sessions/.keep', '');
  // A higher prepared version would show at once that the new path was taken.
  writePrepared(home.dir, '0.91.0');
  for (const [why, root, options, spec] of [
    ['a global install', installed, {}],
    ['no NODE_ENV', cached, { env: { NODE_ENV: '' } }],
    ['--extra-codex-home', cached, { args: ['--extra-codex-home', codexHome] }],
    ['a pinned version', cached, {}, '@vibe-cafe/vibe-usage@0.90.0'],
  ]) {
    register(spec);
    const { seen, daemon, output } = await firstSync(t, home, root, options);
    assert.deepEqual([seen?.version, seen?.pid], ['0.90.0', daemon.pid], `${why}: ${output}`);
  }
  assert.equal(existsSync(join(home.dir, 'check.json')), false, 'no check was made');
});

// ---- Versions ----

test('versions compare by number, and only complete ones that can run here count', t => {
  assert.ok(compareVersions('0.15.10', '0.15.9') > 0 && compareVersions('1.0.0', '0.99.9') > 0);
  assert.equal(compareVersions('0.16.0', '0.16.0'), 0);
  assert.deepEqual(['>=20', '>=22.13', '>= 99', '>=20 <21', undefined].map(range => nodeSatisfies(range, '22.12.0')),
    [true, false, false, true, true]);

  const home = daemonHome(t);
  const ownRoot = writePackage(npxPackage(home.root), '0.90.0');
  const newest = () => newestCli({ dir: home.dir, ownRoot })?.version;
  assert.equal(newest(), '0.90.0');
  writePrepared(home.dir, '0.91.0');
  writePrepared(home.dir, '0.92.0', { engines: '>=99' });
  writePackage(join(home.dir, '0.93.0', 'package'), '0.93.0'); // no marker
  writePrepared(home.dir, '0.94.0-beta.1');
  assert.equal(newest(), '0.91.0');
  // Another `npx …@latest` replaced this process's own files.
  writeFileSync(join(ownRoot, 'package.json'), JSON.stringify({ version: '0.95.0' }));
  assert.equal(newest(), '0.95.0');
  rmSync(ownRoot, { recursive: true });
  assert.equal(newest(), '0.91.0');
});

test('a check is due a day after the last attempt and the start, whatever the clock did', () => {
  const now = Date.now();
  assert.equal(checkDue({ startedAt: now - DAY, now }), true);
  assert.equal(checkDue({ startedAt: now - DAY + 1, now }), false);
  assert.equal(checkDue({ attemptAt: now - 1, startedAt: now - 9 * DAY, now }), false);
  assert.equal(checkDue({ attemptAt: now + 400 * DAY, startedAt: now - DAY, now }), true, 'an attempt from the future does not count');
  assert.equal(checkDue({ now }), true);
});

// ---- Rounds ----

test('a new release is fetched after a day, syncs from the next round on, and can end the checks without a restart', async t => {
  const s = await service(t);
  s.release('0.91.0');
  assert.deepEqual(await s.round(), ['0.90.0']);
  s.clock.now += DAY - 1;
  assert.deepEqual(await s.round(), ['0.90.0']);
  assert.deepEqual(s.registry.paths(), [], 'npx had just fetched the newest release when the service started');

  s.clock.now += 1;
  assert.deepEqual(await s.round(), ['0.90.0']);
  assert.deepEqual(s.registry.paths(), ['/@vibe-cafe/vibe-usage/latest', '/tarball/0.91.0.tgz']);
  assert.deepEqual(await s.round(), ['0.91.0']);
  assert.deepEqual(s.server.uploads.map(({ version, surface, tokens }) => [version, surface, ...tokens]),
    [['0.90.0', 'daemon', 1], ['0.90.0', 'daemon', 2], ['0.90.0', 'daemon', 3], ['0.91.0', 'daemon', 4]]);
  assert.deepEqual(s.registry.paths(), [], 'once a day');

  // The release that stops the checks: the same service moves to it, then asks no more.
  s.release('0.92.0', { edit: { 'src/daemon-update.js': text => text.replace('CHECKS_ENABLED = true', 'CHECKS_ENABLED = false') } });
  const yesterday = () => writeFileSync(join(s.dir, 'check.json'), JSON.stringify({ attemptAt: new Date(Date.now() - DAY).toISOString() }));
  s.clock.now += DAY;
  yesterday();
  assert.deepEqual(await s.round(), ['0.91.0']);
  assert.deepEqual(s.registry.paths(), ['/@vibe-cafe/vibe-usage/latest', '/tarball/0.92.0.tgz']);
  s.release('0.93.0');
  for (let i = 0; i < 3; i += 1) {
    s.clock.now += DAY;
    yesterday();
    assert.deepEqual(await s.round(), ['0.92.0']);
  }
  assert.deepEqual(s.registry.paths(), []);
  assert.deepEqual(s.lines, ['syncing with 0.91.0', 'syncing with 0.92.0']);
});

test('switched off: no check, and a version already prepared stays in use', async t => {
  const s = await service(t);
  s.release('0.92.0');
  writePrepared(s.dir, '0.91.0');
  s.clock.now += 2 * DAY;
  for (const text of ['off\n', '', '{"on":true}']) {
    writeFileSync(s.switchFile, text);
    assert.deepEqual(await s.round(), ['0.91.0'], text);
  }
  assert.deepEqual(s.registry.paths(), []);
  // 「重置配置」 in a desktop app rewrites or deletes config.json only.
  writeFileSync(join(s.config, 'config.json'), '{}');
  assert.match((await s.round()).message, /sync failed/);
  assert.deepEqual(s.registry.paths(), []);
  writeFileSync(s.switchFile, 'on\n');
  await s.round();
  assert.deepEqual(s.registry.paths(), ['/@vibe-cafe/vibe-usage/latest', '/tarball/0.92.0.tgz']);
});

test('a version that dies during its sync is not replaced by an older one, and the next release still comes', async t => {
  const s = await service(t);
  writePrepared(s.dir, '0.91.0', { behavior: 'exit' });
  s.release('0.92.0');
  assert.equal((await s.round()).message, '0.91.0 ended without a result (exit code 3)');
  s.clock.now += DAY;
  assert.match((await s.round()).message, /^0\.91\.0 ended/);
  assert.deepEqual(s.trace().map(({ version }) => version), ['0.91.0', '0.91.0']);
  assert.deepEqual(await s.round(), ['0.92.0']);
  assert.equal(s.inProcess.runs, 0);
});

test('a sync that hangs is stopped and counts as failed, and the next release still comes', async t => {
  const s = await service(t, '0.90.0', { behavior: 'hang', launcher: { syncLimitMs: 8000 } });
  assert.equal((await s.round()).message, '0.90.0 did not finish and was stopped');
  const [{ pid }] = s.trace();
  await assertGone(pid);
  s.release('0.91.0');
  s.clock.now += DAY;
  await s.round();
  s.trace();
  assert.deepEqual(await s.round(), ['0.91.0']);
  assert.deepEqual(s.server.uploads.map(({ version }) => version), ['0.91.0']);
});

/** Waits for a process to end. */
async function assertGone(pid) {
  for (let i = 0; i < 100; i += 1) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  process.kill(pid, 'SIGKILL');
  assert.fail(`process ${pid} is still running`);
}

test('a sync process ends with the service that started it', async t => {
  const s = await service(t, '0.90.0', { behavior: 'hang' });
  const resident = spawn(process.execPath, ['--input-type=module', '-e', `
    const { createLauncher } = await import(${JSON.stringify(new URL('../src/daemon-launcher.js', import.meta.url).href)});
    await createLauncher({ ownVersion: '0.90.0', ownRoot: ${JSON.stringify(s.ownRoot)} }).sync();
  `], { env: s.env, stdio: 'ignore' });
  for (let i = 0; i < 300 && !existsSync(s.env.TEST_TRACE); i += 1) await new Promise(resolve => setTimeout(resolve, 100));
  const [{ pid, ppid }] = s.trace();
  assert.equal(ppid, resident.pid);
  resident.kill('SIGKILL');
  await assertGone(pid);
});

test('a rejected key five times in a row ends the service, as it did in-process', async t => {
  const s = await service(t);
  s.server.status = 401;
  const lines = [];
  const delays = [];
  let code = null;
  await daemonLoop({ ...s.launcher, sleep: async ms => { delays.push(ms); }, log: line => lines.push(line), exit: value => { code = value; } });
  assert.equal(code, 1);
  assert.deepEqual(delays, Array(4).fill(30 * MINUTE));
  assert.deepEqual(lines, [
    ...[1, 2, 3, 4].map(n => `API key invalid (attempt ${n}/5), retrying in 30m.`),
    'API key invalid for 5 consecutive syncs, exiting.',
  ]);
});

test('trouble with the system proxy reaches the service: 1, 2, 5 minutes, the error logged once, the check a day later than otherwise', async t => {
  const s = await service(t);
  s.release('0.91.0');
  s.clock.now += DAY;
  writeFileSync(join(s.config, 'config.json'), JSON.stringify({ apiKey: 'vbu_daemon_test', apiUrl: 'https://server.invalid', hostname: 'h' }));
  s.env.VIBE_USAGE_SYSTEM_PROXY = '1'; // set, but unreadable
  const lines = [];
  const delays = [];
  const done = new Error('done');
  await assert.rejects(daemonLoop({
    ...s.launcher, log: line => lines.push(line),
    sleep: async ms => {
      delays.push(ms);
      if (delays.length === 5) throw done;
    },
  }), done);
  assert.deepEqual(delays, [1, 2, 5, 30, 30].map(minutes => minutes * MINUTE));
  assert.deepEqual(lines, ['system proxy: retrying in 1m', 'system proxy: retrying in 2m', 'system proxy: retrying in 5m']);
  assert.deepEqual(s.registry.paths(), []);
  assert.equal(existsSync(s.dir), false, 'not counted as an attempt');

  // The version in use may be what broke the proxy, so after a second day the check runs anyway.
  s.clock.now += DAY - 1;
  await s.launcher.sync().catch(() => {});
  assert.deepEqual(s.registry.paths(), []);
  s.clock.now += 1;
  await s.launcher.sync().catch(() => {});
  assert.deepEqual(s.registry.paths(), ['/@vibe-cafe/vibe-usage/latest', '/tarball/0.91.0.tgz']);
});

test('the lines of a failed or unconfigured sync are those of the in-process service', async t => {
  const home = daemonHome(t);
  const ownRoot = writePackage(npxPackage(home.root), '0.90.0');
  rmSync(join(home.config, 'config.json'));
  const child = spawn(process.execPath, [join(ownRoot, 'bin', 'vibe-usage.js'), 'daemon', 'run-once'],
    { env: home.env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let stdout = '';
  let stderr = '';
  let report;
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('message', message => { report = message; });
  const code = await new Promise(resolve => child.on('close', resolve));
  assert.equal(code, 1);
  assert.deepEqual(report, { protocol: 1, result: 'failed', proxyTrouble: false });
  assert.match(stdout, /^(?:\x1b\[2m)?\[\d\d:\d\d:\d\d\] sync error: NOT_CONFIGURED\n(?:\x1b\[0m)?$/);
  assert.match(stderr, /尚未配置，请先运行/);
});

// ---- Never back to an older version ----

test('the version it synced with is gone: no sync with an older one, and the newest is fetched again at once', async t => {
  const s = await service(t);
  s.release('0.91.0');
  writePrepared(s.dir, '0.91.0');
  assert.deepEqual(await s.round(), ['0.91.0']);
  // An attempt a moment ago does not hold the repair back.
  writeFileSync(join(s.dir, 'check.json'), JSON.stringify({ attemptAt: new Date().toISOString() }));
  rmSync(join(s.dir, '0.91.0'), { recursive: true });
  assert.equal((await s.round()).message, '0.91.0 is gone, not going back to an older version');
  assert.deepEqual(s.trace(), []);
  assert.equal(s.inProcess.runs, 0);
  assert.deepEqual(await s.round(), ['0.91.0']);
});

test('its own files are gone: it syncs in-process unless a newer version has synced', async t => {
  const s = await service(t);
  // Older than this process: prepared days ago, before npx fetched 0.90.0.
  writePrepared(s.dir, '0.89.0');
  assert.deepEqual(await s.round(), ['0.90.0']);
  rmSync(s.ownRoot, { recursive: true });
  assert.deepEqual(await s.round(), []);
  assert.equal(s.inProcess.runs, 1);
  writePrepared(s.dir, '0.91.0');
  assert.deepEqual(await s.round(), ['0.91.0']);
  assert.deepEqual(s.inProcess.checks, []);
  rmSync(s.dir, { recursive: true });
  assert.match((await s.round()).message, /0\.91\.0 is gone/);
  assert.equal(s.inProcess.runs, 1);
  assert.deepEqual(s.inProcess.checks, [{ now: true, dir: s.dir, node: process.execPath }]);
});

test('its own files are gone and nothing newer is there: it goes on in-process and checks itself, once a day', async t => {
  const s = await service(t);
  s.release('0.91.0');
  rmSync(s.ownRoot, { recursive: true });
  await s.round();
  s.clock.now += DAY - 1;
  await s.round();
  assert.deepEqual([s.inProcess.runs, s.inProcess.checks.length], [2, 0]);
  s.clock.now += 1;
  await s.round();
  assert.deepEqual([s.inProcess.runs, s.inProcess.checks], [3, [{ now: false, dir: s.dir, node: process.execPath }]]);
  // What such a check fetched is used from the next round on.
  writePrepared(s.dir, '0.91.0');
  assert.deepEqual(await s.round(), ['0.91.0']);
});

test('nothing is left on disk: the service itself fetches the version it synced with, and goes on', async t => {
  const s = await service(t);
  s.release('0.91.0');
  // The service runs from the copy that disappears, so all of this has to be in its memory.
  const resident = spawn(process.execPath, ['--input-type=module', '-e', `
    import { rmSync, writeFileSync } from 'node:fs';
    const { createLauncher } = await import(${JSON.stringify(pathToFileURL(join(s.ownRoot, 'src', 'daemon-launcher.js')).href)});
    let node = process.execPath;
    const launcher = createLauncher({ node: () => node, log: () => {}, syncInProcess: () => { throw new Error('0.90.0 synced') } });
    const round = async () => console.log('round: ' + await launcher.sync().then(() => 'ok', err => err.message));
    process.send('started');
    await new Promise(resolve => process.once('message', resolve));
    await round();
    rmSync(${JSON.stringify(s.ownRoot)}, { recursive: true });
    writeFileSync(${JSON.stringify(s.switchFile)}, 'off');
    await round();
    rmSync(${JSON.stringify(s.switchFile)});
    node = null;
    await round();
    node = process.execPath;
    await round();
    await round();
    process.disconnect();
  `], { env: s.env, stdio: ['ignore', 'pipe', 'inherit', 'ipc'] });
  let output = '';
  resident.stdout.on('data', chunk => { output += chunk; });
  await new Promise(resolve => resident.once('message', resolve));
  // Another `npx …@latest` replaces the service's own copy.
  rmSync(s.ownRoot, { recursive: true });
  writePackage(s.ownRoot, '0.91.0');
  resident.send('go');
  assert.equal(await new Promise(resolve => resident.on('close', resolve)), 0, output);
  const gone = '0.91.0 is gone, not going back to an older version';
  assert.deepEqual(output.split('\n').filter(line => line.startsWith('round: ')).map(line => line.slice(7)),
    ['ok', gone, 'no Node.js found to run 0.91.0', gone, 'ok'], output);
  assert.deepEqual(s.trace().map(({ version }) => version), ['0.91.0', '0.91.0']);
  assert.deepEqual(s.registry.paths(), ['/@vibe-cafe/vibe-usage/latest', '/tarball/0.91.0.tgz'], 'not while switched off or without a Node');
});

test('no Node to start a version with: in-process as today, unless a newer version has synced', async t => {
  let node = process.execPath;
  const s = await service(t, '0.90.0', { launcher: { node: () => node } });
  node = null;
  assert.deepEqual(await s.round(), []);
  assert.equal(s.inProcess.runs, 1);
  node = process.execPath;
  writePrepared(s.dir, '0.91.0');
  assert.deepEqual(await s.round(), ['0.91.0']);
  node = null;
  assert.equal((await s.round()).message, 'no Node.js found to run 0.91.0');
  assert.equal(s.inProcess.runs, 1);
});

test('after a Node upgrade the one next to the registered npx is used, then PATH', t => {
  const home = daemonHome(t);
  const name = process.platform === 'win32' ? 'node.exe' : 'node';
  const gone = join(home.root, 'Cellar', 'node', '26.8.2', 'bin', name);
  const env = { PATH: ['relative', join(home.root, 'path')].join(delimiter) };
  const registeredNpx = () => join(home.root, 'homebrew', 'npx');
  assert.equal(findNode({ execPath: process.execPath, registeredNpx: () => assert.fail('not needed') }), process.execPath);
  assert.equal(findNode({ execPath: gone, registeredNpx, env }), null);
  home.writeFile(join('path', name), '');
  assert.equal(findNode({ execPath: gone, registeredNpx, env }), join(home.root, 'path', name));
  home.writeFile(join('homebrew', name), '');
  assert.equal(findNode({ execPath: gone, registeredNpx, env }), join(home.root, 'homebrew', name));
  assert.equal(findNode({ execPath: gone, registeredNpx: () => null, env }), join(home.root, 'path', name));
});
