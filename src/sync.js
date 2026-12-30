import { hostname as osHostname } from 'node:os';
import { currentApiUrl, sameApiServer } from './api-url.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { linkReplaced, loadConfig, patchConfig, persistApiUrlMigration } from './config.js';
import {
  loadState, saveState, pruneState, stateIdentity, migrateStateIdentityApiUrl, watchStateReset,
  bucketKey, bucketHash, sessionKey, sessionHash, activityKey, activityHash,
} from './state.js';
import { ingest, fetchSettings, registerCodexUltrafastStart } from './api.js';
import { clientHostname, createSyncClient, forBatch } from './client-meta.js';
import { parsers } from './parsers/index.js';
import { KIRO_CREDITS_NOTICE } from './parsers/kiro.js';
import { ACTIVITY_CELLS, aggregateToBuckets, bucketModel, bucketProject, roundToHalfHour } from './parsers/aggregate.js';
import { normalizeParserResult } from './parsers/contract.js';
import { extraRootList } from './extra-roots.js';
import { bucketStartRange, planKikiMigration } from './kiki-migration.js';
import { MAGPIE_SOURCES, chooseMagpieStartAt, planMagpieMigration } from './magpie-migration.js';
import { createMagpieContext } from './parsers/magpie.js';
import { removeStaleSnapshots } from './parsers/sqlite.js';
import { isDaemonInstalled, isDaemonLaunchBroken } from './daemon-service.js';
import {
  CODEX_ULTRAFAST_ALL_HISTORY, CODEX_ULTRAFAST_HOLD_FAILURE, CODEX_ULTRAFAST_HOLD_WARNING,
  proposeCodexUltrafastStart, resolveCodexUltrafastCut,
} from './codex-ultrafast.js';
import { findCodexDataDirs } from './tools.js';
import { success, failure, warn, arrow, link, dim, liveStatus } from './output.js';
import { beginSyncRecord, syncFailureFromError, windowSummary } from './sync-history.js';
import {
  commitWindow, deferWindowSources, guardSource, isRetainedHistory, planWindows, readWindowSettings, receipts,
  windowKey, windowsToGrow,
} from './window-guard.js';
import { buildBatches } from './window-guard-batches.js';
import { splitBucketKey } from './cut-start.js';
import { beginSystemProxyRound, serverRouteBlock } from './system-route.js';
import { classifyParserError, countWarningCodes } from './warning-codes.js';

const BATCH_SIZE = 100;
const SESSION_BATCH_SIZE = 500;
const ACTIVITY_BATCH_SIZE = 500;

// Ingest only upserts; replacing a window with another source's model names
// would leave both sets of rows on the server. Plain hashes (including those
// written before #220) are treated as CSV. The first acknowledged bucket
// owns the whole window, even if the process dies before committing parserMeta.
function cursorBucketsForUpload(buckets, windowSources, uploaded) {
  const owned = new Map();
  for (const key of Object.keys(uploaded)) {
    if (key.startsWith('cursor|')) {
      const hash = uploaded[key];
      const separator = typeof hash === 'string' ? hash.indexOf(':') : -1;
      owned.set(key.slice(key.lastIndexOf('|') + 1), separator < 0 ? 'csv' : hash.slice(0, separator));
    }
  }
  return buckets.filter(b => !owned.has(b.bucketStart) || owned.get(b.bucketStart) === (windowSources.get(b.bucketStart) ?? 'csv'));
}

/**
 * Model-time upload rows (2026-11-25): the `activity` of every session, added
 * up per tool, project, machine and half-hour. Only sources whose parser
 * returned a complete view this sync contribute -- a row is the whole local
 * picture of its key, so a skipped or still indexing parser (Codex reading its
 * history) does not send a partial sum. The server keeps the larger value of
 * each cell, like the token buckets: a window whose older session log was
 * deleted comes back smaller and does not erase what was uploaded.
 */
export function buildActivityRows(sessions, completeSources) {
  const rows = new Map();
  for (const session of sessions) {
    if (!completeSources.has(session.source) || !Array.isArray(session.activity)) continue;
    for (const [bucketStart, ...cells] of session.activity) {
      const row = {
        source: session.source,
        project: session.project,
        hostname: session.hostname,
        bucketStart,
        outputSeconds: new Array(ACTIVITY_CELLS).fill(0),
      };
      const key = activityKey(row);
      const existing = rows.get(key) ?? row;
      for (let i = 0; i < ACTIVITY_CELLS; i++) existing.outputSeconds[i] += Number(cells[i]) || 0;
      rows.set(key, existing);
    }
  }
  return [...rows.values()];
}

/** A session as uploaded: its local `activity` travels as rows of its own. */
function withoutActivity(session) {
  if (!('activity' in session)) return session;
  const { activity: _activity, ...rest } = session;
  return rest;
}

/** Print one stderr summary per hold reason; returns one `source` per (reason, source) line. */
function reportMagpieWithheld(plan) {
  const reasons = new Map();
  for (const { window, reason } of plan.withheld) {
    const source = window.slice(0, window.indexOf('|'));
    const start = window.slice(window.lastIndexOf('|') + 1);
    if (!reasons.has(reason)) reasons.set(reason, { count: 0, sources: new Set(), earliest: start, latest: start });
    const summary = reasons.get(reason);
    summary.count++;
    summary.sources.add(source);
    if (start < summary.earliest) summary.earliest = start;
    if (start > summary.latest) summary.latest = start;
  }
  const held = [];
  for (const [reason, { count, sources, earliest, latest }] of reasons) {
    const [cause, remedy] = reason.split('；');
    process.stderr.write(`${dim(`  Magpie: ${cause}；暂停上传 ${count} 个窗口，涉及工具 ${[...sources].sort().join('、')}，窗口起始时间 ${earliest} 至 ${latest}；${remedy}。已上传记录保持原值。`)}\n`);
    held.push(...sources);
  }
  return held;
}

/** Coarse human duration: "45s" / "2m10s" / "1h 20m". */
export function formatDuration(seconds) {
  const secs = Math.max(0, Math.round(seconds));
  if (secs < 60) return `${secs}s`;
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return s > 0 ? `${m}m${s}s` : `${m}m`;
}

/**
 * Remaining upload time from batches already finished. Measured, never guessed:
 * returns null until at least one batch has completed, because a first-sync
 * backlog and a steady-state trickle differ by three orders of magnitude and
 * any a-priori rate would be wrong for one of them.
 */
export function estimateRemainingSeconds({ elapsedMs, doneBatches, totalBatches }) {
  if (!(elapsedMs > 0) || doneBatches < 1 || totalBatches <= doneBatches) return null;
  return ((elapsedMs / doneBatches) * (totalBatches - doneBatches)) / 1000;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** Elapsed-time suffix for the live status line (`formatDuration` rounds 0 to `0s`). */
function phaseElapsed(elapsedMs) {
  return ` · 已用时 ${formatDuration(elapsedMs / 1000)}`;
}

export function resolveUploadProjectSetting(settings) {
  if (typeof settings?.uploadProject !== 'boolean') {
    const error = new Error('SETTINGS_UNAVAILABLE');
    error.code = 'SETTINGS_UNAVAILABLE';
    throw error;
  }
  return settings.uploadProject;
}

export function resolveCachedUploadProjectSetting(config, apiUrl) {
  if (!sameApiServer(config?.lastUploadProjectApiUrl, apiUrl)) return undefined;
  return typeof config.lastUploadProject === 'boolean'
    ? config.lastUploadProject
    : undefined;
}

export function resolveCodexExtraHome(configured, temporary) {
  return temporary ?? configured;
}

// Hiding project names can collapse multiple parser buckets onto one server
// identity. Merge those buckets before hashing/uploading so no project's usage
// wins by iteration order.
export function reaggregateHiddenProjectBuckets(buckets) {
  // The starts are final. Rounding them again changes nothing for a start of
  // this time zone, but moves the ones QwenPaw keeps from another.
  return aggregateToBuckets(buckets.map(bucket => ({
    ...bucket,
    timestamp: new Date(bucket.bucketStart),
  })), { exactStarts: true });
}

/**
 * Compare local parser diagnostics (Cursor's signed-in account and newest
 * event) with the previous run and warn only on a meaningful change. The
 * values live in state.json under `parserMeta`; they are local diagnostics,
 * never uploaded, and older CLIs ignore them.
 *
 * This is how an account switch stops being silent: the old token keeps
 * returning the old account's history, so the dashboard simply stops growing
 * while every sync still "succeeds". `status` prints the recorded account and
 * newest event for the same reason.
 */
export function applyParserInfos(state, parserInfos) {
  reportParserInfoChanges(state, parserInfos);
  return recordParserInfos(state, parserInfos);
}

function usableInfo(info) {
  return !!info && typeof info === 'object' && !Array.isArray(info);
}

/**
 * Warn about meaningful changes against the recorded info; mutates nothing.
 * Returns the fixed codes of what it warned about (`{ source, code }`), for
 * the local sync history.
 */
export function reportParserInfoChanges(state, parserInfos) {
  const reported = [];
  if (!Array.isArray(parserInfos)) return reported;
  for (const { source, info } of parserInfos) {
    if (!usableInfo(info)) continue;
    const previous = state.parserMeta?.[source];
    if (source === 'cursor') {
      const warnings = [];
      if (previous?.account && info.account && previous.account !== info.account) {
        reported.push({ source, code: 'account_changed' });
        warnings.push(
          `cursor: Cursor 登录账号已从 ${previous.account} 更换为 ${info.account}；`
          + '如果这不是你刚切换的账号，请在 Cursor 设置中重新登录。',
        );
      }
      if (previous?.latestEventAt && info.latestEventAt) {
        const before = Date.parse(previous.latestEventAt);
        const after = Date.parse(info.latestEventAt);
        if (Number.isFinite(before) && Number.isFinite(after) && after < before) {
          reported.push({ source, code: 'events_regressed' });
          warnings.push(
            `cursor: Cursor 最新事件从 ${previous.latestEventAt} 回退到 ${info.latestEventAt}；`
            + '这通常意味着当前登录的是另一个（更旧的）Cursor 账号。',
          );
        }
      }
      // No warning when the counts drop to zero: since #131 they are what one
      // run read from a rolling 7-day window, and the last event sliding out
      // of that window is ordinary idleness, not a lost export.
      for (const message of warnings) {
        process.stderr.write(`${dim(`  ${message}`)}\n`);
      }
    }
    // Not a problem to count in the history: it says what the numbers are.
    if (source === 'kiro' && info.measure === 'credits' && previous?.measure !== 'credits') {
      process.stderr.write(`${dim(`  kiro: ${KIRO_CREDITS_NOTICE}`)}\n`);
    }
  }
  return reported;
}

/**
 * Write parser info into state.parserMeta; returns whether anything changed.
 *
 * Parser info is not only diagnostics: Cursor's events fallback asks only for
 * events newer than the recorded `latestTokenAt`. runSync therefore calls this
 * for a source only once every item that source changed in the run has been
 * committed, in the same saveState() as the last of those hashes. Recording it
 * earlier let any save -- the prune save before the upload, or another
 * source's batch -- persist the new value, so a failed or killed upload made
 * the retry skip exactly the events the server never received.
 */
export function recordParserInfos(state, parserInfos) {
  if (!Array.isArray(parserInfos) || parserInfos.length === 0) return false;
  if (!state.parserMeta || typeof state.parserMeta !== 'object') state.parserMeta = {};
  let changed = false;
  for (const { source, info } of parserInfos) {
    if (!usableInfo(info)) continue;
    if (JSON.stringify(state.parserMeta[source] ?? null) !== JSON.stringify(info)) {
      state.parserMeta[source] = info;
      changed = true;
    }
  }
  return changed;
}

// Parser execution is I/O bound (log reads, occasional network calls). Run a
// bounded number at once to cut wall-clock sync time without the memory spike
// of loading every tool's logs simultaneously.
export const PARSER_CONCURRENCY = 4;

// Parsers whose run time follows the size of a remote account rather than this
// machine. Cursor downloads cursor.com's usage export; a whole-account export
// for a heavy account took 137s (issue #131), and every other tool's upload
// used to wait for it. If one is still running once the local parsers are done
// (plus a short grace), runSync uploads the local results first.
export const DEFERRABLE_SOURCES = new Set(['cursor']);
const DEFAULT_DEFERRED_GRACE_MS = 5_000;

export function resolveDeferredGraceMs(value) {
  const ms = Number(value);
  return value !== undefined && value !== '' && Number.isInteger(ms) && ms >= 0 && ms <= 600_000
    ? ms
    : DEFAULT_DEFERRED_GRACE_MS;
}

// Run `fn` over `items` with at most `limit` in flight, preserving order.
export async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * One sync. Also keeps the local sync history (sync-history.js): an entry is
 * written when the sync starts, per-tool counts once the parsers finish, and
 * the result when it ends -- including every failure path, which records its
 * fixed failure code before it throws or exits.
 */
export async function runSync(options = {}) {
  const config = loadConfig();
  if (!config?.apiKey) {
    // Not a sync attempt yet: nothing is recorded for an unconfigured machine.
    console.error(failure('尚未配置，请先运行 `npx @vibe-cafe/vibe-usage`。'));
    if (options.throws) throw new Error('NOT_CONFIGURED');
    process.exit(1);
  }
  // 2026-11-24 domain move: rename the server in state.json and config.json
  // together (state first), so an older CLI that compares the two as plain
  // strings still sees a matching pair. Never let this fail a sync.
  try {
    migrateStateIdentityApiUrl();
    persistApiUrlMigration();
  } catch { /* The in-memory URL is already the new one for this run. */ }
  removeStaleSnapshots();
  const record = beginSyncRecord({ surface: options.surface ?? 'cli' });
  try {
    const ingested = await runSyncPasses(options, config, record);
    record.finish();
    return ingested;
  } catch (err) {
    // No-op when a failure path below already finished the record.
    record.finish({ failure: syncFailureFromError(err) });
    throw err;
  }
}

async function runSyncPasses({
  throws = false,
  quiet = false,
  surface = 'cli',
  codexExtraHome,
  uploadState,
} = {}, config, record) {

  // Every write below changes only its own fields in the file as it is now, and
  // is dropped once the key was reset or replaced during this sync (#266).
  // Migration: remove deprecated lastSync field from config
  if ('lastSync' in config) {
    delete config.lastSync;
    patchConfig(config.apiKey, { lastSync: undefined });
  }

  // Privacy is a required input, not an optional hint. If the settings API is
  // unavailable, treating it as `false` changes every project-bearing item's
  // incremental identity to `unknown` and can trigger a full-history upload.
  // Resolve it before parsing or loading upload state so failure is a true
  // no-op: no data upload and no state mutation.
  const apiUrl = currentApiUrl(config.apiUrl);
  // The stable upload hostname, captured once (see AGENTS.md "Stable
  // hostname"). Resolved before the settings request because the server keys
  // this machine's Codex Ultrafast cut by it.
  let host = config.hostname;
  if (!host) {
    host = osHostname().replace(/\.local$/, '');
    config.hostname = host;
    patchConfig(config.apiKey, { hostname: host });
  }
  // state.json records what was already uploaded to *this* account on *this*
  // server. Passing the identity into loadState() makes state left by a
  // previous account fall away, so a re-bind re-uploads the local history
  // instead of diffing it against uploads the new account never received.
  // Built from the same `apiUrl` the ingest calls below use, so the recorded
  // target and the actual target can never drift apart.
  const identity = stateIdentity({ apiUrl, apiKey: config.apiKey });
  // A terminal or background run follows the system proxy, read again for
  // every sync (#261). Where its route to the server cannot be worked out
  // (PAC the system could not evaluate, automatic discovery, unreadable
  // settings, Bun), or the environment names a proxy this process cannot
  // follow (SOCKS4, #290), nothing is sent: no parsing, no state change, the
  // next sync uploads what this one did not.
  beginSystemProxyRound();
  const proxyBlocked = serverRouteBlock(apiUrl);
  if (proxyBlocked) {
    console.error(failure(`${proxyBlocked.cause}，本次未上传，下次自动重试；${proxyBlocked.hint}`));
    record.finish({ failure: { code: 'proxy_unresolved' } });
    if (throws) throw proxyBlocked;
    process.exit(1);
  }
  // Both the settings round-trip and the log scan below can run for minutes on
  // a cold or proxied machine (a timing-out endpoint retrying, a cold Codex
  // index, a 120s Cursor export). A live status line keeps that work
  // distinguishable from a hang; it never reaches a pipe, so the desktop apps
  // keep parsing bare result text from stdout.
  const status = liveStatus({ enabled: !quiet });
  status.start(elapsedMs => `正在读取上传设置${phaseElapsed(elapsedMs)}`);
  let uploadProject;
  // The settings response of this very sync, or null when the cached privacy
  // choice below stands in for it.
  let confirmedSettings = null;
  try {
    const settings = await fetchSettings(apiUrl, config.apiKey, { hostname: clientHostname(host) });
    uploadProject = resolveUploadProjectSetting(settings);
    confirmedSettings = settings;
    // Scope the cached privacy choice to the server that returned it. Reusing
    // the value after `apiUrl` changes could expose project names to a
    // different server during its first settings outage.
    if (
      config.lastUploadProject !== uploadProject
      || !sameApiServer(config.lastUploadProjectApiUrl, apiUrl)
    ) {
      config.lastUploadProject = uploadProject;
      config.lastUploadProjectApiUrl = apiUrl;
      patchConfig(config.apiKey, { lastUploadProject: uploadProject, lastUploadProjectApiUrl: apiUrl });
    }
  } catch (err) {
    status.stop();
    if (err.message === 'UNAUTHORIZED') {
      console.error(failure('API Key 无效，请运行 `npx @vibe-cafe/vibe-usage init` 重新配置。'));
      record.finish({ failure: { code: 'unauthorized' } });
      if (throws) throw err;
      process.exit(1);
    }
    // Settings endpoint unreachable (not auth): degrade to the last confirmed
    // choice for this same server rather than hard-aborting every upload.
    const cachedUploadProject = resolveCachedUploadProjectSetting(config, apiUrl);
    if (typeof cachedUploadProject === 'boolean') {
      uploadProject = cachedUploadProject;
      if (!quiet) console.log(warn('设置接口不可用，沿用上次的项目名设置。'));
    } else {
      console.error(failure('暂时无法读取上传设置，本次同步已安全取消（未上传数据）。请稍后重试。'));
      record.finish({ failure: { code: 'settings_unavailable' } });
      if (throws) throw err;
      process.exit(1);
    }
  }

  // What the server accepted so far in this runSync, across both passes. A
  // pass that uploaded only sessions (e.g. Qoder CLI) counts as an upload too.
  // The sync record owns the counter, so every failure records it as well.
  const uploadedSoFar = record.uploaded;
  const uploadedAnything = () => uploadedSoFar.buckets > 0 || uploadedSoFar.sessions > 0;
  const partialLabel = () => {
    const parts = [`${uploadedSoFar.buckets} buckets`];
    if (uploadedSoFar.sessions > 0) parts.push(`${uploadedSoFar.sessions} sessions`);
    return `部分完成（已上传 ${parts.join(' · ')}）`;
  };

  // Once `reset` cleared the upload state, or config.json names another account
  // or server, what this sync holds in memory is void (#307): writing it back
  // would hide the deleted history from the re-upload, and the rest would go to
  // the account it started with. Asked before every upload request and right
  // before state.json is replaced; the next sync takes over what is left.
  const stateReset = watchStateReset();
  const superseded = () => {
    if (linkReplaced(config.apiKey, apiUrl)) {
      return ['同步期间配置被重置或换了账号，已停止上传，剩下的由下一次同步上传',
        'config.json was reset or linked to another account during the sync'];
    }
    return stateReset() && ['同步期间上传进度被清空（运行了 reset），已停止上传，历史会重新上传',
      'the upload state was cleared by a reset during the sync'];
  };
  const stopIfSuperseded = () => {
    const reason = superseded();
    if (!reason) return;
    status.stop();
    console.error(failure(`${uploadedAnything() ? partialLabel() : '同步未完成'}: ${reason[0]}`));
    record.finish({ failure: { code: 'config_changed' } });
    if (throws) throw Object.assign(new Error(reason[1]), { code: 'CONFIG_CHANGED' });
    process.exit(1);
  };
  const commitState = () => {
    if (!saveState(state, identity, superseded)) stopIfSuperseded();
  };

  // Loaded before parsing so a stateful parser can use the previous run's
  // diagnostics (Cursor uses the last event time to gate its events fallback
  // and avoid re-uploading already-known history under a different model id).
  // `uploadState`: the empty state a `reset` hands its own re-upload.
  const state = uploadState ?? loadState(identity);
  const rebuildMagpie = state.rebuildMagpie === true;
  let rebuildIncomplete = false;
  const guard = readWindowSettings(confirmedSettings, host);
  if (guard?.valid && rebuildMagpie && config.magpieStartAt !== 'none') {
    // The explicit DELETE rewound the server cuts. A working daemon must
    // not delay attribution of the immediate all-history rebuild.
    if (!patchConfig(config.apiKey, { magpieStartAt: 'none' })) {
      // Reset or linked to another account meanwhile (#266). Without the cut
      // the whole history would go up under its original names, until another
      // reset: stop and keep the rebuild for this key's next sync.
      status.stop();
      console.error(failure('同步期间配置被重置或换了账号，本次未上传。reset 删掉的用量，重新链接原账号后下一次同步会补传；Magpie 的模型名不对时，在原账号下再运行一次同样的 reset 命令'));
      record.finish({ failure: { code: 'config_changed' } });
      if (throws) throw Object.assign(new Error('config.json was reset or linked to another account during the sync'), { code: 'CONFIG_CHANGED' });
      process.exit(1);
    }
    config.magpieStartAt = 'none';
  }
  stopIfSuperseded();
  // Asked by both cut rules below, at most once per sync and only if one of
  // them needs it: on Windows the answer is a PowerShell call. Only a service
  // that can still start counts (#238): one whose registered node/npx/bin is
  // gone never runs a `surface=daemon` sync, so waiting for it kept the cuts
  // unset for good. A unit that cannot be read or parsed still counts.
  let daemonInstalledAnswer;
  const daemonInstalled = () => (daemonInstalledAnswer ??= isDaemonInstalled() && !isDaemonLaunchBroken());
  // Only keep pairs of upload keys, once per window. A live-only collector
  // could have included the archived call in the original model's total.
  const archiveMoves = new Map();
  // Half hour -> the names its Codex group calls go up under (commitWindow()).
  const codexGroupNames = new Map();
  const ledger = createMagpieContext({
    startAt: config.magpieStartAt,
    tierCuts: guard?.tierCuts,
    onArchiveMove(entry, original, model) {
      const window = { source: entry.source, hostname: host, project: uploadProject ? bucketProject(entry.project) : 'unknown',
        bucketStart: roundToHalfHour(entry.timestamp).toISOString() };
      const from = bucketKey({ ...window, model: bucketModel(original) });
      if (!(from in state.buckets)) return;
      const to = bucketKey({ ...window, model: bucketModel(model) });
      if (from === to) return;
      if (!archiveMoves.has(from)) archiveMoves.set(from, new Set());
      archiveMoves.get(from).add(to);
    },
    growFirst(entries, renamed) {
      const grow = windowsToGrow('codex', aggregateToBuckets(entries.map(entry => ({
        ...entry, hostname: host, project: uploadProject ? bucketProject(entry.project) : 'unknown',
      }))), state, host);
      for (const time of renamed) codexGroupNames.set(time, grow.has(time) ? 'uploaded' : 'ledger');
      return grow;
    },
    onPossible() {
      const startAt = chooseMagpieStartAt(state, { daemonInstalled: daemonInstalled(), surface });
      if (startAt !== undefined) {
        // A cut counts only once it is in the file: one that could not be
        // written is forgotten, and the next sync would upload the windows
        // after it again under their original names (#266).
        if (!patchConfig(config.apiKey, { magpieStartAt: startAt })) return undefined;
        config.magpieStartAt = startAt;
        process.stderr.write(`${dim(`  Magpie: 已确定切点 ${startAt}，${startAt === 'none' ? '全部本地历史可还原模型' : '切点之前保持原名，之后的新用量可还原模型'}。`)}\n`);
      }
      return startAt;
    },
  });
  ledger.discover();

  // Which format this sync's Codex buckets take (codex-ultrafast.js): the
  // machine's registered cut, no cut yet, or -- when the server gave no answer
  // -- no Codex upload at all this run.
  const codexHome = resolveCodexExtraHome(config.codexExtraHome, codexExtraHome);
  const codexUltrafast = await resolveCodexUltrafastCut({
    settings: confirmedSettings,
    propose: () => proposeCodexUltrafastStart(state, {
      daemonInstalled: surface === 'daemon' || daemonInstalled(), surface,
    }),
    register: proposedStartAt => registerCodexUltrafastStart(apiUrl, config.apiKey, {
      hostname: clientHostname(host),
      proposedStartAt,
      client: createSyncClient({ defaultSurface: surface, hostname: host }),
    }),
  });
  if (codexUltrafast.registered) {
    const scope = codexUltrafast.startAt === CODEX_ULTRAFAST_ALL_HISTORY
      ? '全部本地历史的 Ultrafast 用量单独计价'
      : `${codexUltrafast.startAt} 之前保持原名，之后的 Ultrafast 用量单独计价`;
    process.stderr.write(`${dim(`  codex: 已登记这台设备的 Ultrafast 档位起点，${scope}。`)}\n`);
  }
  // Model-time rows go up only when this sync's own settings answer asks for
  // them: a server that predates them (or turned them off) would drop them,
  // and a sync on the cached privacy choice has no answer at all.
  const activityEnabled = confirmedSettings?.activity === true;

  // Set when the Codex parser's turn comes and it is skipped for want of an
  // answer. A machine without Codex has nothing held: no warning, no failed sync.
  let codexHeld = false;
  // Skipped, not empty: the source's upload state must survive the pause.
  const heldCodexResult = () => {
    codexHeld = Object.keys(state.buckets).some(key => key.startsWith('codex|'))
      || findCodexDataDirs(codexHome, extraRootList(config.extraRoots?.codex)).length > 0;
    return {
      buckets: [],
      sessions: [],
      skipped: true,
      warnings: codexHeld ? [CODEX_ULTRAFAST_HOLD_WARNING] : [],
    };
  };
  // A held Codex must not end as a successful sync. Both desktop apps show only
  // stdout when the exit code is 0, so "已同步 1 buckets" from another tool would
  // hide that Codex stopped uploading -- for as long as the server stays silent.
  // Once every other tool has been synced, report it the way a failed second
  // pass is reported (#131): one stderr line, the last one, naming what did
  // upload; exit code 1; a fixed code in the sync history.
  const windowIssues = new Map();
  const seenWindows = new Set();
  let windowFailure = false;
  const noteWindow = ({ source, key }, { status = 'held', code }) => {
    if (seenWindows.has(key)) return;
    seenWindows.add(key);
    record.noteWindow(source, status, code);
    if (status === 'accepted' || status === 'retainedHistory') return;
    if (!['ledger_pending', 'indexing'].includes(code)) windowFailure = true;
    if (!windowIssues.has(source)) {
      record.noteWarning(source, 'upload_withheld');
      windowIssues.set(source, { held: 0, rejected: 0, reasons: {} });
    }
    const stats = windowIssues.get(source);
    stats[status]++;
    stats.reasons[code] = (stats.reasons[code] || 0) + 1;
  };
  const windowNotice = () => [...windowIssues].map(([s, stats]) => s + ' ' + windowSummary(stats)).join('，');
  const finishPasses = (ingested) => {
    // The ledger itself is optional. Wait for complete parsers and
    // confirmation of every affected window, including legacy holds.
    if (rebuildMagpie && confirmedSettings && (!guard || guard.valid)
      && !ledger.incomplete && !rebuildIncomplete && !codexHeld
      && ![...windowIssues.keys()].some(source => MAGPIE_SOURCES.has(source))) {
      delete state.rebuildMagpie;
      commitState();
    }
    const notice = windowNotice();
    if (!codexHeld && !windowFailure) {
      if (notice) console.error(dim(notice));
      return ingested;
    }
    const reason = [codexHeld && CODEX_ULTRAFAST_HOLD_FAILURE, notice].filter(Boolean).join('，');
    console.error(failure((uploadedAnything() ? partialLabel() : '同步未完成') + ': ' + reason));
    const code = codexHeld ? 'codex_held' : 'window_guard_held';
    record.finish({ failure: { code } });
    const err = new Error(code.toUpperCase());
    err.code = err.message;
    if (throws) throw err;
    process.exit(1);
  };

  // A sync may run as two passes (see below); these lines print once, and
  // the upload client (one syncId per runSync) is created once.
  let syncClient = null;
  let batchesSent = 0;
  let identityNoticeShown = false;
  let projectNoticeShown = false;
  const announceIdentityChange = () => {
    if (!state.identityChanged || quiet || identityNoticeShown) return;
    identityNoticeShown = true;
    console.log(dim('检测到上传账号已更换，本次全量重传本地历史'));
  };
  const printDashboardLink = () => {
    console.log();
    console.log(`${arrow('前往 Dashboard 查看详情')} ${link(`${apiUrl}/usage`)}`);
  };

  // Run parsers concurrently (bounded) so one slow parser (Cursor's network
  // fetch, a cold Codex index) can't stall the rest. Results are collected in
  // registry order so output and merged arrays stay deterministic.
  const parserRegistry = Object.entries(parsers);
  let parsedSources = 0;
  const runParser = async ([source, parse]) => {
    try {
      if (source === 'codex' && codexUltrafast.hold) return { source, result: heldCodexResult() };
      const magpie = ledger.forParser({
        trackLedgerWindows: rebuildMagpie && (!confirmedSettings || !ledger.ledgerExists) && MAGPIE_SOURCES.has(source),
      });
      const result = await parse({
        extraRoots: extraRootList(config.extraRoots?.[source]),
        previousInfo: state.parserMeta?.[source],
        // Existing target-scoped hashes distinguish shared credits from
        // CLI tokens even on the first sync after an upgrade.
        ...(source === 'kiro' ? {
          previousBucketKeys: Object.keys(state.buckets).filter(key => key.startsWith('kiro|')),
          uploadKey: b => bucketKey({ ...b, hostname: host, project: uploadProject ? b.project : 'unknown' }),
        } : {}),
        // Its days keep the bucket start they were uploaded under when the
        // computer's time zone changes (parsers/qwenpaw.js).
        ...(source === 'qwenpaw' ? {
          previousBucketKeys: Object.keys(state.buckets).filter(key => key.startsWith('qwenpaw|')),
        } : {}),
        // Agents whose transcripts Claude Code already reads are left to it
        // (parsers/cherry-studio.js).
        ...(source === 'cherry-studio' ? {
          claudeExtraRoots: extraRootList(config.extraRoots?.['claude-code']),
        } : {}),
        magpie,
        ...(source === 'antigravity' && guard?.scopes.has(source) ? { callModels: true } : {}),
        ...(source === 'codex' ? {
          codexExtraHome: codexHome,
          codexUltrafastStartAt: codexUltrafast.startAt,
          codexGuarded: guard?.scopes.get(source)?.action === 'check',
        } : {}),
      });
      return { source, result, magpie };
    } catch (err) {
      return { source, error: err };
    } finally {
      parsedSources++;
    }
  };
  status.start(elapsedMs => `正在扫描本地日志 ${parsedSources}/${parserRegistry.length}${phaseElapsed(elapsedMs)}`);
  // Deferrable (network-bound) parsers start first, outside the pool: they
  // wait on a remote account, not on this machine's disk or CPU.
  const deferredEntries = parserRegistry.filter(([source]) => DEFERRABLE_SOURCES.has(source));
  const localEntries = parserRegistry.filter(([source]) => !DEFERRABLE_SOURCES.has(source));
  let deferredSettled = deferredEntries.length === 0;
  const deferredOutcomes = Promise.all(deferredEntries.map(runParser)).then((outcomes) => {
    deferredSettled = true;
    return outcomes;
  });
  const localOutcomes = await mapWithConcurrency(localEntries, PARSER_CONCURRENCY, runParser);
  if (!deferredSettled) {
    // A short grace keeps the ordinary case -- a Cursor export that finishes
    // just after the local logs -- in one pass and one summary. `ref: false`:
    // an already-finished sync must not idle on it.
    await Promise.race([
      deferredOutcomes,
      sleep(resolveDeferredGraceMs(process.env.VIBE_USAGE_DEFERRED_GRACE_MS), undefined, { ref: false }),
    ]);
  }

  if (deferredSettled) {
    const bySource = new Map([...localOutcomes, ...await deferredOutcomes].map(o => [o.source, o]));
    status.stop();
    return finishPasses(await syncOutcomes(parserRegistry.map(([source]) => bySource.get(source))));
  }

  // Still downloading (a first whole-account Cursor export can take minutes,
  // issue #131): upload every finished tool now, then the slow source. Each
  // pass diffs, prunes (scoped to its own sources) and commits state per batch
  // exactly like a single pass, so the uploaded keys and values are the same;
  // only their order changes. A desktop app that kills the process at its own
  // timeout now loses at most the slow source, not every tool's upload.
  status.stop();
  record.notePending(deferredEntries.map(([source]) => source));
  const pendingSources = deferredEntries.map(([source]) => source).join(', ');
  if (!quiet) console.log(dim(`  ${pendingSources}: 仍在读取用量数据，先上传其他工具`));
  const firstPassIngested = await syncOutcomes(localOutcomes, { final: false });
  const firstPassBatches = batchesSent;
  status.start(elapsedMs => `正在等待 ${pendingSources}${phaseElapsed(elapsedMs)}`);
  const lateOutcomes = await deferredOutcomes;
  status.stop();
  const secondPassIngested = await syncOutcomes(lateOutcomes);
  // Any early return can leave the reserved last batch empty. Count requests,
  // since a real batch can carry only sessions or have zero accepted buckets.
  if (firstPassBatches > 0 && batchesSent === firstPassBatches) {
    stopIfSuperseded();
    try {
      await ingest(apiUrl, config.apiKey, [], {
        client: forBatch(syncClient, batchesSent, batchesSent + 1),
        closeSync: true,
      }, []);
    } catch {
      // A failed close only delays the server's completion time to the next
      // upload; the data and this sync's result stay as they are.
    }
  }
  return finishPasses(firstPassIngested + secondPassIngested);

  // One diff-and-upload pass over a set of parser outcomes. `final` is false
  // only for the first of two passes (see above): that pass stays quiet about
  // "no new data" and leaves the dashboard link to the last pass.
  async function syncOutcomes(parserOutcomes, { final = true } = {}) {
    let allBuckets = [];
    let allSessions = [];
    const parserResults = [];
    const parserProgress = [];
    let parserInfos = [];
    let cursorWindowSources = new Map();
    // Valid partial results participate in planning too. Only a complete
    // view may prune old keys or contribute activity.
    const okSources = new Set();
    const completeSources = new Set();
    const incompleteThrough = new Map();
    const incomplete = new Map();
    const replayWindows = [];
    const replaySessions = new Set();
    const replayActivity = new Set();

    // Snapshot only this pass. A deferred or failed parser can have
    // attribution decisions of its own even before it returns a result.
    const magpie = {
      startAt: ledger.startAt, failed: ledger.failed, incomplete: ledger.incomplete,
      sources: new Set(), pending: [], tooLong: [], ledgerWindows: new Set(),
    };
    for (const { source, result, error, magpie: signals } of parserOutcomes) {
      if (error) {
        // Parser errors are non-fatal — pass-through in dim gray (no translation).
        process.stderr.write(`${dim(`  ${source}: ${error.message}`)}\n`);
        record.noteParser(source, { error: classifyParserError(error?.message) });
        continue;
      }
      let normalized;
      try {
        normalized = normalizeParserResult(source, result);
      } catch (err) {
        process.stderr.write(`${dim(`  ${source}: ${err.message}`)}\n`);
        record.noteParser(source, { error: 'invalid_result' });
        continue;
      }
      const { sessions, skipped, warnings, indexing, incompleteThroughMs, info } = normalized;
      okSources.add(source);
      if (signals) {
        if (signals.sources.has(source)) magpie.sources.add(source);
        for (const bucketStart of signals.ledgerWindowStarts ?? []) {
          magpie.ledgerWindows.add(windowKey({ source, bucketStart }));
        }
        for (const b of signals.pending) if (b.source === source) magpie.pending.push(b);
        for (const b of signals.tooLong) if (b.source === source) magpie.tooLong.push(b);
        magpie.failed ||= signals.failed;
        magpie.incomplete ||= signals.incomplete;
      }
      if (guard && (skipped || indexing || incompleteThroughMs != null)) {
        // #282 bounds omitted reads independently of unfinished index work.
        // A skipped optional store freezes pruning but not healthy DB rows.
        incomplete.set(source, {
          readThrough: skipped && !normalized.optionalStoresSkipped && !indexing ? Infinity : incompleteThroughMs,
          indexThrough: indexing ? (skipped ? Infinity : normalized.windowCoverage?.completeAfterMs ?? Infinity) : undefined,
          retainMissing: skipped || !!indexing,
        });
      }
      let buckets = normalized.buckets;
      // A fork can replay calls later than the unreadable parent's mtime.
      // Map its windows exactly as for upload, including hidden projects.
      if (source === 'codex' && result.unresolvedReplays) {
        for (const replay of result.unresolvedReplays) {
          const project = uploadProject ? replay.project : 'unknown';
          for (const bucketStart of replay.bucketStarts) {
            replayWindows.push({ source, project: bucketProject(project), hostname: host, bucketStart });
          }
          if (replay.sessionHash) replaySessions.add(sessionKey({ source, sessionHash: replay.sessionHash }));
          for (const bucketStart of replay.activityStarts) {
            replayActivity.add(activityKey({ source, project, hostname: host, bucketStart }));
          }
        }
      }
      if (source === 'cursor' && buckets.length) {
        cursorWindowSources = result.windowSources ?? cursorWindowSources;
        buckets = cursorBucketsForUpload(buckets, cursorWindowSources, state.buckets);
        const held = normalized.buckets.length - buckets.length;
        if (held) warnings.push(`cursor: 保留已上传窗口的明细来源，本次跳过另一来源的 ${held} 个用量桶。`);
      }
      // The history keeps counts and fixed warning codes only; the warning
      // text (paths, exception messages) stays on stderr below.
      record.noteParser(source, {
        buckets: buckets.length,
        sessions: sessions.length,
        skipped,
        indexing,
        warnings: countWarningCodes(warnings),
      });
      if (indexing) {
        parserProgress.push({ source, ...indexing });
      }
      if (info) parserInfos.push({ source, info });
      // Parser warnings always reach stderr, including quiet (daemon) runs: the
      // daemon log is the only trail a background failure leaves. Cursor's fetch
      // soft-skip used to be filtered out here to keep that log tidy, which made
      // a permanently failing export indistinguishable from a healthy one -- the
      // tool still listed as "installed" while it had never uploaded a byte.
      // The one exception is a hold that has not changed since the last sync
      // (Kiro, #294): already said, and still counted in the history above.
      const alreadySaid = state.parserMeta?.[source]?.withheld;
      for (const message of warnings) {
        if (message === alreadySaid) continue;
        process.stderr.write(`${dim(`  ${message}`)}\n`);
      }
      // A parser may downgrade a transient error (Cursor network timeout) to a
      // warning instead of throwing. Its empty result is not proof that its prior
      // data disappeared, so it must not be pruned this run. Nor is the result
      // of one still indexing (Codex uploads what it has read exactly and
      // reports `indexing` until it has read the rest): what it left out is
      // still there and still uploaded.
      if (!skipped && !indexing) completeSources.add(source);
      // A partial sum can overwrite a live hash. A skip or unfinished index
      // can omit any window, even when a separate file failure has a bound.
      if (MAGPIE_SOURCES.has(source)) {
        if (skipped || indexing) incompleteThrough.set(source, Infinity);
        else if (incompleteThroughMs != null) incompleteThrough.set(source, incompleteThroughMs);
      }
      for (const bucket of buckets) allBuckets.push(bucket);
      for (const session of sessions) allSessions.push(session);
      if (buckets.length > 0 || sessions.length > 0) {
        parserResults.push({ source, buckets: buckets.length, sessions: sessions.length });
      }
    }
    // Compare the same keys and sums even when only cached privacy is
    // available. Cloud parsers such as Cursor supply their own hostname.
    for (const b of allBuckets) if (!b.hostname) b.hostname = host;
    for (const s of allSessions) if (!s.hostname) s.hostname = host;
    if (!uploadProject) {
      for (const b of allBuckets) b.project = 'unknown';
      for (const s of allSessions) s.project = 'unknown';
      allBuckets = reaggregateHiddenProjectBuckets(allBuckets);
    }

    // Cached privacy says nothing about enrollment. Exclude these sources
    // before either pruning path, even when the parser returned no rows.
    const hasWindowSources = [...okSources].some(guardSource);
    if (!confirmedSettings && hasWindowSources) {
      const { sources: held, ordinary, changed } = deferWindowSources(allBuckets, state, host, magpie);
      for (const source of held) {
        okSources.delete(source);
        completeSources.delete(source);
      }
      allBuckets = ordinary;
      for (const unit of changed) noteWindow(unit, { code: 'invalid_settings' });
      allSessions = allSessions.filter(s => !held.has(s.source));
      parserInfos = parserInfos.filter(info => !held.has(info.source));
      magpie.pending = magpie.pending.filter(b => !held.has(b.source));
    }
    // Saved before any upload, so a sync a desktop app kills at its 120s
    // timeout still leaves this pass's per-tool counts and index progress.
    record.notePassDone(parserOutcomes.map(({ source }) => source));
    record.flush();
    const noteHeld = sources => {
      if (rebuildMagpie && sources.some(source => MAGPIE_SOURCES.has(source))) rebuildIncomplete = true;
      sources.forEach(source => record.noteWarning(source, 'upload_withheld'));
    };
    if (rebuildMagpie && parserOutcomes.some(({ source, result }) => MAGPIE_SOURCES.has(source)
      && (!completeSources.has(source) || result.incompleteThroughMs != null || result.unresolvedReplays?.length))) {
      rebuildIncomplete = true;
    }

    const magpieInPass = [...okSources].some(source => MAGPIE_SOURCES.has(source));
    const planMagpie = (buckets, options) => (magpieInPass
      ? planMagpieMigration(buckets, state, { ...options, okSources, incompleteThrough, replayWindows })
      : { buckets, preserveBuckets: new Set(), withheld: [] });

    const guardInPass = guard && hasWindowSources;
    const guardPending = guardInPass && (replayWindows.length || magpie.pending.length
      || magpie.tooLong.length || magpie.incomplete || incomplete.size || rebuildMagpie || state.windowRetries);
    if (!guardPending && allBuckets.length === 0 && allSessions.length === 0) {
      // Successful parsers emitted no live items. Prune their old keys even on
      // this fast path; otherwise deleting the final local log would leave dead
      // state entries forever. Failed-parser sources remain protected.
      announceIdentityChange();
      const size = () => Object.keys(state.buckets).length + Object.keys(state.sessions).length
        + Object.keys(state.activity ?? {}).length;
      const before = size();
      const magpiePlan = planMagpie([], magpie);
      noteHeld(reportMagpieWithheld(magpiePlan));
      pruneState(state, magpiePlan.preserveBuckets, replaySessions, completeSources, activityEnabled ? replayActivity : undefined);
      const pruned = before - size();
      for (const { source, code } of reportParserInfoChanges(state, parserInfos)) record.noteWarning(source, code);
      const metaChanged = recordParserInfos(state, parserInfos);
      if (pruned > 0 || metaChanged) commitState();
      if (!quiet && parserProgress.length > 0) {
        for (const p of parserProgress) {
          console.log(dim(`  ${p.source}: 正在建立本地索引 ${p.completed}/${p.total}（下次同步继续）`));
        }
      } else if (!quiet && final) {
        if (uploadedAnything()) printDashboardLink();
        else console.log(dim('暂无新数据。'));
      }
      return 0;
    }

    if (!quiet && parserResults.length > 0) {
      for (const p of parserResults) {
        const parts = [];
        if (p.buckets > 0) parts.push(`${p.buckets} buckets`);
        if (p.sessions > 0) parts.push(`${p.sessions} sessions`);
        console.log(`  ${dim(p.source.padEnd(14))}${parts.join(' · ')}`);
      }
    }
    if (!quiet && parserProgress.length > 0) {
      for (const p of parserProgress) {
        console.log(dim(`  ${p.source}: 正在建立本地索引 ${p.completed}/${p.total}（下次同步继续）`));
      }
    }

    if (!quiet && !projectNoticeShown) {
      projectNoticeShown = true;
      if (uploadProject) {
        console.log(dim('  项目名: 上传（可在 Web 设置中关闭）'));
      } else {
        console.log(dim('  项目名: 已隐藏'));
      }
    }

    // Incremental upload diff: parsers above emit a complete view of live local
    // data (Codex may assemble that view from its disposable parser cache). Here
    // we drop anything whose content matches what we already uploaded, so only
    // new/changed items go over the network. A quiet machine sends zero bytes;
    // an active one sends just the current 30-min bucket.
    // Missing/corrupt state.json => empty maps => one-time full upload, then
    // incremental forever after.
    announceIdentityChange();
    for (const { source, code } of reportParserInfoChanges(state, parserInfos)) record.noteWarning(source, code);
    if (rebuildMagpie && !guard && (magpie.ledgerWindows.size || magpie.incomplete)) {
      allBuckets = allBuckets.filter(b => {
        const key = windowKey(b);
        if (!magpie.ledgerWindows.has(key) && !(magpie.incomplete && magpie.sources.has(b.source))) return true;
        noteWindow({ source: b.source, key }, { code: 'ledger_unavailable' });
        completeSources.delete(b.source);
        return false;
      });
    }
    const plan = planWindows(allBuckets, state, guardInPass ? guard : null,
      { host, magpie, okSources, incomplete, replayWindows });
    const magpiePlan = planMagpie(plan.ordinary, {
      ...magpie,
      guardedSources: plan.sources,
      archiveMoves,
      pending: magpie.pending.map(b => ({ ...b, hostname: host, project: uploadProject ? b.project : 'unknown' })),
    });
    allBuckets = magpiePlan.buckets;
    noteHeld(reportMagpieWithheld(magpiePlan));
    let migration;
    try {
      migration = planKikiMigration(allBuckets, allSessions, state, config.kikiStartAt);
    } catch (err) {
      process.stderr.write(`${dim(`  kiki: ${err.message}`)}\n`);
      migration = planKikiMigration(allBuckets, allSessions, state);
      migration.buckets = migration.buckets.filter(b => b.source !== 'kiki');
      migration.sessions = migration.sessions.filter(s => s.source !== 'kiki');
      // The invalid cut drops every Kiki row regardless of what the fallback
      // plan did; report that as withheld so the diagnostic is not silent.
      const droppedBuckets = allBuckets.filter(b => b.source === 'kiki');
      const droppedSessions = allSessions.filter(s => s.source === 'kiki');
      const droppedRange = bucketStartRange(droppedBuckets);
      migration.withheld = {
        buckets: droppedBuckets.length,
        sessions: droppedSessions.length,
        totalTokens: droppedBuckets.reduce((sum, b) => sum + (Number(b.totalTokens) || 0), 0),
        earliest: droppedRange.earliest,
        latest: droppedRange.latest,
      };
      completeSources.delete('kiki');
    }
    if (migration.blocked) {
      completeSources.delete('kiki');
      record.noteWarning('kiki', 'upload_withheld');
      process.stderr.write(`${dim('  kiki: 历史与 kimi-code 同步记录重叠，暂停 Kiki 上传以避免双计。请保留 state.json，停用旧兼容采集器并按 README 迁移，显式设置 config set kikiStartAt <UTC半小时切点>。')}\n`);
    }
    // A cut (or the guard) withholds real Kiki history and freezes legacy
    // kimi-code rows; neither is silent, even in quiet/daemon runs. The user
    // learns the counts and time range, and both ways out: set a verified cut, or
    // clear the guard when they know no compatibility collector ever ran.
    const withheld = migration.withheld;
    if (withheld.buckets > 0 || withheld.sessions > 0
      || migration.frozenBuckets > 0 || migration.frozenSessions > 0) {
      const parts = [];
      if (withheld.buckets > 0 || withheld.sessions > 0) {
        const range = withheld.earliest ? `，时间范围 ${withheld.earliest} 至 ${withheld.latest}` : '';
        parts.push(`本次未上传 ${withheld.buckets} 个桶 / ${withheld.sessions} 个会话（${withheld.totalTokens} tokens${range}）`);
      }
      if (migration.frozenBuckets > 0 || migration.frozenSessions > 0) {
        parts.push(`已冻结 ${migration.frozenBuckets} 个旧 kimi-code 桶 / ${migration.frozenSessions} 个会话，其增长不再上传（服务端记录会停留在旧值）`);
      }
      record.noteWarning('kiki', 'upload_withheld');
      process.stderr.write(`${dim(`  kiki: ${parts.join('；')}。若这段历史应归入 Kiki，请设置切点 config set kikiStartAt <UTC半小时切点>；若确认从未运行过兼容采集器，可用 config set kikiStartAt none 解除保护。`)}\n`);
    }
    allBuckets = migration.buckets;
    const uploadSessions = migration.sessions;
    const activityRows = activityEnabled ? buildActivityRows(uploadSessions, completeSources) : [];
    const changedBuckets = [];
    const changedSessions = [];
    const changedActivity = [];
    const liveBucketKeys = new Set([...plan.preserve, ...magpiePlan.preserveBuckets, ...migration.preserveBuckets]);
    const liveSessionKeys = new Set([...migration.preserveSessions, ...replaySessions]);
    const liveActivityKeys = activityEnabled ? new Set(replayActivity) : undefined;
    // key -> hash, committed to state only after the owning batch's upload
    // succeeds (a failed batch re-sends next sync — no silent gap).
    const pendingBucketState = new Map();
    const pendingSessionState = new Map();
    const pendingActivityState = new Map();
    if (!state.activity) state.activity = {};

    for (const b of allBuckets) {
      const key = bucketKey(b);
      const hash = bucketHash(b);
      const origin = b.source === 'cursor' && cursorWindowSources.get(b.bucketStart);
      const h = origin ? `${origin}:${hash}` : hash;
      liveBucketKeys.add(key);
      if (migration.preserveBuckets.has(key) || state.buckets[key] === h) continue;
      changedBuckets.push(b);
      pendingBucketState.set(key, h);
    }
    for (const s of uploadSessions) {
      const key = sessionKey(s);
      const h = sessionHash(s);
      liveSessionKeys.add(key);
      if (migration.preserveSessions.has(key) || state.sessions[key] === h) continue;
      changedSessions.push(withoutActivity(s));
      pendingSessionState.set(key, h);
    }
    for (const a of activityRows) {
      const key = activityKey(a);
      const h = activityHash(a);
      liveActivityKeys.add(key);
      if (replayActivity.has(key) || state.activity[key] === h) continue;
      changedActivity.push(a);
      pendingActivityState.set(key, h);
    }

    // Parser info is written into state.parserMeta only once every item its
    // source changed this run is committed (see recordParserInfos), and in the
    // same save as the last of those hashes. "Committed" follows the hash rule
    // below exactly: a 200 whose `dropped.unknownSources` names the source
    // leaves its hashes -- and so its info -- uncommitted for a retry; items
    // dropped for other reasons (unknown model, implausible) are committed
    // like any accepted item, since resending cannot change the answer.
    // Sources with nothing to send record their info right away.
    const unsentBySource = new Map();
    const noteUnsent = (id) => {
      const source = id.slice(2, id.indexOf('|'));
      if (!unsentBySource.has(source)) unsentBySource.set(source, new Set());
      unsentBySource.get(source).add(id);
    };
    for (const key of pendingBucketState.keys()) noteUnsent(`b:${key}`);
    for (const key of pendingSessionState.keys()) noteUnsent(`s:${key}`);
    for (const key of pendingActivityState.keys()) noteUnsent(`a:${key}`);
    for (const unit of plan.send) noteUnsent('w:' + unit.key);
    for (const unit of plan.held) noteUnsent('w:' + unit.key);
    const heldInfos = new Map(parserInfos
      .filter(({ source }) => unsentBySource.has(source))
      .map(item => [item.source, item]));
    const metaChanged = recordParserInfos(
      state,
      parserInfos.filter(({ source }) => !unsentBySource.has(source)),
    );
    const markCommitted = (id) => {
      const source = id.slice(2, id.indexOf('|'));
      const unsent = unsentBySource.get(source);
      if (!unsent || !unsent.delete(id) || unsent.size > 0) return;
      const held = heldInfos.get(source);
      if (held) recordParserInfos(state, [held]);
    };


    // Drop entries the parsers no longer emit (deleted logs) so state.json can't
    // grow forever. Done by liveness, never by age — an old bucket's hash never
    // changes, so keeping it is exactly what prevents re-uploading it.
    //
    // Persist the pruned state unconditionally and immediately: removing dead
    // keys is independent of whether anything uploads, so it must NOT be coupled
    // to upload success. If we deferred this to the batch loop, a first-batch
    // failure would throw before any saveState and the prune would be lost.
    const stateSize = () => Object.keys(state.buckets).length + Object.keys(state.sessions).length
      + Object.keys(state.activity).length;
    const before = stateSize();
    // A legacy upload can race another collector's enrollment. Keep the
    // pre-prune values of renamed keys available for a 409 receipt.
    const legacyChanges = new Set(changedBuckets.filter(b => guardSource(b.source)).map(windowKey));
    const retired = new Map();
    if (legacyChanges.size) {
      for (const key of Object.keys(state.buckets)) {
        if (liveBucketKeys.has(key)) continue;
        const b = splitBucketKey(key);
        if (b.hostname !== host) continue;
        const id = windowKey(b);
        if (!legacyChanges.has(id)) continue;
        if (!retired.has(id)) retired.set(id, []);
        retired.get(id).push([key, state.buckets[key]]);
      }
    }
    // Kiro's confirmed hashes also record the target's billing unit (IDE
    // credits vs CLI tokens). If rotation replaces every key, losing the last
    // one before ingest succeeds would make the next sync choose a unit anew.
    let kiroBasisKey;
    if (completeSources.has('kiro') && changedBuckets.some(b => b.source === 'kiro')) {
      const previous = Object.keys(state.buckets).filter(k => k.startsWith('kiro|'));
      if (previous.length && !previous.some(k => liveBucketKeys.has(k))) {
        kiroBasisKey = previous.find(k => k.startsWith('kiro|kiro-credits|')) ?? previous[0];
        liveBucketKeys.add(kiroBasisKey);
      }
    }
    pruneState(state, liveBucketKeys, liveSessionKeys, completeSources, liveActivityKeys);
    const pruned = before - stateSize();
    if (pruned > 0 || metaChanged || plan.retriesPruned) commitState();

    if (changedBuckets.length === 0 && changedSessions.length === 0 && changedActivity.length === 0
      && !plan.send.length && !plan.held.length) {
      if (!quiet && final) {
        if (uploadedAnything()) printDashboardLink();
        else console.log(dim('无新增数据。'));
      }
      return 0;
    }

    const allBucketsToSend = changedBuckets;
    const allSessionsToSend = changedSessions;
    const allActivityToSend = changedActivity;
    // Set when the server answered a batch without acknowledging model-time
    // rows: they are then neither committed nor sent again this sync.
    let activityUnacknowledged = false;
    let totalActivitySynced = 0;

    let totalIngested = 0;
    let totalSessionsSynced = 0;
    let totalDroppedBuckets = 0;
    let totalDroppedUnknownModels = 0;
    let totalDroppedImplausible = 0;
    let totalProtectedBuckets = 0;
    let totalRejectedBuckets = 0;
    const rejectedSources = new Set();
    const droppedSources = new Set();
    // One syncId per runSync, shared by both passes.
    syncClient ??= createSyncClient({
      defaultSurface: surface,
      hostname: host,
      // Declared on every batch; undefined (no Codex in this sync) sends nothing.
      codexUltrafastStartAt: codexUltrafast.hold ? undefined : codexUltrafast.startAt,
    });
    const batches = buildBatches({
      buckets: changedBuckets, sessions: changedSessions, activity: changedActivity, client: syncClient, guard, plan,
      bucketSize: BATCH_SIZE, sessionSize: SESSION_BATCH_SIZE, activitySize: ACTIVITY_BATCH_SIZE,
    });
    for (const unit of plan.held) noteWindow(unit, unit);
    const totalBatches = batches.length;
    if (!totalBatches) return 0;
    // The server marks a sync complete on its last batch. Reserve one slot
    // while Cursor is still reading, then use the actual total in pass two.
    const batchCount = batchesSent + totalBatches + (final ? 0 : 1);
    const passStart = batchesSent;
    const guardRows = batches.reduce((n, b) => n + b.units.reduce((sum, u) => sum + u.size, 0), 0);

    // Say up front how much is about to go up. A first sync (or one that
    // backfills after a parser was broken) can be thousands of batches, and with
    // only a per-batch progress line the user cannot tell a long upload from a
    // hung one -- which is exactly how a silently failing parser stayed hidden.
    if (!quiet) {
      const pending = [`${allBucketsToSend.length + guardRows} buckets`];
      if (allSessionsToSend.length > 0) pending.push(`${allSessionsToSend.length} sessions`);
      if (allActivityToSend.length > 0) pending.push(`${allActivityToSend.length} activity`);
      const batchNote = totalBatches > 1 ? `，分 ${totalBatches} 批` : '';
      console.log(dim(`  待上传 ${pending.join(' · ')}${batchNote}`));
    }

    let uploadedBytes = 0;
    const uploadStartedAt = Date.now();

    try {
      for (let batchIdx = 0; batchIdx < totalBatches; batchIdx++) {
        const { buckets: batch, sessions: batchSessions, activity, windowGuard, units } = batches[batchIdx];
        const batchActivity = activityUnacknowledged ? [] : activity;
        // Batches that were there only for rows the server has stopped
        // acknowledging carry nothing left to send.
        if (!units.length && batch.length === 0 && batchSessions.length === 0 && batchActivity.length === 0) continue;
        const batchNum = batchIdx + 1;
        const prefix = totalBatches > 1 ? `  ${dim(`[${batchNum}/${totalBatches}]`)} 上传中 ` : '  上传中 ';

        // Only measured batches feed the estimate, so the first batch shows no
        // ETA rather than a made-up one.
        const remaining = estimateRemainingSeconds({
          elapsedMs: Date.now() - uploadStartedAt,
          doneBatches: batchIdx,
          totalBatches,
        });
        const etaNote = remaining === null ? '' : ` · 预计还需 ${formatDuration(remaining)}`;

        // A closing pass keeps each batch's planned index, so its last batch
        // still closes the sync if an activity batch was skipped; a single pass
        // (passStart 0) sends exactly what it did before. The first of two
        // passes numbers what it sent, and the next pass continues from there.
        const batchIndex = final ? passStart + batchIdx : batchesSent;
        let batchBytes = 0;
        stopIfSuperseded();
        const result = await ingest(apiUrl, config.apiKey, batch, {
          client: forBatch(syncClient, batchIndex, batchCount),
          windowGuard,
          onProgress(sent, total) {
            batchBytes = total;
            const pct = Math.round((sent / total) * 100);
            process.stdout.write(`\r${prefix}${dim(`${formatBytes(sent)}/${formatBytes(total)} (${pct}%)${etaNote}`)}\x1b[K`);
          },
        }, batchSessions.length > 0 ? batchSessions : undefined,
        batchActivity.length > 0 ? batchActivity : undefined).catch(err => {
          for (const unit of units) noteWindow(unit, { code: err.guardCode || 'upload_failed' });
          throw err;
        });
        batchesSent++;
        uploadedBytes += batchBytes;
        totalIngested += result.ingested ?? batch.length;
        totalSessionsSynced += result.sessions ?? 0;
        uploadedSoFar.buckets += result.ingested ?? batch.length;
        uploadedSoFar.sessions += result.sessions ?? 0;
        const batchUnknownSources = new Set(result.dropped?.unknownSources || []);
        // The server refused rows of these sources because this sync's Codex
        // Ultrafast cut is not the one it has registered (another collector
        // registered it meanwhile, or a reset rewound it). Nothing of theirs
        // from this batch is recorded as uploaded; the next sync reads the cut
        // again and re-sends them in the matching format.
        const batchRejectedSources = new Set(result.rejected?.sources || []);
        if (batchRejectedSources.size > 0) {
          totalRejectedBuckets += Number(result.rejected.buckets) || 0;
          for (const s of batchRejectedSources) rejectedSources.add(s);
        }
        if (result.dropped) {
          totalDroppedBuckets += Number(result.dropped.buckets) || 0;
          totalDroppedUnknownModels += Number(result.dropped.unknownModels) || 0;
          totalDroppedImplausible += Number(result.dropped.implausible) || 0;
          for (const s of result.dropped.unknownSources || []) droppedSources.add(s);
        }
        totalProtectedBuckets += Number(result.protected?.buckets) || 0;

        // Commit only hashes from this successful batch. Persist before starting
        // the next batch: if a later upload fails or the process exits abruptly,
        // the next sync retries only the uncommitted suffix.
        let batchStateChanged = false;
        if (windowGuard) {
          const confirmed = receipts(windowGuard, result.windowGuard);
          for (const unit of units) {
            const decision = confirmed?.get(unit.key) ?? { status: 'held', code: 'invalid_receipt' };
            const retained = isRetainedHistory(decision);
            noteWindow(unit, retained ? { status: 'retainedHistory' } : decision);
            const names = unit.source === 'codex' ? codexGroupNames.get(unit.time) : undefined;
            if (commitWindow(state, unit, decision, names)) batchStateChanged = true;
            if (decision.status === 'accepted' || retained) markCommitted('w:' + unit.key);
          }
        }
        for (const b of batch) {
          // The 409 gives a count, not the refused source names. Keep every
          // possible legacy write pending. Other sources still committed.
          if (result.code === 'window_guard_required' && guardSource(b.source)) {
            const id = windowKey(b);
            for (const [key, hash] of retired.get(id) || []) {
              state.buckets[key] = hash;
              batchStateChanged = true;
            }
            noteWindow({ source: b.source, key: id }, { code: result.code });
            continue;
          }
          // A source unknown to an older backend may become valid after deploy.
          // Leave those hashes uncommitted so the next sync retries them instead
          // of turning a temporary release-order mismatch into permanent loss.
          if (batchUnknownSources.has(b.source)) {
            record.noteServerDropped(b.source, 1);
            continue;
          }
          if (batchRejectedSources.has(b.source)) continue;
          const key = bucketKey(b);
          const entry = pendingBucketState.get(key);
          if (entry) {
            state.buckets[key] = entry;
            if (b.source === 'kiro' && kiroBasisKey) {
              // Retire the old key in the same durable save as its replacement.
              delete state.buckets[kiroBasisKey];
              kiroBasisKey = undefined;
            }
            batchStateChanged = true;
            markCommitted(`b:${key}`);
          }
        }
        for (const s of batchSessions) {
          // Same uncommitted-on-drop rule as buckets: a session the backend
          // rejected for an unknown source must be retried on the next sync
          // rather than permanently lost.
          if (batchUnknownSources.has(s.source)) continue;
          const key = sessionKey(s);
          const entry = pendingSessionState.get(key);
          if (entry) {
            state.sessions[key] = entry;
            batchStateChanged = true;
            markCommitted(`s:${key}`);
          }
        }
        if (batchActivity.length > 0) {
          if (typeof result.activity === 'number') {
            totalActivitySynced += result.activity;
            for (const a of batchActivity) {
              if (batchUnknownSources.has(a.source)) continue;
              const key = activityKey(a);
              const entry = pendingActivityState.get(key);
              if (entry) {
                state.activity[key] = entry;
                batchStateChanged = true;
                markCommitted(`a:${key}`);
              }
            }
          } else {
            // A server that does not know the rows ignores them. Leave them
            // uncommitted for a later sync and stop sending them now.
            activityUnacknowledged = true;
          }
        }
        if (batchStateChanged) commitState();
        // Same moment the batch is committed to state.json: if a desktop app
        // kills the process later (its 120s timeout while Cursor is still
        // exporting), the history still shows what reached the server, and
        // the entry stays unfinished.
        record.flush();
      }

      if (totalBatches > 1 || allBucketsToSend.length > 0 || guardRows > 0) {
        process.stdout.write('\r\x1b[K');
      }
      const syncParts = [`${totalIngested} buckets`];
      if (totalSessionsSynced > 0) syncParts.push(`${totalSessionsSynced} sessions`);
      if (totalActivitySynced > 0) syncParts.push(`${totalActivitySynced} activity`);
      console.log(success(`已同步 ${syncParts.join(' · ')}`));
      if (!quiet && uploadedBytes > 0) {
        const elapsed = (Date.now() - uploadStartedAt) / 1000;
        console.log(dim(`  上传 ${formatBytes(uploadedBytes)}（已压缩），用时 ${formatDuration(elapsed)}`));
      }

      if (totalDroppedBuckets > 0) {
        const reasons = [];
        if (droppedSources.size > 0) {
          reasons.push(`服务端未收录的 source: ${Array.from(droppedSources).sort().join(', ')}`);
        }
        if (totalDroppedUnknownModels > 0) reasons.push(`模型未知: ${totalDroppedUnknownModels}`);
        if (totalDroppedImplausible > 0) reasons.push(`超出合理范围: ${totalDroppedImplausible}`);
        if (reasons.length === 0) reasons.push('服务端拒绝');
        console.log(dim(`  ${totalDroppedBuckets} buckets dropped (${reasons.join('；')})`));
      }

      if (totalProtectedBuckets > 0) {
        console.log(dim(`  服务端保留了 ${totalProtectedBuckets} 个更大的已有 bucket（本次较小快照未覆盖）`));
      }

      // stderr, quiet runs included: the daemon log is the only trail.
      if (totalRejectedBuckets > 0) {
        for (const source of rejectedSources) record.noteWarning(source, 'upload_withheld');
        process.stderr.write(`${dim(`  ${[...rejectedSources].sort().join(', ')}: 服务端登记的 Ultrafast 档位起点与本次同步不一致，${totalRejectedBuckets} 个 bucket 未上传，下次同步按新起点自动重传。`)}\n`);
      }

      if (!quiet && totalSessionsSynced > 0) {
        const totalActive = allSessionsToSend.reduce((s, x) => s + x.activeSeconds, 0);
        const totalDuration = allSessionsToSend.reduce((s, x) => s + x.durationSeconds, 0);
        const totalMsgs = allSessionsToSend.reduce((s, x) => s + x.messageCount, 0);
        console.log(dim(`  活跃 ${formatDuration(totalActive)} / 总时长 ${formatDuration(totalDuration)} · ${totalMsgs} 条消息`));
      }

      if (!quiet && final) printDashboardLink();

      return totalIngested;
    } catch (err) {
      if (err.code === 'CONFIG_CHANGED') throw err; // already reported
      // Every failure line says what this runSync already delivered (both
      // passes, buckets and sessions): when only the slow source's pass fails,
      // the other tools did reach the server. It goes to stderr on one line,
      // because the Windows app shows the last error line of stderr.
      if (err.message === 'UNAUTHORIZED') {
        const keyHint = 'API Key 无效，请运行 `npx @vibe-cafe/vibe-usage init` 重新配置。';
        console.error(failure(uploadedAnything() ? `${partialLabel()}: ${keyHint}` : keyHint));
        record.finish({ failure: { code: 'unauthorized' } });
        if (throws) throw err;
        process.exit(1);
      }
      const detail = [err.message, windowNotice()].filter(Boolean).join('，');
      console.error(failure((uploadedAnything() ? partialLabel() : '同步失败') + ': ' + detail));
      // Only the category (and an HTTP status number) is recorded, never the
      // message: it carries the server's response body.
      record.finish({ failure: syncFailureFromError(err) });
      if (throws) throw err;
      process.exit(1);
    }
  }
}
