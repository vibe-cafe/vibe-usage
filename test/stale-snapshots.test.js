// Snapshots of killed syncs stay in the temp directory, a store's size each
// (#325). Every sync removes those older than six hours and nothing else.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { removeStaleSnapshots } from '../src/parsers/sqlite.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HOUR = 60 * 60 * 1000;
const DATABASE = Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(4080)]);

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-stale-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function age(path, hours) {
  const at = new Date(Date.now() - hours * HOUR);
  lutimesSync(path, at, at);
}

function snapshot(root, name, files = { 'app.db': DATABASE }, hours = 7) {
  const dir = join(root, name);
  mkdirSync(dir);
  for (const [file, content] of Object.entries(files)) {
    if (content === null) mkdirSync(join(dir, file));
    else writeFileSync(join(dir, file), content);
    age(join(dir, file), hours);
  }
  age(dir, hours);
  return dir;
}

test('leftover snapshots are removed, under every prefix a reader uses', (t) => {
  const root = tempRoot(t);
  // As the source names them, so a new reader cannot be forgotten here.
  const used = new Set();
  const scan = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) scan(join(dir, entry.name));
      else for (const match of readFileSync(join(dir, entry.name), 'utf8').matchAll(/tempPrefix\s*(?:[:=]|\|\|)\s*'([^']+)'/g)) used.add(match[1]);
    }
  };
  scan(join(ROOT, 'src'));
  for (const prefix of ['vibe-usage-sqlite', 'vibe-usage-sqlite-', 'vibe-usage-mcode', 'vibe-usage-cursor-quota-']) {
    assert.ok(used.has(prefix), prefix);
  }
  for (const prefix of used) snapshot(root, `${prefix}aB3xZ9`);
  snapshot(root, 'vibe-usage-kiro-000000', { 'data.sqlite3': DATABASE, 'data.sqlite3-wal': 'frames', 'data.sqlite3-shm': '' });
  // Killed in the middle of the copy: only the start of the file is there.
  snapshot(root, 'vibe-usage-cursor-zzzzzz', { 'state.vscdb': DATABASE.subarray(0, 512) });
  removeStaleSnapshots(root);
  assert.deepEqual(readdirSync(root), []);
});

test('anything else stays: recent, similar names, other content, links', (t) => {
  const root = tempRoot(t);
  const elsewhere = tempRoot(t);
  const wal = { 'app.db': DATABASE, 'app.db-wal': 'frames' };

  snapshot(root, 'vibe-usage-sqlite-recent', wal, 5);
  // A running copy: the directory is old, the file still grows ...
  const growing = snapshot(root, 'vibe-usage-sqlite-growin', wal);
  age(join(growing, 'app.db'), 0);
  // ... and one macOS has given the times of its old source.
  age(snapshot(root, 'vibe-usage-sqlite-copied', wal), 0);

  for (const name of [
    'vibe-usage-sqlite-12345', 'vibe-usage-sqlite-1234567', 'vibe-usage-sqlite-ab_123', 'vibe-usage-sqlite-wal-abc123',
    'vibe-usage-mcode-abc123', 'vibe-usage-other-abc123', 'vibe-usage-agy-quota-abc123', 'my-vibe-usage-sqlite-abc123',
    'vibe-usage-sqlite-abc123.bak', 'vibe-abc123',
  ]) snapshot(root, name);

  snapshot(root, 'vibe-usage-sqlite-extra1', { ...wal, 'notes.txt': 'mine' });
  snapshot(root, 'vibe-usage-sqlite-extra2', { ...wal, 'other.db': DATABASE });
  snapshot(root, 'vibe-usage-sqlite-extra3', { 'app.db': DATABASE, 'app.db-wal': null });
  snapshot(root, 'vibe-usage-sqlite-extra4', { 'app.db': DATABASE, 'app.db-journal': '' });
  snapshot(root, 'vibe-usage-sqlite-notadb', { 'app.db': 'SQLite is mentioned in this text file' });
  snapshot(root, 'vibe-usage-sqlite-empty0', {});
  writeFileSync(join(root, 'vibe-usage-sqlite-afile0'), DATABASE);
  age(join(root, 'vibe-usage-sqlite-afile0'), 7);

  // A link with our name to a directory that would qualify, and a qualifying
  // directory whose database is a link.
  const target = snapshot(elsewhere, 'vibe-usage-sqlite-target', wal);
  symlinkSync(target, join(root, 'vibe-usage-sqlite-linked'), process.platform === 'win32' ? 'junction' : 'dir');
  if (process.platform !== 'win32') {
    age(join(root, 'vibe-usage-sqlite-linked'), 7);
    const dir = snapshot(root, 'vibe-usage-sqlite-inside', {});
    symlinkSync(join(target, 'app.db'), join(dir, 'app.db'));
    age(join(dir, 'app.db'), 7);
    age(dir, 7);
  }

  const listing = () => [root, elsewhere].map(dir => readdirSync(dir, { recursive: true }).sort());
  const before = listing();
  removeStaleSnapshots(root);
  assert.deepEqual(listing(), before);
  assert.doesNotThrow(() => removeStaleSnapshots(join(root, 'missing')));
});

test('a sync killed while it copies a locked store leaves a snapshot a later sync removes', async (t) => {
  let DatabaseSync;
  try { ({ DatabaseSync } = createRequire(import.meta.url)('node:sqlite')); }
  catch { return t.skip('node:sqlite unavailable'); }
  // Closed before tempRoot() deletes it: Windows does not delete an open file.
  let app;
  t.after(() => app?.close());
  const root = tempRoot(t);
  const temp = join(root, 'temp');
  mkdirSync(temp);
  const dbPath = join(root, 'state.vscdb');
  app = new DatabaseSync(dbPath);
  app.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('ok'); BEGIN EXCLUSIVE;");

  // The copy stops halfway and never returns, like one of several GB.
  const script = join(root, 'reader.mjs');
  writeFileSync(script, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    fs.copyFileSync = (from, to) => {
      fs.writeFileSync(to, fs.readFileSync(from).subarray(0, 4096));
      fs.writeSync(1, 'copying');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    };
    syncBuiltinESMExports();
    const { queryDbJsonSnapshotOnLock } = await import(${JSON.stringify(new URL('../src/parsers/sqlite.js', import.meta.url).href)});
    queryDbJsonSnapshotOnLock(${JSON.stringify(dbPath)}, 'SELECT v FROM t', { tempPrefix: 'vibe-usage-cursor-' });
  `);
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  const closed = new Promise(resolve => child.on('close', resolve));
  await Promise.race([new Promise(resolve => child.stdout.once('data', resolve)), closed]);
  child.kill('SIGKILL');
  await closed;

  const [left] = readdirSync(temp);
  assert.match(left, /^vibe-usage-cursor-[A-Za-z0-9]{6}$/);
  removeStaleSnapshots(temp);
  assert.deepEqual(readdirSync(temp), [left], 'could still be in use');
  age(join(temp, left, 'state.vscdb'), 7);
  age(join(temp, left), 7);
  removeStaleSnapshots(temp);
  assert.deepEqual(readdirSync(temp), []);
});

test('sync removes leftovers before anything else, without a word', async (t) => {
  const root = tempRoot(t);
  const temp = join(root, 'temp');
  const home = join(root, 'home');
  mkdirSync(temp);
  mkdirSync(home);
  const old = snapshot(temp, 'vibe-usage-sqlite-aB3xZ9');
  const recent = snapshot(temp, 'vibe-usage-sqlite-recent', undefined, 1);
  // A rejected key ends the sync at its first request.
  const server = createServer((req, res) => { res.statusCode = 401; res.end('{}'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    apiKey: 'vbu_test', apiUrl: `http://127.0.0.1:${server.address().port}`, hostname: 'test',
  }));
  const run = () => new Promise((resolve) => {
    const child = spawn(process.execPath, [join(ROOT, 'bin', 'vibe-usage.js'), 'sync'], {
      env: {
        ...process.env, HOME: home, USERPROFILE: home, TMPDIR: temp, TEMP: temp, TMP: temp, VIBE_USAGE_DEV: '0',
        VIBE_USAGE_CONFIG_DIR: home, VIBE_USAGE_STATE_DIR: home, VIBE_USAGE_CACHE_DIR: home, VIBE_USAGE_SYSTEM_PROXY: '0',
      },
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
    child.on('close', () => resolve(output));
  });
  const withLeftover = await run();
  assert.equal(existsSync(old), false);
  assert.ok(lstatSync(recent).isDirectory());
  assert.equal(await run(), withLeftover, 'the same output with nothing to remove');
});
