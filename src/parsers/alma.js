import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { getAlmaDbPath } from '../tools.js';
import { aggregateToBuckets, roundToHalfHour } from './aggregate.js';
import { toCount } from './fs-utils.js';
import { queryDbJson, sqliteUnavailableError, isSqliteUnavailableError } from './sqlite.js';

export { getAlmaDbPath as resolveAlmaDbPath };

function isAcp(id) {
  return typeof id === 'string' && /(?:^|-)acp$/i.test(id.trim());
}

// Null means the native harness owns this usage, even if the provider was deleted.
export function normalizeAlmaModel(value, providerId, bare = false) {
  const raw = typeof value === 'string' ? value.trim() : '';
  // A plugin provider has three segments. Everything after the provider is
  // the model, including any tag such as the ":20b" in "gpt-oss:20b".
  const plugin = raw.match(/^plugin:[^:]+:[^:]+:/);
  const prefix = plugin?.[0] || (providerId && raw.startsWith(providerId + ':')
    ? providerId + ':' : raw.slice(0, raw.indexOf(':') + 1));
  const suffix = raw.slice(prefix.length).trim();
  const provider = prefix.slice(0, -1);
  if (isAcp(providerId) || isAcp(provider)) return null;
  // Subagent traces normally store the bare model rather than a routed ID.
  if (!plugin && provider !== providerId && (bare || /^\d+(?:\.\d+)?[bm]$/i.test(suffix))) {
    return raw || 'unknown';
  }
  return suffix || 'unknown';
}

const COUNTS = `
  r.input_tokens AS inputTokens, r.output_tokens AS outputTokens,
  r.cached_input_tokens AS cachedInputTokens, r.reasoning_tokens AS reasoningOutputTokens,
  r.cache_write_input_tokens AS cacheWriteInputTokens`;
const WORKSPACE = `
  LEFT JOIN chat_threads t ON t.id = r.thread_id
  LEFT JOIN workspaces w ON w.id = t.workspace_id`;

// Keep all usage reads in one SQLite snapshot. Only the two mirror cases
// need special handling; never return the purpose or surface strings.
function readRows(dbPath) {
  const tables = queryDbJson(dbPath, `
    SELECT name, EXISTS (SELECT 1 FROM pragma_table_info('aux_usage_records')
                         WHERE name = 'provider_id') AS auxProvider,
           EXISTS (SELECT 1 FROM pragma_table_info('agent_op_traces')
                   WHERE name = 'updated_at') AS traceUpdated
    FROM sqlite_master WHERE type = 'table'
      AND name IN ('aux_usage_records', 'agent_op_traces', 'agent_op_trace_steps')
  `);
  const aux = tables.find(t => t.name === 'aux_usage_records');
  const traces = tables.find(t => t.name === 'agent_op_traces');
  const queries = [`
    SELECT 'reply' AS kind, r.message_id AS messageId, NULL AS opId, NULL AS position,
           r.thread_id AS threadId, r.model, r.provider_id AS providerId,
           r.timestamp, NULL AS endedAt, NULL AS updatedAt, ${COUNTS}, w.name AS workspaceName
    FROM usage_records r ${WORKSPACE}`];
  if (aux) {
    queries.push(`
      SELECT CASE r.purpose WHEN 'subagent' THEN 'runTotal' WHEN 'turn' THEN 'turn' ELSE 'aux' END,
             NULL, NULL, NULL, r.thread_id, r.model, ${aux.auxProvider ? 'r.provider_id' : 'NULL'},
             r.timestamp, NULL, NULL, ${COUNTS}, w.name
      FROM aux_usage_records r ${WORKSPACE}`);
  }
  if (traces && tables.some(t => t.name === 'agent_op_trace_steps')) {
    queries.push(`
      SELECT CASE WHEN r.surface = 'subagent' THEN 'run' ELSE 'chat' END,
             r.message_id, r.id, r.rowid, r.thread_id, r.model, r.provider_id,
             r.started_at, r.ended_at, ${traces.traceUpdated ? 'r.updated_at' : 'NULL'}, ${COUNTS}, w.name
      FROM agent_op_traces r ${WORKSPACE}`, `
      SELECT 'step', NULL, r.op_id, NULL, NULL, NULL, NULL,
             r.created_at, NULL, NULL, ${COUNTS}, NULL
      FROM agent_op_trace_steps r`);
  }
  return queryDbJson(dbPath, queries.join('\nUNION ALL\n'));
}

function safeWorkspaceName(value) {
  if (typeof value !== 'string') return 'unknown';
  const normalized = value.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return basename(normalized) || 'unknown';
}

function skippedResult(error) {
  const message = error?.message || String(error);
  let reason = 'database read failed';
  if (/database is locked/i.test(message)) reason = 'database is locked';
  else if (/no such (table|column)/i.test(message)) reason = 'incompatible database schema';
  return {
    buckets: [],
    sessions: [],
    skipped: true,
    warnings: [`alma: cannot read usage database (${reason})`],
  };
}

const COUNT_KEYS = ['inputTokens', 'outputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'reasoningOutputTokens'];

// Compare all five inclusive counts before splitting out cache reads and reasoning.
function remainder(total, part) {
  const rest = {};
  for (const key of COUNT_KEYS) {
    rest[key] = toCount(total[key]) - toCount(part[key]);
    if (rest[key] < 0) return null;
  }
  return rest;
}

function addEntry(entries, source, counts, time) {
  const timestamp = new Date(time);
  if (time == null || Number.isNaN(timestamp.getTime())) return;

  // Alma's AI SDK counts include cache reads and writes in input, reasoning
  // in output. Keep writes in input and apply the floors before aggregation.
  const cachedInputTokens = toCount(counts.cachedInputTokens);
  const reasoningOutputTokens = toCount(counts.reasoningOutputTokens);
  const inputTokens = Math.max(toCount(counts.cacheWriteInputTokens), toCount(counts.inputTokens) - cachedInputTokens);
  const outputTokens = Math.max(0, toCount(counts.outputTokens) - reasoningOutputTokens);
  if (inputTokens + outputTokens + cachedInputTokens + reasoningOutputTokens === 0) return;

  entries.push({
    source: 'alma',
    model: source.model,
    project: safeWorkspaceName(source.workspaceName),
    timestamp,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    reasoningOutputTokens,
  });
}

function groupBy(rows, key) {
  const groups = new Map();
  for (const row of rows) {
    const id = row[key] || '';
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(row);
  }
  return groups;
}

// A resumed run can write several summaries, including a final total.
// Match the run, not a balance of tokens: concurrent runs can share a
// model and a thread. The summary may be written just after the end stamp.
function mirrorsRun(row, runs) {
  const time = Date.parse(row.timestamp);
  return runs.some(run => run.model === row.model && time >= run.startMs && time <= run.endMs + 1000);
}

function hasUsage(row) {
  return COUNT_KEYS.some(key => toCount(row[key]) > 0);
}

// Ingest retains the original buckets. Neither the start nor the end tells
// us where a missing step ran if the operation crossed a half hour.
function fitsOneBucket(startMs, calls, end) {
  const start = roundToHalfHour(startMs).getTime();
  const inBucket = time => time != null && roundToHalfHour(time).getTime() === start;
  return inBucket(end) && calls.every(call => inBucket(call.timestamp));
}

// A retry can reuse a message ID. Empty retries cannot cover a reply.
// Keep all matching active operations, or the latest one for a late save.
function linkReplies(chats, replies) {
  const byId = groupBy(chats.filter(op => op.hasSteps || hasUsage(op)), 'messageId');
  for (const reply of replies) {
    if (!reply.messageId || !reply.model) continue;
    const time = Date.parse(reply.timestamp);
    const matches = byId.get(reply.messageId)?.filter(op =>
      op.threadId === reply.threadId && op.model === reply.model && op.startMs <= time);
    if (!matches?.length) continue;
    const active = matches.filter(op => !op.endedAt || time <= Date.parse(op.endedAt));
    reply.traces = active.length ? active : [matches[0]];
    for (const op of reply.traces) op.hasReply = true;
  }
}

function readTraces(kinds, entries) {
  const steps = groupBy(kinds.get('step') || [], 'opId');
  const chats = kinds.get('chat') || [];
  const ops = chats.concat(kinds.get('run') || []);
  for (const op of ops) {
    op.startMs = Date.parse(op.timestamp);
    op.hasSteps = steps.get(op.opId)?.some(hasUsage);
  }
  chats.sort((a, b) => b.startMs - a.startMs || b.position - a.position);
  linkReplies(chats, kinds.get('reply') || []);
  const runs = [];

  for (const op of ops) {
    if (!op.model) continue;
    const calls = steps.get(op.opId) || [];
    const held = {};
    for (const call of calls) {
      addEntry(entries, op, call, call.timestamp);
      for (const key of COUNT_KEYS) held[key] = (held[key] || 0) + toCount(call[key]);
    }
    // A retained step can bound a pruned prefix even on an open operation.
    // With no steps, prefer the reply and never infer a bucket from the start alone.
    const end = op.endedAt || op.updatedAt || calls.at(-1)?.timestamp;
    const rest = remainder(op, held);
    if (rest && hasUsage(rest) && (op.hasSteps || !op.hasReply) && fitsOneBucket(op.startMs, calls, end)) {
      addEntry(entries, op, rest, end);
    }
    // Withholding the prefix must not let a turn or run summary add it back.
    // Use the full operation for matching unless its counters contradict the steps.
    if (!rest) op.retainedCounts = held;
    if (op.kind === 'run') {
      const counts = op.retainedCounts || op;
      if (!counts.inputTokens && !counts.outputTokens) continue;
      runs.push({
        threadId: op.threadId, model: op.model,
        startMs: op.startMs,
        endMs: Date.parse(end || op.timestamp),
      });
    }
  }

  return { chats: groupBy(chats, 'threadId'), runs: groupBy(runs, 'threadId') };
}

function matchingTurn(row, chats) {
  const time = Date.parse(row.timestamp);
  // A newer chat (even an ACP one) rules out an older open operation.
  const op = chats.get(row.threadId)?.find(chat => chat.startMs <= time);
  if (!op || op.hasReply || op.model !== row.model || row.model === 'unknown') return;
  if (!op.endedAt || time <= Date.parse(op.endedAt)) return op;
  // Cleanup can backdate the end of a steered operation to its last step.
  // Only a reply, not a turn summary, can bridge that gap.
  if (row.kind === 'reply' && (op.hasSteps || hasUsage(op)) && time <= Date.parse(op.updatedAt)) return op;
}

function reconcile(rows) {
  const entries = [];
  for (const row of rows) {
    if (row.kind !== 'step') row.model = normalizeAlmaModel(row.model, row.providerId, row.kind === 'run');
  }
  const kinds = groupBy(rows, 'kind');
  const { chats, runs } = readTraces(kinds, entries);
  for (const row of rows) {
    if (row.kind === 'step' || row.kind === 'run' || row.kind === 'chat') continue;
    if (!row.model || row.traces?.some(op => op.hasSteps)) continue;
    if (row.kind === 'runTotal' && mirrorsRun(row, runs.get(row.threadId || '') || [])) continue;

    let counts = row;
    const untracedReply = row.kind === 'reply' && !row.traces;
    if (row.threadId && (row.kind === 'turn' || untracedReply)) {
      const op = matchingTurn(row, chats);
      if (op) {
        const rest = remainder(row, op.retainedCounts || op);
        // A smaller retry total is already covered. An old reply, however,
        // can be an independent single request rather than a turn total.
        if (!rest && row.kind === 'turn') continue;
        counts = rest || row;
      }
    }
    addEntry(entries, row, counts, row.timestamp);
  }
  return entries;
}

export async function parse() {
  const dbPath = getAlmaDbPath();
  if (!existsSync(dbPath)) return { buckets: [], sessions: [] };

  let rows;
  try {
    rows = readRows(dbPath);
  } catch (error) {
    if (isSqliteUnavailableError(error)) throw sqliteUnavailableError('Alma');
    return skippedResult(error);
  }
  return { buckets: aggregateToBuckets(reconcile(rows)), sessions: [] };
}
