import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isMagpieGroup } from './aggregate.js';

// Parser caches are disposable derived data. Keep their schema/version fully
// separate from ~/.vibe-usage/state.json, whose hashes are the authoritative
// record of successful uploads and must remain backward-compatible.
export const CODEX_CACHE_SCHEMA_VERSION = 1;
export const CODEX_PARSER_ALGORITHM_VERSION = 10;
// v10 retains the raw tool tier for Magpie. Replay, header, and native
// accounting are unchanged. Read v9 entries in place, never v9 tails.
// Version 9 reads a rollout's lines on raw 0x0a bytes instead of
// `node:readline` (codex.js `jsonlLines()`), because Node 24's `readline` also
// ends a line at U+2028 and U+2029 and Codex writes both unescaped inside JSON
// strings: such a record was cut in two unparseable halves and dropped (#174,
// the same fix claude-code.js already has). Every header, replay index and
// summary a version before 9 computed may therefore be one record short of
// what this version reads -- a cached index would make `parseSessionFile()`
// fail with "Codex rollout changed while syncing" on every run, and a cached
// summary would keep the lost usage. So nothing of versions 6-8 is taken and
// every rollout is read once more; version 9 has its own `v9` folder.
//
// Version 8 (2026-11-25) counts model time per reply (aggregate.js): a
// session's `activeSeconds` changed meaning and it gained its 5-minute
// `activity` cells. No earlier summary can stand in for that -- every rollout
// is read once more -- but headers and replay indexes are computed exactly as
// before, so those of versions 6 and 7 are still taken (from where each keeps
// them) and an upgrade does not rebuild them. Version 8 has its own `v8`
// folder, for the same reason version 7 got one:
//
// Version 7 keeps Codex Ultrafast usage apart from the plain model's buckets
// (`result.ultrafastBuckets`, raw model name) so the per-machine cut can name it
// when results are assembled; a tail also carries the raw `ultrafast` tier.
//
// Version 7 writes into its own directory (`codexCacheDir()`, a `v7` folder
// inside the per-home directory older versions use) and never touches the files
// of an older version. One directory shared by two versions is how 0.14.8
// stopped Codex uploads: a daemon started before an upgrade keeps running the
// old parser for days, and when both wrote `<file>.json` each overwrote the
// other's entry and append tail, so a rollout that was still growing was read
// from the first byte by both, every run. With a few long sessions open neither
// side finished inside its work budget and Codex never uploaded. Now the old
// collector keeps resuming from its own tails, and this version reads a growing
// rollout from the start once and resumes from its own tail afterwards.
//
// Entries of the older versions are still *read*, from where those versions
// keep them, so upgrading does not re-read a large history. Only for the
// rollout's current stat signature, and only when this version has nothing of
// its own to start from (codex.js `startingCache()`). Two things can be taken
// from such an entry, each with its own rule:
//
// The summary (`result`), and with it the whole entry:
//   - A version-6 summary folds Ultrafast usage into the plain model -- exactly
//     the merged format every window before the cut keeps -- so codex.js uses it
//     wherever it has no window at or after the cut and reads the rollout
//     otherwise (`summaryMatchesCut()`).
//   - A version-5 summary additionally requires that Magpie was never active.
// An older tail is never resumed: it stored the Ultrafast tier as "no tier", so
// continuing from it would file the rest of the session under the plain model.
// Version 8: none -- every older summary holds sessions without model time.
const MERGED_ULTRAFAST_SUMMARY_ALGORITHM_VERSIONS = new Set();
// Version 6 (#143) only started keeping raw Magpie attribution data (the
// session's model provider and per-response ids). Where Magpie has never been
// active (no ledger, no cut), attribution is a no-op and a version-5 entry
// yields exactly the same buckets and sessions.
// Version 8: none, for the same reason.
const MAGPIE_FREE_COMPATIBLE_ALGORITHM_VERSIONS = new Set();
// The `header` and `index` alone, when the entry has no summary or its summary
// is not exact under the cut. Neither depends on the tier or the cut, so they
// are valid wherever the listed version computes them exactly as this one does.
// This is what keeps an upgrade cheap for a session that exists in several
// homes: its usage is summarized on the group's entry, and the entry of each
// physical file holds only a header and an index. 0.15.0 required a summary
// and read every such file twice from the first byte after the upgrade.
//
// EMPTY THIS SET when the output of `readSessionHeader()` or
// `indexSessionFile()` in codex.js changes -- including through
// `normalizeUsageRecord()`, which decides what a token record's fingerprint is
// made of. Version 5 is not listed for exactly that reason: its headers and
// indexes carry no model provider, and it fingerprinted durable usage records
// without their response id.
// Older-than-v9 indexes can count fewer records due to Unicode line splitting.
const SAME_HEADER_AND_INDEX_ALGORITHM_VERSIONS = new Set([9]);
// Only v9 has compatible headers and replay indexes.
const OLDER_ENTRY_FOLDERS = ['v9'];

function acceptedOlderSummaryAlgorithm(version, magpieFree) {
  return version === 9 || MERGED_ULTRAFAST_SUMMARY_ALGORITHM_VERSIONS.has(version)
    || (magpieFree === true && MAGPIE_FREE_COMPATIBLE_ALGORITHM_VERSIONS.has(version));
}

function hash(value, length = 24) {
  return createHash('sha256').update(value).digest('hex').slice(0, length);
}

export function codexCacheEnabled() {
  return process.env.VIBE_USAGE_CODEX_CACHE !== '0';
}

export function fileSignature(stat) {
  return {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    dev: String(stat.dev),
    ino: String(stat.ino),
  };
}

/**
 * Whether a stat signature recorded by an earlier run names the same file
 * state as one taken now: size, modification time and inode -- not the device
 * number. Entries are keyed by path already, and macOS gives the data volume a
 * new device number on many reboots: on the maintainer's Mac on 2026-11-25
 * every one of 24,000 entries was rejected for that alone (size, mtime and
 * inode all unchanged), and Codex stopped uploading for about twelve syncs
 * while the cache was rebuilt. Only a different disk mounted at the same path,
 * holding a file with the same inode, size and sub-millisecond mtime, would
 * now be taken for the old one; that is not handled.
 *
 * Signatures still record `dev`: sameFile() needs it, and collectors of this
 * algorithm version that predate this rule (0.15.x) share these entries and
 * compare it.
 */
export function sameSignature(a, b) {
  return a?.size === b?.size
    && a?.mtimeMs === b?.mtimeMs
    && a?.ino === b?.ino;
}

/**
 * Whether two stats taken in the same run are one physical file (a hard link,
 * as Orca keeps every rollout in each account's home): the device number too,
 * since an inode number is unique only within one device.
 */
export function sameFile(a, b) {
  return sameSignature(a, b) && a?.dev === b?.dev;
}

/**
 * sameSignature() against one signature or any of several (a duplicate-session
 * group is looked up under its current key and the keys of the earlier format,
 * see codex-segments.js).
 */
export function signatureMatches(stored, wanted) {
  return Array.isArray(wanted)
    ? wanted.some(signature => sameSignature(stored, signature))
    : sameSignature(stored, wanted);
}

/** Where versions up to 6 keep their entries (version 7: its `v7` folder inside). Read-only for this version. */
export function olderCodexCacheDir(codexHome) {
  const base = process.env.VIBE_USAGE_CACHE_DIR?.trim()
    || join(homedir(), '.vibe-usage', 'cache');
  return join(base, 'codex', `root-${hash(codexHome)}`);
}

/** Where this version reads and writes its own entries. */
export function codexCacheDir(codexHome) {
  return join(olderCodexCacheDir(codexHome), `v${CODEX_PARSER_ALGORITHM_VERSION}`);
}

function entryPath(codexHome, filePath) {
  return join(codexCacheDir(codexHome), `${hash(filePath, 32)}.json`);
}

function olderEntryPaths(codexHome, filePath) {
  return OLDER_ENTRY_FOLDERS.map(folder => join(olderCodexCacheDir(codexHome), folder, `${hash(filePath, 32)}.json`));
}

function tailPath(codexHome, filePath) {
  return join(codexCacheDir(codexHome), `${hash(filePath, 32)}.tail.json`);
}

// One read, no existsSync() first: a missing or unreadable entry is a miss
// either way, and a sync looks up tens of thousands of entries (on the
// maintainer's Mac, ~37,000 that exist), each of which paid a stat() for
// nothing.
function readSummary(path, filePath, acceptsAlgorithm) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed.schemaVersion !== CODEX_CACHE_SCHEMA_VERSION) return null;
    if (!acceptsAlgorithm(parsed.algorithmVersion)) return null;
    if (parsed.filePath !== filePath) return null;
    return parsed;
  } catch {
    // Cache corruption is a performance miss, never a correctness failure.
    return null;
  }
}

// v9 lacks the raw tier but records every counted Magpie call's timestamp.
// Only an unfiltered, all-Magpie summary can supply a time bound. The
// caller also excludes groups and replay participants. Never reuse the
// attribution, amounts or tail from these summaries.
function magpieThroughMs({ header, result }) {
  if (header?.modelProvider !== 'magpie' || result?.boundaryKey !== '0:'
    || !Array.isArray(result.buckets) || result.buckets.length
    || !Array.isArray(result.ultrafastBuckets) || result.ultrafastBuckets.length
    || !Array.isArray(result.magpieEntries) || !result.magpieEntries.length) return;
  let latest = -Infinity;
  for (const entry of result.magpieEntries) {
    const time = typeof entry?.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN;
    if (!Number.isFinite(time)) return;
    latest = Math.max(latest, time);
  }
  return latest;
}

// Through 0.15.23 only the session's provider told a Magpie call from a native
// one. A session that does not name Magpie (codex.js, #315) had its `group/...`
// calls summed as native usage, without the response ids that name the model.
// Both rules below follow from keeping algorithm version 10 for that change, so
// that only the rollouts with such calls are read again:
//
//   - A summary or tail with a group in its native buckets is one of theirs.
//     It is not taken; the header and index next to it are.
//   - A summary or tail with such calls kept apart is not put where those
//     versions look. One that is still running would continue it with native
//     buckets, and upload one half hour under two sets of names, which the
//     server refuses: usage stays off it for good. These rollouts have files of
//     their own (`.magpie.json`) and no record in the shared manifest.
export function hasNativeGroup(result) {
  const inGroup = bucket => isMagpieGroup(bucket.model);
  return !!result && ((result.buckets || []).some(inGroup) || (result.ultrafastBuckets || []).some(inGroup));
}

export function hasGroupOnlyCalls(result) {
  return !!result?.magpieEntries?.some(entry => entry.magpie?.groupOnly);
}

const ownFile = path => path.replace(/\.json$/, '.magpie.json');

/**
 * This version's own summary for a rollout. With a signature (or several, see
 * signatureMatches()), only the entry for exactly that file state; without
 * one, whatever state was summarized last
 * (the "what did we know before this file grew" lookup that pairs with
 * `loadCodexFileTail()`).
 */
export function loadCodexFileCache(codexHome, filePath, signature) {
  if (!codexCacheEnabled()) return null;
  const read = path => {
    const entry = readSummary(path, filePath, version => version === CODEX_PARSER_ALGORITHM_VERSION);
    return entry && (!signature || signatureMatches(entry.signature, signature)) ? entry : null;
  };
  const path = entryPath(codexHome, filePath);
  // Where a rollout has both, its own is the later one (saveCodexFileCache()).
  const own = read(ownFile(path));
  if (own) return own;
  const shared = read(path);
  return hasNativeGroup(shared?.result) ? { ...shared, result: null } : shared;
}

/**
 * What an older version left for exactly this file state, from where that
 * version keeps it, reduced to what its algorithm version allows to be taken:
 *
 *   - `entry`: the whole entry, where that version's summaries are accepted.
 *     The caller still has to check that the summary is exact under the
 *     current Ultrafast cut.
 *   - `header` / `index`: where that version computes them as this one does.
 *
 * A fallback only. The caller must look at its own entries first -- an older
 * collector that is still running refreshes this file after every append, so
 * preferring it would shadow this version's own append tail.
 */
export function loadOlderCodexFileCache(codexHome, filePath, signature, { magpieFree = false } = {}) {
  if (!codexCacheEnabled() || !signature) return null;
  const summaryAccepted = version => acceptedOlderSummaryAlgorithm(version, magpieFree);
  const partsAccepted = version => SAME_HEADER_AND_INDEX_ALGORITHM_VERSIONS.has(version);
  // Newest first. A header and an index are the same whichever listed version
  // computed them, so each is taken from the first entry that has it: a
  // version-7 rebuild left half-done (header, no index yet) is completed from
  // the version-6 entry next to it.
  let found = null;
  for (const path of olderEntryPaths(codexHome, filePath)) {
    const entry = readSummary(path, filePath, version => summaryAccepted(version) || partsAccepted(version));
    if (!entry || !signatureMatches(entry.signature, signature)) continue;
    const parts = partsAccepted(entry.algorithmVersion);
    found ??= { signature: entry.signature, entry: null, header: null, index: null, copyOf: null };
    if (!found.entry && summaryAccepted(entry.algorithmVersion)
      && Array.isArray(entry.result?.magpieEntries) && entry.result.magpieEntries.length === 0
      && !hasNativeGroup(entry.result)) {
      found.entry = entry;
    }
    if (parts) {
      if (entry.algorithmVersion === 9) found.magpieThroughMs = magpieThroughMs(entry);
      found.header ??= entry.header || null;
      found.index ??= entry.index || null;
      // The proof that this compressed file holds exactly a plain copy's bytes
      // (codex.js indexFromCompressedCopy(); version 7 records it). It is about
      // the two files only, and planCodexSegments() trusts it only while the
      // plain copy still has the recorded signature. Without it every shared
      // conversation's compressed copy was decompressed and merged again after
      // the upgrade: on the maintainer's Mac Codex had not finished after 20
      // runs.
      found.copyOf ??= entry.copyOf || null;
    }
  }
  return found;
}

export function saveCodexFileCache(codexHome, filePath, signature, data) {
  if (!codexCacheEnabled()) return;
  const dir = codexCacheDir(codexHome);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const shared = entryPath(codexHome, filePath);
  const own = hasGroupOnlyCalls(data.result);
  const path = own ? ownFile(shared) : shared;
  const tempPath = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const payload = {
    schemaVersion: CODEX_CACHE_SCHEMA_VERSION,
    algorithmVersion: CODEX_PARSER_ALGORITHM_VERSION,
    filePath,
    signature,
    ...data,
  };
  try {
    writeFileSync(tempPath, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tempPath, path);
    // A fork whose parent is back no longer counts the parent's group calls.
    if (!own && data.result) rmSync(ownFile(shared), { force: true });
  } finally {
    // A killed writer can leave a unique temp file; a normal failed writer
    // should not. rmSync is safe here because the target is this call's exact,
    // random temporary path inside the versioned cache directory.
    rmSync(tempPath, { force: true });
  }
}

export function loadCodexFileTail(codexHome, filePath) {
  if (!codexCacheEnabled()) return null;
  const read = path => {
    const parsed = readSummary(path, filePath, version => version === CODEX_PARSER_ALGORITHM_VERSION);
    return parsed?.signature && parsed.tail && !hasNativeGroup(parsed.tail) ? parsed : null;
  };
  const shared = tailPath(codexHome, filePath);
  // Our own first: a shared one next to it is from before the first such call.
  return read(ownFile(shared)) ?? read(shared);
}

export function saveCodexFileTail(codexHome, filePath, signature, tail) {
  if (!codexCacheEnabled() || !tail) return;
  const dir = codexCacheDir(codexHome);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const shared = tailPath(codexHome, filePath);
  const path = hasGroupOnlyCalls(tail) ? ownFile(shared) : shared;
  const tempPath = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const payload = {
    schemaVersion: CODEX_CACHE_SCHEMA_VERSION,
    algorithmVersion: CODEX_PARSER_ALGORITHM_VERSION,
    filePath,
    signature,
    tail,
  };
  try {
    writeFileSync(tempPath, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tempPath, path);
  } finally {
    rmSync(tempPath, { force: true });
  }
}

// The manifest: one file per Codex home, next to this version's entries, that
// lets a warm sync start without opening every entry (see "Codex parser cache"
// in AGENTS.md). It holds, per rollout and per duplicate-session group, what
// the last sync used for one exact stat signature -- the header, the replay
// index without its per-record arrays, the summary -- and where it came from
// (`src`: this version, or the older version whose entry was taken). It is an
// accelerator only: a record is used for exactly its signature and source rules,
// anything else is looked up in the entries as before, and the entries stay
// what a full index is read from. Not named `*.json`, so nothing that walks
// the entries mistakes it for one.
const CODEX_MANIFEST_SCHEMA_VERSION = 1;

function manifestPath(codexHome) {
  return join(codexCacheDir(codexHome), 'manifest.v1');
}

/** The records of one home's manifest by file path; empty when there is none or it is not this version's. */
export function loadCodexManifest(codexHome) {
  if (!codexCacheEnabled()) return new Map();
  try {
    const parsed = JSON.parse(readFileSync(manifestPath(codexHome), 'utf8'));
    if (parsed.schemaVersion !== CODEX_MANIFEST_SCHEMA_VERSION
      || parsed.cacheSchemaVersion !== CODEX_CACHE_SCHEMA_VERSION
      || parsed.algorithmVersion !== CODEX_PARSER_ALGORITHM_VERSION
      || parsed.codexHome !== codexHome
      || !parsed.records || typeof parsed.records !== 'object') return new Map();
    return new Map(Object.entries(parsed.records));
  } catch {
    return new Map();
  }
}

// Written in pieces: the same bytes as JSON.stringify() of the whole manifest
// (records in Map order), without holding that string -- tens of megabytes for
// a home with many shared sessions, on top of everything a sync holds.
export function saveCodexManifest(codexHome, records) {
  if (!codexCacheEnabled()) return;
  const dir = codexCacheDir(codexHome);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = manifestPath(codexHome);
  const tempPath = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const head = JSON.stringify({
    schemaVersion: CODEX_MANIFEST_SCHEMA_VERSION,
    cacheSchemaVersion: CODEX_CACHE_SCHEMA_VERSION,
    algorithmVersion: CODEX_PARSER_ALGORITHM_VERSION,
    codexHome,
  });
  let fd;
  try {
    fd = openSync(tempPath, 'w', 0o600);
    let chunk = `${head.slice(0, -1)},"records":{`;
    let first = true;
    for (const [filePath, record] of records) {
      chunk += `${first ? '' : ','}${JSON.stringify(filePath)}:${JSON.stringify(record)}`;
      first = false;
      if (chunk.length >= 1 << 20) {
        writeSync(fd, chunk);
        chunk = '';
      }
    }
    writeSync(fd, `${chunk}}}\n`);
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, path);
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(tempPath, { force: true });
  }
}

/** Whether an older version's summary may stand in for this version's (before the cut check). */
export function olderSummaryAccepted(version, { magpieFree = false } = {}) {
  return acceptedOlderSummaryAlgorithm(version, magpieFree);
}

/**
 * Whether the manifest may hold an older version's entry at all: only one whose
 * summary stands in without conditions (version 6; its header and index are
 * computed as this version's). A version-5 entry, taken only while Magpie has
 * never been active, is not recorded and not served from an older manifest,
 * so those rollouts take exactly the lookup they take without a manifest --
 * this version's own entry first, then the older one under its rules. (Served
 * from the manifest, its index outlived a version-7 entry an older collector
 * rebuilt for the same file state, and a new fork was checked against it;
 * GPT-6.2-Astra review, 2026-11-20.)
 */
export function olderEntryRecordable(version) {
  return version === 9 || MERGED_ULTRAFAST_SUMMARY_ALGORITHM_VERSIONS.has(version);
}

/** Removes this version's entry only; an older collector's files are not ours to delete. */
export function removeCodexFileCache(codexHome, filePath) {
  if (!codexCacheEnabled()) return;
  for (const path of [entryPath(codexHome, filePath), tailPath(codexHome, filePath)]) {
    rmSync(path, { force: true });
    rmSync(ownFile(path), { force: true });
  }
}
