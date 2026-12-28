// Codex signed in with ChatGPT and routed through Magpie: the session names
// `openai` (or a switcher's id) as its provider, so only the group name tells
// a routed call from a native one (#315).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFileSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import zlib from 'node:zlib';

const root = mkdtempSync(join(tmpdir(), 'vibe-codex-group-'));
const saved = { ...process.env };
const ledgerFile = join(root, 'ledger.jsonl');
Object.assign(process.env, { HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: root, VIBE_USAGE_STATE_DIR: root,
  VIBE_USAGE_CONFIG_DIR: root, VIBE_USAGE_CINDY_DIRS: join(root, 'absent'), VIBE_USAGE_CODEX_WORK_BUDGET_MS: '600000',
  VIBE_USAGE_MAGPIE_TEST_FILE: ledgerFile });
delete process.env.VIBE_USAGE_CODEX_CACHE;
test.after(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  rmSync(root, { recursive: true, force: true });
});
const { parse } = await import('../src/parsers/codex.js');
const { createMagpieContext } = await import('../src/parsers/magpie.js');

const now = Date.parse('2026-12-20T00:00:00Z');
const at = minutes => new Date(Date.parse('2026-12-18T08:00:00Z') + minutes * 60_000).toISOString();
const jsonl = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const meta = (id, minutes = 0, extra) => ({ type: 'session_meta', timestamp: at(minutes),
  payload: { id, cwd: '/Users/example/p', model_provider: 'openai', ...extra } });
const turn = (model, minutes, tier) => ({ type: 'turn_context', timestamp: at(minutes),
  payload: { model, ...(tier && { service_tier: tier }) } });
const call = (id, minutes, input, total) => {
  const usage = { input_tokens: input, output_tokens: 20, cached_input_tokens: 0, total_tokens: input + 20 };
  return { type: 'token_usage_record', timestamp: at(minutes),
    payload: { response_id: id, usage, thread_token_usage: { ...usage, total_tokens: total } } };
};
const answered = (id, minutes, input, extra) => ({ t: at(minutes), ms: 1, agent: 'codex', provider: 'deepseek',
  model: 'deepseek-flash', response_id: id, in: input, out: 20, cache_read: 0, cache_write: 0, status: 200, ...extra });
const context = extra => createMagpieContext({ startAt: 'none', now, tierCuts: new Map([['codex', now]]), ...extra });
const FLASH = 'magpie/deepseek/deepseek-flash';

let count = 0;
function home() {
  const dir = join(root, 'home-' + ++count);
  process.env.CODEX_HOME = join(dir, 'a');
  process.env.VIBE_USAGE_CACHE_DIR = join(dir, 'cache');
  const put = (name, rows, base = process.env.CODEX_HOME) => {
    const path = join(base, 'sessions', name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, name.endsWith('.zst') ? zlib.zstdCompressSync(Buffer.from(jsonl(rows))) : jsonl(rows));
    return path;
  };
  return { dir, put };
}
const totals = result => {
  const sums = {};
  for (const b of result.buckets) sums[b.model] = (sums[b.model] || 0) + b.inputTokens;
  return sums;
};

for (const provider of ['openai', 'custom', undefined]) {
  test(`a group call is matched under provider ${provider}, the native calls of the session are not touched`, async () => {
    const f = home();
    f.put('rollout-mixed.jsonl', [meta('mixed', 0, { model_provider: provider }), turn('gpt-6.3-astra', 0), call('n1', 1, 100, 120),
      turn('group/smart', 2), call('g1', 2, 200, 340), turn('team/group/Mixed.Case', 3), call('g2', 3, 300, 660),
      turn('group/smart', 4), call('g3', 4, 400, 1080), turn('groups/smart', 5), call('n2', 5, 500, 1600)]);
    writeFileSync(ledgerFile, jsonl([answered('g1', 2, 200), answered('g2', 3, 300),
      // Not a call through a group: never renamed, even with a matching row.
      answered('n1', 1, 100), answered('n2', 5, 500)]));
    const magpie = context().forParser();
    const result = await parse({ magpie });
    assert.deepEqual(totals(result), { 'gpt-6.3-astra': 100, [FLASH]: 500, 'group/smart': 400, 'groups/smart': 500 });
    assert.deepEqual([...magpie.sources], ['codex']);
    assert.equal((await parse({ magpie: context() })).cache.filesRead, 0);
  });
}

test('a compressed rollout and a sub-agent are matched too', { skip: !zlib.zstdCompressSync && 'zstd unavailable' }, async () => {
  const f = home();
  f.put('rollout-parent.jsonl.zst', [meta('parent'), turn('group/smart', 0), call('p1', 1, 100, 120)]);
  f.put('rollout-child.jsonl', [meta('child', 2, { source: { subagent: { thread_spawn: { parent_thread_id: 'parent' } } },
    parent_thread_id: 'parent' }), turn('group/smart', 2), call('c1', 3, 200, 220)]);
  writeFileSync(ledgerFile, jsonl([answered('p1', 1, 100), answered('c1', 3, 200)]));
  assert.deepEqual(totals(await parse({ magpie: context() })), { [FLASH]: 300 });
  assert.deepEqual(totals(await parse({ magpie: context() })), { [FLASH]: 300 });
});

test('an unresolved Ultrafast group call keeps the name it has as a native call', async () => {
  const f = home();
  f.put('rollout-fast.jsonl', [meta('fast'), turn('group/smart', 0, 'ultrafast'), call('g1', 1, 100, 120), call('g2', 61, 200, 340)]);
  writeFileSync(ledgerFile, '');
  const cut = at(60);
  const split = { 'group/smart': 100, 'group/smart-ultrafast': 200 };
  for (const [magpie, codexUltrafastStartAt, expected] of [
    [undefined, cut, split],
    [context(), cut, split],
    [context({ startAt: undefined }), cut, split],
    [context({ startAt: '2026-12-19T00:00:00Z' }), cut, split],
    [context({ tierCuts: new Map([['codex', 0]]) }), cut, split],
    [context(), undefined, { 'group/smart': 300 }],
  ]) assert.deepEqual(totals(await parse({ magpie, codexUltrafastStartAt })), expected);
  writeFileSync(ledgerFile, jsonl([answered('g1', 1, 100), answered('g2', 61, 200)]));
  assert.deepEqual(totals(await parse({ magpie: context(), codexUltrafastStartAt: cut })), { [FLASH]: 300 });
});

test('Codex takes part in the half hour checks for such calls only once they can be renamed', async () => {
  const f = home();
  f.put('rollout-a.jsonl', [meta('a'), turn('group/smart', 0), call('g1', 1, 100, 120)]);
  writeFileSync(ledgerFile, jsonl([answered('g1', 1, 100)]));
  const before = context({ startAt: undefined }).forParser();
  assert.deepEqual(totals(await parse({ magpie: before })), { 'group/smart': 100 });
  assert.deepEqual([...before.sources], []);
  const after = context({ startAt: '2026-12-19T00:00:00Z' }).forParser();
  assert.deepEqual(totals(await parse({ magpie: after })), { 'group/smart': 100 });
  assert.deepEqual([...after.sources], ['codex']);
  // A reset without the ledger waits for calls that need it, not for these.
  rmSync(ledgerFile);
  const reset = context().forParser({ trackLedgerWindows: true });
  assert.deepEqual(totals(await parse({ magpie: reset })), { 'group/smart': 100 });
  assert.equal(reset.ledgerWindowStarts.size, 0);
});

// ------------------------------------------------- caches of 0.15.19-0.15.23 ---
const files = dir => readdirSync(dir, { withFileTypes: true })
  .flatMap(entry => (entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)]));
// The tail guard hashes the last 4096 bytes. Keep every model name before
// them, or the tail is refused for its bytes and not for what it holds.
const pad = minutes => ({ type: 'event_msg', timestamp: at(minutes), payload: { type: 'agent_message', message: 'x'.repeat(5000) } });

// Those versions counted every call natively. Names of the same length go
// through the parser as native models first, and become groups in the rollouts
// and in every cache file with the stat signatures unchanged.
async function olderCaches() {
  const f = home();
  const extra = join(f.dir, 'b');
  const parent = [turn('grouq/smart', 0), call('p1', 3, 300, 320)];
  const paths = {
    native: f.put('rollout-native.jsonl', [meta('native'), turn('gpt-6.3-astra', 0), call('n1', 1, 100, 120)]),
    mixed: f.put('rollout-mixed.jsonl', [meta('mixed'), turn('gpt-6.3-astra', 0), call('m1', 1, 200, 220),
      turn('grouq/smart', 2), call('m2', 2, 210, 450), turn('gpt-6.3-astra', 3), pad(3)]),
    parent: f.put('rollout-parent.jsonl', [meta('parent'), ...parent]),
    fork: f.put('rollout-fork.jsonl', [meta('fork', 60, { forked_from_id: 'parent' }), ...parent, call('f1', 61, 310, 650)]),
    dup: f.put('rollout-dup.jsonl', [meta('dup'), turn('grouq/smart', 0), call('d1', 4, 400, 420)]),
  };
  mkdirSync(join(extra, 'sessions'), { recursive: true });
  linkSync(paths.dup, join(extra, 'sessions', 'rollout-dup.jsonl'));
  const time = Date.parse('2026-12-18T10:00:00Z') / 1000;
  const settle = () => { for (const path of Object.values(paths)) utimesSync(path, time, time); };
  const run = () => parse({ magpie: context(), extraRoots: [extra] });
  writeFileSync(ledgerFile, jsonl([answered('m2', 2, 210), answered('m3', 5, 220), answered('m4', 6, 230),
    answered('p1', 3, 300), answered('f1', 61, 310), answered('d1', 4, 400)]));
  settle();
  await run();
  await run();
  const cacheFiles = () => files(join(f.dir, 'cache'));
  for (const path of [...Object.values(paths), ...cacheFiles()]) {
    writeFileSync(path, readFileSync(path, 'utf8').replaceAll('grouq/', 'group/'));
  }
  settle();
  const uncached = async () => {
    process.env.VIBE_USAGE_CODEX_CACHE = '0';
    try { return await run(); } finally { delete process.env.VIBE_USAGE_CODEX_CACHE; }
  };
  const manifests = cacheFiles().filter(path => path.endsWith('manifest.v1'));
  assert.ok(manifests.length);
  // What a service still running the older version reads and writes.
  const shared = () => new Map(cacheFiles().filter(path => !path.endsWith('.magpie.json')).map(path => [path, readFileSync(path, 'utf8')]));
  return { ...f, paths, run, uncached, cacheFiles, manifests, shared };
}
const text = bucket => JSON.stringify(bucket);
function same(a, b) {
  assert.deepEqual(a.buckets.map(text).sort(), b.buckets.map(text).sort());
  assert.deepEqual(a.sessions, b.sessions);
}

for (const form of ['manifest', 'entries', 'v9 entries']) {
  test(`only the rollouts with group calls are read again, once: ${form}`, async () => {
    const f = await olderCaches();
    if (form !== 'manifest') for (const path of f.manifests) unlinkSync(path);
    if (form === 'v9 entries') {
      for (const path of f.cacheFiles()) {
        const older = path.replace(/([\\/])v10([\\/])/, '$1v9$2');
        mkdirSync(dirname(older), { recursive: true });
        writeFileSync(older, readFileSync(path, 'utf8').replace('"algorithmVersion":10', '"algorithmVersion":9'));
        unlinkSync(path);
      }
    }
    const first = await f.run();
    same(first, await f.uncached());
    assert.deepEqual(Object.keys(totals(first)).sort(), ['gpt-6.3-astra', FLASH]);
    assert.equal(first.cache.filesRead, 4, 'mixed, parent, fork and the shared session, not the native one');
    const second = await f.run();
    same(second, first);
    assert.equal(second.cache.filesRead, 0);
  });
}

test('a tail that counted group calls natively is never resumed', async () => {
  const f = await olderCaches();
  appendFileSync(f.paths.mixed, jsonl([turn('group/smart', 5), call('m3', 5, 220, 690)]));
  const grown = await f.run();
  same(grown, await f.uncached());
  assert.equal(grown.cache.tailHits, 0);
  appendFileSync(f.paths.mixed, jsonl([call('m4', 6, 230, 940)]));
  const next = await f.run();
  same(next, await f.uncached());
  assert.equal(next.cache.tailHits, 1, 'its new tail is');
});

test('a session that goes from native calls to a group is continued from its own files', async () => {
  const f = home();
  const rows = [meta('turned'), turn('gpt-6.3-astra', 0), call('n1', 1, 100, 120), pad(1)];
  const path = f.put('rollout-turned.jsonl', rows);
  writeFileSync(ledgerFile, jsonl([answered('g1', 2, 200), answered('g2', 3, 300)]));
  const run = () => parse({ magpie: context() });
  await run();
  for (const [more, tailHits, expected] of [
    [[turn('group/smart', 2), call('g1', 2, 200, 340), pad(2)], 1, { 'gpt-6.3-astra': 100, [FLASH]: 200 }],
    [[], 0, { 'gpt-6.3-astra': 100, [FLASH]: 200 }],
    [[call('g2', 3, 300, 660)], 1, { 'gpt-6.3-astra': 100, [FLASH]: 500 }],
  ]) {
    if (more.length) appendFileSync(path, jsonl(more));
    const result = await run();
    assert.deepEqual(totals(result), expected);
    assert.equal(result.cache.tailHits, tailHits);
    assert.equal(result.cache.filesRead, tailHits);
  }
});

test('a fork whose parent disappears and returns is read once each time', async () => {
  const f = home();
  // The copied history calls the group, the fork's own turns do not.
  const history = [turn('group/smart', 0), call('p1', 1, 100, 120)];
  const parent = [meta('parent'), ...history];
  const path = f.put('rollout-parent.jsonl', parent);
  f.put('rollout-fork.jsonl', [meta('fork', 60, { forked_from_id: 'parent' }), ...history,
    turn('gpt-6.3-astra', 61), call('f1', 61, 300, 440)]);
  writeFileSync(ledgerFile, jsonl([answered('p1', 1, 100)]));
  const run = () => parse({ magpie: context() });
  const goes = () => unlinkSync(path);
  const returns = () => writeFileSync(path, jsonl(parent));
  for (const change of [() => {}, goes, returns, goes, returns]) {
    change();
    const result = await run();
    assert.deepEqual(totals(result), { [FLASH]: 100, 'gpt-6.3-astra': 300 });
    for (const manifest of ['kept', 'lost']) {
      if (manifest === 'lost') for (const file of files(join(f.dir, 'cache'))) if (file.endsWith('manifest.v1')) unlinkSync(file);
      const again = await run();
      same(again, result);
      assert.equal(again.cache.filesRead, 0, manifest);
    }
  }
});

test('a half hour that grows first goes back to the uploaded names as a whole, in any time zone', async () => {
  const f = home();
  const zone = process.env.TZ;
  process.env.TZ = 'Asia/Kathmandu';
  try {
    // 09:17 and 09:40 UTC are in one local half hour, and in two of UTC.
    f.put('rollout-zone.jsonl', [meta('zone'), turn('group/smart', 0), call('g1', 77, 100, 120), call('g2', 100, 200, 340)]);
    writeFileSync(ledgerFile, jsonl([answered('g1', 77, 100), answered('g2', 100, 200)]));
    const seen = [];
    const growFirst = (entries, renamed) => { seen.push(entries.map(e => e.model), [...renamed]); return renamed; };
    const result = await parse({ magpie: context({ growFirst }) });
    assert.deepEqual(seen, [['group/smart', 'group/smart'], [Date.parse('2026-12-18T09:00:00Z')]]);
    assert.deepEqual(totals(result), { 'group/smart': 300 });
  } finally {
    if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
  }
});

test('an older service next to this version finds its own cache as it left it', async () => {
  const f = await olderCaches();
  const left = f.shared();
  const check = async () => {
    const result = await f.run();
    same(result, await f.uncached());
    assert.deepEqual(f.shared(), left);
    return result;
  };
  await check();
  assert.equal(f.cacheFiles().filter(path => path.endsWith('.magpie.json')).length, 5, 'four summaries and a tail');
  appendFileSync(f.paths.mixed, jsonl([turn('group/smart', 5), call('m3', 5, 220, 690)]));
  await check();
  appendFileSync(f.paths.mixed, jsonl([call('m4', 6, 230, 940)]));
  assert.equal((await check()).cache.tailHits, 1);
  // Nor is its record in the manifest a reason to read anything again.
  assert.equal((await check()).cache.filesRead, 0);
});
