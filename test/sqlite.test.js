import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { delimiter, join } from 'node:path';

import {
  immutableUri,
  isSqliteUnavailableError,
  queryDbJson,
  queryDbJsonSnapshot,
  queryDbJsonSnapshotOnLock,
  withNodeSqlite,
  withNodeSqliteSnapshotOnLock,
} from '../src/parsers/sqlite.js';
import { countCopies } from '../test-support/count-copies.js';

const require = createRequire(import.meta.url);
const hasNodeSqlite = (() => {
  try { return Boolean(require('node:sqlite')?.DatabaseSync); } catch { return false; }
})();
// Node 22.13 / 22.14 have node:sqlite but open no URIs. Clean WAL stores go to
// the sqlite3 CLI there, see the last test.
const opensUris = hasNodeSqlite && (() => {
  try {
    new (require('node:sqlite').DatabaseSync)('file:probe?mode=memory', { readOnly: true }).close();
    return true;
  } catch { return false; }
})();

const SQLITE_MODULE_URL = new URL('../src/parsers/sqlite.js', import.meta.url).href;

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function createCleanWalDb(dbPath) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare('PRAGMA journal_mode = WAL').get();
    db.exec("CREATE TABLE usage (v TEXT); INSERT INTO usage VALUES ('ok');");
  } finally {
    db.close();
  }
}

async function createPlainDb(dbPath) {
  if (hasNodeSqlite) {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("CREATE TABLE usage (v TEXT); INSERT INTO usage VALUES ('ok');");
    } finally {
      db.close();
    }
    return;
  }
  try {
    execFileSync('sqlite3', [dbPath, "CREATE TABLE usage (v TEXT); INSERT INTO usage VALUES ('ok');"]);
  } catch {
    // The fake CLI below does not read the file; an empty placeholder is enough.
    writeFileSync(dbPath, '');
  }
}

let nodeSqliteDisableArgs;

function disableNodeSqliteArgs() {
  if (nodeSqliteDisableArgs !== undefined) return nodeSqliteDisableArgs;
  const withFlag = spawnSync(process.execPath, [
    '--no-experimental-sqlite',
    '-e',
    "try{require('node:sqlite');process.exit(1)}catch{process.exit(0)}",
  ]);
  if (withFlag.status === 0) {
    nodeSqliteDisableArgs = ['--no-experimental-sqlite'];
    return nodeSqliteDisableArgs;
  }
  const withoutFlag = spawnSync(process.execPath, [
    '-e',
    "try{require('node:sqlite');process.exit(1)}catch{process.exit(0)}",
  ]);
  nodeSqliteDisableArgs = withoutFlag.status === 0 ? [] : null;
  return nodeSqliteDisableArgs;
}

function canDisableNodeSqlite() {
  return disableNodeSqliteArgs() !== null;
}

function runCliFallback(dir, dbPath, sql, { snapshot = false } = {}) {
  const fakeDir = join(dir, 'fake-bin');
  const argsFile = join(dir, `args-${snapshot ? 'snapshot' : 'readonly'}.json`);
  const scriptFile = join(dir, `run-${snapshot ? 'snapshot' : 'readonly'}.mjs`);
  writeFileSync(scriptFile, [
    `import { ${snapshot ? 'queryDbJsonSnapshot' : 'queryDbJson'} } from ${JSON.stringify(SQLITE_MODULE_URL)};`,
    `const rows = ${snapshot ? 'queryDbJsonSnapshot' : 'queryDbJson'}(process.env.FAKE_DB_PATH, process.env.FAKE_SQL);`,
    'console.log(JSON.stringify(rows));',
  ].join('\n'));
  const fakeScript = join(dir, 'sqlite3-fake.cjs');
  writeFileSync(fakeScript, [
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    "if (args.length === 1 && args[0] === '-version') { console.log('3.45.0 2024-01-01 00:00:00'); process.exit(0); }",
    'fs.writeFileSync(process.env.FAKE_SQLITE3_ARGS_FILE, JSON.stringify(args));',
    'console.log(\'[{"v":"ok"}]\');',
  ].join('\n'));
  const { mkdirSync } = require('node:fs');
  mkdirSync(fakeDir, { recursive: true });
  const shim = join(fakeDir, 'sqlite3');
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`);
  chmodSync(shim, 0o755);

  const env = {
    ...process.env,
    PATH: `${fakeDir}${delimiter}${process.env.PATH || ''}`,
    FAKE_SQLITE3_ARGS_FILE: argsFile,
    FAKE_DB_PATH: dbPath,
    FAKE_SQL: sql,
  };
  const disableArgs = disableNodeSqliteArgs();
  assert.ok(disableArgs, 'node:sqlite must be unavailable for the CLI fallback test');
  const result = spawnSync(process.execPath, [...disableArgs, scriptFile], {
    encoding: 'utf-8',
    env,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const rows = JSON.parse(result.stdout.trim());
  const args = JSON.parse(readFileSync(argsFile, 'utf-8'));
  return { rows, args };
}

test('queryDbJson reads a clean WAL database without creating -wal or -shm beside it', { skip: !hasNodeSqlite }, async (t) => {
  const dir = tempDir(t, 'vibe-usage-sqlite-wal-');
  const dbPath = join(dir, 'app.db');
  await createCleanWalDb(dbPath);
  assert.deepEqual(readdirSync(dir).sort(), ['app.db'], 'the fixture is a clean WAL store with no -wal');

  const rows = queryDbJson(dbPath, 'SELECT v FROM usage');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].v, 'ok');
  assert.equal(existsSync(`${dbPath}-wal`), false, 'read-only query must not create a zero-byte -wal');
  assert.equal(existsSync(`${dbPath}-shm`), false, 'read-only query must not create a -shm');
  assert.deepEqual(readdirSync(dir).sort(), ['app.db']);
});

test('withNodeSqlite and withNodeSqliteSnapshotOnLock leave a clean WAL database untouched', { skip: !opensUris }, async (t) => {
  const dir = tempDir(t, 'vibe-usage-sqlite-wal-node-');
  const dbPath = join(dir, 'app.db');
  await createCleanWalDb(dbPath);

  const single = withNodeSqlite(dbPath, (db) => db.prepare('SELECT v FROM usage').get());
  assert.equal(single.supported, true);
  assert.equal(single.value.v, 'ok');
  assert.deepEqual(readdirSync(dir).sort(), ['app.db']);

  const snapshot = withNodeSqliteSnapshotOnLock(dbPath, (db) => db.prepare('SELECT v FROM usage').get());
  assert.equal(snapshot.supported, true);
  assert.equal(snapshot.value.v, 'ok');
  assert.equal(existsSync(`${dbPath}-wal`), false);
  assert.equal(existsSync(`${dbPath}-shm`), false);
  assert.deepEqual(readdirSync(dir).sort(), ['app.db']);
});

test('the sqlite3 CLI fallback opens the source database read-only', { skip: process.platform === 'win32' || !canDisableNodeSqlite() }, async (t) => {
  const dir = tempDir(t, 'vibe-usage-sqlite-cli-');
  const dbPath = join(dir, 'fixture.db');
  await createPlainDb(dbPath);

  const { rows, args } = runCliFallback(dir, dbPath, 'SELECT v FROM usage');
  assert.deepEqual(rows, [{ v: 'ok' }]);
  assert.ok(args.includes('-readonly'), `expected -readonly in ${JSON.stringify(args)}`);
  assert.deepEqual(args.slice(0, 3), ['-readonly', '-json', dbPath]);
  assert.equal(args[3], 'SELECT v FROM usage');
});

test('the sqlite3 CLI snapshot fallback stays writable on the disposable copy', { skip: process.platform === 'win32' || !canDisableNodeSqlite() }, async (t) => {
  const dir = tempDir(t, 'vibe-usage-sqlite-cli-snapshot-');
  const dbPath = join(dir, 'fixture.db');
  await createPlainDb(dbPath);

  const { rows, args } = runCliFallback(dir, dbPath, 'SELECT v FROM usage', { snapshot: true });
  assert.deepEqual(rows, [{ v: 'ok' }]);
  assert.equal(args.includes('-readonly'), false, `snapshot copy must not be opened with -readonly: ${JSON.stringify(args)}`);
  assert.equal(args[0], '-json');
  assert.notEqual(args[1], dbPath, 'snapshot reads must use the disposable copy');
});


test('SQLite reads and snapshots see WAL rows behind a symlinked database', { skip: process.platform === 'win32' || !hasNodeSqlite }, async (t) => {
  const dir = tempDir(t, 'vibe-usage-sqlite-symlink-');
  const realDir = join(dir, 'real');
  mkdirSync(realDir);
  const realDb = join(realDir, 'app.db');
  const aliasDb = join(dir, 'alias.db');
  const { DatabaseSync } = await import('node:sqlite');
  const writer = new DatabaseSync(realDb);
  try {
    writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
    writer.exec("CREATE TABLE usage (v TEXT); INSERT INTO usage VALUES ('base');");
    writer.exec("INSERT INTO usage VALUES ('wal-only');");
    assert.ok(existsSync(`${realDb}-wal`), 'the fixture keeps a WAL beside the target');
    symlinkSync(realDb, aliasDb);

    const direct = queryDbJson(aliasDb, 'SELECT v FROM usage ORDER BY v');
    assert.deepEqual(direct.map((row) => row.v), ['base', 'wal-only']);

    const snapshotted = queryDbJsonSnapshot(aliasDb, 'SELECT v FROM usage ORDER BY v');
    assert.deepEqual(snapshotted.map((row) => row.v), ['base', 'wal-only']);
    assert.equal(existsSync(`${aliasDb}-wal`), false, 'the symlink directory must not gain companion files');
  } finally {
    writer.close();
  }
});

// Clean WAL stores used to be copied whole on every read (#325): the bytes are
// counted at copyFileSync, the only way a store gets into the temp directory.
const SELECT = 'SELECT v FROM usage ORDER BY rowid';
const READERS = {
  queryDbJson: dbPath => queryDbJson(dbPath, SELECT).map(row => row.v),
  queryDbJsonSnapshotOnLock: dbPath => queryDbJsonSnapshotOnLock(dbPath, SELECT).map(row => row.v),
  withNodeSqlite: dbPath => withNodeSqlite(dbPath, db => db.prepare(SELECT).all().map(row => row.v)).value,
  withNodeSqliteSnapshotOnLock: dbPath =>
    withNodeSqliteSnapshotOnLock(dbPath, db => db.prepare(SELECT).all().map(row => row.v)).value,
};

function insert(dbPath, value) {
  const db = new (require('node:sqlite').DatabaseSync)(dbPath);
  db.prepare('INSERT INTO usage VALUES (?)').run(value);
  return db;
}

let laterBy = 0;

// The application opens the store, writes and closes it again. Two writes of a
// test can share one tick of the file system's clock, so the time is set.
function writeAndClose(dbPath, value) {
  insert(dbPath, value).close();
  const at = new Date(Date.now() + (laterBy += 1000));
  utimesSync(dbPath, at, at);
}

test('an unchanged clean WAL store is read in place every round: no copy, no new file', { skip: !opensUris }, async (t) => {
  const names = ['app.db', 'sp ace 中文 é #1 100%41 &immutable=0.db'];
  // `?` starts the options of a URI; Windows does not allow it in a name.
  if (process.platform !== 'win32') names.push('what?immutable=0.db');
  for (const name of names) {
    const dir = tempDir(t, 'vibe-usage-sqlite in place 中文#-');
    const dbPath = join(dir, name);
    await createCleanWalDb(dbPath);
    const before = readFileSync(dbPath);
    const copies = countCopies(t);
    for (const [reader, read] of Object.entries(READERS)) {
      for (const round of [1, 2]) assert.deepEqual(read(dbPath), ['ok'], `${reader}, round ${round}`);
    }
    assert.deepEqual(copies.stop(), { count: 0, bytes: 0 }, name);
    assert.deepEqual(readdirSync(dir), [name]);
    assert.deepEqual(readFileSync(dbPath), before);
  }
});

test('a clean WAL store behind a symlink or with a leftover -shm is read in place too', { skip: !opensUris }, async (t) => {
  const dir = tempDir(t, 'vibe-usage-sqlite-shm-');
  const dbPath = join(dir, 'app.db');
  await createCleanWalDb(dbPath);
  writeFileSync(`${dbPath}-shm`, 'left behind');
  const linkDir = tempDir(t, 'vibe-usage-sqlite-link-');
  const link = join(linkDir, 'link.db');
  const paths = [dbPath];
  if (process.platform !== 'win32') {
    symlinkSync(dbPath, link);
    paths.push(link);
  }
  const copies = countCopies(t);
  for (const path of paths) {
    for (const read of Object.values(READERS)) assert.deepEqual(read(path), ['ok']);
  }
  assert.equal(copies.stop().count, 0);
  assert.deepEqual(readdirSync(dir).sort(), ['app.db', 'app.db-shm']);
  assert.equal(readFileSync(`${dbPath}-shm`, 'utf8'), 'left behind');
  assert.deepEqual(readdirSync(linkDir), paths.length > 1 ? ['link.db'] : []);
});

test('a WAL store its application has open is read with its -wal rows, without a copy', { skip: !hasNodeSqlite }, async (t) => {
  const dir = tempDir(t, 'vibe-usage-sqlite-open-');
  const dbPath = join(dir, 'app.db');
  await createCleanWalDb(dbPath);
  const app = insert(dbPath, 'in the -wal');
  try {
    const files = readdirSync(dir).sort();
    assert.ok(files.includes('app.db-wal'));
    const copies = countCopies(t);
    for (const [reader, read] of Object.entries(READERS)) {
      for (const round of [1, 2]) assert.deepEqual(read(dbPath), ['ok', 'in the -wal'], `${reader}, round ${round}`);
    }
    assert.equal(copies.stop().count, 0);
    assert.deepEqual(readdirSync(dir).sort(), files);
  } finally {
    app.close();
  }
});

test('a read during which the application opened or changed the store is discarded and repeated', { skip: !opensUris }, async (t) => {
  const setup = async () => {
    const dir = tempDir(t, 'vibe-usage-sqlite-race-');
    const dbPath = join(dir, 'app.db');
    await createCleanWalDb(dbPath);
    return { dir, dbPath };
  };
  // Reads the rows, then lets the application act before the read ends.
  const reading = (dbPath, during) => {
    const seen = [];
    const read = withNodeSqlite(dbPath, (db) => {
      const rows = db.prepare(SELECT).all().map(row => row.v);
      seen.push(rows);
      during(seen.length);
      return rows;
    });
    return { seen, value: read.value };
  };
  const copies = countCopies(t);

  await t.test('still open: read again beside its -wal', async () => {
    const { dbPath } = await setup();
    let app;
    try {
      const { seen, value } = reading(dbPath, (run) => { if (run === 1) app = insert(dbPath, 'new'); });
      assert.deepEqual(seen, [['ok'], ['ok', 'new']]);
      assert.deepEqual(value, ['ok', 'new']);
    } finally {
      app?.close();
    }
  });

  await t.test('closed again: read in place once more, no -wal or -shm created', async () => {
    const { dir, dbPath } = await setup();
    const { seen, value } = reading(dbPath, (run) => { if (run === 1) writeAndClose(dbPath, 'new'); });
    assert.equal(seen.length, 2);
    assert.deepEqual(value, ['ok', 'new']);
    assert.deepEqual(readdirSync(dir), ['app.db']);
  });

  await t.test('an error of a disturbed read is not reported, one of a quiet store is', async () => {
    const { dbPath } = await setup();
    const malformed = () => { throw new Error('database disk image is malformed'); };
    const { value } = reading(dbPath, (run) => {
      if (run > 1) return;
      writeAndClose(dbPath, 'new');
      malformed();
    });
    assert.deepEqual(value, ['ok', 'new']);
    let runs = 0;
    assert.throws(() => reading(dbPath, () => { runs += 1; malformed(); }), /malformed/);
    assert.equal(runs, 1, 'nothing changed, so there is nothing to repeat');
  });

  await t.test('changed every time: reported as locked after two reads, never a partial result', async () => {
    const { dir, dbPath } = await setup();
    let runs = 0;
    assert.throws(() => reading(dbPath, (run) => { runs = run; writeAndClose(dbPath, `new ${run}`); }), /database is locked/);
    assert.equal(runs, 2);
    assert.deepEqual(readdirSync(dir), ['app.db']);
  });

  await t.test('queryDbJson repeats its query the same way', async (t) => {
    const { dir, dbPath } = await setup();
    const { DatabaseSync } = require('node:sqlite');
    const prepare = DatabaseSync.prototype.prepare;
    let queries = 0;
    t.after(() => { DatabaseSync.prototype.prepare = prepare; });
    DatabaseSync.prototype.prepare = function (sql) {
      if (sql === SELECT && (queries += 1) === 1) {
        const statement = prepare.call(this, sql);
        const rows = statement.all();
        writeAndClose(dbPath, 'new');
        return { all: () => rows };
      }
      return prepare.call(this, sql);
    };
    assert.deepEqual(READERS.queryDbJson(dbPath), ['ok', 'new']);
    assert.equal(queries, 2);
    assert.deepEqual(readdirSync(dir), ['app.db']);
  });

  assert.equal(copies.stop().count, 0);
});

test('a short lock is waited out; only a lasting one makes a snapshot', { skip: !opensUris }, async (t) => {
  const { DatabaseSync } = require('node:sqlite');
  const wait = Atomics.wait;
  t.after(() => { Atomics.wait = wait; });
  const dir = tempDir(t, 'vibe-usage-sqlite-locked-');
  const readers = [READERS.queryDbJsonSnapshotOnLock, READERS.withNodeSqliteSnapshotOnLock];

  // The lock is released while the reader sleeps.
  const plain = join(dir, 'plain.db');
  await createPlainDb(plain);
  for (const read of readers) {
    const app = new DatabaseSync(plain);
    app.exec('BEGIN EXCLUSIVE');
    let waits = 0;
    Atomics.wait = () => { waits += 1; app.exec('ROLLBACK'); return 'timed-out'; };
    const copies = countCopies(t);
    assert.deepEqual(read(plain), ['ok']);
    assert.equal(waits, 1);
    assert.equal(copies.stop().count, 0);
    app.close();
  }

  // Closing the application checkpoints and removes the -wal: the next look
  // finds a clean store and must not create a new -wal or -shm.
  const wal = join(dir, 'wal.db');
  await createCleanWalDb(wal);
  for (const [i, read] of readers.entries()) {
    const app = new DatabaseSync(wal);
    app.exec('PRAGMA locking_mode = EXCLUSIVE');
    app.prepare('INSERT INTO usage VALUES (?)').run(`new ${i}`);
    assert.throws(() => READERS.queryDbJson(wal), /database is locked/);
    Atomics.wait = () => { app.close(); return 'timed-out'; };
    const copies = countCopies(t);
    assert.deepEqual(read(wal), ['ok', 'new 0', 'new 1'].slice(0, i + 2));
    assert.equal(copies.stop().count, 0);
    assert.deepEqual(readdirSync(dir).sort(), ['plain.db', 'wal.db']);
  }

  // Never released: one snapshot, as before.
  Atomics.wait = wait;
  const app = new DatabaseSync(plain);
  try {
    app.exec('BEGIN EXCLUSIVE');
    const copies = countCopies(t);
    assert.deepEqual(readers[0](plain), ['ok']);
    assert.equal(copies.stop().count, 1);
  } finally {
    app.close();
  }
});

test('immutableUri covers drive letters, UNC shares and URI syntax in names', () => {
  assert.equal(immutableUri('/Users/me/a b/#1?x%41 中.db', 'darwin'),
    'file:///Users/me/a%20b/%231%3Fx%2541%20%E4%B8%AD.db?immutable=1');
  assert.equal(immutableUri('/home/me/back\\slash.db', 'linux'), 'file:///home/me/back%5Cslash.db?immutable=1');
  assert.equal(immutableUri('C:\\Users\\me\\#1\\a b.db', 'win32'),
    'file:///C%3A/Users/me/%231/a%20b.db?immutable=1');
  assert.equal(immutableUri('\\\\server\\share\\a.db', 'win32'), 'file:////server/share/a.db?immutable=1');
});

test('the sqlite3 CLI fallback reads a clean WAL store in place', { skip: process.platform === 'win32' || !canDisableNodeSqlite() }, async (t) => {
  const dir = realpathSync(tempDir(t, 'vibe-usage-sqlite-cli-wal-'));
  const store = join(dir, 'store 中文');
  mkdirSync(store);
  const dbPath = join(store, 'app #1.db');
  try {
    execFileSync('sqlite3', [dbPath, `PRAGMA journal_mode = WAL; CREATE TABLE usage (v TEXT);
      INSERT INTO usage VALUES ('ok'); PRAGMA wal_checkpoint(TRUNCATE);`]);
  } catch {
    return t.skip('no sqlite3 CLI');
  }
  // Apple's sqlite3 keeps the (now empty) -wal when it closes.
  for (const suffix of ['-wal', '-shm']) rmSync(dbPath + suffix, { force: true });
  assert.deepEqual(readdirSync(store), ['app #1.db']);

  const { args } = runCliFallback(dir, dbPath, SELECT);
  assert.deepEqual(args, ['-readonly', '-json', immutableUri(dbPath), SELECT]);

  // The same with the real sqlite3, copies counted in the child.
  const script = join(dir, 'real.mjs');
  writeFileSync(script, [
    `import { countCopies } from ${JSON.stringify(new URL('../test-support/count-copies.js', import.meta.url).href)};`,
    'const copies = countCopies();',
    `const { queryDbJson, queryDbJsonSnapshotOnLock, withNodeSqlite } = await import(${JSON.stringify(SQLITE_MODULE_URL)});`,
    'const [, , db, sql] = process.argv;',
    'const rows = [queryDbJson, queryDbJson, queryDbJsonSnapshotOnLock].map(read => read(db, sql));',
    'console.log(JSON.stringify({ rows, native: withNodeSqlite(db, () => 1).supported, ...copies.stop() }));',
  ].join('\n'));
  const out = execFileSync(process.execPath, [...disableNodeSqliteArgs(), script, dbPath, SELECT], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out), { rows: Array(3).fill([{ v: 'ok' }]), native: false, count: 0, bytes: 0 });
  assert.deepEqual(readdirSync(store), ['app #1.db']);
});

test('where node:sqlite cannot open a URI, a clean WAL store goes to the sqlite3 CLI, never through a copy', { skip: !hasNodeSqlite }, async (t) => {
  const dir = tempDir(t, 'vibe-usage-sqlite-no-uri-');
  const dbPath = join(dir, 'app.db');
  await createCleanWalDb(dbPath);
  // Node 22.13 / 22.14 (and 23 before 23.10): `file:` is an ordinary path.
  const sqlite = require('node:sqlite');
  const { DatabaseSync } = sqlite;
  const path = process.env.PATH;
  t.after(() => { sqlite.DatabaseSync = DatabaseSync; process.env.PATH = path; });
  sqlite.DatabaseSync = class extends DatabaseSync {
    constructor(...args) {
      if (String(args[0]).startsWith('file:')) throw new Error('unable to open database file');
      super(...args);
    }
  };
  process.env.PATH = join(dir, 'empty');
  const copies = countCopies(t);
  assert.equal(withNodeSqlite(dbPath, () => 1).supported, false);
  assert.equal(withNodeSqliteSnapshotOnLock(dbPath, () => 1).supported, false);
  // Without a CLI either: the ordinary "install sqlite3" hint, not a copy.
  assert.throws(() => queryDbJson(dbPath, SELECT), isSqliteUnavailableError);
  assert.equal(copies.stop().count, 0);
  assert.deepEqual(readdirSync(dir), ['app.db']);
});
