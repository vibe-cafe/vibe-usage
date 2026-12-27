import { createHash } from 'node:crypto';
import { clientHostname } from './client-meta.js';
import { HALF_HOUR_MS, splitBucketKey } from './cut-start.js';
import { MAGPIE_SOURCES, magpieStartTime } from './magpie-migration.js';
import { bucketHash, bucketKey } from './state.js';

const AG = 'ag-call-v1';
const MG = 'mg-tier-v2';
export const guardSource = source => source === 'antigravity' || MAGPIE_SOURCES.has(source);
const count = n => Number.isSafeInteger(n) && n >= 0;
const iso = (value, interval) => typeof value === 'string' && count(Date.parse(value))
  && Date.parse(value) % interval === 0 && new Date(value).toISOString() === value;
const validText = s => typeof s === 'string' && s.trim() && !s.includes('\0') && Buffer.from(s).toString() === s;
const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const windowTime = start => Math.floor(Date.parse(start) / HALF_HOUR_MS) * HALF_HOUR_MS;
export const windowKey = b => b.source + '|' + windowTime(b.bucketStart);

// Only this sync's settings answer can activate the algorithms. An absent
// capability is the old protocol. A broken v1 answer is not a legacy server.
export function readWindowSettings(settings, host) {
  const raw = settings?.windowGuard;
  if (raw == null) return null;
  const hostname = clientHostname(host);
  const valid = raw.version === 1 && raw.hostname === hostname && validText(hostname)
    && count(raw.resetGeneration) && typeof raw.enrollmentEnabled === 'boolean';
  const scopes = new Map();
  const blocked = new Map();
  const tierCuts = new Map();
  for (const source of ['antigravity', ...MAGPIE_SOURCES]) {
    const ag = source === 'antigravity';
    const item = ag ? raw.antigravity : raw.magpie?.sources?.[source];
    const rule = ag ? AG : MG;
    const enabled = ag ? item?.enabled : item?.startAt != null;
    if (!valid || !item || (ag ? item.rule !== AG || typeof enabled !== 'boolean'
      : raw.magpie.rule !== MG || (!enabled && item.startAt !== null))) {
      blocked.set(source, 'invalid_settings');
      continue;
    }
    if (!enabled && !raw.enrollmentEnabled) {
      blocked.set(source, 'enrollment_paused');
      continue;
    }
    const scope = { source, rule, action: enabled ? 'check' : 'enroll' };
    if (!ag) {
      scope.startAt = enabled ? item.startAt : item.candidateStartAt;
      if (!iso(scope.startAt, HALF_HOUR_MS)) {
        blocked.set(source, 'invalid_settings');
        continue;
      }
      tierCuts.set(source, Date.parse(scope.startAt));
    }
    scopes.set(source, scope);
  }
  return { hostname, resetGeneration: raw.resetGeneration, uploadProject: settings.uploadProject,
    scopes, blocked, tierCuts, valid };
}

export function digestWindow(rows) {
  const sorted = Array.from(rows, row => ({ row, project: Buffer.from(row[0]), model: Buffer.from(row[1]) }));
  sorted.sort((a, b) => a.project.compare(b.project) || a.model.compare(b.model));
  return sha(sorted.map(item => item.row));
}

// The service takes no Codex row without a model (some old logs), and refuses a
// half hour that has one. It goes without it, or the rest would never go up.
const isPlaceholder = b => b.source === 'codex' && String(b.model).trim().toLowerCase() === 'unknown';

function wireRow(b) {
  if (!validText(b.model)) return null;
  const model = b.model.replace(/#billing=(?:api|subscription)$/i, '');
  const values = [b.inputTokens, b.outputTokens, b.cachedInputTokens, b.reasoningOutputTokens,
    b.cacheCreation5mTokens, b.cacheCreation1hTokens].map(n => n ?? 0);
  if (!validText(b.project) || b.project.length > 200 || !validText(model) || model.length > 100
    || !values.every(count) || !values.some(Boolean)) return null;
  return [b.project, model, ...values];
}

// Input is already aggregated under the upload privacy choice. Several raw
// quarter-hour starts can map to one DB key. Use the same complete target
// for the local retention check and the proof sent to the server.
function windowTarget({ rows, hashes }, hostname, state) {
  const parts = new Map();
  const complete = new Map();
  for (const b of rows) {
    if (!iso(b.bucketStart, HALF_HOUR_MS / 2) || clientHostname(b.hostname) !== hostname) return null;
    const row = wireRow(b);
    if (!row) return null;
    if (!parts.has(b.bucketStart)) parts.set(b.bucketStart, new Map());
    const part = parts.get(b.bucketStart);
    const key = JSON.stringify(row.slice(0, 2));
    if (part.has(key)) return null;
    part.set(key, { row, changed: hashes.get(bucketKey(b)) !== state.buckets[bucketKey(b)] });
    const sum = complete.get(key) ?? [row[0], row[1], 0, 0, 0, 0, 0, 0];
    for (let i = 2; i < 8; i++) {
      sum[i] += row[i];
      if (!count(sum[i])) return null;
    }
    complete.set(key, sum);
  }
  return { parts, rowCount: complete.size, targetSha256: digestWindow(complete.values()) };
}

// Re-send every component of a merged key if any changes.
function prepareWindow(unit, guard, state) {
  const { source, time, old, hashes } = unit;
  const target = unit.target ?? windowTarget(unit, guard.hostname, state);
  if (!target) return 'invalid_window';
  const { parts, rowCount, targetSha256 } = target;
  const format = source === 'antigravity' ? AG : time < guard.tierCuts.get(source) ? 'mg-legacy' : MG;
  const retry = state.windowRetries?.[unit.retryKey];
  const full = retry?.mode === 'full' || parts.size > 1 || old.some(k => !hashes.has(k)
    && !parts.has(splitBucketKey(k).bucketStart));
  unit.scope = guard.scopes.get(source);
  unit.windows = [];
  unit.size = 0;
  for (const [bucketStart, part] of parts) {
    const changed = [...part.values()].filter(item => full || item.changed).map(item => item.row);
    unit.size += changed.length;
    unit.windows.push({ source, bucketStart, format, rowCount, targetSha256, changed });
  }
  if (unit.size > 1000) return 'window_too_large';
}

// Local evidence is the same for enrollment and for a settings outage.
export function localWindowSources(buckets, priorKeys, host, magpie) {
  const candidates = new Set(['antigravity', ...magpie.sources]);
  for (const key of priorKeys) {
    if (!key.includes('|magpie/')) continue;
    const b = splitBucketKey(key);
    if (b.hostname === host && b.model.startsWith('magpie/')) candidates.add(b.source);
  }
  for (const b of buckets) if (typeof b.model === 'string' && b.model.startsWith('magpie/')) candidates.add(b.source);
  return new Set([...candidates].filter(guardSource));
}

function partitionWindows(buckets, sources, state) {
  const ordinary = [];
  const units = new Map();
  function get(b) {
    const key = windowKey(b);
    if (!units.has(key)) units.set(key, { key, source: b.source, time: windowTime(b.bucketStart),
      rows: [], hashes: new Map(), old: [] });
    return units.get(key);
  }
  for (const b of buckets) {
    if (!sources.has(b.source)) { ordinary.push(b); continue; }
    if (isPlaceholder(b)) continue;
    const unit = get(b);
    unit.rows.push(b);
    const key = bucketKey(b);
    const hash = bucketHash(b);
    unit.hashes.set(key, hash);
    if (state.buckets[key] !== hash) unit.changed = true;
  }
  return { ordinary, units, get };
}

function matchesRetainedTarget(unit, hostname, state) {
  if (!unit.rows.length || !state.windowRetries) return false;
  unit.retryKey = sha([hostname, unit.source, unit.time]);
  const hint = state.windowRetries[unit.retryKey];
  if (hint?.mode !== 'retained') return false;
  unit.target = windowTarget(unit, hostname, state);
  return unit.target && [hint.targetSha256, hint.other].includes(unit.target.targetSha256);
}

// Defer the entire source, but report only new or changed local rows.
// Missing rows cannot be inferred from an unconfirmed settings response.
export function deferWindowSources(buckets, state, host, magpie) {
  const sources = localWindowSources(buckets, Object.keys(state.buckets), host, magpie);
  const { ordinary, units } = partitionWindows(buckets, sources, state);
  const hostname = clientHostname(host);
  const changed = [...units.values()].filter(unit => unit.changed && !matchesRetainedTarget(unit, hostname, state));
  return { sources, ordinary, changed };
}

// Partition *before* the local migration guard. A server comparison replaces
// guesses about redistribution, never the requirement of a complete read.
export function planWindows(buckets, state, guard, { host, magpie, okSources, incomplete, replayWindows }) {
  const plan = { ordinary: buckets, sources: new Set(), preserve: new Set(), send: [], held: [], retriesPruned: false };
  if (!guard) return plan;
  const priorKeys = Object.keys(state.buckets).filter(k => okSources.has(k.slice(0, k.indexOf('|'))));
  const candidates = localWindowSources(buckets, priorKeys, host, magpie);
  for (const source of ['antigravity', ...MAGPIE_SOURCES]) {
    if (!okSources.has(source)) continue;
    if (candidates.has(source) || guard.scopes.get(source)?.action === 'check'
      || guard.blocked.get(source) === 'invalid_settings') plan.sources.add(source);
  }
  const { ordinary, units, get } = partitionWindows(buckets, plan.sources, state);
  plan.ordinary = ordinary;
  for (const key of priorKeys) {
    if (!plan.sources.has(key.slice(0, key.indexOf('|')))) continue;
    const b = splitBucketKey(key);
    if (b.hostname !== host) continue;
    // Kept, so that an older service next to this one does not send it again.
    if (isPlaceholder(b)) plan.preserve.add(key);
    else get(b).old.push(key);
  }
  for (const [items, code] of [[magpie.pending, 'ledger_pending'], [replayWindows, 'incomplete_read'],
    [magpie.tooLong, 'model_too_long']]) {
    for (const b of items) if (plan.sources.has(b.source)) get(b).code = code;
  }
  const localStart = magpieStartTime(magpie.startAt);
  for (const unit of units.values()) {
    const { source, time, rows, hashes, old } = unit;
    const coverage = incomplete.get(source);
    const afterCut = source !== 'antigravity' && localStart !== null && time + HALF_HOUR_MS > localStart;
    let code = unit.code;
    if (!code && coverage?.indexThrough != null && !(time > coverage.indexThrough)) code = 'indexing';
    if (coverage?.readThrough != null && !(time > coverage.readThrough)) code = 'incomplete_read';
    // An unreadable ledger still invokes the existing post-cut guard.
    // An absent one during reset only affects windows that need it.
    const ledgerBlocked = (afterCut && magpie.incomplete) || magpie.ledgerWindows?.has(unit.key);
    if (ledgerBlocked) code = 'ledger_unavailable';
    if (!rows.length && !code) {
      // Fully vanished, ordinary liveness pruning. A digest is a hint
      // only and should not outlive the corresponding local hashes.
      if (!coverage?.retainMissing && state.windowRetries) {
        const retryKey = sha([guard.hostname, source, time]);
        if (Object.hasOwn(state.windowRetries, retryKey)) {
          delete state.windowRetries[retryKey];
          plan.retriesPruned = true;
        }
      }
      continue;
    }
    // A retained target may omit a cloud key. Protect it even on quiet runs.
    for (const key of old) plan.preserve.add(key);
    const dirty = old.length !== hashes.size || unit.changed;
    if (!unit.code && !ledgerBlocked && (!dirty || matchesRetainedTarget(unit, guard.hostname, state))) continue;
    code ||= guard.blocked.get(source);
    if (!code) {
      unit.retryKey ??= sha([guard.hostname, source, time]);
      code = prepareWindow(unit, guard, state);
    }
    if (code) plan.held.push({ ...unit, code });
    else plan.send.push(unit);
  }
  return plan;
}

const statuses = {
  accepted: ['applied', 'already_current'],
  held: ['row_regression', 'retained_rows', 'missing_base', 'snapshot_mismatch', 'cut_changed',
    'privacy_changed', 'reset_changed', 'enrollment_paused'],
  rejected: ['rule_mismatch', 'codex_ultrafast_cut', 'invalid_window', 'implausible', 'future_window'],
};
export const windowReasons = new Set([...statuses.held, ...statuses.rejected, 'invalid_settings', 'ledger_pending',
  'ledger_unavailable', 'indexing', 'incomplete_read', 'model_too_long', 'invalid_receipt', 'window_guard_required',
  'unsupported_window_guard_version', 'invalid_window_guard', 'window_too_large', 'upload_failed']);

// Validate the envelope and every id before trusting even the first success.
// A coalesced DB window gets one decision, with writes charged to its first id.
export function receipts(request, reply) {
  if (reply?.version !== 1 || !count(reply.resetGeneration) || !Array.isArray(reply.scopes)
    || reply.scopes.length !== request.scopes.length || !Array.isArray(reply.windows)
    || reply.windows.length !== request.windows.length) return null;
  const scopes = new Map(request.scopes.map(s => [s.source, s]));
  const enabled = new Set();
  for (const scope of reply.scopes) {
    const sent = scopes.get(scope?.source);
    if (!sent || sent.rule !== scope.rule) return null;
    scopes.delete(scope.source);
    if (scope.rule === AG) {
      if (typeof scope.enabled !== 'boolean') return null;
      if (scope.enabled) enabled.add(scope.source);
    } else {
      if (scope.startAt !== null && !iso(scope.startAt, HALF_HOUR_MS)) return null;
      if (scope.candidateStartAt !== undefined && !iso(scope.candidateStartAt, HALF_HOUR_MS)) return null;
      if (scope.startAt === sent.startAt) enabled.add(scope.source);
    }
  }
  const byId = new Map();
  for (const r of reply.windows) {
    if (!count(r?.id) || byId.has(r.id) || !count(r.written) || typeof r.status !== 'string'
      || !Object.hasOwn(statuses, r.status) || !statuses[r.status].includes(r.code)
      || (r.code !== 'applied' && r.written !== 0)
      || (reply.resetGeneration !== request.resetGeneration && r.code !== 'reset_changed')) return null;
    byId.set(r.id, r);
  }
  const grouped = new Map();
  for (const window of request.windows) {
    const r = byId.get(window.id);
    if (!r || (r.status === 'accepted' && !enabled.has(window.source))) return null;
    const key = windowKey(window);
    const first = grouped.get(key);
    if (first && (first.code !== r.code || r.written !== 0)) return null;
    if (!first) grouped.set(key, { status: r.status, code: r.code, written: r.written, size: 0 });
    grouped.get(key).size += window.changed.length;
  }
  for (const r of grouped.values()) if (r.code === 'applied' && (!r.written || r.written > r.size)) return null;
  return grouped;
}

// The server renames a Magpie group only while the half hour's token sums stay
// the same (#311). One that was still in use at the upgrade also has new usage,
// so its rename is refused as a whole, native calls included, on every sync.
// Take that answer as the sign, and send such a half hour under the names it
// was uploaded with first; the next sync renames it. `rows` have those names.
// It has to be the ledger's names that were refused (commitWindow()). When it
// was these, by us or by an older collector next to us, the half hour has been
// renamed, and only the ledger's names can add to it.
export function windowsToGrow(source, rows, state, host) {
  const times = new Set();
  if (!state.windowRetries) return times;
  const { units } = partitionWindows(rows, new Set([source]), state);
  for (const { time, changed } of units.values()) {
    const retry = state.windowRetries[sha([clientHostname(host), source, time])];
    if (changed && retry?.mode === 'retained' && retry.names === 'ledger') times.add(time);
  }
  return times;
}

// The server cannot rename what an older collector uploaded: a model that
// Antigravity borrowed, or a Magpie group whose ledger had rotated (#311).
// Remember the local target so only a change to that half hour triggers
// another comparison.
export function isRetainedHistory({ status, code }) {
  return status === 'held' && (code === 'retained_rows' || code === 'row_regression');
}

// `names`: which names a half hour went up under when it has a choice, those
// it was `uploaded` with or the `ledger`'s (windowsToGrow()).
export function commitWindow(state, unit, decision, names) {
  if (decision.status === 'accepted') {
    for (const k of unit.old) delete state.buckets[k];
    for (const [k, h] of unit.hashes) state.buckets[k] = h;
    if (state.windowRetries) delete state.windowRetries[unit.retryKey];
    return true;
  }
  if (isRetainedHistory(decision)) {
    // A 0.15.18 daemon still diffs against these hashes. Replacing them
    // would make it resend the original rows and abort its batch on 409.
    const retries = state.windowRetries ??= {};
    const prior = retries[unit.retryKey];
    const next = { targetSha256: unit.windows[0].targetSha256, mode: 'retained' };
    if (names) {
      // The last target refused under the other names is not sent again either.
      // Without `names` it is an older collector's, which only has the uploaded.
      const other = prior?.mode === 'retained'
        && ((prior.names ?? 'uploaded') === names ? prior.other : prior.targetSha256);
      Object.assign(next, { names }, other && { other });
    }
    retries[unit.retryKey] = next;
    return true;
  }
  if (['missing_base', 'snapshot_mismatch'].includes(decision.code)) {
    const retries = state.windowRetries ??= {};
    const targetSha256 = unit.windows[0].targetSha256;
    // No extra request. Try one complete snapshot on the next regular run.
    const mode = retries[unit.retryKey]?.targetSha256 === targetSha256 ? 'conflict' : 'full';
    retries[unit.retryKey] = { targetSha256, mode };
    return true;
  }
  return false;
}
