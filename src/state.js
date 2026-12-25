import { readFileSync, writeFileSync, unlinkSync, mkdirSync, existsSync, renameSync, rmSync } from 'node:fs';
import { DEFAULT_API_URL, isLegacyApiUrl, sameApiServer } from './api-url.js';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { isMissing, moveDirectoryOutOfFilePath } from './path-repair.js';

// Persisted sync state, kept next to config.js's files (same dir + dev split).
// Maps a stable item key -> hash of its mutable fields, recording what we have
// already uploaded successfully. Lets each sync skip re-sending unchanged
// history: parsers stay stateless (still parse everything from disk every run),
// but only new/changed items hit the network.
// The file also records the upload target it belongs to (`identity`), so state
// left by a previous account can never suppress that account's history.
// VIBE_USAGE_STATE_DIR overrides the dir (test hook).
const STATE_DIR = process.env.VIBE_USAGE_STATE_DIR?.trim() || join(homedir(), '.vibe-usage');
const isDev = process.env.VIBE_USAGE_DEV === '1';
const STATE_FILE = join(STATE_DIR, isDev ? 'state.dev.json' : 'state.json');
// A random mark `reset` replaces whenever it clears state.json (#307). A file
// of its own, because an older CLI drops unknown fields when it saves state.json.
const RESET_FILE = join(STATE_DIR, isDev ? 'state.dev.reset' : 'state.reset');

export function getStatePath() {
  return STATE_FILE;
}

// The upload target this state belongs to: which server, and which account on
// it. state.json only records what was already uploaded *to that target*, so
// after a re-bind (`init` again, `config set apiKey`, or a desktop app
// rewriting config.json) the old hashes must not make sync skip history the new
// account has never received.
//
// The key is stored only as a fingerprint. The raw apiKey must never appear in
// state.json — it is an ordinary-permission file next to the parser state, not
// a credential store; config.json (mode 0600) remains the only place it lives.
export function stateIdentity({ apiUrl, apiKey } = {}) {
  return {
    apiUrl: apiUrl || '',
    keyFingerprint: apiKey
      ? createHash('sha256').update(String(apiKey)).digest('hex').slice(0, 16)
      : '',
  };
}

function isIdentity(value) {
  return !!value
    && typeof value === 'object'
    && typeof value.apiUrl === 'string'
    && typeof value.keyFingerprint === 'string';
}

function sameIdentity(a, b) {
  return sameApiServer(a.apiUrl, b.apiUrl) && a.keyFingerprint === b.keyFingerprint;
}

// `identity` is optional: callers that only read the recorded counts (e.g.
// `status`) pass nothing and keep the pre-0.11.1 behaviour of taking the file
// at face value.
function parserMetaFrom(parsed) {
  const meta = parsed?.parserMeta;
  return meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : {};
}

export function loadState(identity) {
  if (!existsSync(STATE_FILE)) return { buckets: {}, sessions: {} };
  try {
    const parsed = JSON.parse(readFileSync(STATE_FILE, 'utf-8'));
    const buckets = parsed.buckets ?? {};
    const sessions = parsed.sessions ?? {};
    // Model-time rows (2026-11-25). Older CLIs neither read nor write the key,
    // so a file they saved simply has none and the rows are sent again (the
    // server keeps the larger value of each cell: nothing changes there).
    const activity = parsed.activity && typeof parsed.activity === 'object' && !Array.isArray(parsed.activity)
      && Object.keys(parsed.activity).length > 0 ? parsed.activity : null;
    // Local parser diagnostics (currently Cursor's account/newest event).
    // Purely additive; older CLIs ignore it and it never enters an upload.
    const parserMeta = parserMetaFrom(parsed);
    const withMeta = (value) => ({
      ...value,
      ...(parsed.rebuildMagpie === true ? { rebuildMagpie: true } : {}),
      ...(activity ? { activity } : {}),
      ...(parsed.windowRetries && typeof parsed.windowRetries === 'object' && !Array.isArray(parsed.windowRetries)
        ? { windowRetries: parsed.windowRetries } : {}),
      ...(Object.keys(parserMeta).length > 0 ? { parserMeta } : {}),
    });
    if (!isIdentity(identity) || !isIdentity(parsed.identity)) {
      // No identity recorded — written by a CLI older than 0.11.1. Adopt the
      // entries as-is rather than forcing a re-upload: on upgrade day that
      // would make every installed client re-send its whole history at once.
      // The next saveState() stamps the current identity, so any later re-bind
      // is caught.
      return withMeta({ buckets, sessions });
    }
    if (sameIdentity(parsed.identity, identity)) return withMeta({ buckets, sessions });
    // Bound to a different account or server: nothing recorded here was ever
    // uploaded to the current target, so start empty and re-send local history.
    // `identityChanged` is a runtime signal for the caller, never persisted.
    // Parser diagnostics describe the old target's local source, so they are
    // dropped with the old hashes.
    return { buckets: {}, sessions: {}, identityChanged: true };
  } catch {
    // Corrupt/unreadable state must not lose data — treat as empty, which
    // triggers a one-time full re-upload (same as a fresh install).
    return { buckets: {}, sessions: {} };
  }
}

/**
 * The 2026-11-24 domain move renames the recorded server from vibecafe.ai to
 * vibefriends.com without touching the hashes. Done together with the
 * config.json rewrite, so a CLI older than this one (a long-running daemon,
 * which compares the two URLs as plain strings) sees a matching pair instead
 * of re-uploading the whole history.
 */
export function migrateStateIdentityApiUrl() {
  if (!existsSync(STATE_FILE)) return false;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(STATE_FILE, 'utf-8'));
  } catch {
    return false;
  }
  if (!isIdentity(parsed?.identity) || !isLegacyApiUrl(parsed.identity.apiUrl)) return false;
  parsed.identity = { ...parsed.identity, apiUrl: DEFAULT_API_URL };
  const tempPath = `${STATE_FILE}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tempPath, JSON.stringify(parsed) + '\n', 'utf-8');
    renameSync(tempPath, STATE_FILE);
  } catch (err) {
    try { rmSync(tempPath, { force: true }); } catch { /* best effort */ }
    throw err;
  }
  return true;
}

/**
 * Whether state.json belongs to the given upload target, without loading or
 * changing anything (`doctor`): `match`, `mismatch` (the next sync re-uploads
 * the local history), `unrecorded` (written before 0.11.1; adopted on the next
 * save) or `none` (no readable file yet).
 */
export function inspectStateIdentity(identity) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(STATE_FILE, 'utf-8'));
  } catch {
    return 'none';
  }
  if (!parsed || typeof parsed !== 'object') return 'none';
  if (!isIdentity(parsed.identity) || !isIdentity(identity)) return 'unrecorded';
  return sameIdentity(parsed.identity, identity) ? 'match' : 'mismatch';
}

/**
 * Write state.json. `superseded` (a running sync's check, #307) is asked right
 * before the file is replaced; when it answers yes nothing is written and the
 * result is false.
 */
export function saveState(state, identity, superseded) {
  mkdirSync(STATE_DIR, { recursive: true });
  // Same EISDIR repair as config: a directory where the state file belongs
  // would block every save, and with it every incremental sync.
  moveDirectoryOutOfFilePath(STATE_FILE);
  // Only the durable fields are written: `identityChanged` is loadState()'s
  // one-run signal, not state. A CLI older than 0.11.1 reads just
  // buckets/sessions, so the extra top-level `identity` key is ignored there —
  // a file written by this version stays readable by older clients.
  const payload = {
    buckets: state.buckets ?? {},
    sessions: state.sessions ?? {},
  };
  if (state.activity && typeof state.activity === 'object'
    && Object.keys(state.activity).length > 0) {
    payload.activity = state.activity;
  }
  if (state.parserMeta && typeof state.parserMeta === 'object'
    && Object.keys(state.parserMeta).length > 0) {
    payload.parserMeta = state.parserMeta;
  }
  if (state.rebuildMagpie === true) payload.rebuildMagpie = true;
  // Disposable hints only. Older collectors drop them on their next save.
  if (state.windowRetries && Object.keys(state.windowRetries).length) payload.windowRetries = state.windowRetries;
  if (isIdentity(identity)) {
    payload.identity = {
      apiUrl: identity.apiUrl,
      keyFingerprint: identity.keyFingerprint,
    };
  }
  // Atomic replace: write to a unique temp file then rename over the target.
  // A crash mid-write can no longer truncate state.json into an unreadable
  // file that loadState() would treat as empty (triggering a full re-upload).
  const tempPath = `${STATE_FILE}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tempPath, JSON.stringify(payload) + '\n', 'utf-8');
    if (superseded?.()) return false;
    renameSync(tempPath, STATE_FILE);
    return true;
  } finally {
    // No-op after a successful rename (the temp file is already gone); cleans
    // up the partial write if writeFileSync threw.
    rmSync(tempPath, { force: true });
  }
}

// Drop all recorded upload state so the next sync re-uploads everything.
// Used by `reset` after deleting remote data — without it the incremental
// diff would find "nothing changed" and the re-sync would send zero bytes.
export function clearState() {
  try {
    unlinkSync(STATE_FILE);
  } catch (err) {
    // Already gone — same end state. Any other failure must surface: silently
    // keeping the file would make reset's re-sync upload zero unchanged items.
    if (err?.code !== 'ENOENT') throw err;
  }
}

function resetMark() {
  try {
    return readFileSync(RESET_FILE, 'utf-8');
  } catch {
    return '';
  }
}

/**
 * Tell the syncs already running that the state they loaded is void. Call after
 * clearing it: watchStateReset() reads the mark before the state, so no sync
 * can hold the old state together with the new mark.
 */
export function markStateReset() {
  try {
    writeFileSync(RESET_FILE, randomBytes(8).toString('hex'), 'utf-8');
  } catch { /* Not worth failing the reset: a missing state.json is noticed too. */ }
}

/**
 * Call right before loadState(); the function returned says whether the state
 * was cleared since: `reset` left a new mark, or a state.json that was there is
 * gone (an older CLI's reset, deleted by hand). Another sync's save is neither:
 * it does not touch the mark and replaces the file in one rename.
 */
export function watchStateReset() {
  const before = resetMark();
  let existed = !isMissing(STATE_FILE);
  return () => {
    const mark = resetMark();
    if (mark && mark !== before) return true;
    if (isMissing(STATE_FILE)) return existed;
    existed = true;
    return false;
  };
}

// Composite key must mirror the server dedup key so a project rename or
// uploadProject toggle changes the key and naturally forces a re-send under
// the new name. Nothing retires the row uploaded under the OLD key: ingest
// only upserts on (user_id, source, model, project, hostname, bucket_start),
// and there is no server-side reconciliation pass. The stale row survives
// until `vibe-usage reset` or a one-off server-side cleanup, so a rename
// double-counts tokens on the dashboard in the meantime. Verified against the
// server 2026-09-19; weigh this before changing what a parser reports.
export function bucketKey(b) {
  return `${b.source}|${b.model}|${b.project}|${b.hostname}|${b.bucketStart}`;
}

// Until 2026-12 the server dropped a half-hour row above either cap, answering
// 200 with `dropped.implausible`, and the CLI recorded it as uploaded. Now that
// the server accepts such rows, an extra field gives them a new hash, so each is
// sent once more and then recorded as usual (an older daemon still sharing
// state.json records the old hash again, which repeats the upload until it is
// restarted, never the count). Every other row must keep its hash
// byte for byte: a change here re-uploads the history of every installed client.
const FORMER_OUTPUT_CAP = 5_000_000; // output + reasoning
const FORMER_CACHED_CAP = 2_000_000_000;

function overFormerCaps(b) {
  return (b.outputTokens || 0) + (b.reasoningOutputTokens || 0) > FORMER_OUTPUT_CAP
    || (b.cachedInputTokens || 0) > FORMER_CACHED_CAP;
}

export function bucketHash(b) {
  return hash([
    b.inputTokens || 0,
    b.outputTokens || 0,
    b.cachedInputTokens || 0,
    b.reasoningOutputTokens || 0,
    b.totalTokens || 0,
    // Cache writes carry a different unit price per TTL, so a bucket whose only
    // change is a 5m<->1h reclassification must still re-upload — totalTokens
    // alone cannot see that move.
    b.cacheCreation5mTokens || 0,
    b.cacheCreation1hTokens || 0,
    ...(overFormerCaps(b) ? ['caps-2026-12'] : []),
  ]);
}

export function sessionKey(s) {
  return `${s.source}|${s.sessionHash}`;
}

export function sessionHash(s) {
  return hash([
    s.project,
    s.hostname,
    s.firstMessageAt,
    s.lastMessageAt,
    s.durationSeconds,
    s.activeSeconds,
    s.messageCount,
    s.userMessageCount,
    (s.userPromptHours || []).join(','),
  ]);
}

// Bound state-file growth by dropping entries the parsers no longer emit
// (e.g. the user deleted old tool logs). We must NOT prune by age: an old
// bucket's hash never changes, so keeping it is exactly what stops it being
// re-uploaded forever — evicting it would defeat the whole point. `liveKeys`
// is the set of keys present in the current sync; anything not in it is dead.
//
// `okSources` (optional) scopes pruning to sources whose parser succeeded
// this run. A throwing parser emits no items, so without this guard its keys
// would look "dead" and get evicted — turning one transient failure into a
// full re-upload of that tool's history on the next sync.
export function pruneState(state, liveBucketKeys, liveSessionKeys, okSources, liveActivityKeys) {
  const prunable = (key) =>
    !okSources || okSources.has(key.slice(0, key.indexOf('|')));
  for (const key of Object.keys(state.buckets)) {
    if (prunable(key) && !liveBucketKeys.has(key)) delete state.buckets[key];
  }
  for (const key of Object.keys(state.sessions)) {
    if (prunable(key) && !liveSessionKeys.has(key)) delete state.sessions[key];
  }
  // Only when this sync built model-time rows at all (the server asked for
  // them): a sync that did not must not read their absence as deletion.
  if (liveActivityKeys && state.activity) {
    for (const key of Object.keys(state.activity)) {
      if (prunable(key) && !liveActivityKeys.has(key)) delete state.activity[key];
    }
  }
  return state;
}

// Model-time rows (2026-11-25): seconds of model time per 5-minute cell of one
// half-hour, for one tool, project and machine. Same identity as the server's
// usage_activity row.
export function activityKey(a) {
  return `${a.source}|${a.project}|${a.hostname}|${a.bucketStart}`;
}

export function activityHash(a) {
  return hash((a.outputSeconds || []).map(v => Number(v) || 0));
}

function hash(parts) {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 16);
}
