import { readFileSync } from 'node:fs';
import { getQwenpawLedgerPath } from '../qwenpaw-roots.js';
import { aggregateToBuckets } from './aggregate.js';
import { dateFromCindyDay } from './cindy-ledger.js';
import { toCount } from './fs-utils.js';

const SOURCE = 'qwenpaw';
const HOUR_MS = 3_600_000;

function skippedResult(warning) {
  return { buckets: [], sessions: [], skipped: true, warnings: [`qwenpaw: ${warning}，已保留上次同步数据`] };
}

// A POSIX, home, relative, drive or UNC path, or a URL up to its host.
const LOCATION = /^(?:[a-z][a-z\d+.-]*:\/\/[^\\/?#]*|(?:[a-z]:|~|\.\.?)?[\\/])/i;

/**
 * QwenPaw's own guide has vLLM users enter the model's path as its id
 * (v2.3.1 `website/public/docs/models.zh.md:202`). Only the last name of a path
 * or URL may be uploaded: the rest holds user names, directories and hosts.
 */
export function withoutLocation(model) {
  const prefix = LOCATION.exec(model)?.[0];
  if (!prefix) return model;
  let path = model.slice(prefix.length);
  if (prefix.includes('://')) path = path.replace(/[?#].*/s, '');
  return path.split(/[\\/]/).findLast(Boolean) ?? 'unknown';
}

/**
 * Model id of one ledger row. The key is `agent\x1fprovider\x1fmodel` since
 * QwenPaw 2.2.0 and `provider:model` before (the model may itself contain a
 * colon, `ollama:qwen3:8b`). Agent and provider never leave this function: a
 * provider id is user-defined and may name a private endpoint.
 */
function modelName(key, row) {
  let model = typeof row.model_name === 'string' ? row.model_name.trim() : '';
  if (!model) {
    model = key.includes('\x1f')
      ? key.slice(key.lastIndexOf('\x1f') + 1)
      : key.slice(key.indexOf(':') + 1);
  }
  model = withoutLocation(model.trim());
  // A bare `auto` would be priced as another vendor's router.
  return model.toLowerCase() === 'auto' ? 'qwenpaw-auto' : model;
}

/**
 * Split one row into uncached input and cache reads/writes.
 *
 * `prompt_tokens` excludes the cache for Anthropic-protocol providers and
 * includes it for all others. `cache_eligible_input_tokens` is the full input
 * QwenPaw computed itself, summed only over calls whose cache usage was
 * reported (v2.3.1 `token_usage/model_wrapper.py:110-152,234-257`):
 *   - excluded: eligible = prompt + read + write, so it is the full input;
 *   - included: eligible <= prompt, so prompt is the full input;
 *   - rows from before 2.2.0 have no cache fields: prompt is all there is, and
 *     for Anthropic-protocol providers the cache was not recorded at all.
 * The larger of the two is therefore the full input, also when a day mixes both
 * kinds. Where calls without cache data leave it short, it is short, never over.
 */
function rowTokens(row) {
  const prompt = toCount(row.prompt_tokens);
  const cacheRead = toCount(row.cache_read_tokens);
  const cacheWrite = toCount(row.cache_write_tokens);
  const fullInput = Math.max(prompt, toCount(row.cache_eligible_input_tokens));
  return {
    inputTokens: Math.max(0, fullInput - cacheRead - cacheWrite),
    outputTokens: toCount(row.completion_tokens),
    cachedInputTokens: cacheRead,
    // No TTL in the ledger; an unexplained cache write goes to the 5m column.
    cacheCreation5mTokens: cacheWrite,
  };
}

/**
 * Bucket start for a ledger day: local midnight, as for Cindy. A day that was
 * already uploaded keeps the start it went up under. Midnight moves with the
 * computer's time zone while the whole ledger is re-read on every sync, so
 * without this one trip abroad would upload the entire history a second time
 * under new keys. A kept start must not be rounded again (`exactStarts`): the
 * current zone's clock would move it.
 */
function dayStarts(previousBucketKeys) {
  const uploaded = new Set(previousBucketKeys.map(key => key.slice(key.lastIndexOf('|') + 1)));
  const byDay = new Map();
  for (const start of uploaded) {
    // Midnight of day D is D 00:00Z minus the UTC offset; adding 13 hours lands
    // inside D for every offset from UTC-10 to UTC+13.
    const ms = Date.parse(start) + 13 * HOUR_MS;
    if (Number.isFinite(ms)) byDay.set(new Date(ms).toISOString().slice(0, 10), start);
  }
  return day => {
    const midnight = dateFromCindyDay(day);
    if (!midnight || uploaded.has(midnight.toISOString())) return midnight;
    return byDay.has(day) ? new Date(byDay.get(day)) : midnight;
  };
}

/**
 * QwenPaw (agentscope-ai/QwenPaw) `token_usage.json`: one JSON object of
 * local-date days, each holding one running total per agent, provider and
 * model. There are no times within a day, so this source has no sessions and
 * no active time.
 */
export async function parse({ previousBucketKeys = [] } = {}) {
  let raw;
  try {
    raw = readFileSync(getQwenpawLedgerPath(), 'utf8');
  } catch (err) {
    // Not installed, or removed by `qwenpaw clean`.
    if (err.code === 'ENOENT') return { buckets: [], sessions: [] };
    return skippedResult(`无法读取 token_usage.json (${err.code || 'read failed'})`);
  }

  let ledger = null;
  try { ledger = JSON.parse(raw); } catch { /* reported below */ }
  if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) {
    return skippedResult('token_usage.json 结构不兼容或已损坏');
  }

  const startOf = dayStarts(previousBucketKeys);
  const entries = [];
  for (const [day, rows] of Object.entries(ledger)) {
    const timestamp = startOf(day);
    if (!timestamp || !rows || typeof rows !== 'object') continue;
    for (const [key, row] of Object.entries(rows)) {
      if (!row || typeof row !== 'object') continue;
      const tokens = rowTokens(row);
      if (!Object.values(tokens).some(Boolean)) continue;
      entries.push({ source: SOURCE, model: modelName(key, row), project: 'unknown', timestamp, ...tokens });
    }
  }
  return { buckets: aggregateToBuckets(entries, { exactStarts: true }), sessions: [] };
}
