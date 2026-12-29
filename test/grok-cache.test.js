import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse } from '../src/parsers/grok.js';
import { commitFileEntries, loadFileEntries, parserCachePath } from '../src/parsers/parser-cache.js';

const require = createRequire(import.meta.url);
let DatabaseSync;
try { ({ DatabaseSync } = require('node:sqlite')); } catch { /* Node 20 */ }
const needsCache = { skip: !DatabaseSync && 'node:sqlite unavailable' };
// One set of rows per Node major, see parse().
const algo = major => 1000 + Number(major);
const nodeMajor = process.versions.node.split('.')[0];
const cache = (major = nodeMajor) => loadFileEntries('grok', algo(major));
const lines = (...records) => records.map(record => JSON.stringify(record)).join('\n') + '\n';
const start = 1790000000;
const update = (timestamp, sessionUpdate, usage) =>
  ({ timestamp, params: { update: { sessionUpdate, usage, content: { text: 'private-prompt' } } } });
const turn = inputTokens => lines(
  update(start, 'user_message_chunk'),
  update(start + 10, 'turn_completed', { inputTokens, outputTokens: 10, reasoningTokens: 2 }),
);
const events = lines({ ts: start, type: 'turn_started' }, { ts: start + 6, type: 'turn_ended' });

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'vibe-usage-grok-index-'));
  const keys = ['GROK_HOME', 'VIBE_USAGE_GROK_SESSIONS', 'VIBE_USAGE_CACHE_DIR',
    'VIBE_USAGE_PARSER_CACHE', 'VIBE_USAGE_PARSER_CACHE_VERSION'];
  const previous = new Map(keys.map(key => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  const home = join(base, 'primary');
  const extra = join(base, 'extra');
  process.env.GROK_HOME = home;
  process.env.VIBE_USAGE_CACHE_DIR = join(base, 'cache');
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(base, { recursive: true, force: true });
  });

  function session(id, updates, root = home, group = 'project') {
    const path = join(root, 'sessions', group, id);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'summary.json'), JSON.stringify({
      current_model_id: 'grok-test', created_at: start, updated_at: start + 10,
    }));
    if (updates !== undefined) writeFileSync(join(path, 'updates.jsonl'), updates);
    return path;
  }
  return { home, extra, session };
}

// Watch both the JSON/sidecar and streaming JSONL paths. Directory listings,
// stats and SQLite itself are deliberately not counted as content reads.
async function observed(options, beforeRead = () => {}) {
  const reads = [];
  const originals = { readFileSync: fs.readFileSync, createReadStream: fs.createReadStream };
  for (const [name, original] of Object.entries(originals)) {
    fs[name] = (path, ...args) => {
      reads.push(path);
      beforeRead(path);
      return original(path, ...args);
    };
  }
  syncBuiltinESMExports();
  try {
    return { result: await parse(options), reads };
  } finally {
    Object.assign(fs, originals);
    syncBuiltinESMExports();
  }
}

async function uncached(options) {
  process.env.VIBE_USAGE_PARSER_CACHE = '0';
  try { return await observed(options); }
  finally { delete process.env.VIBE_USAGE_PARSER_CACHE; }
}

function identical(actual, expected) {
  assert.deepStrictEqual(actual, expected);
  assert.equal(JSON.stringify(actual), JSON.stringify(expected));
}

test('Grok cold, warm and disabled preserve order, timing and unrounded counts, also without SQLite', async t => {
  const { session } = fixture(t);
  const a = session('a', turn(1.4));
  session('b', turn(1.4));
  const c = session('c', '\n');
  writeFileSync(join(c, 'events.jsonl'), events);
  writeFileSync(join(c, 'usage.json'), JSON.stringify({ session: { inputTokens: 10, cacheCreationTokens: 5 } }));
  writeFileSync(join(dirname(a), '.cwd'), '/private-parent/app\n');

  const raw = await uncached();
  assert.equal(existsSync(parserCachePath()), false);
  assert.equal(raw.result.buckets[0].inputTokens, 18);
  assert.equal(raw.result.sessions.length, 3);
  const cold = await observed();
  const warm = await observed();
  identical(cold.result, raw.result);
  identical(warm.result, raw.result);
  assert.ok(cold.reads.includes(join(a, 'updates.jsonl')));
  assert.ok(cold.reads.includes(join(c, 'events.jsonl')));
  if (DatabaseSync) {
    assert.deepEqual(warm.reads, []);
    assert.equal(cache().size, 3);
    for (const { payload } of cache().values()) assert.doesNotMatch(payload, /private-prompt|private-parent/);
  } else {
    assert.deepEqual(warm.reads, raw.reads);
    assert.equal(existsSync(parserCachePath()), false);
  }
  const disabled = await uncached();
  assert.deepEqual(disabled.reads, raw.reads);
  identical(disabled.result, raw.result);
});

test('Grok only rereads the changed or new session and prunes deleted sessions and groups', needsCache, async t => {
  const { session } = fixture(t);
  const a = session('a', turn(12));
  const b = session('b');
  writeFileSync(join(b, 'events.jsonl'), events);
  await parse();

  appendFileSync(join(b, 'events.jsonl'), lines({ ts: start + 20, type: 'turn_ended' }));
  const changed = await observed();
  assert.deepEqual(changed.reads, [join(b, 'summary.json'), join(b, 'events.jsonl')]);
  identical(changed.result, (await uncached()).result);
  const c = session('c', turn(22));
  const added = await observed();
  assert.deepEqual(added.reads, [join(c, 'summary.json'), join(c, 'updates.jsonl')]);
  identical(added.result, (await uncached()).result);

  rmSync(a, { recursive: true });
  const deleted = await observed();
  assert.deepEqual(deleted.reads, []);
  identical(deleted.result, (await uncached()).result);
  assert.deepEqual([...cache().keys()].sort(), [b, c].sort());
  rmSync(dirname(b), { recursive: true });
  assert.deepEqual(await parse(), { buckets: [], sessions: [] });
  assert.equal(cache().size, 0);
});

test('Grok detects missing inputs appearing or disappearing and replays the signals warning', needsCache, async t => {
  const { session } = fixture(t);
  const path = session('a', lines(update(start, 'turn_completed')));
  assert.equal((await parse()).warnings, undefined);
  writeFileSync(join(path, 'signals.json'), JSON.stringify({ turnCount: 3, modelsUsed: ['grok-test'] }));
  const warned = await parse();
  assert.match(warned.warnings[0], /3 轮/);
  assert.deepEqual(await observed(), { result: warned, reads: [] });

  writeFileSync(join(path, 'usage.json'), JSON.stringify({ turns: [{ inputTokens: 25 }] }));
  assert.equal((await parse()).buckets[0].inputTokens, 25);
  writeFileSync(join(dirname(path), '.cwd'), '/work/renamed');
  assert.equal((await parse()).sessions[0].project, 'renamed');
  writeFileSync(join(path, 'summary.json'), JSON.stringify({ current_model_id: 'changed' }));
  assert.equal((await parse()).buckets[0].model, 'changed');
  rmSync(join(path, 'usage.json'));
  const again = await parse();
  assert.deepEqual(again.warnings, warned.warnings);
  identical(again, (await uncached()).result);
});

test('Grok chooses copies before opening files, even when the old winner is cached', needsCache, async t => {
  const { session, extra } = fixture(t);
  const primary = session('copy', turn(10));
  const other = session('copy', turn(20), extra);
  const options = { extraRoots: [extra] };
  const tied = await observed(options);
  assert.equal(tied.result.buckets[0].inputTokens, 10);
  assert.ok(tied.reads.every(file => dirname(file) === primary));
  appendFileSync(join(other, 'updates.jsonl'), turn(30));
  const longer = await observed(options);
  assert.equal(longer.result.buckets[0].inputTokens, 50);
  assert.equal(longer.result.sessions.length, 1);
  assert.deepEqual(longer.reads, [join(other, 'summary.json'), join(other, 'updates.jsonl')]);
  identical(longer.result, (await uncached(options)).result);
  assert.deepEqual(await observed(options), { result: longer.result, reads: [] });
  assert.deepEqual(await observed(), { result: tied.result, reads: [] });
  assert.equal(cache().size, 2, 'neither the unselected copy nor the unscanned root is dead');
  writeFileSync(join(other, 'summary.json'), '{');
  assert.equal((await parse(options)).skipped, true);
});

test('Grok treats damaged entries as misses and recomputes every session after a CLI upgrade', needsCache, async t => {
  const { session } = fixture(t);
  const a = session('a', turn(10));
  session('b', turn(20));
  const cold = await observed();
  for (const payload of ['{', '{"events":[null]}']) {
    assert.ok(commitFileEntries('grok', algo(nodeMajor), [{ key: a, sig: cache().get(a).sig, payload }]));
    const repaired = await observed();
    assert.deepEqual(repaired.reads, [join(a, 'summary.json'), join(a, 'updates.jsonl')]);
    identical(repaired.result, cold.result);
  }
  process.env.VIBE_USAGE_PARSER_CACHE_VERSION = 'another-release';
  assert.deepEqual(await observed(), cold);
  assert.deepEqual((await observed()).reads, []);
});

// A desktop app on its bundled Node 24 and a background service on Node 22.
const realNode = Object.getOwnPropertyDescriptor(process.versions, 'node');
function asNode(t, major) {
  t.after(() => Object.defineProperty(process.versions, 'node', realNode));
  Object.defineProperty(process.versions, 'node', { ...realNode, value: `${major}.1.0` });
}

test('Grok: two Node majors taking turns read an unchanged session once each', needsCache, async t => {
  const { session } = fixture(t);
  // More than one batch, so entries committed while reading count too.
  for (let i = 0; i < 513; i += 1) session(`s${i}`, turn(10));
  asNode(t, 22);
  const cold = await observed();
  asNode(t, 24);
  const other = await observed();
  assert.equal(cold.reads.length, 1026);
  assert.deepEqual(other.reads, cold.reads, 'the rows of another major are never used');
  identical(other.result, cold.result);
  for (const major of [22, 24, 22, 24]) {
    asNode(t, major);
    const { reads, result } = await observed();
    assert.equal(reads.length, 0, `Node ${major}`);
    identical(result, cold.result);
  }
});

test('Grok prunes a deleted session only from the rows of the Node major that runs', needsCache, async t => {
  const { session } = fixture(t);
  const a = session('a', turn(10));
  const gone = session('gone', turn(20));
  for (const major of [22, 24]) {
    asNode(t, major);
    await parse();
  }
  rmSync(gone, { recursive: true });
  await parse();
  const rows = [22, 24].map(major => [...cache(major).keys()].sort());
  asNode(t, 22);
  assert.deepEqual((await observed()).reads, []);
  assert.deepEqual(rows, [[a, gone].sort(), [a]]);
  assert.deepEqual([...cache(22).keys()], [a]);
});

test('Grok retries a growing file and a transient read failure even if the next stat is unchanged', needsCache, async t => {
  const { session } = fixture(t);
  const a = session('a', turn(10));
  const log = join(a, 'updates.jsonl');
  await observed({}, file => {
    if (file === log) appendFileSync(log, turn(20));
  });
  assert.equal(cache().size, 0);
  const retry = await observed();
  assert.ok(retry.reads.includes(log));
  assert.equal(retry.result.buckets[0].inputTokens, 30);
  const b = session('b', turn(15));
  const failed = await observed({}, file => {
    if (file === join(b, 'updates.jsonl')) throw new Error('transient read error');
  });
  assert.equal(failed.result.buckets[0].inputTokens, 30);
  assert.equal(cache().has(b), false);
  const recovered = await observed();
  assert.equal(recovered.result.buckets[0].inputTokens, 45);
  identical(recovered.result, (await uncached()).result);
});

test('Grok keeps cache keys when a group cannot be enumerated', needsCache, async t => {
  const { session } = fixture(t);
  const path = session('a', turn(10));
  const expected = await parse();
  const original = fs.readdirSync;
  fs.readdirSync = (dir, options) => {
    if (dir === dirname(path)) throw new Error('temporarily unavailable');
    return original(dir, options);
  };
  syncBuiltinESMExports();
  try { await parse(); } finally {
    fs.readdirSync = original;
    syncBuiltinESMExports();
  }
  assert.equal(cache().has(path), true);
  assert.deepEqual(await observed(), { result: expected, reads: [] });
});

test('Grok applies summary-only timing after merging hits and misses for a repeated id in one root', needsCache, async t => {
  const { home, session } = fixture(t);
  const paths = {};
  for (const group of ['a', 'b']) {
    paths[group] = session('same', undefined, home, group);
    writeFileSync(join(paths[group], 'usage.json'), JSON.stringify({ session: { inputTokens: 15 } }));
  }
  const both = await parse();
  assert.equal(both.buckets.length, 2);
  assert.equal(both.sessions.length, 1);
  assert.equal(both.sessions[0].messageCount, 2);
  const first = both.sessions[0].project;
  rmSync(paths[first], { recursive: true });
  const fallback = await observed();
  assert.deepEqual(fallback.reads, []);
  assert.notEqual(fallback.result.sessions[0].project, first);
  identical(fallback.result, (await uncached()).result);
});

test('Grok never saves a partial JSON line or a malformed summary and retries corrected files', needsCache, async t => {
  const { session } = fixture(t);
  const a = session('a', turn(12) + '{"timestamp":');
  const b = session('b', turn(10));
  writeFileSync(join(b, 'summary.json'), '{');
  const incomplete = await parse();
  identical(incomplete, (await uncached()).result);
  assert.equal(cache().size, 0);
  appendFileSync(join(a, 'updates.jsonl'), '123}\n');
  writeFileSync(join(b, 'summary.json'), '{"current_model_id":"recovered"}');
  const repaired = await parse();
  assert.equal(cache().size, 2);
  assert.deepEqual(await observed(), { result: repaired, reads: [] });
});

test('Grok still reads the source when the index is locked or unusable', needsCache, async t => {
  const { session } = fixture(t);
  const a = session('a', turn(11));
  await parse();
  const db = new DatabaseSync(parserCachePath());
  try {
    db.exec('BEGIN IMMEDIATE');
    appendFileSync(join(a, 'updates.jsonl'), turn(13));
    const raw = (await uncached()).result;
    assert.equal(raw.buckets[0].inputTokens, 24);
    identical(await parse(), raw);
  } finally {
    db.close();
  }
  writeFileSync(parserCachePath(), 'not a SQLite database');
  identical(await parse(), (await uncached()).result);
});
