import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { promisify } from 'node:util';
import zlib, { gzipSync, gunzipSync } from 'node:zlib';

const home = mkdtempSync(join(tmpdir(), 'vibe-magpie-migration-'));
const oldEnv = { ...process.env };
for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
  'VIBE_USAGE_CONFIG_DIR', 'VIBE_USAGE_STATE_DIR', 'VIBE_USAGE_CACHE_DIR']) process.env[key] = home;
process.env.VIBE_USAGE_DEV = '0';
test.after(() => {
  for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key];
  Object.assign(process.env, oldEnv);
  rmSync(home, { recursive: true, force: true });
});
const { chooseMagpieStartAt, magpieStartTime, planMagpieMigration, MAGPIE_SOURCES } = await import('../src/magpie-migration.js');
const { bucketHash, bucketKey, pruneState, saveState, loadState } = await import('../src/state.js');
const { loadConfig, saveConfig } = await import('../src/config.js');
const { runReset } = await import('../src/reset.js');
const exec = promisify(execFile);
const T = '2026-11-05T09:00:00.000Z';
const NEXT = '2026-11-05T09:30:00.000Z';
const bucket = (extra = {}) => ({ source: 'omp', project: 'fixture', hostname: 'fixture-host', bucketStart: T,
  model: 'group/lab', inputTokens: 100, outputTokens: 20, cachedInputTokens: 30,
  cacheCreation5mTokens: 0, cacheCreation1hTokens: 0, reasoningOutputTokens: 0, totalTokens: 120, ...extra });
const stateOf = (...buckets) => ({ buckets: Object.fromEntries(buckets.map(b => [bucketKey(b), 'saved-hash'])), sessions: {} });

test('cut selection: latest supported window, none, daemon-only activation and identity rebound', () => {
  const state = stateOf(bucket(), bucket({ source: 'unrelated', bucketStart: NEXT }));
  assert.equal(chooseMagpieStartAt(state, { daemonInstalled: false, surface: 'cli' }), NEXT);
  assert.equal(chooseMagpieStartAt(stateOf(), { daemonInstalled: false, surface: 'cli' }), 'none');
  for (const surface of ['cli', 'mac-app', 'windows-app']) {
    assert.equal(chooseMagpieStartAt(state, { daemonInstalled: true, surface }), undefined);
  }
  assert.equal(chooseMagpieStartAt(state, { daemonInstalled: true, surface: 'daemon' }), NEXT);
  const now = Date.parse('2026-11-06T12:32:00Z');
  assert.equal(chooseMagpieStartAt({ ...stateOf(), identityChanged: true }, { daemonInstalled: false, surface: 'cli', now }), '2026-11-06T13:00:00.000Z');
});

test('UTC half-hour validation rejects local times, invalid dates and fractional boundaries', () => {
  assert.equal(magpieStartTime(undefined), null);
  assert.equal(magpieStartTime('none'), -Infinity);
  assert.equal(magpieStartTime(T), Date.parse(T));
  for (const value of ['2026-11-05T09:15:00Z', '2026-11-05T09:30:01Z', '2026-11-05T09:30:00.001Z',
    '2026-11-05T09:30:00+00:00', '2026-02-30T09:30:00Z', '', null]) assert.throws(() => magpieStartTime(value));
});

test('flip guard one preserves every old row when a Magpie row disappears from a still-live window', () => {
  const old = bucket({ model: 'magpie/deepseek/deepseek-flash' });
  const direct = bucket({ model: 'deepseek/deepseek-flash' });
  const state = stateOf(old, direct);
  const unchanged = bucket({ bucketStart: NEXT });
  for (const current of [[bucket(), direct, unchanged], [direct, unchanged]]) {
    const plan = planMagpieMigration(current, state);
    assert.deepEqual(plan.buckets, current.filter(b => b.bucketStart === NEXT));
    assert.equal(plan.preserveBuckets.size, 2);
    const copy = structuredClone(state);
    pruneState(copy, plan.preserveBuckets, new Set(), new Set(['omp']));
    assert.deepEqual(copy, state);
  }
});

test('vanished windows and old project/hostname coordinates follow ordinary source-scoped pruning', () => {
  const old = bucket({ model: 'magpie/deepseek/deepseek-flash' });
  const state = stateOf(old);
  for (const current of [[], [bucket({ project: 'unknown' })], [bucket({ hostname: 'new-host' })]]) {
    const plan = planMagpieMigration(current, state);
    assert.deepEqual(plan.buckets, current);
    assert.equal(plan.withheld.length, 0);
    assert.equal(plan.preserveBuckets.size, 0);
    const copy = structuredClone(state);
    pruneState(copy, plan.preserveBuckets, new Set(), new Set());
    assert.deepEqual(copy, state, 'failed parsers remain protected by okSources');
    pruneState(copy, plan.preserveBuckets, new Set(), new Set(['omp']));
    assert.deepEqual(copy.buckets, {});
  }
});

test('without archive matches a new Magpie row only freezes when an old row in that exact window disappears', () => {
  const old = bucket();
  const renamed = bucket({ model: 'magpie/deepseek/deepseek-flash' });
  const others = [bucket({ source: 'pi-coding-agent' }), bucket({ project: 'other' }),
    bucket({ hostname: 'other' }), bucket({ bucketStart: NEXT })];
  const blocked = planMagpieMigration([renamed, ...others], stateOf(old));
  assert.deepEqual(blocked.buckets, others);
  assert.equal(blocked.preserveBuckets.has(bucketKey(old)), true);
  // An ordinary direct model and a renamed group can coexist. As long as no
  // old key disappeared, increasing either row is safe and remains live.
  const live = planMagpieMigration([old, renamed], stateOf(old));
  assert.equal(live.buckets.length, 2);
  assert.equal(live.withheld.length, 0);
  const noMagpie = planMagpieMigration([bucket({ model: 'ordinary' })], stateOf(old));
  assert.equal(noMagpie.withheld.length, 0);
});

test('archive moves guard the entire window even if both keys survive, but allow independent growth', () => {
  const original = bucket();
  const restored = bucket({ model: 'magpie/deepseek/deepseek-flash' });
  const other = bucket({ model: 'ordinary' });
  const next = bucket({ bucketStart: NEXT });
  const twice = b => ({ ...b, inputTokens: 200, outputTokens: 40, cachedInputTokens: 60, totalTokens: 240 });
  const uploaded = [twice(original), restored, other];
  const state = { buckets: Object.fromEntries(uploaded.map(b => [bucketKey(b), bucketHash(b)])) };
  const archiveMoves = new Map([[bucketKey(original), new Set([bucketKey(restored)])]]);
  const plan = rows => planMagpieMigration(rows, state, { archiveMoves });
  const held = plan([original, twice(restored), twice(other), next]);
  assert.deepEqual(held.buckets, [next]);
  assert.deepEqual(held.preserveBuckets, new Set(uploaded.map(bucketKey)));
  assert.equal(held.withheld.length, 1);
  for (const rows of [
    [twice(original), twice(restored), twice(other)],
    [bucket({ inputTokens: 300, totalTokens: 320 }), restored, twice(other)],
  ]) {
    assert.deepEqual(plan(rows).buckets, rows);
  }
});

test('pending and failed reads hold entire affected windows, retain hashes and allow pre-cut/other-tool data', () => {
  const current = [...MAGPIE_SOURCES].flatMap(source => [bucket({ source }), bucket({ source, bucketStart: NEXT })]);
  current.push(bucket({ source: 'grok', bucketStart: NEXT }));
  const state = stateOf(...current);
  const failed = planMagpieMigration(current, state, { startAt: NEXT, failed: true });
  assert.equal(failed.preserveBuckets.size, 5);
  assert.equal(failed.buckets.length, 6);
  assert.ok(failed.buckets.every(b => b.source === 'grok' || b.bucketStart === T));
  const failedEmpty = planMagpieMigration([], state, { startAt: NEXT, failed: true });
  assert.equal(failedEmpty.preserveBuckets.size, 5, 'ledger read failures still hold vanished post-cut windows');
  const pending = planMagpieMigration([bucket(), bucket({ model: 'direct' }), bucket({ bucketStart: NEXT })], state,
    { startAt: 'none', pending: [bucket()] });
  assert.deepEqual(pending.buckets, [bucket({ bucketStart: NEXT })]);
  assert.equal(pending.preserveBuckets.size, 1);
  const notEnabled = planMagpieMigration(current, state, { failed: true });
  assert.deepEqual(notEnabled.buckets, current);
});

function fixture(t) {
  const root = mkdtempSync(join(home, 'child-'));
  const env = {
    PATH: process.env.PATH, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
    XDG_CONFIG_HOME: join(root, 'xdg'), XDG_DATA_HOME: join(root, 'data'),
    VIBE_USAGE_CONFIG_DIR: root, VIBE_USAGE_STATE_DIR: root, VIBE_USAGE_CACHE_DIR: join(root, 'cache'),
    CODEX_HOME: join(root, 'codex'), VIBE_USAGE_CLAUDE_DIRS: join(root, 'claude'),
    VIBE_USAGE_CLAUDE_DESKTOP_DIRS: join(root, 'absent'), VIBE_USAGE_CINDY_DIRS: join(root, 'absent'),
    VIBE_USAGE_PI_SESSION_DIRS: join(root, 'pi'), VIBE_USAGE_OMP_SESSION_DIRS: join(root, 'omp'),
    VIBE_USAGE_OPENCODE_DIRS: join(root, 'opencode'), VIBE_USAGE_DEV: '0',
    VIBE_USAGE_MAGPIE_TEST_FILE: join(root, 'ledger.jsonl'),
  };
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, env,
    run: code => exec(process.execPath, ['--input-type=module', '-e', code], { env, cwd: process.cwd() }),
    cli: args => exec(process.execPath, ['bin/vibe-usage.js', ...args], { env, cwd: process.cwd() }),
    write(name, value) { writeFileSync(join(root, name), JSON.stringify(value)); },
    read(name) { return JSON.parse(readFileSync(join(root, name))); },
  };
}
async function server(t, f, settings = {}, { onSettings } = {}) {
  const received = [];
  const stored = new Map();
  const http = createServer((req, res) => {
    if (req.url.split('?')[0] === '/api/usage/settings') { onSettings?.(); res.end(JSON.stringify({ uploadProject: false, ...settings })); return; }
    if (req.url === '/api/usage/account') { res.end('{}'); return; }
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (body.length) {
        const payload = JSON.parse(req.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body);
        received.push(payload);
        // Ingest upserts each key independently. Neither omitting a row nor
        // sending a smaller total retires usage already stored under that key.
        for (const b of payload.buckets ?? []) {
          const key = bucketKey(b);
          if (!stored.has(key) || stored.get(key).totalTokens < b.totalTokens) stored.set(key, b);
        }
        res.end(JSON.stringify({ ingested: payload.buckets?.length || 0, sessions: payload.sessions?.length || 0,
          ...(settings.activity ? { activity: payload.activity?.length ?? 0 } : {}) }));
      } else res.end('{}');
    });
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => http.close(resolve)));
  const apiUrl = `http://127.0.0.1:${http.address().port}`;
  f.env.VIBE_USAGE_API_URL = apiUrl;
  return { apiUrl, received, stored };
}
const restrict = sources => `
  const { parsers } = await import('./src/parsers/index.js');
  for (const key of Object.keys(parsers)) if (!${JSON.stringify(sources)}.includes(key)) delete parsers[key];
`;
function seedOmp(f, timestamp = '2026-11-05T09:10:00Z') {
  const path = join(f.env.VIBE_USAGE_OMP_SESSION_DIRS, 'session.jsonl');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, [
    { type: 'session', id: 'fixture', timestamp, cwd: '/Users/example/private-project' },
    { type: 'message', id: 'reply', timestamp, message: { role: 'assistant', provider: 'magpie', model: 'group/lab',
      responseId: 'reply', usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 0 } } },
  ].map(JSON.stringify).join('\n') + '\n');
}
function seedLedger(f, timestamp = '2026-11-05T09:10:00Z') {
  writeFileSync(f.env.VIBE_USAGE_MAGPIE_TEST_FILE, JSON.stringify({ t: timestamp, agent: 'omp', provider: 'deepseek',
    model: 'deepseek-flash', response_id: 'reply', status: 200, in: 100, out: 20, cache_read: 30, cache_write: 0 }) + '\n');
}

test('config persists none, canonicalizes time, refuses moving an established cut and leaves Kiki behavior intact', async t => {
  const f = fixture(t);
  await f.cli(['config', 'set', 'magpieStartAt', '2026-11-05T09:00:00Z']);
  assert.equal(f.read('config.json').magpieStartAt, T);
  await f.cli(['config', 'set', 'magpieStartAt', T]);
  await assert.rejects(f.cli(['config', 'set', 'magpieStartAt', NEXT]), /切点不能直接更改/);
  await assert.rejects(f.cli(['config', 'set', 'magpieStartAt', '2026-11-05T09:10:00Z']), /UTC 半小时/);
  const none = await f.cli(['config', 'set', 'magpieStartAt', 'none']);
  assert.equal(f.read('config.json').magpieStartAt, 'none');
  assert.match(none.stderr, /从未按原名上传/);
  await assert.rejects(f.cli(['config', 'set', 'magpieStartAt', NEXT]), /切点不能直接更改/);
  await f.cli(['config', 'set', 'kikiStartAt', 'none']);
  assert.equal('kikiStartAt' in f.read('config.json'), false);
});

test('quiet sync guards live windows after privacy mapping and prunes entirely vanished windows', async t => {
  const f = fixture(t);
  const { apiUrl, received } = await server(t, f);
  f.write('config.json', { apiKey: 'vbu_fixture', apiUrl, hostname: 'fixture-host', magpieStartAt: 'none' });
  seedOmp(f); seedLedger(f);
  const command = restrict(['omp']) + `const { runSync } = await import('./src/sync.js'); await runSync({ quiet: true, surface: 'daemon', throws: true });`;
  await f.run(command);
  const uploaded = received.flatMap(p => p.buckets);
  assert.equal(uploaded.length, 1);
  assert.equal(uploaded[0].model, 'magpie/deepseek/deepseek-flash');
  assert.equal(uploaded[0].project, 'unknown');
  assert.deepEqual(Object.keys(uploaded[0]).sort(), Object.keys(bucket()).sort());
  const state = f.read('state.json');
  await f.run(command);
  assert.equal(received.length, 1);
  rmSync(f.env.VIBE_USAGE_MAGPIE_TEST_FILE);
  const lost = await f.run(command);
  assert.match(lost.stderr, /模型归属发生翻转.*暂停上传 1 个窗口/);
  assert.equal(received.length, 1);
  assert.deepEqual(f.read('state.json'), state);
  // The ledger exists, but its only response no longer matches this call.
  seedLedger(f, '2026-11-05T09:10:00Z');
  const ledger = JSON.parse(readFileSync(f.env.VIBE_USAGE_MAGPIE_TEST_FILE));
  ledger.response_id = 'other-reply';
  writeFileSync(f.env.VIBE_USAGE_MAGPIE_TEST_FILE, JSON.stringify(ledger) + '\n');
  const live = await f.run(command);
  assert.match(live.stderr, /模型归属发生翻转.*暂停上传 1 个窗口/);
  assert.deepEqual(f.read('state.json').buckets, state.buckets);
  rmSync(f.env.VIBE_USAGE_OMP_SESSION_DIRS, { recursive: true });
  const vanished = await f.run(command);
  assert.doesNotMatch(vanished.stderr, /暂停上传/);
  assert.deepEqual(f.read('state.json').buckets, {});
  assert.deepEqual(f.read('state.json').sessions, {}, 'ordinary session pruning is unchanged');
});

test('quiet sync after rotation neither flips a tier nor uploads a bridge, even after rebuilding caches', async t => {
  const f = fixture(t);
  const { apiUrl, received } = await server(t, f, { activity: true });
  f.write('config.json', { apiKey: 'vbu_fixture', apiUrl, hostname: 'fixture-host', magpieStartAt: 'none' });
  seedOmp(f);
  seedLedger(f);
  const live = f.env.VIBE_USAGE_MAGPIE_TEST_FILE;
  const call = { ...JSON.parse(readFileSync(live)), tier_served: 'priority', provider: 'claude',
    model: 'claude-sonnet-4-6', rid: 'bridge' };
  writeFileSync(live, JSON.stringify(call) + '\n');
  const dir = join(f.env.VIBE_USAGE_CLAUDE_DIRS, 'projects', 'fixture');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'bridge.jsonl'), [
    { type: 'user', timestamp: T },
    { type: 'assistant', timestamp: '2026-11-05T09:00:05Z', requestId: 'bridge',
      message: { id: 'different', model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: 20 } } },
  ].map(JSON.stringify).join('\n') + '\n');
  const command = restrict(['omp', 'claude-code']) + `
    const { runSync } = await import('./src/sync.js');
    await runSync({ quiet: true, surface: 'daemon', throws: true });
  `;
  await f.run(command);
  const before = f.read('state.json');
  assert.deepEqual(received.flatMap(p => p.buckets.map(b => b.model)), ['magpie/claude/claude-sonnet-4-6-priority']);
  const timing = received.flatMap(p => [...(p.sessions ?? []), ...(p.activity ?? [])]);
  assert.ok(timing.every(r => r.source !== 'claude-code'));
  const archive = join(f.root, 'usage-archive', 'usage-000001.jsonl');
  mkdirSync(dirname(archive));
  writeFileSync(archive, readFileSync(live));
  writeFileSync(live, '');
  const quiet = async () => {
    const result = await f.run(command);
    assert.doesNotMatch(result.stderr, /暂停上传|翻转|读取失败|暂缓上传/);
    assert.deepEqual(f.read('state.json'), before);
    assert.equal(received.length, 1);
  };
  await quiet();
  const compressed = gzipSync(readFileSync(archive));
  writeFileSync(archive + '.gz', compressed);
  rmSync(archive);
  f.env.VIBE_USAGE_CACHE_DIR = join(f.root, 'rebuilt');
  await quiet();
  writeFileSync(archive + '.gz', compressed.subarray(0, -4));
  const broken = await f.run(command);
  assert.match(broken.stderr, /本机账本读取失败.*暂停上传/);
  const { tools } = f.read('sync-history.json').entries.at(-1);
  assert.equal(tools.omp.warnings.upload_withheld, 1);
  assert.equal(tools['claude-code'].skipped, true);
  assert.equal(tools['claude-code'].warnings.upload_withheld, 1);
  assert.deepEqual(f.read('state.json'), before);
  assert.equal(received.length, 1);
  writeFileSync(archive + '.gz', compressed);
  await quiet();
});

for (const source of ['claude-code', 'omp']) {
  for (const scenario of ['merge', 'split', 'archive conflict', 'archive from first sync', 'uploaded before rotation']) {
    test(`${source}: ${scenario} keeps 240 tokens across the archive upgrade`, async t => {
      const f = fixture(t);
      const { apiUrl, received, stored } = await server(t, f, { uploadProject: source === 'omp' });
      f.write('config.json', { apiKey: 'vbu_fixture', apiUrl, hostname: 'fixture-host', magpieStartAt: 'none' });
      const claude = source === 'claude-code';
      const transcript = claude ? join(f.env.VIBE_USAGE_CLAUDE_DIRS, 'projects', 'fixture', 'session.jsonl')
        : join(f.env.VIBE_USAGE_OMP_SESSION_DIRS, 'session.jsonl');
      const model = 'group/lab';
      const restored = 'magpie/deepseek/deepseek-flash';
      const reply = (id, timestamp) => claude
        ? { type: 'assistant', timestamp, message: { id, model, usage: { input_tokens: 100, output_tokens: 20 } } }
        : { type: 'message', id, timestamp, message: { role: 'assistant', provider: 'magpie', model,
          responseId: id, usage: { input: 100, output: 20 } } };
      const ledger = (id, t) => ({ t, agent: claude ? 'claude' : 'omp', provider: 'deepseek',
        model: 'deepseek-flash', response_id: id, status: 200, in: 100, out: 20, cache_read: 0, cache_write: 0 });
      const write = (file, rows) => {
        mkdirSync(dirname(file), { recursive: true });
        const data = rows.map(row => JSON.stringify(row) + '\n').join('');
        writeFileSync(file, file.endsWith('.gz') ? gzipSync(data) : data);
      };
      const history = [{ type: claude ? 'user' : 'session', id: 'fixture', timestamp: T, cwd: '/fixture' },
        reply('first', T), reply('second', T)];
      write(transcript, history);
      const live = f.env.VIBE_USAGE_MAGPIE_TEST_FILE;
      const archive = join(f.root, 'usage-archive', 'usage-000001.jsonl');
      const first = ledger('first', T);
      const conflict = scenario === 'archive conflict';
      const tail = scenario === 'split' ? [] : [ledger('second', T)];
      if (conflict) tail.unshift(first);
      // Give the first run exactly the live-only view the old reader had.
      // For the two controls it already sees both calls, across files or in one.
      if (scenario === 'archive from first sync') write(archive, [first]);
      write(live, scenario === 'uploaded before rotation' ? [first, ...tail] : tail);
      const sync = () => f.run(restrict([source]) + `
        const { runSync } = await import('./src/sync.js');
        await runSync({ quiet: true, surface: 'daemon', throws: true });
      `);
      const cloud = start => [...stored.values()].filter(b => b.bucketStart === start);
      const total = () => cloud(T).reduce((n, b) => n + b.totalTokens, 0);
      const held = scenario === 'merge' || scenario === 'split' || conflict;
      await sync();
      assert.equal(total(), 240);
      assert.deepEqual(Object.fromEntries(cloud(T).map(b => [b.model, b.totalTokens])),
        scenario === 'merge' ? { [model]: 120, [restored]: 120 }
          : scenario === 'split' ? { [model]: 240 } : { [restored]: 240 });
      const before = f.read('state.json').buckets;
      const initial = received.length;
      write(archive, [conflict ? { ...first, model: 'other-model' } : first]);
      write(live, tail);
      for (const later of [false, true]) {
        if (later) {
          write(transcript, [...history, reply('later', NEXT)]);
          write(join(dirname(archive), 'usage-000002.jsonl.gz'), [...tail, ledger('later', NEXT)]);
          write(live, []);
        }
        const result = await sync();
        assert.equal(total(), 240);
        assert.deepEqual(received.slice(initial).flatMap(p => p.buckets ?? []).map(b => [b.bucketStart, b.model, b.totalTokens]),
          later ? [[NEXT, restored, 120]] : []);
        const after = f.read('state.json').buckets;
        assert.deepEqual(Object.fromEntries(Object.entries(after).filter(([key]) => key.endsWith('|' + T))), before);
        const warnings = f.read('sync-history.json').entries.at(-1).tools[source].warnings;
        if (held) {
          assert.match(result.stderr, /模型归属发生翻转.*暂停上传 1 个窗口/);
          assert.equal(warnings.upload_withheld, 1);
        } else {
          assert.doesNotMatch(result.stderr, /暂停上传/);
          assert.equal(warnings?.upload_withheld, undefined);
        }
      }
    });
  }
}

test('a skipped parser delays its own uploaded post-cut windows, a warning alone does not', async t => {
  const f = fixture(t);
  const { apiUrl, received } = await server(t, f, { uploadProject: true });
  f.write('config.json', { apiKey: 'vbu_fixture', apiUrl, hostname: 'fixture-host', magpieStartAt: NEXT });
  const old = bucket({ bucketStart: NEXT });
  const beforeCut = bucket();
  const otherTool = { ...old, source: 'pi-coding-agent' };
  const previous = [old, beforeCut, otherTool];
  const grown = previous.map(b => ({ ...b, inputTokens: 200, totalTokens: 220 }));
  const newModel = { ...old, model: 'other' };
  const newProject = { ...old, project: 'other' };
  const sync = (rows, skipped) => f.run(restrict(['omp', 'pi-coding-agent']) + `
    for (const source of Object.keys(parsers)) parsers[source] = async () => ({
      buckets: ${JSON.stringify(rows)}.filter(b => b.source === source), sessions: [],
      skipped: source === 'omp' && ${skipped},
      warnings: ['fixture: informational warning'],
    });
    const { runSync } = await import('./src/sync.js');
    await runSync({ quiet: true, surface: 'daemon', throws: true });
  `);
  await sync(previous, false);
  const sent = () => received.splice(0).flatMap(p => p.buckets ?? []).map(bucketKey).sort();
  sent();
  const current = [...grown, newModel, newProject];
  await sync(current, true);
  assert.deepEqual(sent(), [beforeCut, otherTool, newProject].map(bucketKey).sort());
  assert.equal(f.read('state.json').buckets[bucketKey(old)], bucketHash(old));
  await sync(current, false);
  assert.deepEqual(sent(), [old, newModel].map(bucketKey).sort());
  assert.equal(f.read('state.json').buckets[bucketKey(old)], bucketHash(grown[0]));
});

async function codexFixture(t, { uploadProject = false, direct = false, activity = false } = {}) {
  const f = fixture(t);
  const { apiUrl, received, stored } = await server(t, f, { codexUltrafast: { startAt: T }, uploadProject, activity });
  f.write('config.json', { apiKey: 'vbu_fixture', apiUrl, hostname: 'fixture-host', magpieStartAt: direct ? undefined : 'none' });
  const dir = join(f.env.CODEX_HOME, 'sessions');
  mkdirSync(dir, { recursive: true });
  const model = direct ? 'gpt-5' : 'group/lab';
  const restored = 'magpie/deepseek/deepseek-flash';
  function record(id, timestamp, total) {
    const usage = { input_tokens: total - 2, output_tokens: 2, total_tokens: total };
    return { type: 'token_usage_record', timestamp, payload: { response_id: id, usage, thread_token_usage: usage } };
  }
  function rollout(id, timestamp, total, parent, meta = {}) {
    const file = join(dir, `rollout-${id}.jsonl`);
    writeFileSync(file, [
      { type: 'session_meta', timestamp, payload: { id, cwd: '/fixture', model_provider: direct ? 'openai' : 'magpie',
        forked_from_id: parent?.id, ...meta } },
      { type: 'turn_context', timestamp, payload: { model } },
      ...(parent ? [record(parent.id, parent.timestamp ?? timestamp, parent.total)] : []),
      record(id, timestamp, total),
    ].map(JSON.stringify).join('\n') + '\n');
    return file;
  }
  const ledger = (id, total, t = T) => JSON.stringify({ t, agent: 'codex', provider: 'deepseek', model: 'deepseek-flash',
    response_id: id, status: 200, in: total - 2, out: 2, cache_read: 0, cache_write: 0 }) + '\n';
  const sync = (setup = '') => f.run(setup + restrict(['codex']) + `
    const { runSync } = await import('./src/sync.js');
    await runSync({ quiet: true, surface: 'daemon', throws: true });
  `);
  const history = () => f.read('sync-history.json').entries.at(-1).tools.codex;
  return { f, rollout, record, ledger, sync, received, stored, history, model, restored };
}

// Two rollouts contribute to the same half hour. Only the first call needs
// the archive. The live-only view has either one combined row or two rows.
async function codexUpgrade(t, { merge = false, direct = false, totals = [120, 120] } = {}) {
  const { f, rollout, ledger, sync, received, stored, history, model, restored } =
    await codexFixture(t, { uploadProject: merge, direct });
  const first = rollout('first', T, totals[0]);
  const second = rollout('second', T, totals[1]);
  if (!direct) writeFileSync(f.env.VIBE_USAGE_MAGPIE_TEST_FILE, merge ? ledger('second', totals[1]) : '');
  const cloud = () => Object.fromEntries([...stored.values()].filter(b => b.bucketStart === T).map(b => [b.model, b.totalTokens]));
  const hashes = () => Object.fromEntries(Object.entries(f.read('state.json').buckets).filter(([key]) => key.endsWith('|' + T)));
  await sync();
  const expected = merge ? { [model]: totals[0], [restored]: totals[1] } : { [model]: totals[0] + totals[1] };
  assert.deepEqual(cloud(), expected);
  const before = hashes();
  received.length = 0;
  async function checkUpgrade() {
    const result = await sync();
    assert.equal(history().indexing, undefined);
    assert.match(result.stderr, /模型归属发生翻转.*暂停上传 1 个窗口/);
    assert.equal(history().warnings.upload_withheld, 1);
    assert.deepEqual(cloud(), expected);
    assert.deepEqual(hashes(), before);
    assert.ok(received.flatMap(p => p.buckets ?? []).every(b => b.bucketStart !== T));
  }
  if (!direct) {
    const archive = join(f.root, 'usage-archive', 'usage-000001.jsonl');
    mkdirSync(dirname(archive));
    writeFileSync(archive, ledger('first', totals[0]));
    await checkUpgrade();
  }
  return { f, first, second, rollout, ledger, sync, checkUpgrade, received, stored, history, hashes, before };
}

for (const direct of [false, true]) {
  test(`Codex indexing: ${direct ? 'ordinary users still upload partial sums' : 'an archive split stays at 240 across a partial read'}`, async t => {
    const { f, first, rollout, sync, checkUpgrade, received, history, hashes, before } = await codexUpgrade(t, { direct });
    // A cold cache, three headers and the two recent rollouts use up the
    // default non-TTY budget (5 reads x 9 s). Only the archived call waits.
    f.env.VIBE_USAGE_CACHE_DIR = join(f.root, 'cold');
    utimesSync(first, 1, 1);
    rollout('today', NEXT, 60);
    await sync(`
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const open = fs.createReadStream;
      let now = Date.parse('2026-11-05T10:00:00Z');
      Date.now = () => now;
      fs.createReadStream = (path, ...args) => {
        if (path.startsWith(process.env.CODEX_HOME)) now += 9000;
        return open(path, ...args);
      };
      syncBuiltinESMExports();
    `);
    assert.deepEqual(history().indexing, { phase: 'usage', completed: 2, total: 3 });
    assert.equal(history().skipped, undefined);
    const sent = received.flatMap(p => p.buckets ?? []).map(b => [b.bucketStart, b.totalTokens]).sort();
    assert.deepEqual(sent, direct ? [[T, 120], [NEXT, 60]] : [[NEXT, 60]]);
    if (direct) {
      assert.equal(history().warnings?.upload_withheld, undefined);
      await sync();
      assert.deepEqual(hashes(), before);
    } else {
      assert.deepEqual(hashes(), before);
      assert.equal(history().warnings.upload_withheld, 1);
      await checkUpgrade();
    }
  });
}

test('Codex archive merge stays at 240 across complete reads', async t => {
  const { checkUpgrade } = await codexUpgrade(t, { merge: true });
  await checkUpgrade();
});

const denyRead = (file, method) => `
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  const original = fs.${method};
  fs.${method} = (path, ...args) => {
    if (path === ${JSON.stringify(file)}) throw Object.assign(new Error('fixture'), { code: 'EACCES' });
    return original(path, ...args);
  };
  syncBuiltinESMExports();
`;
const denyStat = file => denyRead(file, 'statSync');
const noDecoder = `
  import zlib from 'node:zlib';
  Object.defineProperty(zlib, 'createZstdDecompress', { value: undefined });
`;

test('Codex keeps the archive split protected when a listed rollout cannot be read', async t => {
  const { first, sync, checkUpgrade, history, hashes, before } = await codexUpgrade(t);
  await sync(denyStat(first));
  assert.deepEqual(hashes(), before);
  assert.equal(history().warnings.read_failed, 1);
  await checkUpgrade();
});

test('Codex archive merge stays at 2,976 when zstd is unavailable and plain rollouts return', async t => {
  const { first, second, sync, checkUpgrade, history, hashes, before } = await codexUpgrade(t, { merge: true, totals: [2528, 448] });
  const originals = new Map();
  for (const file of [first, second]) {
    const plain = readFileSync(file);
    originals.set(file, plain);
    // On Node 20 the decoder is already absent and the file is never opened.
    writeFileSync(file + '.zst', zlib.zstdCompressSync?.(plain) ?? plain);
    rmSync(file);
    await sync(noDecoder);
    assert.equal(history().warnings.decoder_unavailable, 1);
    assert.equal(history().skipped, undefined);
    assert.equal(history().buckets, file === first ? 1 : 0, 'also exercise the empty sync fast path');
    assert.deepEqual(hashes(), before);
  }
  for (const [file, plain] of originals) {
    writeFileSync(file, plain);
    rmSync(file + '.zst');
  }
  await checkUpgrade();
});

const cannotDenyOpen = process.platform === 'win32' || process.getuid?.() === 0;
for (const [failure, direct] of [['decoder', false], ['stat', false], ['open', false], ['decoder', true]]) {
  test(`Codex updates today's half hour every run despite a week-old ${failure} failure${direct ? ' without Magpie' : ''}`, async t => {
    if (failure === 'open' && cannotDenyOpen) {
      return t.skip('requires POSIX file permissions and a non-root user');
    }
    const { f, first, rollout, ledger, sync, stored, history, hashes, before, checkUpgrade } = await codexUpgrade(t, { direct });
    const today = '2026-11-12T09:00:00.000Z';
    const plain = readFileSync(first);
    const compressed = failure === 'decoder';
    if (compressed) {
      // Compression happens today. Its mtime is not the last call's time.
      writeFileSync(first + '.zst', zlib.zstdCompressSync?.(plain) ?? plain);
      utimesSync(first + '.zst', new Date(today), new Date(today));
      rmSync(first);
    } else {
      utimesSync(first, new Date(T), new Date(T));
      if (failure === 'open') {
        f.env.VIBE_USAGE_CODEX_CACHE = '0';
        chmodSync(first, 0o000);
      }
    }
    const setup = compressed ? noDecoder : failure === 'stat' ? denyStat(first) : '';
    for (const [minute, delta, total] of [[5, 20, 20], [15, 40, 60], [25, 40, 100]]) {
      const now = Date.parse(today) + minute * 60_000;
      const at = new Date(now).toISOString();
      const id = `today-${minute}`;
      rollout(id, at, delta);
      if (!direct) appendFileSync(f.env.VIBE_USAGE_MAGPIE_TEST_FILE, ledger(id, delta, at));
      const result = await sync(setup + `Date.now = () => ${now};`);
      const rows = [...stored.values()].filter(b => b.bucketStart === today);
      assert.deepEqual(rows.map(b => [b.model, b.totalTokens]), [[direct ? 'gpt-5' : 'magpie/deepseek/deepseek-flash', total]]);
      assert.equal(history().skipped, undefined);
      assert.equal(history().warnings[compressed ? 'decoder_unavailable' : 'read_failed'], 1);
      assert.equal(history().warnings.upload_withheld, direct ? undefined : 1);
      if (!direct) assert.deepEqual(hashes(), before);
      if (compressed) {
        assert.match(result.stderr, /请升级到 Node 22\.15 或更高版本/);
        assert.doesNotMatch(result.stderr, /下次同步会重新核对/);
      }
    }
    if (compressed) {
      rmSync(first + '.zst');
      writeFileSync(first, plain);
    } else {
      chmodSync(first, 0o600);
    }
    if (!direct) await checkUpgrade();
  });
}

for (const failure of ['compressed', 'absent', 'stat', 'replay-index']) {
  test(`Codex without Magpie uploads the fork and recent usage when the parent is unavailable (${failure})`, async t => {
    const { f, rollout, sync, received, history } = await codexFixture(t, { direct: true });
    const forkAt = '2026-11-11T09:00:00.000Z';
    const today = '2026-11-12T09:00:00.000Z';
    const parent = rollout('parent', T, 3000);
    await sync(); // Upload the parent and cache its header before the fork exists.
    received.length = 0;
    // The copied record retains its original timestamp. Even without a
    // parent index it contributes to the same already-uploaded bucket.
    rollout('fork', forkAt, 15, { id: 'parent', total: 3000, timestamp: T });
    rollout('recent', today, 42);
    const missingDecoder = failure === 'compressed' || failure === 'absent';
    if (missingDecoder) {
      // An unrelated compressed rollout must not block a fork whose parent
      // is no longer on this machine.
      const file = failure === 'compressed' ? parent : rollout('unrelated', T, 100);
      const plain = readFileSync(file);
      writeFileSync(file + '.zst', zlib.zstdCompressSync?.(plain) ?? plain);
      rmSync(file);
      if (failure === 'absent') rmSync(parent);
    }
    const setup = missingDecoder ? noDecoder : failure === 'stat' ? denyStat(parent) : denyRead(parent, 'createReadStream');
    await sync(setup);
    assert.equal(history().skipped, undefined);
    if (missingDecoder) assert.equal(history().warnings.decoder_unavailable, 1);
    const sent = () => received.flatMap(p => p.buckets ?? []).map(b => [b.bucketStart, b.totalTokens]).sort();
    assert.deepEqual(sent(), [[forkAt, 15], [today, 42]]);
    received.length = 0;
    rollout('more', today, 18);
    await sync(setup);
    assert.equal(history().skipped, undefined);
    assert.deepEqual(sent(), [[today, 60]]);
    assert.equal(f.read('config.json').magpieStartAt, undefined);
  });
}

for (const failure of ['decoder', 'stat', 'replay-index']) {
  test(`Codex keeps 3,015 tokens across a parent ${failure} failure and recovery after rotation`, async t => {
    const { f, rollout, ledger, sync, received, stored, history, restored } = await codexFixture(t);
    const forkAt = '2026-11-11T09:00:00.000Z';
    const today = '2026-11-12T09:05:00.000Z';
    const parent = rollout('parent', T, 3000);
    utimesSync(parent, new Date(T), new Date(T));
    const live = f.env.VIBE_USAGE_MAGPIE_TEST_FILE;
    writeFileSync(live, ledger('parent', 3000));
    // A collector that last saw the parent alone has its header but no replay
    // index. Let a second, uncached sync upload the correct fork window.
    if (failure === 'replay-index') await sync();
    rollout('fork', forkAt, 15, { id: 'parent', total: 3000 });
    appendFileSync(live, ledger('fork', 15, forkAt));
    await sync('process.env.VIBE_USAGE_CODEX_CACHE = "0";');
    const rows = () => [...stored.values()].map(b => [b.bucketStart, b.model, b.totalTokens]).sort();
    assert.deepEqual(rows(), [[T, restored, 3000], [forkAt, restored, 15]]);
    const before = f.read('state.json').buckets;
    const forkSession = received.flatMap(p => p.sessions ?? []).find(s => s.firstMessageAt === forkAt);
    received.length = 0;

    mkdirSync(join(f.root, 'usage-archive'));
    writeFileSync(join(f.root, 'usage-archive', 'usage-000001.jsonl'), ledger('parent', 3000));
    writeFileSync(live, ledger('fork', 15, forkAt));
    const plain = readFileSync(parent);
    if (failure === 'decoder') {
      writeFileSync(parent + '.zst', zlib.zstdCompressSync?.(plain) ?? plain);
      utimesSync(parent + '.zst', new Date(today), new Date(today));
      rmSync(parent);
    }
    const setup = failure === 'decoder' ? noDecoder : failure === 'stat' ? denyStat(parent) : denyRead(parent, 'createReadStream');
    await sync(setup + `Date.now = () => ${Date.parse(today)};`);
    const failed = history();
    const during = f.read('state.json').buckets;
    if (failure === 'decoder' && !zlib.zstdCompressSync) {
      // Node 20 can only recover once Codex restores the plain rollout.
      writeFileSync(parent, plain);
      rmSync(parent + '.zst');
    }
    await sync();
    assert.equal([...stored.values()].reduce((sum, b) => sum + b.totalTokens, 0), 3015);
    assert.deepEqual(rows(), [[T, restored, 3000], [forkAt, restored, 15]]);
    assert.equal(failed.skipped, undefined);
    assert.equal(failed.buckets, 0);
    assert.equal(failed.sessions, 0);
    assert.equal(failed.warnings.upload_withheld, 1);
    assert.equal(failed.warnings[failure === 'decoder' ? 'decoder_unavailable' : 'read_failed'], 1);
    assert.deepEqual(during, before);
    assert.equal(history().skipped, undefined);
    assert.equal(history().buckets, 2);
    assert.deepEqual(received.flatMap(p => p.buckets ?? []), []);
    assert.ok(received.flatMap(p => p.sessions ?? []).every(s => s.sessionHash !== forkSession.sessionHash));
  });
}

test('a denied old header may belong to a fork’s missing parent, so its replay must not upload', { skip: cannotDenyOpen }, async t => {
  const { f, first, sync, received, history, hashes, before } = await codexUpgrade(t);
  const fork = readFileSync(first, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  fork[0].payload = { ...fork[0].payload, id: 'fork', forked_from_id: 'first' };
  for (const line of fork) line.timestamp = '2026-11-12T09:00:00.000Z';
  writeFileSync(join(dirname(first), 'rollout-fork.jsonl'), fork.map(JSON.stringify).join('\n') + '\n');
  f.env.VIBE_USAGE_CODEX_CACHE = '0';
  utimesSync(first, new Date(T), new Date(T));
  chmodSync(first, 0o000);
  await sync();
  assert.deepEqual(received.flatMap(p => p.buckets ?? []), []);
  assert.equal(history().skipped, undefined);
  assert.equal(history().buckets, 1); // The other rollout is still parsed.
  assert.equal(history().warnings.read_failed, 1);
  assert.deepEqual(hashes(), before);
});

test('30 days without zstd: independent Codex usage uploads daily while a growing fork waits for its parent', async t => {
  const { f, rollout, record, ledger, sync, received, stored, history, restored } = await codexFixture(t);
  const forkAt = '2026-11-11T09:00:00.000Z';
  const parent = rollout('parent', T, 3000);
  const fork = rollout('fork', forkAt, 15, { id: 'parent', total: 3000 });
  const live = f.env.VIBE_USAGE_MAGPIE_TEST_FILE;
  writeFileSync(live, ledger('parent', 3000) + ledger('fork', 15, forkAt));
  await sync();
  const before = f.read('state.json').buckets;
  assert.equal(Object.keys(before).length, 2);
  received.length = 0;
  mkdirSync(join(f.root, 'usage-archive'));
  writeFileSync(join(f.root, 'usage-archive', 'usage-000001.jsonl'), ledger('parent', 3000));
  writeFileSync(live, ledger('fork', 15, forkAt));
  const plain = readFileSync(parent);
  writeFileSync(parent + '.zst', zlib.zstdCompressSync?.(plain) ?? plain);
  const compressedAt = new Date(Date.parse(forkAt) + 86_400_000);
  utimesSync(parent + '.zst', compressedAt, compressedAt);
  rmSync(parent);
  const delayed = [];
  for (let day = 1; day <= 30; day++) {
    const now = Date.parse(forkAt) + day * 86_400_000;
    const today = new Date(now).toISOString();
    const later = new Date(now + 1_800_000).toISOString();
    rollout('independent-' + day, today, 42);
    appendFileSync(fork, JSON.stringify(record('fork-' + day, later, 100 + day)) + '\n');
    delayed.push([later, 100 + day]);
    appendFileSync(live, ledger('independent-' + day, 42, today) + ledger('fork-' + day, 100 + day, later));
    await sync(noDecoder + `Date.now = () => ${now + 3_600_000};`);
    assert.equal(history().skipped, undefined, 'day ' + day);
    assert.equal(history().warnings.decoder_unavailable, 1);
    assert.equal(history().warnings.upload_withheld, 1);
    const sent = received.splice(0);
    assert.deepEqual(sent.flatMap(p => p.buckets).map(b => [b.bucketStart, b.model, b.totalTokens]), [[today, restored, 42]]);
    assert.deepEqual(sent.flatMap(p => p.sessions).map(s => s.firstMessageAt), [today]);
    const hashes = f.read('state.json').buckets;
    for (const [key, hash] of Object.entries(before)) assert.equal(hashes[key], hash);
  }
  const original = b => b.bucketStart === T || b.bucketStart === forkAt;
  const total = matches => [...stored.values()].filter(matches).reduce((sum, b) => sum + b.totalTokens, 0);
  assert.equal(total(original), 3015);
  assert.equal(total(b => !original(b)), 1260);
  writeFileSync(parent, plain);
  rmSync(parent + '.zst');
  await sync();
  assert.deepEqual(received.splice(0).flatMap(p => p.buckets).map(b => [b.bucketStart, b.totalTokens]).sort(), delayed);
  assert.equal(total(original), 3015);
  await sync();
  assert.deepEqual(received, []);
});

for (const uploadProject of [true, false]) {
  test(`a missing parent holds only the sub-agent's mapped windows (uploadProject=${uploadProject})`, async t => {
    const { f, rollout, record, sync, received, history } = await codexFixture(t, { uploadProject, activity: true });
    f.write('config.json', { ...f.read('config.json'), magpieStartAt: T });
    const at = '2026-11-12T09:00:00.000Z';
    const next = '2026-11-12T09:30:00.000Z';
    const plain = { model_provider: 'openai' };
    const other = { ...plain, cwd: '/other' };
    const parent = rollout('parent', T, 3000, null, plain);
    utimesSync(parent, new Date(T), new Date(T));
    rollout('readable', NEXT, 100, null, other);
    const child = rollout('child', at, 15, { id: 'parent', total: 3000 }, {
      ...plain, forked_from_id: undefined, source: { subagent: { thread_spawn: { parent_thread_id: 'parent' } } },
    });
    const more = (file, id, start, seconds) => {
      const end = new Date(Date.parse(start) + seconds * 1000).toISOString();
      appendFileSync(file, JSON.stringify(record(id, end, 5)) + '\n');
    };
    more(child, 'child-more', at, 10);
    await sync();
    const before = f.read('state.json');
    const rows = () => received.splice(0).flatMap(p => p.buckets ?? []).map(b => [b.project, b.bucketStart, b.totalTokens]).sort();
    const project = uploadProject ? 'fixture' : 'unknown';
    assert.ok(rows().some(([p, time, total]) => p === project && time === at && total === 20));
    assert.equal(Object.keys(before.activity).length, 1);

    // A partial total of 40 would overwrite the old 20. The other fork has
    // a readable parent and shares this window only with hidden projects.
    more(rollout('same', at, 35, null, plain), 'same-more', at, 5);
    rollout('other', at, 7, { id: 'readable', total: 100 }, other);
    more(rollout('new', next, 37, null, plain), 'new-more', next, 7);
    await sync(denyStat(parent));
    assert.equal(history().skipped, undefined);
    assert.equal(history().warnings.upload_withheld, 1);
    assert.deepEqual(received.flatMap(p => p.activity ?? []).map(a => a.bucketStart), [next]);
    assert.deepEqual(rows(), [[project, next, 42], ...(uploadProject ? [['other', at, 7]] : [])].sort());
    const during = f.read('state.json');
    for (const part of ['activity', 'buckets']) {
      for (const [key, hash] of Object.entries(before[part])) assert.equal(during[part][key], hash);
    }
    await sync();
    assert.deepEqual(rows(), [[project, at, uploadProject ? 60 : 67]]);
  });
}

test('an unreadable parent index rebuilt from a slim manifest holds only its own fork', async t => {
  const { rollout, sync, received, history } = await codexFixture(t);
  const parent = rollout('parent', T, 3000);
  utimesSync(parent, new Date(T), new Date(T));
  const replay = { id: 'parent', total: 3000 };
  rollout('old', NEXT, 15, replay);
  await sync();
  received.length = 0;
  const at = '2026-11-12T09:00:00.000Z';
  rollout('new-fork', at, 18, replay);
  // This different parent has genuinely gone, with no unreadable header.
  rollout('unrelated', '2026-11-12T09:30:00.000Z', 42, null, { forked_from_id: 'gone' });
  await sync(denyRead(parent, 'createReadStream') + `
    Date.now = () => Date.parse('2026-11-13T00:00:00Z');
    const { removeCodexFileCache } = await import('./src/parsers/codex-cache.js');
    removeCodexFileCache(process.env.CODEX_HOME, ${JSON.stringify(parent)});
  `);
  assert.equal(history().warnings?.read_failed, 1);
  assert.equal(history().warnings.upload_withheld, 1);
  assert.deepEqual(received.splice(0).flatMap(p => p.buckets ?? []).map(b => b.totalTokens), [42]);
  await sync();
  assert.deepEqual(received.flatMap(p => p.buckets ?? []).map(b => b.totalTokens), [18]);
});

test('sync automatically chooses none on first use and current half-hour end after a Key rebound', async t => {
  const f = fixture(t);
  const { apiUrl } = await server(t, f);
  f.write('config.json', { apiKey: 'vbu_fixture_new', apiUrl, hostname: 'fixture-host' });
  seedOmp(f); seedLedger(f);
  const command = restrict(['omp']) + `const { runSync } = await import('./src/sync.js'); await runSync({ quiet: true, surface: 'daemon', throws: true });`;
  const first = await f.run(command);
  assert.match(first.stderr, /已确定切点 none/);
  assert.equal(f.read('config.json').magpieStartAt, 'none');
  const config = f.read('config.json'); delete config.magpieStartAt; config.apiKey = 'vbu_fixture_rotated';
  f.write('config.json', config);
  const before = Date.now();
  const changed = await f.run(command);
  assert.match(changed.stderr, /已确定切点/);
  const cut = Date.parse(f.read('config.json').magpieStartAt);
  assert.ok(cut > before && cut <= Date.now() + 1_800_000);
});

test('a cut that cannot be stored because the config was reset meanwhile is not applied (#266)', async t => {
  const f = fixture(t);
  const reset = { hostname: 'fixture-host' };
  const { apiUrl, received } = await server(t, f, {}, { onSettings: () => f.write('config.json', reset) });
  f.write('config.json', { apiKey: 'vbu_fixture', apiUrl, hostname: 'fixture-host' });
  seedOmp(f); seedLedger(f);
  const synced = await f.run(restrict(['omp']) + `const { runSync } = await import('./src/sync.js'); await runSync({ quiet: true, surface: 'daemon', throws: true });`);
  assert.doesNotMatch(synced.stderr, /已确定切点/);
  assert.deepEqual(f.read('config.json'), reset);
  // Nobody will remember a cut, so the running sync keeps the original name:
  // the next one cannot upload the same window again under another.
  assert.deepEqual(received.flatMap(p => p.buckets).map(b => b.model), ['group/lab']);
});

test('an installed daemon leaves manual sync unrenamed until a daemon run sets the cut', { skip: process.platform !== 'darwin' }, async t => {
  const f = fixture(t);
  const { apiUrl, received } = await server(t, f);
  const plist = join(f.root, 'Library', 'LaunchAgents', 'ai.vibecafe.vibe-usage.plist');
  mkdirSync(dirname(plist), { recursive: true }); writeFileSync(plist, 'synthetic service presence');
  f.write('config.json', { apiKey: 'vbu_fixture', apiUrl, hostname: 'fixture-host' });
  seedOmp(f); seedLedger(f);
  const command = surface => restrict(['omp']) + `const { runSync } = await import('./src/sync.js'); await runSync({ quiet: true, surface: '${surface}', throws: true });`;
  await f.run(command('cli'));
  assert.equal(f.read('config.json').magpieStartAt, undefined);
  assert.equal(received[0].buckets[0].model, 'group/lab');
  await f.run(command('daemon'));
  assert.equal(f.read('config.json').magpieStartAt, NEXT);
  assert.equal(received.length, 1);
});

const servicePlatform = process.platform === 'darwin' ? 'launchd'
  : process.platform === 'linux' && existsSync('/run/systemd/system') ? 'systemd' : null;
async function writeService(f, script) {
  const { generateLaunchdPlist, generateSystemdUnit } = await import('../src/daemon-service.js');
  const file = servicePlatform === 'launchd'
    ? join(f.root, 'Library', 'LaunchAgents', 'ai.vibecafe.vibe-usage.plist')
    : join(f.root, '.config', 'systemd', 'user', 'vibe-usage.service');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, (servicePlatform === 'launchd' ? generateLaunchdPlist : generateSystemdUnit)(process.execPath, script, undefined, {}));
}

test('a service whose launch path is gone no longer holds the cut back (#238)', { skip: !servicePlatform }, async t => {
  const f = fixture(t);
  const { apiUrl, received } = await server(t, f);
  f.write('config.json', { apiKey: 'vbu_fixture', apiUrl, hostname: 'fixture-host' });
  seedOmp(f); seedLedger(f);
  const command = surface => restrict(['omp']) + `const { runSync } = await import('./src/sync.js'); await runSync({ quiet: true, surface: '${surface}', throws: true });`;
  // A service that can still start: the app waits for it, as before.
  await writeService(f, join(process.cwd(), 'bin', 'vibe-usage.js'));
  await f.run(command('mac-app'));
  assert.equal(f.read('config.json').magpieStartAt, undefined);
  assert.deepEqual(received.flatMap(p => p.buckets).map(b => b.model), ['group/lab']);
  // Its CLI script is deleted ("Cannot find module"): it never runs a daemon
  // sync again, so the app sets the cut after what was uploaded unrenamed.
  await writeService(f, join(f.root, 'gone', 'bin', 'vibe-usage.js'));
  const cut = await f.run(command('mac-app'));
  assert.match(cut.stderr, /已确定切点 2026-11-05T09:30:00.000Z/);
  assert.equal(f.read('config.json').magpieStartAt, NEXT);
  assert.equal(received.length, 1, 'the uploaded window keeps its original name');
  // New usage after the cut is restored; the old window is not re-sent.
  const later = '2026-11-05T09:40:00Z';
  writeFileSync(join(f.env.VIBE_USAGE_OMP_SESSION_DIRS, 'session.jsonl'), readFileSync(join(f.env.VIBE_USAGE_OMP_SESSION_DIRS, 'session.jsonl'), 'utf8')
    + JSON.stringify({ type: 'message', id: 'reply-later', timestamp: later, message: { role: 'assistant', provider: 'magpie', model: 'group/lab',
      responseId: 'reply-later', usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 0 } } }) + '\n');
  writeFileSync(f.env.VIBE_USAGE_MAGPIE_TEST_FILE, readFileSync(f.env.VIBE_USAGE_MAGPIE_TEST_FILE, 'utf8') + JSON.stringify({ t: later, agent: 'omp',
    provider: 'deepseek', model: 'deepseek-flash', response_id: 'reply-later', status: 200, in: 100, out: 20, cache_read: 30, cache_write: 0 }) + '\n');
  await f.run(command('cli'));
  assert.deepEqual(received.slice(1).flatMap(p => p.buckets).map(b => `${b.model}@${b.bucketStart}`), [`magpie/deepseek/deepseek-flash@${NEXT}`]);
});

test('a service unit not in a generated form keeps the app waiting, whatever it points at (#238)', { skip: !servicePlatform }, async t => {
  const { handEditedUnits } = await import('./fixtures/service-units.js');
  const command = restrict(['omp']) + `const { runSync } = await import('./src/sync.js'); await runSync({ quiet: true, surface: 'mac-app', throws: true });`;
  const unitsFor = root => handEditedUnits({ node: process.execPath, script: join(process.cwd(), 'bin', 'vibe-usage.js'),
    npx: join(root, 'nodebin', 'npx'), spacedScript: join(root, 'my tools', 'vibe-usage.js'), goneScript: join(root, 'gone', 'vibe-usage.js') });
  for (const name of Object.keys(unitsFor('/x')[servicePlatform])) {
    const f = fixture(t);
    const { apiUrl, received } = await server(t, f);
    f.write('config.json', { apiKey: 'vbu_fixture', apiUrl, hostname: 'fixture-host' });
    seedOmp(f); seedLedger(f);
    for (const file of [join(f.root, 'nodebin', 'npx'), join(f.root, 'my tools', 'vibe-usage.js')]) {
      mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, '');
    }
    const unitFile = servicePlatform === 'launchd'
      ? join(f.root, 'Library', 'LaunchAgents', 'ai.vibecafe.vibe-usage.plist')
      : join(f.root, '.config', 'systemd', 'user', 'vibe-usage.service');
    mkdirSync(dirname(unitFile), { recursive: true });
    writeFileSync(unitFile, unitsFor(f.root)[servicePlatform][name]);
    await f.run(command);
    assert.equal(f.read('config.json').magpieStartAt, undefined, name);
    assert.deepEqual(received.flatMap(p => p.buckets).map(b => b.model), ['group/lab'], name);
  }
});

test('init preserves a dated or none cut while rebuilding config', async t => {
  const f = fixture(t);
  const { apiUrl } = await server(t, f);
  for (const magpieStartAt of [T, 'none']) {
    f.write('config.json', { magpieStartAt, extraRoots: { codex: [] } });
    await f.run(restrict([]) + `const { runInit } = await import('./src/init.js'); await runInit({ apiKey: 'vbu_fixture_init', noDaemon: true });`);
    assert.equal(f.read('config.json').magpieStartAt, magpieStartAt);
    assert.equal(f.read('config.json').apiUrl, apiUrl);
  }
});

test('reset deletes remotely before clearing state/cut and resyncing; cancellation/failure keeps both', async () => {
  for (const args of [[], ['--local']]) {
    saveConfig({ apiKey: 'vbu_fixture', hostname: 'fixture-host', magpieStartAt: T, kikiStartAt: NEXT });
    saveState(stateOf(bucket()));
    const order = [];
    await runReset(args, {
      prompt: async () => 'y',
      deleteAllData: async () => {
        order.push('delete');
        assert.equal(loadConfig().magpieStartAt, T);
        assert.equal(Object.keys(loadState().buckets).length, 1);
        return { deleted: 1 };
      },
      runSync: async () => {
        order.push('sync');
        assert.equal(loadConfig().magpieStartAt, undefined);
        assert.equal(loadConfig().kikiStartAt, NEXT);
        assert.deepEqual(loadState(), { ...stateOf(), rebuildMagpie: true });
      },
    });
    assert.deepEqual(order, ['delete', 'sync']);
  }
  saveConfig({ apiKey: 'vbu_fixture', magpieStartAt: T }); saveState(stateOf(bucket()));
  await runReset([], { prompt: async () => 'n' });
  assert.equal(loadConfig().magpieStartAt, T);
  const exit = process.exit;
  process.exit = () => { throw new Error('exit'); };
  try {
    await assert.rejects(runReset([], { prompt: async () => 'y', deleteAllData: async () => { throw new Error('fixture failure'); } }), /exit/);
  } finally { process.exit = exit; }
  assert.equal(loadConfig().magpieStartAt, T);
  assert.equal(Object.keys(loadState().buckets).length, 1);
});

test('quiet sync reports recent unmatched windows and ledger failures without uploading those buckets', async t => {
  const f = fixture(t);
  const { apiUrl, received } = await server(t, f);
  f.write('config.json', { apiKey: 'vbu_fixture', apiUrl, hostname: 'fixture-host', magpieStartAt: 'none' });
  seedOmp(f, new Date().toISOString());
  const command = restrict(['omp']) + `const { runSync } = await import('./src/sync.js'); await runSync({ quiet: true, surface: 'daemon', throws: true });`;
  const pending = await f.run(command);
  assert.match(pending.stderr, /最近 10 分钟.*等待下次同步/);
  assert.equal(received.flatMap(p => p.buckets).length, 0);
  mkdirSync(f.env.VIBE_USAGE_MAGPIE_TEST_FILE);
  const failed = await f.run(command);
  assert.match(failed.stderr, /本机账本读取失败.*读取权限/);
  assert.equal(received.flatMap(p => p.buckets).length, 0);
});

test('quiet daemon sync summarizes withheld windows once per reason on stderr', async t => {
  const f = fixture(t);
  const { apiUrl, received } = await server(t, f);
  f.write('config.json', { apiKey: 'vbu_fixture', apiUrl, hostname: 'fixture-host', magpieStartAt: 'none' });
  const old = ['omp', 'pi-coding-agent'].flatMap(source => [T, NEXT].map(bucketStart =>
    bucket({ source, bucketStart, project: 'unknown', model: 'magpie/deepseek/deepseek-flash' })));
  const waiting = bucket({ project: 'unknown', bucketStart: '2026-11-05T10:00:00.000Z' });
  const current = [...old.map(b => ({ ...b, model: 'group/lab' })), waiting];
  f.write('state.json', stateOf(...old));
  const result = await f.run(restrict(['omp', 'pi-coding-agent']) + `
    const current = ${JSON.stringify(current)};
    for (const source of Object.keys(parsers)) parsers[source] = async ({ magpie }) => {
      if (source === 'omp') magpie.pending.push(${JSON.stringify(waiting)});
      return { buckets: current.filter(b => b.source === source), sessions: [] };
    };
    const { runSync } = await import('./src/sync.js');
    await runSync({ quiet: true, surface: 'daemon', throws: true });
  `);
  const lines = result.stderr.split('\n').filter(line => line.includes('Magpie:'));
  assert.equal(lines.length, 2);
  assert.match(lines[0], /模型归属发生翻转.*暂停上传 4 个窗口.*omp、pi-coding-agent.*2026-11-05T09:00:00.000Z 至 2026-11-05T09:30:00.000Z.*请恢复本机账本/);
  assert.match(lines[1], /最近 10 分钟.*暂停上传 1 个窗口.*工具 omp.*2026-11-05T10:00:00.000Z 至 2026-11-05T10:00:00.000Z.*等待下次同步/);
  assert.doesNotMatch(result.stdout, /Magpie|暂停上传/);
  assert.equal(received.length, 0);
  assert.deepEqual(f.read('state.json').buckets, stateOf(...old).buckets);
});

test('a deferred Cursor pass neither re-runs nor re-reports the Magpie window guards', async t => {
  const f = fixture(t);
  const { apiUrl, received } = await server(t, f);
  f.env.VIBE_USAGE_DEFERRED_GRACE_MS = '0';
  f.write('config.json', { apiKey: 'vbu_fixture', apiUrl, hostname: 'fixture-host', magpieStartAt: 'none' });
  const old = bucket({ project: 'unknown', model: 'magpie/deepseek/deepseek-flash' });
  const waiting = bucket({ project: 'unknown', bucketStart: NEXT });
  const cursor = bucket({ source: 'cursor', project: 'unknown', model: 'auto', bucketStart: NEXT });
  f.write('state.json', stateOf(old));
  const result = await f.run(restrict(['omp', 'cursor']) + `
    parsers.omp = async ({ magpie }) => {
      magpie.pending.push(${JSON.stringify(waiting)});
      return { buckets: [${JSON.stringify({ ...old, model: 'group/lab' })}, ${JSON.stringify(waiting)}], sessions: [] };
    };
    parsers.cursor = async () => {
      await new Promise(resolve => setTimeout(resolve, 300));
      return { buckets: [${JSON.stringify(cursor)}], sessions: [] };
    };
    const { runSync } = await import('./src/sync.js');
    await runSync({ quiet: true, surface: 'daemon', throws: true });
  `);
  const lines = result.stderr.split('\n').filter(line => line.includes('Magpie:'));
  assert.equal(lines.length, 2, 'one summary per reason, from the first pass only');
  assert.match(lines[0], /模型归属发生翻转.*暂停上传 1 个窗口.*工具 omp/);
  assert.match(lines[1], /最近 10 分钟.*暂停上传 1 个窗口.*工具 omp/);
  const uploaded = received.flatMap(p => p.buckets);
  assert.deepEqual(uploaded.map(b => b.source), ['cursor'], 'the second pass still uploads Cursor');
  const state = f.read('state.json').buckets;
  assert.ok(bucketKey(old) in state, 'the held Magpie hash survives both passes');
  assert.ok(bucketKey({ ...cursor, hostname: 'fixture-host' }) in state);
});

test('no Magpie installation leaves config and ordinary parser output unchanged', async t => {
  const f = fixture(t);
  const { apiUrl, received } = await server(t, f);
  f.write('config.json', { apiKey: 'vbu_fixture', apiUrl, hostname: 'fixture-host' });
  const expected = bucket({ model: 'ordinary', project: 'unknown' });
  const result = await f.run(restrict(['omp']) + `
    parsers.omp = async () => ({ buckets: [${JSON.stringify(expected)}], sessions: [] });
    const { runSync } = await import('./src/sync.js'); await runSync({ throws: true });
  `);
  assert.deepEqual(received[0].buckets, [expected]);
  assert.equal('magpieStartAt' in f.read('config.json'), false);
  assert.doesNotMatch(result.stderr, /Magpie/);
  assert.equal(existsSync(f.env.VIBE_USAGE_MAGPIE_TEST_FILE), false);
});
