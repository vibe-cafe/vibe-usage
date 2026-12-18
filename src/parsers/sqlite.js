import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { closeSync, copyFileSync, existsSync, mkdtempSync, openSync, readSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const require = createRequire(import.meta.url);

const SQLITE_HEADER_MAGIC = 'SQLite format 3\0';

/**
 * True when `dbPath` is a WAL-mode database with no `-wal` companion file.
 *
 * SQLite needs to initialize the shared-memory wal-index when a clean WAL-mode
 * database is opened read-only, which creates a zero-byte `-wal` and a `-shm`
 * beside it. Opening another application's database that way modifies its
 * directory and breaks the promise that reads leave the source untouched, so
 * those databases are read through a disposable snapshot instead.
 */
function resolveDatabasePath(dbPath) {
  try {
    return realpathSync(dbPath);
  } catch {
    return dbPath;
  }
}

function isWalWithoutWal(dbPath) {
  const realPath = resolveDatabasePath(dbPath);
  let fd;
  try {
    fd = openSync(realPath, 'r');
    const header = Buffer.alloc(20);
    if (readSync(fd, header, 0, 20, 0) < 20) return false;
    if (header.toString('latin1', 0, 16) !== SQLITE_HEADER_MAGIC) return false;
    const walMode = header[18] === 2 || header[19] === 2;
    return walMode && !existsSync(`${realPath}-wal`);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function withDisposableSnapshot(dbPath, tempPrefix, fn) {
  const snapshotDir = mkdtempSync(join(tmpdir(), tempPrefix || 'vibe-usage-sqlite-'));
  const sourcePath = resolveDatabasePath(dbPath);
  const queryPath = join(snapshotDir, basename(sourcePath));
  try {
    copyFileSync(sourcePath, queryPath);
    for (const suffix of ['-shm', '-wal']) {
      const companion = `${sourcePath}${suffix}`;
      if (existsSync(companion)) copyFileSync(companion, `${queryPath}${suffix}`);
    }
    return fn(queryPath);
  } finally {
    rmSync(snapshotDir, { recursive: true, force: true });
  }
}

function openWithNodeSqlite(dbPath, fn, readOnly) {
  const db = openNodeSqlite(dbPath, readOnly);
  if (!db) return { supported: false, value: undefined };
  try {
    return { supported: true, value: fn(db) };
  } finally {
    db.close();
  }
}

/**
 * Run a SQL query against a SQLite database and return rows as plain objects
 * (column name → value), mirroring the shape of `sqlite3 -json` output.
 *
 * Prefers Node's built-in `node:sqlite` (available on Node >= 22.5, no external
 * binary needed — important on Windows where the `sqlite3` CLI is rarely on
 * PATH). Falls back to shelling out to the `sqlite3` CLI on older Node.
 *
 * If neither is available, throws an Error whose message contains "ENOENT" so
 * callers can surface an "Install sqlite3" hint, matching the previous behavior.
 */
/**
 * Run a callback against a single open `node:sqlite` DatabaseSync connection,
 * returning `{ supported: true, value }` when `node:sqlite` is available and
 * `{ supported: false }` when the runtime must fall back to the `sqlite3` CLI.
 * Allows callers to execute multiple queries (and read raw BLOBs) in one open.
 */
export function withNodeSqlite(dbPath, fn, { readOnly = true } = {}) {
  if (readOnly && isWalWithoutWal(dbPath)) {
    // A read-only open would leave an empty -wal/-shm beside the source;
    // read a disposable writable snapshot instead.
    if (!getNodeSqlite()?.DatabaseSync) return { supported: false, value: undefined };
    return withDisposableSnapshot(dbPath, 'vibe-usage-sqlite-', (queryPath) =>
      openWithNodeSqlite(queryPath, fn, false));
  }
  return openWithNodeSqlite(dbPath, fn, readOnly);
}

/**
 * Same as `withNodeSqlite`, retrying once against a disposable temp snapshot
 * (copying `-wal` and `-shm` companions) when the live app holds a write lock.
 */
export function withNodeSqliteSnapshotOnLock(dbPath, fn, { tempPrefix = 'vibe-usage-sqlite-' } = {}) {
  try {
    return withNodeSqlite(dbPath, fn, { readOnly: true });
  } catch (err) {
    if (!isLockError(err)) throw err;
    return withDisposableSnapshot(dbPath, tempPrefix, (queryPath) =>
      withNodeSqlite(queryPath, fn, { readOnly: false }));
  }
}

export function queryDbJson(
  dbPath,
  sql,
  { timeout = 30000, maxBuffer = 100 * 1024 * 1024, readOnly = true } = {},
) {
  if (readOnly && isWalWithoutWal(dbPath)) {
    // Opening a clean WAL-mode database read-only would leave an empty -wal
    // and -shm beside it. Query and clean up a disposable snapshot instead.
    return querySnapshot(dbPath, sql, { opts: { timeout, maxBuffer } });
  }
  const db = openNodeSqlite(dbPath, readOnly);
  if (db) {
    try {
      return db.prepare(sql).all();
    } finally {
      db.close();
    }
  }
  return queryViaCli(dbPath, sql, { timeout, maxBuffer, readOnly });
}

let nodeSqlite; // undefined = not tried, null = unavailable

function getNodeSqlite() {
  if (nodeSqlite !== undefined) return nodeSqlite;
  try {
    // Suppress the one-time "SQLite is an experimental feature" ExperimentalWarning
    // on Node versions where node:sqlite is still flagged experimental.
    const prevEmit = process.emitWarning;
    process.emitWarning = (warning, ...rest) => {
      const opts = rest[0];
      const type = typeof opts === 'object' && opts ? opts.type : opts;
      const name = typeof warning === 'object' && warning ? warning.name : undefined;
      if ((type === 'ExperimentalWarning' || name === 'ExperimentalWarning') && String(warning).includes('SQLite')) return;
      return prevEmit.call(process, warning, ...rest);
    };
    try {
      nodeSqlite = require('node:sqlite');
    } finally {
      process.emitWarning = prevEmit;
    }
  } catch {
    nodeSqlite = null;
  }
  return nodeSqlite;
}

function openNodeSqlite(dbPath, readOnly = true) {
  const mod = getNodeSqlite();
  if (!mod || !mod.DatabaseSync) return null;
  let db;
  try {
    db = new mod.DatabaseSync(dbPath, { readOnly });
    // Writable access is used only for disposable snapshots whose WAL metadata
    // may need initialization. Keep the SQL connection itself read-only.
    if (!readOnly) db.exec('PRAGMA query_only = ON');
    return db;
  } catch {
    try {
      db?.close();
    } catch {
      // Ignore cleanup failure while falling back to the sqlite3 CLI.
    }
    return null;
  }
}

function queryViaCli(dbPath, sql, { timeout, maxBuffer, readOnly = true }) {
  // Read-only by default: the CLI otherwise opens the source database
  // read-write and can checkpoint or remove a WAL on close. Disposable
  // snapshots pass readOnly: false because SQLite may need writable access to
  // initialize WAL metadata on the temp copy.
  const args = readOnly ? ['-readonly', '-json', dbPath, sql] : ['-json', dbPath, sql];
  const out = execFileSync('sqlite3', args, {
    encoding: 'utf-8',
    maxBuffer,
    timeout,
  });
  const trimmed = out.trim();
  if (!trimmed || trimmed === '[]') return [];
  return JSON.parse(trimmed);
}

function sqliteCliAvailable() {
  try {
    execFileSync('sqlite3', ['-version'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Which SQLite implementation queryDbJson() would use on this runtime:
 * `node:sqlite` (Node >= 22.5), the `sqlite3` CLI as fallback, or `none` --
 * then Cursor, OpenCode, Kiro and the other SQLite-backed tools cannot be
 * read. The CLI is probed only when node:sqlite is missing. For `doctor`.
 */
export function sqliteImplementation({
  nodeSqliteAvailable = () => Boolean(getNodeSqlite()?.DatabaseSync),
  cliAvailable = sqliteCliAvailable,
} = {}) {
  if (nodeSqliteAvailable()) return 'node:sqlite';
  return cliAvailable() ? 'sqlite3-cli' : 'none';
}

/** Standard "sqlite3 unavailable" hint, reused by every SQLite-backed parser. */
export function sqliteUnavailableError(label) {
  return new Error(`sqlite3 CLI not found. Install sqlite3 (or use Node >= 22.5) to sync ${label} data.`);
}

/** True when the error is the "no sqlite3" hint (node:sqlite absent + CLI absent). */
export function isSqliteUnavailableError(err) {
  return !!err && (
    err.code === 'ENOENT'
    || err.status === 127
    || /ENOENT|sqlite3.*not found/i.test(err?.message || '')
  );
}

export function isLockError(err) {
  return !!err && typeof err.message === 'string' && /database is locked/i.test(err.message);
}

function querySnapshot(dbPath, sql, { tempPrefix, opts } = {}) {
  return withDisposableSnapshot(dbPath, tempPrefix || 'vibe-usage-sqlite-', (queryPath) =>
    queryDbJson(queryPath, sql, { ...opts, readOnly: false }));
}

/**
 * Query a disposable writable snapshot. Some WAL-mode databases cannot be
 * opened read-only until SQLite has initialized their shared-memory metadata;
 * doing that only in the temp copy keeps the source application database
 * untouched and works without a sqlite3 binary on Node >= 22.5.
 */
export function queryDbJsonSnapshot(dbPath, sql, options = {}) {
  return querySnapshot(dbPath, sql, options);
}

/**
 * Run a query, and if the source app holds a write lock on the database, copy
 * the DB (plus its -wal/-shm companions) to a temp dir and re-query the
 * snapshot. Shared by Cursor / Antigravity / Kiro.
 */
export function queryDbJsonSnapshotOnLock(dbPath, sql, { tempPrefix = 'vibe-usage-sqlite', opts } = {}) {
  try {
    return queryDbJson(dbPath, sql, opts);
  } catch (err) {
    if (!isLockError(err)) throw err;
    return querySnapshot(dbPath, sql, { tempPrefix, opts });
  }
}
