import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { delimiter, join } from 'node:path';

import {
  queryDbJson,
  queryDbJsonSnapshot,
  withNodeSqlite,
  withNodeSqliteSnapshotOnLock,
} from '../src/parsers/sqlite.js';

const require = createRequire(import.meta.url);
const hasNodeSqlite = (() => {
  try { return Boolean(require('node:sqlite')?.DatabaseSync); } catch { return false; }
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

test('withNodeSqlite and withNodeSqliteSnapshotOnLock leave a clean WAL database untouched', { skip: !hasNodeSqlite }, async (t) => {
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
