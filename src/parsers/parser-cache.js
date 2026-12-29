import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { COLLECTOR_VERSION } from '../client-meta.js';

const require = createRequire(import.meta.url);

// Unified disposable parser index cache backed by Node's built-in node:sqlite.
// All entries are derived data kept separate from ~/.vibe-usage/state.json:
// any miss, corruption, lock failure, or older Node runtime without node:sqlite
// falls back cleanly to raw parsing with identical output.
const SCHEMA_VERSION = 2;

// The key of every snapshot and every file entry is stamped with the CLI
// version. A cache written by another release is never reused, so a parser
// fix reaches unchanged files (and a `reset` re-uploads what this release
// computes) without anyone remembering to bump a per-parser constant.
// VIBE_USAGE_PARSER_CACHE_VERSION is a test hook that stands in for a release.
function cacheVersion() {
  return process.env.VIBE_USAGE_PARSER_CACHE_VERSION?.trim() || COLLECTOR_VERSION;
}

function stampVersion(value) {
  return `${cacheVersion()}|${value}`;
}

// The stamp is in the key, not only in the value, so releases running side by
// side (a background service keeps its version until it restarts, a desktop
// app takes the newest) each keep their own rows. Under one shared key each
// sync replaced the other release's, and both read every unchanged store again
// each time (#325; file entries through 0.15.25, snapshots through 0.15.26).
// What a release no longer in use left behind goes after a week; one still
// running then reads its files once more.
const OTHER_RELEASE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

let nodeSqlite; // undefined = not tried, null = unavailable

function getNodeSqlite() {
  if (nodeSqlite !== undefined) return nodeSqlite;
  try {
    const prevEmit = process.emitWarning;
    process.emitWarning = (warning, ...rest) => {
      const opts = rest[0];
      const type = typeof opts === 'object' && opts ? opts.type : opts;
      const name = typeof warning === 'object' && warning ? warning.name : undefined;
      if ((type === 'ExperimentalWarning' || name === 'ExperimentalWarning') && String(warning).includes('SQLite')) {
        return;
      }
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

export function parserCacheEnabled() {
  return process.env.VIBE_USAGE_PARSER_CACHE !== '0';
}

// Let parsers skip collecting signatures and staging writes on older Node.
export function parserCacheAvailable() {
  return parserCacheEnabled() && Boolean(getNodeSqlite()?.DatabaseSync);
}

export function parserCachePath() {
  const base = process.env.VIBE_USAGE_CACHE_DIR?.trim()
    || join(homedir(), '.vibe-usage', 'cache');
  return join(base, `parser-index-v${SCHEMA_VERSION}.sqlite`);
}

function ensureSchema(db) {
  db.exec(`
    PRAGMA busy_timeout = 0;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS source_snapshots (
      source TEXT NOT NULL,
      algo_version INTEGER NOT NULL,
      manifest TEXT NOT NULL,
      payload TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (source, algo_version)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS file_entries (
      source TEXT NOT NULL,
      algo_version INTEGER NOT NULL,
      entry_key TEXT NOT NULL,
      sig TEXT NOT NULL,
      payload TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (source, algo_version, entry_key)
    ) WITHOUT ROWID;
  `);
}

// Usage-derived rows (project names, timings): owner-only, like the Codex and
// Claude cache files. SQLite creates -wal / -shm with the database's mode.
function restrictCacheFiles(dbPath) {
  if (process.platform === 'win32') return;
  for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      if (existsSync(path) && (statSync(path).mode & 0o777) !== 0o600) chmodSync(path, 0o600);
    } catch {
      // Best effort; the directory itself is created 0700.
    }
  }
}

function withCacheDb(fn) {
  if (!parserCacheEnabled()) return undefined;
  const mod = getNodeSqlite();
  if (!mod?.DatabaseSync) return undefined;
  const dbPath = parserCachePath();
  let db;
  try {
    mkdirSync(join(dbPath, '..'), { recursive: true, mode: 0o700 });
    db = new mod.DatabaseSync(dbPath);
    ensureSchema(db);
    restrictCacheFiles(dbPath);
    return fn(db);
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // Best effort cleanup.
    }
  }
}

/**
 * Build a deterministic stat signature token for a regular file: size, mtime
 * and inode. Not the device number: macOS gives the data volume a new one on
 * many reboots, which turned every entry and snapshot into a miss (see
 * sameSignature() in codex-cache.js).
 */
export function statToken(stat) {
  return `${stat.size}:${stat.mtimeMs}:${stat.ino}`;
}

export function fileStatToken(filePath) {
  try {
    return statToken(statSync(filePath));
  } catch {
    return null;
  }
}

/**
 * Build a compact stat digest of all `.json` entries inside a directory
 * (excluding an optional filename such as `_snapshot.json`). Lets an L1
 * manifest invalidate immediately if an external tool or test edits, corrupts,
 * or downgrades an L2 per-file cache entry in place.
 */
export function dirJsonStatToken(dir, excludeName = null) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return 'missing';
  }
  const jsonNames = names.filter((n) => n.endsWith('.json') && n !== excludeName).sort();
  if (jsonNames.length === 0) return 'empty';
  const h = createHash('sha256');
  for (const name of jsonNames) {
    try {
      const s = statSync(join(dir, name));
      h.update(`${name}|${s.size}:${s.mtimeMs}:${s.ino}\n`);
    } catch {
      h.update(`${name}|err\n`);
    }
  }
  return h.digest('hex').slice(0, 24);
}

function companionSize(path) {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/**
 * Stat signature of a SQLite store, or null when a result read from it must
 * not be cached: its -wal still holds frames (the app has it open and has not
 * checkpointed) or a -journal exists (a rollback-mode write in progress).
 * SQLite appends a transaction to the WAL before it publishes it in the
 * wal-index, so a read in between returns the old rows while every stat
 * already shows the committed files; a result cached under that stat stayed
 * old until the store changed again (cross-review 2026-11-19: 10 tokens, 20
 * added, the cache kept returning 10). An idle store -- the app closed, or a
 * checkpoint truncated the WAL -- has an absent or empty -wal and holds every
 * committed row in the main file, whose stat changes with every checkpoint.
 */
export function sqliteStatToken(dbPath) {
  const main = fileStatToken(dbPath);
  if (!main) return null;
  if (companionSize(`${dbPath}-wal`) > 0 || companionSize(`${dbPath}-journal`) > 0) return null;
  const wal = fileStatToken(`${dbPath}-wal`) || '0';
  return `${main}|w:${wal}`;
}

/** Include the process-local wall-clock environment in bucket snapshots. */
export function localTimeZoneToken() {
  try {
    return process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || 'default';
  } catch {
    return process.env.TZ || 'default';
  }
}

/**
 * Manifest token for a Magpie context. A machine with a Magpie ledger (or a
 * context whose ledger was never checked, or failed) gets null, i.e. no whole-
 * source snapshot: attribution depends on the ledger's contents and a ledger
 * read failure must reach sync.js, which a snapshot hit would skip.
 */
export function magpieManifestToken(magpie, source) {
  if (!magpie) return 'magpie:none';
  // Claude and OpenCode snapshots have already aggregated away the
  // individual calls needed to locate ledger-dependent reset windows.
  if (magpie.failed || magpie.ledgerExists !== false || magpie.ledgerWindowStarts) return null;
  const start = magpie.startAt === undefined ? 'undef' : String(magpie.startAt);
  return `magpie:${start}|exists:0|tier:${magpie.tierCuts?.get(source) ?? 'legacy'}`;
}

/** Hash an ordered array of manifest lines into a compact hex digest. */
export function hashManifest(parts) {
  const h = createHash('sha256');
  for (const part of parts) {
    h.update(String(part));
    h.update('\n');
  }
  return h.digest('hex');
}

/** L1: Load a whole-source pre-aggregated snapshot if the manifest matches. */
export function loadSourceSnapshot(source, algoVersion, manifest) {
  if (!manifest) return null;
  const raw = withCacheDb((db) => {
    return db.prepare('SELECT payload FROM source_snapshots WHERE source = ? AND algo_version = ? AND manifest = ?')
      .get(stampVersion(source), algoVersion, manifest)?.payload;
  });
  if (typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * L1: Persist a whole-source pre-aggregated snapshot, and remove those another
 * release wrote over a week ago, whatever their source.
 */
export function saveSourceSnapshot(source, algoVersion, manifest, payload) {
  if (!manifest) return false;
  let serialized;
  try {
    if (!parserCacheAvailable()) return false;
    serialized = JSON.stringify(payload);
  } catch {
    return false;
  }
  return Boolean(withCacheDb((db) => {
    db.prepare(
      `INSERT OR REPLACE INTO source_snapshots (source, algo_version, manifest, payload, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(stampVersion(source), algoVersion, manifest, serialized, Date.now());
    const prefix = stampVersion('');
    db.prepare('DELETE FROM source_snapshots WHERE substr(source, 1, ?) <> ? AND updated_at < ?')
      .run(prefix.length, prefix, Date.now() - OTHER_RELEASE_TTL_MS);
    return true;
  }));
}

/** L2: Bind the live paths as one JSON array, independent of SQLite’s variable limit. */
export function loadFileEntries(source, algoVersion, keys = null) {
  const map = new Map();
  if (Array.isArray(keys) && keys.length === 0) return map;
  withCacheDb((db) => {
    const select = 'SELECT entry_key, sig, payload FROM file_entries WHERE source = ? AND algo_version = ?';
    const rows = keys === null
      ? db.prepare(select).all(source, algoVersion)
      : db.prepare(select + ' AND entry_key IN (SELECT value FROM json_each(?))')
        .all(source, algoVersion, JSON.stringify(keys.map(stampVersion)));
    const prefix = stampVersion('');
    for (const row of rows) {
      if (!row.entry_key.startsWith(prefix)) continue; // another release's
      map.set(row.entry_key.slice(prefix.length), { sig: row.sig, payload: row.payload });
    }
  });
  return map;
}

/** L2: Atomically upsert updated entries and optionally prune dead keys. */
export function commitFileEntries(source, algoVersion, updates = [], deleteKeys = []) {
  if (updates.length === 0 && deleteKeys.length === 0) return true;
  return Boolean(withCacheDb((db) => {
    const now = Date.now();
    const upsert = db.prepare(
      `INSERT OR REPLACE INTO file_entries (source, algo_version, entry_key, sig, payload, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const del = db.prepare(
      'DELETE FROM file_entries WHERE source = ? AND algo_version = ? AND entry_key = ?',
    );
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const { key, sig, payload } of updates) {
        const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
        upsert.run(source, algoVersion, stampVersion(key), sig, serialized, now);
      }
      for (const key of deleteKeys) {
        del.run(source, algoVersion, stampVersion(key));
      }
      db.exec('COMMIT');
      return true;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure.
      }
      throw err;
    }
  }));
}

/**
 * Matcher for "the key is one of the roots, or starts with a root followed by
 * `/` or `\`". Instead of comparing each key with every root, it looks up the
 * part of the key before each of its separators: a key starts with `${root}/`
 * exactly when the key has a `/` at index root.length and the part before it
 * equals the root. Comparing every entry with every root grew with their
 * product, and Orca gives agy one directory per session (6,000 synthetic
 * directories: about 10-13 s per Antigravity parse).
 */
export function rootMatcher(roots) {
  // Two sets on purpose, mirroring the former `key === root` and
  // `key.startsWith(`${root}/`)`: `exact` keeps each root as given, so a
  // string key never equals a non-string root; `prefixes` holds the text the
  // template literal made of it. Every caller passes strings, for which the
  // two sets are equal; merging them would change only that non-string case.
  const exact = new Set(roots);
  const prefixes = new Set(roots.map(root => `${root}`));
  return (key) => {
    if (exact.has(key)) return true;
    for (let i = 0; i < key.length; i += 1) {
      const code = key.charCodeAt(i);
      if ((code === 47 || code === 92) && prefixes.has(key.slice(0, i))) return true; // '/' or '\'
    }
    return false;
  };
}

/**
 * Remove this release's entries below directories that were completely
 * enumerated this run, and those another release wrote over a week ago.
 */
export function pruneFileEntries(source, algoVersion, roots = [], liveKeys = []) {
  if (roots.length === 0) return true;
  return Boolean(withCacheDb((db) => {
    const live = new Set(liveKeys.map(stampVersion));
    const underRoot = rootMatcher(roots);
    const prefix = stampVersion('');
    const cutoff = Date.now() - OTHER_RELEASE_TTL_MS;
    // updated_at follows the payload in the row, so it is read only for the
    // entries of other releases.
    const rows = db.prepare(
      `SELECT entry_key, CASE WHEN substr(entry_key, 1, ?) = ? THEN NULL ELSE updated_at END AS other_at
       FROM file_entries WHERE source = ? AND algo_version = ?`,
    ).all(prefix.length, prefix, source, algoVersion);
    const stale = rows
      .filter(row => (row.other_at === null
        ? underRoot(row.entry_key.slice(prefix.length)) && !live.has(row.entry_key)
        : row.other_at < cutoff))
      .map(row => row.entry_key);
    if (stale.length === 0) return true;
    db.exec('BEGIN IMMEDIATE');
    try {
      const del = db.prepare(
        'DELETE FROM file_entries WHERE source = ? AND algo_version = ? AND entry_key = ?',
      );
      for (const key of stale) del.run(source, algoVersion, key);
      db.exec('COMMIT');
      return true;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }));
}
