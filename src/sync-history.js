import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { COLLECTOR_VERSION, SURFACES, resolveSurface } from './client-meta.js';
import { isWarningCode } from './warning-codes.js';
import { guardSource, windowReasons } from './window-guard.js';

/**
 * Local record of the last 10 syncs, ~/.vibe-usage/sync-history.json
 * (approved 2026-11-09 by the maintainer, Hogan; 一键诊断 plan, behaviour B).
 *
 * Every runSync writes an entry when it starts, adds per-tool counts once the
 * parsers finish, saves the upload counts after every committed batch, and
 * fills in the result when it ends. An entry without an
 * end means the process never got there -- killed by a desktop app's 120s
 * timeout, the machine slept, or the sync is still running -- and is reported
 * as "未记录结束，原因未知", never guessed.
 *
 * Whitelist only: timestamps, the surface, the CLI and runtime versions,
 * counts, and fixed codes (warning-codes.js / SYNC_FAILURE_CODES). Never a
 * path, directory or project name, warning text, response body or key. The
 * file is local-only (never uploaded), separate from state.json (upload state
 * is untouched), mode 0600 in a directory created 0700.
 *
 * The macOS app reads this file too (its 「反馈问题」 button, vibe-usage-app#318)
 * and accepts schemaVersion 1 only: add fields and codes freely, but changing
 * the meaning of one, or removing it, needs a new SYNC_HISTORY_SCHEMA_VERSION
 * and the app updated first.
 *
 * Recording must never affect the sync: every read and write here swallows its
 * own errors, silently -- an extra stderr line would become the "last error
 * line" the Windows app shows for a failed sync.
 */

// Same directory as state.json, including its test hook and dev split.
const HISTORY_DIR = process.env.VIBE_USAGE_STATE_DIR?.trim() || join(homedir(), '.vibe-usage');
const isDev = process.env.VIBE_USAGE_DEV === '1';
const HISTORY_FILE = join(HISTORY_DIR, isDev ? 'sync-history.dev.json' : 'sync-history.json');

export const SYNC_HISTORY_SCHEMA_VERSION = 1;
export const SYNC_HISTORY_LIMIT = 10;

export const SYNC_RESULTS = Object.freeze(['success', 'failed', 'partial']);

// Why a sync failed. `server_error` also records the HTTP status number; no
// other detail (and never the response body) is kept.
export const SYNC_FAILURE_CODES = Object.freeze({
  unauthorized: 'API Key 被服务器拒绝',
  settings_unavailable: '读取上传设置失败（网络或服务器）',
  network_failed: '网络失败',
  server_error: '服务器错误',
  invalid_response: '服务器返回无法解析',
  // Everything else was synced; Codex alone was not uploaded this run because
  // the server gave no answer about the machine's Ultrafast cut.
  codex_held: 'Codex 本次未上传（服务端没有答复 Ultrafast 档位起点）',
  window_guard_held: '有暂未更新的时间段',
  // A terminal or background run could not work out the system proxy's route
  // to the server (PAC the system could not evaluate, automatic discovery,
  // unreadable settings, Bun; #261), or the environment names a proxy the CLI
  // cannot follow (SOCKS4; #290): nothing was sent, the next sync retries.
  proxy_unresolved: '按代理设置找不到发往服务器的线路，本次未上传',
  // What the sync started with is void: config.json was reset or linked to
  // another account (#266), or a `reset` cleared the upload state (#307). It
  // stopped there; `partial` when batches had already gone up.
  config_changed: '同步期间配置被重置、换了账号或运行了 reset，已停止上传',
  unexpected_error: '意外错误',
});

export function getSyncHistoryPath() {
  return HISTORY_FILE;
}

// What an index build was doing when the run stopped (`indexing.phase`). A
// counter that drops from 9,650 to 0 between two syncs is the next phase
// starting, not progress lost; without the phase the history read like a reset
// (2026-11-25). Closed list: anything else is left out.
export const INDEXING_PHASES = Object.freeze([
  'discovery', 'replay-index', 'segments', 'usage', // Codex
  'transcripts', // Claude Code
]);

function indexingRecord(indexing) {
  return {
    ...(INDEXING_PHASES.includes(indexing.phase) ? { phase: indexing.phase } : {}),
    completed: count(indexing.completed),
    total: count(indexing.total),
  };
}

const NETWORK_ERROR_CODES = new Set([
  // EPROXY: the proxy itself failed the tunnel (proxy-tunnel.js).
  'EPROXY',
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN',
  'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'EPIPE',
]);

/** Fixed failure category for an error that ended a sync; never its message. */
export function syncFailureFromError(err) {
  const message = typeof err?.message === 'string' ? err.message : '';
  if (message === 'UNAUTHORIZED') return { code: 'unauthorized' };
  if (message === 'SETTINGS_UNAVAILABLE' || err?.code === 'SETTINGS_UNAVAILABLE') {
    return { code: 'settings_unavailable' };
  }
  if (err?.code === 'EPROXYUNRESOLVED') return { code: 'proxy_unresolved' };
  const status = err?.statusCode;
  if (Number.isInteger(status) && status >= 100 && status <= 599) return { code: 'server_error', status };
  if (message.startsWith('Invalid JSON response')) return { code: 'invalid_response' };
  const code = typeof err?.code === 'string' ? err.code : '';
  if (NETWORK_ERROR_CODES.has(code) || /CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)
    || message.startsWith('Request timed out')) {
    return { code: 'network_failed' };
  }
  return { code: 'unexpected_error' };
}

function emptyHistory() {
  return { schemaVersion: SYNC_HISTORY_SCHEMA_VERSION, entries: [] };
}

function readRaw() {
  try {
    const parsed = JSON.parse(readFileSync(HISTORY_FILE, 'utf8'));
    if (parsed?.schemaVersion === SYNC_HISTORY_SCHEMA_VERSION && Array.isArray(parsed.entries)) {
      return parsed;
    }
  } catch {
    // Missing or corrupt: start over. The history is diagnostics only.
  }
  return emptyHistory();
}

function writeRaw(history) {
  let temporary;
  try {
    mkdirSync(HISTORY_DIR, { recursive: true, mode: 0o700 });
    temporary = `${HISTORY_FILE}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(history)}\n`, { encoding: 'utf8', mode: 0o600 });
    // Atomic replace: a concurrent reader (an app's sync next to the daemon's,
    // or `doctor`) sees the old file or the new one, never half of one.
    renameSync(temporary, HISTORY_FILE);
    temporary = null;
    try {
      chmodSync(HISTORY_FILE, 0o600);
    } catch {
      // Windows models permissions with ACLs; the file stays in the user's home.
    }
  } catch {
    // Recording must never affect the sync.
  } finally {
    if (temporary) {
      try { rmSync(temporary, { force: true }); } catch { /* ignore */ }
    }
  }
}

function update(mutate) {
  try {
    const history = readRaw();
    mutate(history.entries);
    history.entries = history.entries.slice(-SYNC_HISTORY_LIMIT);
    writeRaw(history);
  } catch {
    // Recording must never affect the sync.
  }
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/**
 * Start recording one runSync. Writes the "started" entry right away and
 * returns a recorder; every method is a no-op after finish() and never throws.
 *
 * `uploaded` is the live counter runSync increments as batches are accepted,
 * so a failure anywhere still records what reached the server.
 */
export function beginSyncRecord({ surface: defaultSurface = 'cli', now = () => Date.now() } = {}) {
  const startedMs = now();
  const entry = {
    id: randomBytes(6).toString('hex'),
    startedAt: new Date(startedMs).toISOString(),
    endedAt: null,
    surface: resolveSurface(defaultSurface),
    cliVersion: COLLECTOR_VERSION,
    runtime: {
      name: process.versions.bun ? 'bun' : 'node',
      version: process.versions.bun || process.versions.node,
    },
    result: null,
    durationMs: null,
    uploaded: { buckets: 0, sessions: 0 },
    failure: null,
    // `parsed`: at least one parser pass finished, so a tool absent from
    // `tools` ran and had nothing to report (no data, no warning) -- unless it
    // is in `pending`, a deferred source (Cursor) still running when the entry
    // was last saved. Lets `doctor` show a recovered tool as healthy instead
    // of repeating an older entry's error.
    parsed: false,
    pending: [],
    tools: {},
  };
  let finished = false;

  const save = () => update((entries) => {
    const index = entries.findIndex(item => item?.id === entry.id);
    if (index === -1) entries.push(structuredClone(entry));
    else entries[index] = structuredClone(entry);
  });
  save();

  const tool = (source) => {
    entry.tools[source] ??= {};
    return entry.tools[source];
  };

  return {
    startedMs,
    uploaded: entry.uploaded,

    /**
     * Per-parser outcome of one pass: counts, skipped/indexing state, warning
     * code counts, or the code of an error the parser threw. Tools with
     * nothing to say are left out to keep the file small.
     */
    noteParser(source, { buckets = 0, sessions = 0, skipped = false, indexing, warnings, error } = {}) {
      if (finished) return;
      const hasWarnings = warnings && Object.keys(warnings).length > 0;
      if (!buckets && !sessions && !skipped && !indexing && !hasWarnings && !error) return;
      const item = tool(source);
      item.buckets = count(item.buckets) + count(buckets);
      item.sessions = count(item.sessions) + count(sessions);
      if (skipped) item.skipped = true;
      if (indexing) item.indexing = indexingRecord(indexing);
      if (error) item.error = isWarningCode(error) ? error : 'parser_error';
      if (hasWarnings) {
        item.warnings ??= {};
        for (const [code, n] of Object.entries(warnings)) {
          const key = isWarningCode(code) ? code : 'other';
          item.warnings[key] = count(item.warnings[key]) + count(n);
        }
      }
    },

    /** Deferred sources (Cursor) still running when the first pass uploads. */
    notePending(sources) {
      if (finished) return;
      entry.pending = [...new Set([...entry.pending, ...sources])];
    },

    /** A parser pass finished for these sources (call before flush()). */
    notePassDone(sources) {
      if (finished) return;
      const done = new Set(sources);
      entry.parsed = true;
      entry.pending = entry.pending.filter(source => !done.has(source));
    },

    /** One warning raised by sync.js itself (Magpie/Kiki holds, Cursor account changes). */
    noteWarning(source, code) {
      if (finished) return;
      const item = tool(source);
      item.warnings ??= {};
      const key = isWarningCode(code) ? code : 'other';
      item.warnings[key] = count(item.warnings[key]) + 1;
    },

    noteWindow(source, status, code) {
      if (finished || !['accepted', 'held', 'rejected', 'retainedHistory'].includes(status)) return;
      const stats = tool(source).windowGuard ??= { accepted: 0, held: 0, rejected: 0, reasons: {} };
      stats[status] = count(stats[status]) + 1;
      if ((status === 'held' || status === 'rejected') && windowReasons.has(code)) {
        stats.reasons[code] = count(stats.reasons[code]) + 1;
      }
    },

    /** Buckets the server soft-dropped because it does not know their source yet. */
    noteServerDropped(source, buckets) {
      if (finished || !count(buckets)) return;
      const item = tool(source);
      item.serverDropped = count(item.serverDropped) + count(buckets);
    },

    /** Persist what is known so far (called once the parsers of a pass finish). */
    flush() {
      if (!finished) save();
    },

    /**
     * End the record. With `failure` the result is `failed`, or `partial`
     * when anything was already uploaded; without it, `success`. Only the
     * first call counts.
     */
    finish({ failure } = {}) {
      if (finished) return;
      finished = true;
      const endedMs = now();
      entry.endedAt = new Date(endedMs).toISOString();
      entry.durationMs = Math.max(0, endedMs - startedMs);
      if (failure) {
        const code = Object.hasOwn(SYNC_FAILURE_CODES, failure.code) ? failure.code : 'unexpected_error';
        entry.failure = code === 'server_error' && Number.isInteger(failure.status)
          ? { code, status: failure.status }
          : { code };
        entry.result = entry.uploaded.buckets > 0 || entry.uploaded.sessions > 0 ? 'partial' : 'failed';
      } else {
        entry.result = 'success';
      }
      save();
    },
  };
}

// ---------------------------------------------------------------------------
// Reading (doctor). Every field is re-validated against the whitelist, so even
// a hand-edited file cannot put free text into a report.

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const VERSION_RE = /^[0-9A-Za-z.+-]{1,40}$/;
const SOURCE_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

function isoOrNull(value) {
  return typeof value === 'string' && ISO_RE.test(value) ? value : null;
}

function versionOrNull(value) {
  return typeof value === 'string' && VERSION_RE.test(value) ? value : null;
}

function sanitizeTool(source, raw) {
  if (!raw || typeof raw !== 'object') return null;
  const tool = { buckets: count(raw.buckets), sessions: count(raw.sessions) };
  if (raw.skipped === true) tool.skipped = true;
  if (raw.indexing && typeof raw.indexing === 'object') tool.indexing = indexingRecord(raw.indexing);
  if (isWarningCode(raw.error)) tool.error = raw.error;
  if (raw.warnings && typeof raw.warnings === 'object') {
    const warnings = {};
    for (const [code, n] of Object.entries(raw.warnings)) {
      if (isWarningCode(code) && count(n) > 0) warnings[code] = count(n);
    }
    if (Object.keys(warnings).length > 0) tool.warnings = warnings;
  }
  if (count(raw.serverDropped) > 0) tool.serverDropped = count(raw.serverDropped);
  const stats = raw.windowGuard;
  if (stats && typeof stats === 'object') {
    const reasons = {};
    for (const code of windowReasons) if (count(stats.reasons?.[code])) reasons[code] = count(stats.reasons[code]);
    tool.windowGuard = { accepted: count(stats.accepted), held: count(stats.held), rejected: count(stats.rejected), reasons };
    if (guardSource(source) && count(stats.retainedHistory)) tool.windowGuard.retainedHistory = stats.retainedHistory;
  }
  return tool;
}

const reasonLabels = {
  row_regression: '同一行用量减少，云端保留原值', retained_rows: '云端仍有旧行，保留原值',
  missing_base: '缺少已有记录，下次复核', snapshot_mismatch: '完整用量不一致，下次复核',
  cut_changed: '起点已变，下次重新确认', privacy_changed: '项目名设置已变，下次重新确认',
  reset_changed: '数据已重置，下次重新确认', enrollment_paused: '服务端暂停登记或写入',
  ledger_pending: '等待 Magpie 账本配对', ledger_unavailable: '请检查 Magpie 账本是否可读',
  indexing: '索引未完成，下次继续', incomplete_read: '本地数据读取不完整',
  window_guard_required: '请升级采集器并重启后台服务', invalid_receipt: '未收到完整确认',
  invalid_settings: '上传设置不可用', window_too_large: '时间段超出上传限制',
  model_too_long: '模型名称过长', upload_failed: '上传未确认',
  unsupported_window_guard_version: '服务端不支持此核对版本', invalid_window_guard: '服务端拒绝核对请求',
  rule_mismatch: '归属规则不匹配', codex_ultrafast_cut: 'Ultrafast 起点不匹配',
  invalid_window: '汇总数据无效', implausible: '用量超出合理范围', future_window: '时间超前',
};

export function retainedHistorySummary(stats) {
  return stats?.retainedHistory ? `云端沿用原值的时间段 ${stats.retainedHistory} 个` : '';
}

export function windowSummary(stats) {
  if (!stats || !(stats.held + stats.rejected)) return '';
  const reasons = Object.entries(stats.reasons).map(([code, n]) => reasonLabels[code] + ' ' + n);
  return '暂未更新的时间段 ' + (stats.held + stats.rejected) + ' 个（' + reasons.join('，') + '）';
}

export function sanitizeSyncEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const startedAt = isoOrNull(raw.startedAt);
  if (!startedAt) return null;
  const endedAt = isoOrNull(raw.endedAt);
  const result = endedAt && SYNC_RESULTS.includes(raw.result) ? raw.result : null;
  let failure = null;
  if (result && result !== 'success' && raw.failure && Object.hasOwn(SYNC_FAILURE_CODES, raw.failure.code)) {
    failure = { code: raw.failure.code };
    if (raw.failure.code === 'server_error' && Number.isInteger(raw.failure.status)
      && raw.failure.status >= 100 && raw.failure.status <= 599) {
      failure.status = raw.failure.status;
    }
  }
  const tools = {};
  if (raw.tools && typeof raw.tools === 'object') {
    for (const [source, value] of Object.entries(raw.tools)) {
      if (!SOURCE_RE.test(source)) continue;
      const tool = sanitizeTool(source, value);
      if (tool) tools[source] = tool;
    }
  }
  const runtimeName = raw.runtime?.name === 'bun' || raw.runtime?.name === 'node' ? raw.runtime.name : null;
  const pending = Array.isArray(raw.pending)
    ? [...new Set(raw.pending.filter(source => typeof source === 'string' && SOURCE_RE.test(source)))]
    : [];
  return {
    startedAt,
    endedAt: result ? endedAt : null,
    surface: SURFACES.has(raw.surface) ? raw.surface : null,
    cliVersion: versionOrNull(raw.cliVersion),
    runtime: runtimeName ? { name: runtimeName, version: versionOrNull(raw.runtime.version) } : null,
    result,
    durationMs: result && Number.isSafeInteger(raw.durationMs) && raw.durationMs >= 0 ? raw.durationMs : null,
    uploaded: { buckets: count(raw.uploaded?.buckets), sessions: count(raw.uploaded?.sessions) },
    failure,
    parsed: raw.parsed === true,
    pending,
    tools,
  };
}

/**
 * The recorded syncs, newest first, sanitized. `exists` is false when there is
 * no file yet (or it is unreadable) -- `doctor` then says "暂无同步记录".
 */
export function readSyncHistory() {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(HISTORY_FILE, 'utf8'));
  } catch {
    return { exists: false, entries: [] };
  }
  if (parsed?.schemaVersion !== SYNC_HISTORY_SCHEMA_VERSION || !Array.isArray(parsed.entries)) {
    return { exists: false, entries: [] };
  }
  const entries = parsed.entries
    .slice(-SYNC_HISTORY_LIMIT)
    .map(sanitizeSyncEntry)
    .filter(Boolean)
    .reverse();
  return { exists: true, entries };
}
