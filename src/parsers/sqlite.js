import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  closeSync, copyFileSync, existsSync, lstatSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync, rmdirSync,
  rmSync, statSync, unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const require = createRequire(import.meta.url);

const SQLITE_HEADER_MAGIC = 'SQLite format 3\0';

// How long a read waits for another application's lock before it copies the
// store. Commits and checkpoints release theirs within milliseconds.
const LOCK_WAIT_MS = 2000;
const LOCK_RETRY_MS = 100;

// Every prefix a snapshot directory has had since 0.7.10, some without a final
// dash. Add new ones; keep those no longer used, whose leftovers may remain.
const SNAPSHOT_PREFIXES = [
  'vibe-usage-antigravity-', 'vibe-usage-cindy-', 'vibe-usage-codearts-agent', 'vibe-usage-cursor-',
  'vibe-usage-cursor-quota-', 'vibe-usage-devin', 'vibe-usage-dimagent-', 'vibe-usage-kilo-', 'vibe-usage-kiro-',
  'vibe-usage-mcode', 'vibe-usage-qoder-', 'vibe-usage-sqlite', 'vibe-usage-sqlite-',
];
// mkdtemp() appends six letters or digits on every platform.
const SNAPSHOT_NAME = new RegExp(`^(?:${SNAPSHOT_PREFIXES.join('|')})[A-Za-z0-9]{6}$`);
const STALE_SNAPSHOT_MS = 6 * 60 * 60 * 1000;

function resolveDatabasePath(dbPath) {
  try {
    return realpathSync(dbPath);
  } catch {
    return dbPath;
  }
}

/** The first 20 bytes of a SQLite database, null for any other file. */
function sqliteHeader(path) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const header = Buffer.alloc(20);
    if (readSync(fd, header, 0, 20, 0) < 20) return null;
    return header.toString('latin1', 0, 16) === SQLITE_HEADER_MAGIC ? header : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * True when `dbPath` is a WAL-mode database with no `-wal` companion file.
 *
 * SQLite needs to initialize the shared-memory wal-index when a clean WAL-mode
 * database is opened read-only, which creates a zero-byte `-wal` and a `-shm`
 * beside it. Opening another application's database that way modifies its
 * directory and breaks the promise that reads leave the source untouched, so
 * those databases are read in place as immutable, see readCleanWal().
 */
function isWalWithoutWal(dbPath) {
  const realPath = resolveDatabasePath(dbPath);
  const header = sqliteHeader(realPath);
  const walMode = header !== null && (header[18] === 2 || header[19] === 2);
  return walMode && !existsSync(`${realPath}-wal`);
}

/** `file:` URI that makes SQLite read `path` without locks, -wal or -shm. */
export function immutableUri(path, platform = process.platform) {
  const slashed = platform === 'win32' ? path.replace(/\\/g, '/') : path;
  const encoded = slashed.split('/').map(encodeURIComponent).join('/');
  // SQLite takes `/C:/dir` for a drive path and accepts no host in the URI, so
  // a UNC share (`//server/share`) stays in the path, after an empty host.
  return `file://${encoded.startsWith('/') ? '' : '/'}${encoded}?immutable=1`;
}

/** Changes whenever the main database file is written or replaced. */
function mainFileStamp(path) {
  try {
    const { size, mtimeNs, ino } = statSync(path, { bigint: true });
    return `${size}:${mtimeNs}:${ino}`;
  } catch {
    return null;
  }
}

/**
 * Read a clean WAL-mode store in place: `read` gets a URI to open read-only.
 * Copying the store instead wrote every such store to disk again on every
 * sync, up to 25 GB each half hour (#325).
 *
 * `immutable=1` is only sound while nobody writes. SQLite writes the main file
 * only while a -wal exists, so what `read` returned or threw counts only if
 * there is still no -wal and the main file is unchanged; otherwise it is
 * discarded. Returns null when the store is not (or no longer) clean: the
 * caller then opens it as usual, beside the -wal its application created. A
 * store that is clean again but was written meanwhile is read once more, and
 * reported as locked if that happens twice.
 */
function readCleanWal(dbPath, read) {
  const path = resolveDatabasePath(dbPath);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const before = mainFileStamp(path);
    if (!before || !isWalWithoutWal(path)) return null;
    let value;
    let error;
    try {
      value = read(immutableUri(path));
    } catch (err) {
      error = err;
    }
    if (!existsSync(`${path}-wal`) && mainFileStamp(path) === before) {
      if (error) throw error;
      return { value };
    }
  }
  if (!isWalWithoutWal(path)) return null;
  throw new Error('database is locked: it kept changing while it was read');
}

/** Repeat a read that met another application's lock, for a short while. */
function retryWhileLocked(read) {
  const deadline = performance.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      return read();
    } catch (err) {
      if (!isLockError(err) || performance.now() >= deadline) throw err;
    }
    // Not SQLite's busy timeout: it waits with the store already open, and
    // when the lock was its application closing (which removes the -wal) that
    // connection would create a new -wal and -shm. A new read looks again.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_RETRY_MS);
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

/**
 * Delete snapshots that killed processes left in the temp directory. The
 * desktop apps stop a sync after 120 seconds, often in the middle of a copy of
 * several GB, and Windows never empties %TEMP% (#325). Called by every sync.
 *
 * Only a real directory with exactly one of our names goes, and only if it
 * holds nothing but a database and its -wal / -shm, all untouched for six
 * hours: another sync may be reading its own snapshot. The directory's time
 * counts too, because on macOS a copy keeps the times of its source. Files are
 * removed one by one, so whatever else appears meanwhile stays. Failures are
 * ignored; the next sync tries again.
 */
export function removeStaleSnapshots(root = tmpdir()) {
  let names;
  try {
    names = readdirSync(root).filter(name => SNAPSHOT_NAME.test(name));
  } catch {
    return;
  }
  const cutoff = Date.now() - STALE_SNAPSHOT_MS;
  for (const name of names) {
    const dir = join(root, name);
    try {
      const dirStat = lstatSync(dir);
      if (!dirStat.isDirectory() || dirStat.mtimeMs > cutoff) continue;
      const [database, ...companions] = readdirSync(dir).sort((a, b) => a.length - b.length);
      if (!database || !companions.every(file => file === `${database}-wal` || file === `${database}-shm`)) continue;
      const files = [...companions, database].map(file => join(dir, file));
      const stale = file => {
        const stat = lstatSync(file);
        return stat.isFile() && stat.mtimeMs <= cutoff;
      };
      if (!files.every(stale) || !sqliteHeader(join(dir, database))) continue;
      for (const file of files) unlinkSync(file);
      rmdirSync(dir);
    } catch {
      // In use, not ours to delete, or gone already.
    }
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
 * Prefers Node's built-in `node:sqlite` (complete for our reads on Node >=
 * 22.15 / 23.10, no external binary needed — important on Windows where the
 * `sqlite3` CLI is rarely on PATH). Older Node shells out to the `sqlite3`
 * CLI, 22.13 / 22.14 only for the URIs of readCleanWal().
 *
 * If neither is available, throws an Error whose message contains "ENOENT" so
 * callers can surface an "Install sqlite3" hint, matching the previous behavior.
 */
/**
 * Run a callback against a single open `node:sqlite` DatabaseSync connection,
 * returning `{ supported: true, value }` when `node:sqlite` is available and
 * `{ supported: false }` when the runtime must fall back to the `sqlite3` CLI.
 * Allows callers to execute multiple queries (and read raw BLOBs) in one open.
 * `fn` runs again when the store was written meanwhile, so it must not keep
 * anything from an earlier run.
 */
export function withNodeSqlite(dbPath, fn, { readOnly = true } = {}) {
  // Node before 22.15 / 23.10 does not open URIs: a clean WAL store is then
  // `supported: false` and left to the sqlite3 CLI.
  const clean = readOnly && getNodeSqlite()?.DatabaseSync
    ? readCleanWal(dbPath, (uri) => openWithNodeSqlite(uri, fn, true))
    : null;
  return clean ? clean.value : openWithNodeSqlite(dbPath, fn, readOnly);
}

/**
 * Same as `withNodeSqlite`, waiting for the live app's lock and, when that
 * lasts, reading a disposable temp snapshot (copying `-wal` and `-shm`
 * companions).
 */
export function withNodeSqliteSnapshotOnLock(dbPath, fn, { tempPrefix = 'vibe-usage-sqlite-' } = {}) {
  try {
    return retryWhileLocked(() => withNodeSqlite(dbPath, fn, { readOnly: true }));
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
  const query = (location) => {
    const db = openNodeSqlite(location, readOnly);
    if (db) {
      try {
        return db.prepare(sql).all();
      } finally {
        db.close();
      }
    }
    return queryViaCli(location, sql, { timeout, maxBuffer, readOnly });
  };
  const clean = readOnly ? readCleanWal(dbPath, query) : null;
  return clean ? clean.value : query(dbPath);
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
  return new Error(`sqlite3 CLI not found. Install sqlite3 (or use Node >= 22.15) to sync ${label} data.`);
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
 * Query a disposable writable snapshot. It writes the whole store to disk
 * again, so no parser reads this way on every sync (#325).
 */
export function queryDbJsonSnapshot(dbPath, sql, options = {}) {
  return querySnapshot(dbPath, sql, options);
}

/**
 * Run a query, and if the source app keeps a write lock on the database, copy
 * the DB (plus its -wal/-shm companions) to a temp dir and re-query the
 * snapshot. Shared by Cursor / Antigravity / Kiro.
 */
export function queryDbJsonSnapshotOnLock(dbPath, sql, { tempPrefix = 'vibe-usage-sqlite', opts } = {}) {
  try {
    return retryWhileLocked(() => queryDbJson(dbPath, sql, opts));
  } catch (err) {
    if (!isLockError(err)) throw err;
    return querySnapshot(dbPath, sql, { tempPrefix, opts });
  }
}
