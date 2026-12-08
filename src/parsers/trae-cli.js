import { createReadStream, readdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { basename, join } from 'node:path';
import { findTraeCliDataDirs } from '../tools.js';
import { aggregateToBuckets, extractSessions } from './aggregate.js';
import { readJsonSafe, projectFromCwd, projectFromPath, toCount } from './fs-utils.js';

// Trae writes each LLM call as several nested spans that share one session-level
// traceID and copy the same usage onto every layer:
//   model.stream.eino  (authoritative: includes reasoning tokens)
//   model.real_call    (duplicate)
//   model.call         (duplicate)
// model.generate is a separate failover call (different model), not a duplicate.
// Counting every layer would 3x; merging by traceID with max() collapses a
// whole session of sequential calls into a single request. Keep one unique
// layer per call, then SUM.
const PRIMARY_LLM_CATEGORY = 'model.stream.eino';
const FAILOVER_LLM_CATEGORY = 'model.generate';
const FALLBACK_LLM_CATEGORIES = ['model.real_call', 'model.call'];

function tagMapFrom(tags) {
  const tagMap = {};
  if (!Array.isArray(tags)) return tagMap;
  for (const t of tags) {
    if (t && typeof t === 'object' && t.key) tagMap[t.key] = t.value;
  }
  return tagMap;
}

function spanCategory(tagMap) {
  return typeof tagMap['span.category'] === 'string' ? tagMap['span.category'] : '';
}

function usageFromTagMap(tagMap) {
  const inputTokens = Math.max(0, Number(tagMap['usage.input_tokens']) || 0);
  const outputTokens = Math.max(0, Number(tagMap['usage.output_tokens']) || 0);
  const cacheReadTokens = Math.max(0, Number(tagMap['usage.cache_read_tokens']) || 0);
  const reasoningTokens = Math.max(0, Number(tagMap['usage.reasoning_tokens']) || 0);
  return { inputTokens, outputTokens, cacheReadTokens, reasoningTokens };
}

function hasUsage(usage) {
  return usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.reasoningTokens > 0;
}

/**
 * Pick the unique LLM-call spans from a session's traces.
 * Prefer model.stream.eino (+ model.generate failovers). If a session has no
 * primary layer (older traces), fall back to model.real_call, then model.call.
 * @param {{category: string, usage: object, model: string|null, startTime: number}[]} spans
 */
export function selectTraeUsageSpans(spans) {
  const withUsage = spans.filter((s) => hasUsage(s.usage));
  const primary = withUsage.filter((s) => s.category === PRIMARY_LLM_CATEGORY);
  const failover = withUsage.filter((s) => s.category === FAILOVER_LLM_CATEGORY);
  if (primary.length > 0 || failover.length > 0) return primary.concat(failover);
  for (const cat of FALLBACK_LLM_CATEGORIES) {
    const subset = withUsage.filter((s) => s.category === cat);
    if (subset.length > 0) return subset;
  }
  return withUsage;
}

/** Stream a JSONL file line by line, ignoring malformed lines. */
export async function forEachJsonl(path, onObj, { optional = true } = {}) {
  const stream = createReadStream(path, { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (obj && typeof obj === 'object') onObj(obj);
    }
  } catch (error) {
    if (!optional || error.code !== 'ENOENT') throw error;
  } finally {
    lines.close();
    stream.destroy();
  }
}

function listDirectory(path, { optional = false } = {}) {
  try {
    return readdirSync(path, { withFileTypes: true });
  } catch (error) {
    if (optional && error.code === 'ENOENT') return [];
    throw error;
  }
}

const DATE_DIRECTORY = [/^\d{4}$/, /^\d{2}$/, /^\d{2}$/];

function* rolloutFiles(dir, children, depth = 0) {
  for (const child of children) {
    const path = join(dir, child.name);
    if (child.isFile() && child.name.startsWith('rollout-') && child.name.endsWith('.jsonl')) {
      yield path;
    } else if (child.isDirectory() && DATE_DIRECTORY[depth]?.test(child.name)) {
      yield* rolloutFiles(path, listDirectory(path), depth + 1);
    }
  }
}

function rolloutEntry(timestamp, model, project, usage) {
  if (typeof timestamp !== 'string' || !usage) return null;
  const date = new Date(timestamp);
  const input = toCount(usage.input_tokens);
  const output = toCount(usage.output_tokens);
  const cachedInput = Math.min(input, toCount(usage.cached_input_tokens));
  const reasoning = Math.min(output, toCount(usage.reasoning_output_tokens));
  if (Number.isNaN(date.getTime()) || input + output === 0) return null;

  return {
    source: 'trae-cli',
    model: typeof model === 'string' && model.trim() ? model : 'trae-unknown',
    project,
    timestamp: date,
    // The rollout counts cache reads inside input and reasoning inside output.
    inputTokens: input - cachedInput,
    outputTokens: output - reasoning,
    cachedInputTokens: cachedInput,
    reasoningOutputTokens: reasoning,
  };
}

function readTotal(usage) {
  const total = usage?.total_tokens;
  return Number.isFinite(total) && total >= 0 ? total : null;
}

function tokenCounts(entry) {
  return [entry.inputTokens, entry.outputTokens, entry.cachedInputTokens, entry.reasoningOutputTokens];
}

function mirrorsNative(previousNative, total, entry) {
  if (!previousNative || !entry || total === 0) return false;
  if (previousNative.total > 0 && total > 0) return total === previousNative.total;
  return tokenCounts(entry).every((value, index) => value === previousNative.counts[index]);
}

function copyKey(threadId, fingerprint) {
  return JSON.stringify([threadId, fingerprint]);
}

async function readRollout(path, nativeRows, displayRows) {
  let sessionId;
  let forkedFromId;
  let hasSessionMeta = false;
  let project = 'unknown';
  let model;
  let previousNative = null;

  await forEachJsonl(path, ({ type, timestamp, payload }) => {
    if (!payload) return;
    if (type === 'session_meta') {
      if (hasSessionMeta) return;
      hasSessionMeta = true;
      sessionId = payload.id || payload.session_id;
      forkedFromId = payload.forked_from_id;
      project = projectFromCwd(payload.cwd);
    } else if (type === 'turn_context') {
      model = payload.model;
    } else if (type === 'token_usage_record') {
      const entry = rolloutEntry(timestamp, payload.model_identity?.model || model, project, payload.usage);
      if (!entry) return;
      const total = readTotal(payload.thread_token_usage);
      const counts = tokenCounts(entry);
      previousNative = { total, counts };
      // Forks can replay the parent's ledger. A subagent has its own rollout
      // and thread ID, even when its payload.session_id names the root.
      if (sessionId && payload.thread_id && payload.thread_id !== sessionId) return;
      const threadId = payload.thread_id || sessionId || basename(path);
      // Response IDs can repeat on separate calls. Match the event itself
      // across live/archive copies, including calls within the same turn.
      const key = JSON.stringify([threadId, timestamp, payload.turn_id, payload.response_id,
        total, entry.model, ...counts]);
      if (!nativeRows.has(key)) nativeRows.set(key, entry);
    } else if (type === 'event_msg' && payload.type === 'token_count') {
      if (sessionId && payload.thread_id && payload.thread_id !== sessionId) return;
      if (typeof timestamp !== 'string') return;
      const timeMs = Date.parse(timestamp);
      if (!Number.isFinite(timeMs)) return;
      const total = readTotal(payload.info?.total_token_usage);
      const entry = rolloutEntry(timestamp, payload.context?.model || model, project, payload.info?.last_token_usage);
      if (!entry && total === null) return;
      const mirrored = mirrorsNative(previousNative, total, entry);
      // Consume the match on the next display observation, including a reset.
      previousNative = null;
      const threadId = payload.thread_id || sessionId || basename(path);
      const fingerprint = JSON.stringify([timeMs, total, entry?.model, ...(entry ? tokenCounts(entry) : [])]);
      const key = copyKey(threadId, fingerprint);
      const existing = displayRows.get(key);
      if (existing) {
        existing.mirrored ||= mirrored;
      } else {
        displayRows.set(key, { threadId, forkedFromId, fingerprint, timeMs, total, entry, mirrored });
      }
    }
  }, { optional: false });
}

function addDisplayUsage(entries, displayRows) {
  const lastTotalByThread = new Map();
  for (const row of [...displayRows.values()].sort((a, b) => a.timeMs - b.timeMs)) {
    const { threadId, forkedFromId, fingerprint, total, entry, mirrored } = row;
    const previous = lastTotalByThread.get(threadId);
    if (total !== null) lastTotalByThread.set(threadId, total);
    // Copied history sets the fork's baseline without contributing usage.
    if (forkedFromId && forkedFromId !== threadId && displayRows.has(copyKey(forkedFromId, fingerprint))) continue;
    // UI bookkeeping can re-emit the last call at the same cumulative total.
    // An explicit zero resets the comparison, even without a usage delta.
    if (entry && !mirrored && total !== 0 && (total === null || total !== previous)) entries.push(entry);
  }
}

async function parseTraeCli() {
  const entries = [];
  const events = [];
  const nativeRows = new Map();
  const displayRows = new Map();

  for (const cacheDir of findTraeCliDataDirs({ includeMissing: true })) {
    const children = listDirectory(cacheDir, { optional: true });
    for (const path of rolloutFiles(cacheDir, children)) {
      await readRollout(path, nativeRows, displayRows);
    }

    for (const child of children) {
      if (!child.isDirectory()) continue;
      const sessionId = child.name;
      const sessionPath = join(cacheDir, sessionId);
      const sessionJson = readJsonSafe(join(sessionPath, 'session.json')) || {};
      const project = projectFromPath(sessionJson.metadata?.cwd);
      const fallbackModel = sessionJson.metadata?.model_name || 'trae-unknown';

      const spans = [];
      await forEachJsonl(join(sessionPath, 'traces.jsonl'), (line) => {
        const tagMap = tagMapFrom(line.tags);
        const usage = usageFromTagMap(tagMap);
        if (!hasUsage(usage)) return;
        const startTime = Number(line.startTime);
        if (!Number.isFinite(startTime) || startTime <= 0) return;
        spans.push({
          category: spanCategory(tagMap),
          model: tagMap['model.name'] || tagMap['semantic.name'] || null,
          startTime,
          usage,
        });
      });

      for (const span of selectTraeUsageSpans(spans)) {
        // Trae startTime is microseconds; Date expects milliseconds.
        const timestamp = new Date(span.startTime / 1000);
        if (Number.isNaN(timestamp.getTime())) continue;
        entries.push({
          source: 'trae-cli',
          model: span.model || fallbackModel,
          project,
          timestamp,
          inputTokens: span.usage.inputTokens,
          outputTokens: span.usage.outputTokens,
          cachedInputTokens: span.usage.cacheReadTokens,
          reasoningOutputTokens: span.usage.reasoningTokens,
        });
      }

      await forEachJsonl(join(sessionPath, 'events.jsonl'), (line) => {
        if (!line.created_at) return;
        const timestamp = new Date(line.created_at);
        if (Number.isNaN(timestamp.getTime())) return;

        if (line.agent_start) {
          events.push({
            sessionId,
            source: 'trae-cli',
            project,
            timestamp,
            role: 'user',
          });
        } else if (line.agent_end || line.tool_call || (line.message && line.message.message?.role === 'assistant')) {
          events.push({
            sessionId,
            source: 'trae-cli',
            project,
            timestamp,
            role: 'assistant',
          });
        }
      });
    }
  }

  for (const entry of nativeRows.values()) entries.push(entry);
  addDisplayUsage(entries, displayRows);

  return {
    buckets: aggregateToBuckets(entries),
    sessions: extractSessions(events),
  };
}

export async function parse() {
  try {
    return await parseTraeCli();
  } catch (error) {
    if (!error.syscall) throw error;
    // A partial snapshot could overwrite complete buckets in the same
    // source and make absent buckets appear deleted to incremental sync.
    return {
      buckets: [],
      sessions: [],
      skipped: true,
      warnings: ['trae-cli: could not read local session logs; skipped this scan'],
    };
  }
}
