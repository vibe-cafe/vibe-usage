import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import {
  commitFileEntries,
  dirJsonStatToken,
  fileStatToken,
  hashManifest,
  loadFileEntries,
  loadSourceSnapshot,
  magpieManifestToken,
  parserCachePath,
  pruneFileEntries,
  rootMatcher,
  saveSourceSnapshot,
  sqliteStatToken,
} from '../src/parsers/parser-cache.js';

const require = createRequire(import.meta.url);
const hasNodeSqlite = (() => {
  try { return Boolean(require('node:sqlite')?.DatabaseSync); } catch { return false; }
})();

const ENV_KEYS = ['VIBE_USAGE_CACHE_DIR', 'VIBE_USAGE_PARSER_CACHE', 'VIBE_USAGE_PARSER_CACHE_VERSION', 'VIBE_USAGE_OPENCODE_DIRS'];

function withTempCache(t) {
  const dir = mkdtempSync(join(tmpdir(), 'vibe-usage-parser-cache-test-'));
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.VIBE_USAGE_CACHE_DIR = dir;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('L1 source snapshot round-trips and invalidates on manifest or algo change', { skip: !hasNodeSqlite }, (t) => {
  withTempCache(t);
  const manifestA = hashManifest(['fileA|1:100:1:2']);
  const manifestB = hashManifest(['fileA|2:200:1:2']);
  const payload = { buckets: [{ source: 'dsh', totalTokens: 42 }], sessions: [] };

  assert.equal(loadSourceSnapshot('dsh', 1, manifestA), null);
  assert.equal(saveSourceSnapshot('dsh', 1, manifestA, payload), true);
  assert.deepStrictEqual(loadSourceSnapshot('dsh', 1, manifestA), payload);
  assert.equal(loadSourceSnapshot('dsh', 1, manifestB), null);
  assert.equal(loadSourceSnapshot('dsh', 2, manifestA), null);
});

test('L2 file entries support batch upsert and selective delete', { skip: !hasNodeSqlite }, (t) => {
  withTempCache(t);
  assert.equal(
    commitFileEntries('antigravity', 1, [
      { key: '/a.db', sig: 's1', payload: { project: 'p1' } },
      { key: '/b.db', sig: 's2', payload: { project: 'p2' } },
    ]),
    true,
  );

  let entries = loadFileEntries('antigravity', 1);
  assert.equal(entries.size, 2);
  assert.deepStrictEqual(JSON.parse(entries.get('/a.db').payload), { project: 'p1' });

  assert.equal(
    commitFileEntries(
      'antigravity',
      1,
      [{ key: '/a.db', sig: 's1-updated', payload: { project: 'p1b' } }],
      ['/b.db'],
    ),
    true,
  );
  entries = loadFileEntries('antigravity', 1);
  assert.equal(entries.size, 1);
  assert.equal(entries.get('/a.db').sig, 's1-updated');
  assert.equal(entries.has('/b.db'), false);
});

test('sqliteStatToken: an idle store is cacheable, an open WAL or a journal is not', (t) => {
  const dir = withTempCache(t);
  const dbPath = join(dir, 'sample.db');
  writeFileSync(dbPath, 'main-v1');
  const idle = sqliteStatToken(dbPath);
  assert.ok(idle, 'no -wal: every committed row is in the main file');

  writeFileSync(`${dbPath}-wal`, '');
  const emptyWal = sqliteStatToken(dbPath);
  assert.ok(emptyWal, 'an empty -wal (closed app, truncating checkpoint) is idle too');

  // Frames in the WAL may not be published in the wal-index yet: a read now
  // can return older rows than the files' stat describes.
  writeFileSync(`${dbPath}-wal`, 'frames');
  assert.equal(sqliteStatToken(dbPath), null);

  writeFileSync(`${dbPath}-wal`, '');
  writeFileSync(`${dbPath}-journal`, 'rollback journal');
  assert.equal(sqliteStatToken(dbPath), null, 'a rollback-mode write in progress');
  rmSync(`${dbPath}-journal`);

  writeFileSync(dbPath, 'main-v2 after a checkpoint');
  const checkpointed = sqliteStatToken(dbPath);
  assert.ok(checkpointed);
  assert.notEqual(checkpointed, emptyWal);
});

test('dirJsonStatToken detects in-place edits to cached json files', (t) => {
  const dir = withTempCache(t);
  const f = join(dir, 'entry.json');
  writeFileSync(f, '{"v":1}');
  const t1 = dirJsonStatToken(dir);
  writeFileSync(f, '{"v":12345}');
  const future = new Date(Date.now() + 2000);
  utimesSync(f, future, future);
  const t2 = dirJsonStatToken(dir);
  assert.notEqual(t2, t1);
});

test('magpieManifestToken: no whole-source snapshot where a Magpie ledger exists or was never checked', () => {
  assert.equal(magpieManifestToken(null), 'magpie:none');
  assert.equal(magpieManifestToken({ failed: true, ledgerExists: false }), null);
  // Attributed results depend on the ledger's contents, and a ledger read
  // failure must reach sync.js, which a snapshot hit would skip.
  assert.equal(magpieManifestToken({ startAt: 'none', ledgerExists: true, failed: false }), null);
  assert.equal(magpieManifestToken({ startAt: undefined, ledgerExists: undefined, failed: false }), null);
  const none = magpieManifestToken({ startAt: undefined, ledgerExists: false, failed: false });
  assert.ok(none);
  assert.notEqual(magpieManifestToken({ startAt: 'none', ledgerExists: false, failed: false }), none);
});

test('a cache written by another CLI version is never reused', { skip: !hasNodeSqlite }, (t) => {
  withTempCache(t);
  const manifest = hashManifest(['fileA|1:100:1:2']);
  const payload = { buckets: [{ source: 'dsh', totalTokens: 42 }], sessions: [] };
  process.env.VIBE_USAGE_PARSER_CACHE_VERSION = '1.0.0';
  assert.equal(saveSourceSnapshot('dsh', 1, manifest, payload), true);
  assert.equal(commitFileEntries('dsh', 1, [{ key: '/a', sig: 's1', payload: { project: 'p' } }]), true);
  assert.deepStrictEqual(loadSourceSnapshot('dsh', 1, manifest), payload);
  assert.equal(loadFileEntries('dsh', 1, ['/a']).get('/a')?.sig, 's1');

  process.env.VIBE_USAGE_PARSER_CACHE_VERSION = '1.0.1';
  assert.equal(loadSourceSnapshot('dsh', 1, manifest), null, 'snapshot of 1.0.0 ignored by 1.0.1');
  assert.equal(loadFileEntries('dsh', 1, ['/a']).size, 0, 'file entry of 1.0.0 ignored by 1.0.1');
  assert.equal(loadFileEntries('dsh', 1).size, 0);
  assert.equal(commitFileEntries('dsh', 1, [{ key: '/a', sig: 's1', payload: { project: 'q' } }]), true);
  assert.equal(JSON.parse(loadFileEntries('dsh', 1, ['/a']).get('/a').payload).project, 'q');
  // Each release keeps its own entry: one still running (a background service)
  // finds it again instead of reading the file anew (#325).
  process.env.VIBE_USAGE_PARSER_CACHE_VERSION = '1.0.0';
  assert.equal(JSON.parse(loadFileEntries('dsh', 1, ['/a']).get('/a').payload).project, 'p');
});

test('pruning leaves another release\'s file entries alone for a week', { skip: !hasNodeSqlite }, (t) => {
  withTempCache(t);
  const { DatabaseSync } = require('node:sqlite');
  const root = '/u/conversations';
  const stored = () => {
    const db = new DatabaseSync(parserCachePath());
    try {
      return db.prepare('SELECT entry_key FROM file_entries ORDER BY entry_key').all().map(row => row.entry_key);
    } finally {
      db.close();
    }
  };
  const write = (version, key) => {
    process.env.VIBE_USAGE_PARSER_CACHE_VERSION = version;
    assert.equal(commitFileEntries('antigravity', 1, [{ key, sig: 's', payload: {} }]), true);
  };
  write('1.0.0', `${root}/a.db`);
  write('1.0.1', `${root}/a.db`);
  write('1.0.1', `${root}/gone.db`);
  // Through 0.15.25 the key was the bare path, with the version in the value.
  const db = new DatabaseSync(parserCachePath());
  db.prepare("INSERT INTO file_entries VALUES ('antigravity', 1, ?, '0.15.25|s', '{}', ?)").run(`${root}/a.db`, Date.now());
  db.close();

  assert.equal(pruneFileEntries('antigravity', 1, [root], [`${root}/a.db`]), true);
  assert.deepEqual(stored(), [`${root}/a.db`, `1.0.0|${root}/a.db`, `1.0.1|${root}/a.db`]);
  // The rule those releases prune by does not cover the entries of this one.
  assert.equal(rootMatcher([root, ''])(`1.0.1|${root}/a.db`), false);

  const aged = new DatabaseSync(parserCachePath());
  aged.prepare('UPDATE file_entries SET updated_at = ?').run(Date.now() - 8 * 24 * 60 * 60 * 1000);
  aged.close();
  assert.equal(pruneFileEntries('antigravity', 1, [root], [`${root}/a.db`]), true);
  assert.deepEqual(stored(), [`1.0.1|${root}/a.db`], 'its own entries do not age');
});

// Through 0.15.26 the source had one row, with the version in the manifest: a
// background service and a desktop app of two releases replaced each other's
// snapshot on every sync.
test('two releases taking turns each keep their snapshot and read an unchanged store once', { skip: !hasNodeSqlite }, async (t) => {
  const dir = withTempCache(t);
  const store = join(dir, 'opencode');
  mkdirSync(store);
  const sqlite = require('node:sqlite');
  const { DatabaseSync } = sqlite;
  const db = new DatabaseSync(join(store, 'opencode.db'));
  db.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT)');
  db.prepare('INSERT INTO message VALUES (?, ?, ?)').run('m1', 'ses_1', JSON.stringify({ role: 'assistant',
    time: { created: 1790000000000 }, modelID: 'test-model', path: { root: '/w/app' },
    tokens: { input: 7, output: 3, reasoning: 0, cache: { read: 0, write: 0 } } }));
  db.close();
  process.env.VIBE_USAGE_OPENCODE_DIRS = store;
  const { parse } = await import('../src/parsers/opencode.js');

  let opened = 0;
  t.after(() => { sqlite.DatabaseSync = DatabaseSync; });
  sqlite.DatabaseSync = class extends DatabaseSync {
    constructor(...args) {
      if (String(args[0]).includes('opencode.db')) opened += 1;
      super(...args);
    }
  };
  const sync = async (version) => {
    process.env.VIBE_USAGE_PARSER_CACHE_VERSION = version;
    opened = 0;
    return { result: await parse(), opened };
  };
  const { result, opened: first } = await sync('1.0.0');
  assert.equal(result.buckets[0].inputTokens, 7);
  assert.equal(first, 1);
  assert.deepEqual(await sync('1.0.1'), { result, opened: 1 }, 'a new release reads the store once');
  for (const version of ['1.0.0', '1.0.1', '1.0.0', '1.0.1']) {
    assert.deepEqual(await sync(version), { result, opened: 0 }, `${version}, taking turns`);
  }

  // A row 0.15.26 or earlier wrote for the same store: not used, not touched.
  const cache = new DatabaseSync(parserCachePath());
  try {
    cache.exec(`INSERT INTO source_snapshots
      SELECT 'opencode', algo_version, '0.15.26|' || manifest, '{"buckets":[{"stale":true}],"sessions":[]}', updated_at
      FROM source_snapshots WHERE source = '1.0.1|opencode'`);
    const older = cache.prepare("SELECT * FROM source_snapshots WHERE source = 'opencode'");
    const before = older.get();
    assert.ok(before);
    assert.deepEqual(await sync('1.0.1'), { result, opened: 0 });
    assert.deepEqual(await sync('1.0.2'), { result, opened: 1 });
    assert.deepEqual(older.get(), before);
  } finally {
    cache.close();
  }
});

test('saving a snapshot removes those another release wrote over a week ago', { skip: !hasNodeSqlite }, (t) => {
  withTempCache(t);
  const { DatabaseSync } = require('node:sqlite');
  process.env.VIBE_USAGE_PARSER_CACHE_VERSION = '1.0.1';
  assert.equal(saveSourceSnapshot('dsh', 4, 'm', {}), true);
  const db = new DatabaseSync(parserCachePath());
  try {
    const insert = db.prepare("INSERT INTO source_snapshots VALUES (?, ?, 'm', '{}', ?)");
    const daysAgo = days => Date.now() - days * 24 * 60 * 60 * 1000;
    // 'opencode': an unstamped row of 0.15.26 or earlier.
    for (const [source, algo] of [['opencode', 2], ['1.0.0|opencode', 2], ['1.0.0|dsh', 3], ['1.0.10|qoder', 2]]) {
      insert.run(source, algo, daysAgo(8));
      insert.run(source, algo + 10, daysAgo(6));
    }
    insert.run('1.0.1|claude-code', 2, daysAgo(60)); // its own do not age
    assert.equal(saveSourceSnapshot('dsh', 4, 'm2', {}), true);
    const left = db.prepare('SELECT source, algo_version FROM source_snapshots').all();
    assert.deepEqual(left.map(row => `${row.source} ${row.algo_version}`).sort(),
      ['1.0.0|dsh 13', '1.0.0|opencode 12', '1.0.1|claude-code 2', '1.0.1|dsh 4', '1.0.10|qoder 12', 'opencode 12'].sort());
  } finally {
    db.close();
  }
});

test('after an upgrade a parser recomputes instead of returning the older release\'s snapshot', { skip: !hasNodeSqlite }, async (t) => {
  const dir = withTempCache(t);
  const store = join(dir, 'opencode');
  mkdirSync(store);
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(join(store, 'opencode.db'));
  db.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT)');
  const insert = db.prepare('INSERT INTO message VALUES (?, ?, ?)');
  insert.run('m1', 'ses_1', JSON.stringify({ role: 'user', time: { created: 1790000000000 }, path: { root: '/w/app' } }));
  insert.run('m2', 'ses_1', JSON.stringify({ role: 'assistant', time: { created: 1790000001000 }, modelID: 'test-model',
    tokens: { input: 7, output: 3, reasoning: 0, cache: { read: 0, write: 0 } }, path: { root: '/w/app' } }));
  db.close();
  process.env.VIBE_USAGE_OPENCODE_DIRS = store;
  const { parse } = await import('../src/parsers/opencode.js');

  process.env.VIBE_USAGE_PARSER_CACHE_VERSION = '1.0.0';
  const fresh = await parse();
  assert.equal(fresh.buckets[0].inputTokens, 7);
  // Stand-in for "release 1.0.0 computed something a later release fixes".
  const cache = new DatabaseSync(parserCachePath());
  cache.prepare("UPDATE source_snapshots SET payload = ? WHERE source = '1.0.0|opencode'")
    .run(JSON.stringify({ buckets: [{ stale: true }], sessions: [] }));
  cache.close();
  assert.deepStrictEqual((await parse()).buckets, [{ stale: true }], 'same release reuses its snapshot');

  process.env.VIBE_USAGE_PARSER_CACHE_VERSION = '1.0.1';
  assert.deepStrictEqual(await parse(), fresh, 'a new release recomputes from the store');
});

test('OpenCode snapshot keeps Magpie participation without a local ledger', { skip: !hasNodeSqlite }, async t => {
  const dir = withTempCache(t);
  const { DatabaseSync } = require('node:sqlite');
  process.env.VIBE_USAGE_OPENCODE_DIRS = dir;
  const db = new DatabaseSync(join(dir, 'opencode.db'));
  db.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT)');
  db.prepare('INSERT INTO message VALUES (?, ?, ?)').run('m', 'ses_1', JSON.stringify({
    role: 'assistant', providerID: 'magpie', modelID: 'group/test', time: { created: 1790000000000 },
    tokens: { input: 25, output: 3, reasoning: 0, cache: { read: 0, write: 0 } },
  }));
  db.close();
  const { parse } = await import('../src/parsers/opencode.js');
  const context = () => ({ ledgerExists: false, sources: new Set(), attribute(rows) {
    if (rows.some(r => r.magpie)) this.sources.add('opencode');
    return rows;
  } });
  const first = context();
  const cold = await parse({ magpie: first });
  assert.equal(first.sources.has('opencode'), true);
  const warm = context();
  warm.attribute = () => assert.fail('expected a snapshot hit');
  assert.deepEqual(await parse({ magpie: warm }), cold);
  assert.equal(warm.sources.has('opencode'), true);
  for (const cut of [0, 1800000000000, undefined]) {
    const changed = context();
    changed.tierCuts = new Map(cut === undefined ? [] : [['opencode', cut]]);
    changed.attribute = rows => rows.map(row => ({ ...row, model: cut === 0 ? 'served' : 'legacy' }));
    assert.equal((await parse({ magpie: changed })).buckets[0].model, cut === 0 ? 'served' : 'legacy');
  }
});

test('the cache database and its -wal / -shm are owner-only', { skip: !hasNodeSqlite || process.platform === 'win32' }, (t) => {
  withTempCache(t);
  assert.equal(saveSourceSnapshot('dsh', 1, hashManifest(['x']), { buckets: [], sessions: [] }), true);
  const path = parserCachePath();
  assert.equal(statSync(path).mode & 0o777, 0o600);
  // Another process (a second collector) holding the database open keeps its
  // -wal and -shm on disk; companions found wider than 0600 are narrowed.
  const { DatabaseSync } = require('node:sqlite');
  const other = new DatabaseSync(path);
  t.after(() => other.close());
  other.exec('PRAGMA wal_autocheckpoint = 0');
  other.prepare('INSERT OR REPLACE INTO source_snapshots VALUES (?, 1, ?, ?, 0)').run('other', 'm', '{}');
  for (const suffix of ['-wal', '-shm']) chmodSync(path + suffix, 0o644);
  assert.equal(saveSourceSnapshot('dsh', 1, hashManifest(['y']), { buckets: [], sessions: [] }), true);
  for (const suffix of ['', '-wal', '-shm']) {
    assert.ok(existsSync(path + suffix), `${suffix || 'db'} exists while another connection is open`);
    assert.equal(statSync(path + suffix).mode & 0o777, 0o600, `${suffix || 'db'} is 0600`);
  }
});

test('VIBE_USAGE_PARSER_CACHE=0 disables reads and writes cleanly', (t) => {
  withTempCache(t);
  const m = hashManifest(['x']);
  process.env.VIBE_USAGE_PARSER_CACHE = '0';
  assert.equal(saveSourceSnapshot('opencode', 1, m, { buckets: [], sessions: [] }), false);
  assert.equal(loadSourceSnapshot('opencode', 1, m), null);
  assert.equal(loadFileEntries('opencode', 1).size, 0);
  assert.equal(fileStatToken(join(tmpdir(), 'non-existent-file-xyz-12345')), null);
});

// The rule pruneFileEntries() used before rootMatcher(), kept verbatim as the
// reference: the rewrite must select exactly the same entries.
const underRootBefore = roots => key =>
  roots.some(root => key === root || key.startsWith(`${root}/`) || key.startsWith(`${root}\\`));

// Hand-picked boundaries. No empty root here: '' covers every key that starts
// with a separator and would hide the boundaries below, so it has its own case.
const PRUNE_ROOTS = [
  '/u/orca/agy-sessions/s1/conversations',
  '/u/orca/agy-sessions/s2/conversations',
  '/u/orca/agy-sessions/s2',
  '/u/dsh/sessions/',
  'C:\\Users\\u\\orca\\agy-sessions\\s3\\conversations',
  'C:\\Users\\u\\.qoder\\projects',
  '\\\\fileserver\\share\\orca\\agy-sessions\\s4\\conversations',
  '/mixed\\root',
  'rel/dir',
  '/u/caf\u00e9/sessions', // NFC
  '/u/re\u0301sume\u0301/sessions', // NFD
];

// [key, under one of PRUNE_ROOTS], each answer the former rule's.
const PRUNE_CASES = [
  ['/u/orca/agy-sessions/s1/conversations/a.db', true],
  ['/u/orca/agy-sessions/s1/conversations', true], // the root itself
  ['/u/orca/agy-sessions/s1/conversations-old/a.db', false], // shares a prefix only
  ['/u/orca/agy-sessions/s1/conversationsX', false],
  ['/u/orca/agy-sessions/s1/conversations\\b.db', true], // `\` after a `/` root
  ['/u/orca/agy-sessions/s2/conversations/deep/c.db', true],
  ['/u/orca/agy-sessions/s2/other/d.db', true], // under the outer of two nested roots
  ['/u/orca/agy-sessions/s2', true],
  ['/u/orca/agy-sessions/s20/conversations/e.db', false],
  ['/u/orca/agy-sessions', false], // a root's parent
  // A root ending in a separator covers only keys with a second one after it.
  ['/u/dsh/sessions/p/1/session.jsonl', false],
  ['/u/dsh/sessions//p/1/session.jsonl', true],
  ['/u/dsh/sessions/\\x', true],
  ['/u/dsh/sessions', false],
  ['C:\\Users\\u\\orca\\agy-sessions\\s3\\conversations\\f.db', true],
  ['C:\\Users\\u\\orca\\agy-sessions\\s3\\conversations\\live.db', true],
  ['C:\\Users\\u\\orca\\agy-sessions\\s3\\conversations/g.db', true],
  ['C:\\Users\\u\\orca\\agy-sessions\\s3\\conversationsZ\\h.db', false],
  ['C:\\Users\\u\\.qoder\\projects\\p\\t.jsonl', true],
  ['c:\\users\\u\\.qoder\\projects\\p\\t.jsonl', false], // case is not folded
  // UNC paths: compared as written, separators not translated or collapsed.
  ['\\\\fileserver\\share\\orca\\agy-sessions\\s4\\conversations\\i.db', true],
  ['\\\\fileserver\\share\\orca\\agy-sessions\\s4\\conversations', true],
  ['\\\\fileserver\\share\\orca\\agy-sessions\\s4\\conversations/j.db', true],
  ['\\\\fileserver\\share\\orca\\agy-sessions\\s40\\conversations\\j.db', false],
  ['\\\\otherserver\\share\\orca\\agy-sessions\\s4\\conversations\\k.db', false],
  ['//fileserver/share/orca/agy-sessions/s4/conversations/l.db', false],
  ['\\fileserver\\share\\orca\\agy-sessions\\s4\\conversations\\m.db', false],
  ['\\\\\\fileserver\\share\\orca\\agy-sessions\\s4\\conversations\\m.db', false],
  ['/mixed\\root/n.db', true],
  ['/mixed\\root\\o.db', true],
  ['/mixed/root/p.db', false],
  ['rel/dir/q.db', true],
  ['rel/dirt/q.db', false],
  // Unicode: compared as written, never normalized (NFC vs NFD).
  ['/u/caf\u00e9/sessions/r.jsonl', true],
  ['/u/cafe\u0301/sessions/r.jsonl', false],
  ['/u/re\u0301sume\u0301/sessions/s.jsonl', true],
  ['/u/r\u00e9sum\u00e9/sessions/s.jsonl', false],
  ['/top-level.db', false],
  ['\\top-level.db', false],
  ['/elsewhere/t.db', false],
  ['plain-name', false],
  ['', false],
];
const PRUNE_KEYS = PRUNE_CASES.map(([key]) => key);

// Deterministic pseudo-random paths over a small alphabet, so separators,
// repeated separators and shared prefixes all occur often.
function randomPaths(seed, count) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let x = state;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  const alphabet = ['a', 'b', 'ab', '/', '\\', '.', 'C:', ' ', '\u00e9', 'e\u0301'];
  return Array.from({ length: count }, () => {
    const length = Math.floor(next() * 8);
    let path = '';
    for (let i = 0; i < length; i += 1) path += alphabet[Math.floor(next() * alphabet.length)];
    return path;
  });
}

test('rootMatcher gives the hand-picked boundaries the former rule\'s answers', () => {
  const before = underRootBefore(PRUNE_ROOTS);
  const after = rootMatcher(PRUNE_ROOTS);
  for (const [key, expected] of PRUNE_CASES) {
    assert.equal(before(key), expected, `the table is the former rule: ${JSON.stringify(key)}`);
    assert.equal(after(key), expected, JSON.stringify(key));
  }
  for (const root of PRUNE_ROOTS) assert.equal(after(root), true, JSON.stringify(root));

  // The empty root: every key that starts with a separator, and '' itself.
  const empty = rootMatcher(['']);
  for (const [key, expected] of [
    ['/top-level.db', true], ['\\top-level.db', true],
    ['\\\\fileserver\\share\\x.db', true], ['', true],
    ['rel/dir/q.db', false], ['C:\\Users\\u\\x.db', false], ['plain-name', false],
  ]) {
    assert.equal(underRootBefore([''])(key), expected, `the former rule: ${JSON.stringify(key)}`);
    assert.equal(empty(key), expected, JSON.stringify(key));
  }
  assert.equal(rootMatcher([])('/a'), false);
});

test('rootMatcher selects exactly the keys the former rule did, over generated paths', () => {
  const cases = [
    [PRUNE_ROOTS, [...PRUNE_ROOTS, ...PRUNE_KEYS]],
    [[''], [...PRUNE_ROOTS, ...PRUNE_KEYS]],
    [['', 'rel/dir'], [...PRUNE_ROOTS, ...PRUNE_KEYS]],
  ];
  for (let seed = 1; seed <= 40; seed += 1) {
    const paths = randomPaths(seed, 120);
    cases.push([paths.slice(0, 20).filter(Boolean), paths]);
    // Keys built from roots, so most of them sit on or just past a boundary.
    const roots = paths.slice(20, 40).filter(Boolean);
    cases.push([roots, roots.flatMap(root => paths.slice(40, 46).map(tail => root + tail))]);
  }
  let matched = 0;
  let compared = 0;
  for (const [roots, keys] of cases) {
    const before = underRootBefore(roots);
    const after = rootMatcher(roots);
    for (const key of keys) {
      const expected = before(key);
      assert.equal(after(key), expected, `key ${JSON.stringify(key)} under ${JSON.stringify(roots)}`);
      if (expected) matched += 1;
      compared += 1;
    }
  }
  // The cases must exercise both outcomes, not only one.
  assert.ok(matched > 1000 && compared - matched > 1000, `${matched} of ${compared} matched`);
});

test('pruneFileEntries removes the same entries as the former rule', { skip: !hasNodeSqlite }, (t) => {
  withTempCache(t);
  const keys = [...new Set([...PRUNE_ROOTS, ...PRUNE_KEYS])];
  const live = new Set([
    '/u/orca/agy-sessions/s1/conversations/a.db',
    '/u/orca/agy-sessions/s2/other/d.db',
    'C:\\Users\\u\\orca\\agy-sessions\\s3\\conversations\\live.db',
    '\\\\fileserver\\share\\orca\\agy-sessions\\s4\\conversations',
    '/u/caf\u00e9/sessions/r.jsonl',
  ]);
  // Every entry under a root that is not live goes; written out, so the ones
  // that only a `\` after the root covers are named, not left to chance.
  const gone = [
    '/u/orca/agy-sessions/s1/conversations',
    '/u/orca/agy-sessions/s1/conversations\\b.db', // `\`
    '/u/orca/agy-sessions/s2/conversations',
    '/u/orca/agy-sessions/s2/conversations/deep/c.db',
    '/u/orca/agy-sessions/s2',
    '/u/dsh/sessions/',
    '/u/dsh/sessions//p/1/session.jsonl',
    '/u/dsh/sessions/\\x', // `\`
    'C:\\Users\\u\\orca\\agy-sessions\\s3\\conversations',
    'C:\\Users\\u\\orca\\agy-sessions\\s3\\conversations\\f.db', // `\`
    'C:\\Users\\u\\orca\\agy-sessions\\s3\\conversations/g.db',
    'C:\\Users\\u\\.qoder\\projects',
    'C:\\Users\\u\\.qoder\\projects\\p\\t.jsonl', // `\`
    '\\\\fileserver\\share\\orca\\agy-sessions\\s4\\conversations\\i.db', // `\`, UNC
    '\\\\fileserver\\share\\orca\\agy-sessions\\s4\\conversations/j.db',
    '/mixed\\root',
    '/mixed\\root/n.db',
    '/mixed\\root\\o.db', // `\`
    'rel/dir',
    'rel/dir/q.db',
    '/u/caf\u00e9/sessions',
    '/u/re\u0301sume\u0301/sessions',
    '/u/re\u0301sume\u0301/sessions/s.jsonl',
  ];
  const before = underRootBefore(PRUNE_ROOTS);
  assert.deepStrictEqual(keys.filter(key => before(key) && !live.has(key)).sort(), [...gone].sort(),
    'the list above is what the former rule removes');
  const kept = keys.filter(key => !gone.includes(key)).sort();
  // Kept under a root because live, and kept because no root covers them.
  assert.ok([...live].every(key => before(key)));
  assert.ok(kept.some(key => !before(key)));

  assert.equal(commitFileEntries('antigravity', 1, keys.map(key => ({ key, sig: 's', payload: {} }))), true);
  // Entries of another source or algorithm version are never touched.
  assert.equal(commitFileEntries('dsh', 1, keys.map(key => ({ key, sig: 's', payload: {} }))), true);
  assert.equal(commitFileEntries('antigravity', 2, keys.map(key => ({ key, sig: 's', payload: {} }))), true);

  assert.equal(pruneFileEntries('antigravity', 1, PRUNE_ROOTS, [...live]), true);
  assert.deepStrictEqual([...loadFileEntries('antigravity', 1).keys()].sort(), kept);
  assert.equal(loadFileEntries('dsh', 1).size, keys.length);
  assert.equal(loadFileEntries('antigravity', 2).size, keys.length);

  // The empty root on its own: every entry starting with a separator goes
  // unless it is live; relative and drive-letter keys stay.
  assert.equal(commitFileEntries('qoder', 1, keys.map(key => ({ key, sig: 's', payload: {} }))), true);
  assert.equal(pruneFileEntries('qoder', 1, [''], [...live]), true);
  const keptEmpty = [...loadFileEntries('qoder', 1).keys()].sort();
  assert.deepStrictEqual(keptEmpty, keys.filter(key => !(underRootBefore([''])(key) && !live.has(key))).sort());
  for (const key of ['/top-level.db', '\\top-level.db', '/u/dsh/sessions/\\x',
    '\\\\fileserver\\share\\orca\\agy-sessions\\s4\\conversations\\i.db']) {
    assert.ok(!keptEmpty.includes(key), `${JSON.stringify(key)} goes under the empty root`);
  }
  for (const key of ['rel/dir/q.db', 'C:\\Users\\u\\.qoder\\projects\\p\\t.jsonl', 'plain-name',
    '\\\\fileserver\\share\\orca\\agy-sessions\\s4\\conversations']) {
    assert.ok(keptEmpty.includes(key), `${JSON.stringify(key)} stays under the empty root`);
  }
});

test('pruneFileEntries stays fast with thousands of enumerated directories', { skip: !hasNodeSqlite }, (t) => {
  withTempCache(t);
  // Orca gives agy one directory per session; the former rule compared every
  // entry with every directory (about 10-13 s at 6,000 directories).
  const dirs = Array.from({ length: 6000 }, (_, i) =>
    `/Users/u/Library/Application Support/orca/agy-sessions/session-${i}/conversations`);
  const liveKeys = dirs.map(dir => `${dir}/live.db`);
  const staleKeys = dirs.map(dir => `${dir}/gone.db`);
  const outside = Array.from({ length: 200 }, (_, i) => `/Users/u/.gemini/antigravity/conversations/${i}.db`);
  assert.equal(commitFileEntries('antigravity', 1,
    [...liveKeys, ...staleKeys, ...outside].map(key => ({ key, sig: 's', payload: {} }))), true);

  const started = performance.now();
  assert.equal(pruneFileEntries('antigravity', 1, dirs, liveKeys), true);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 5000, `prune took ${Math.round(elapsed)} ms`);

  const left = loadFileEntries('antigravity', 1);
  assert.equal(left.size, liveKeys.length + outside.length);
  assert.ok(liveKeys.every(key => left.has(key)));
  assert.ok(outside.every(key => left.has(key)));
  assert.ok(staleKeys.every(key => !left.has(key)));
});
