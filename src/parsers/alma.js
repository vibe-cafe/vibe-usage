import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { getAlmaDbPath } from '../tools.js';
import { aggregateToBuckets } from './aggregate.js';
import { toCount } from './fs-utils.js';
import { queryDbJson, sqliteUnavailableError, isSqliteUnavailableError } from './sqlite.js';

export { getAlmaDbPath as resolveAlmaDbPath };

export function normalizeAlmaModel(value) {
  if (typeof value !== 'string') return 'unknown';
  const model = value.trim();
  if (!model) return 'unknown';
  const separator = model.lastIndexOf(':');
  if (separator === -1) return model;
  return model.slice(separator + 1).trim() || 'unknown';
}

// Only the two ledger names below are used. Keep the existing reply fields
// and timestamps: moving an uploaded reply to other buckets would count it twice.
function usageSql(table, hasProvider) {
  const filter = hasProvider ? `
    WHERE r.provider_id IS NULL OR
          (lower(trim(r.provider_id)) <> 'acp' AND trim(r.provider_id) NOT LIKE '%-acp')` : '';
  return `
    SELECT r.model, r.timestamp,
           r.input_tokens AS inputTokens, r.output_tokens AS outputTokens,
           r.cached_input_tokens AS cachedInputTokens, r.reasoning_tokens AS reasoningOutputTokens,
           r.cache_write_input_tokens AS cacheWriteInputTokens, w.name AS workspaceName
    FROM ${table} r
    LEFT JOIN chat_threads t ON t.id = r.thread_id
    LEFT JOIN workspaces w ON w.id = t.workspace_id${filter}`;
}

function readRows(dbPath) {
  const [schema] = queryDbJson(dbPath, `
    SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'aux_usage_records') AS hasAux,
           EXISTS (SELECT 1 FROM pragma_table_info('usage_records') WHERE name = 'provider_id') AS mainProvider,
           EXISTS (SELECT 1 FROM pragma_table_info('aux_usage_records') WHERE name = 'provider_id') AS auxProvider
  `);
  const queries = [usageSql('usage_records', schema.mainProvider)];
  if (schema.hasAux) queries.push(usageSql('aux_usage_records', schema.auxProvider));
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

  const entries = [];
  for (const row of rows) {
    // A deleted ACP provider can leave only its prefix on the model.
    if (typeof row.model === 'string' && /^(?:plugin:[^:]+:)?(?:[^:]+-)?acp:/i.test(row.model.trim())) continue;
    const timestamp = new Date(row.timestamp);
    if (Number.isNaN(timestamp.getTime())) continue;

    const rawInput = toCount(row.inputTokens);
    const rawOutput = toCount(row.outputTokens);
    const cachedInputTokens = toCount(row.cachedInputTokens);
    const cacheWriteInputTokens = toCount(row.cacheWriteInputTokens);
    const reasoningOutputTokens = toCount(row.reasoningOutputTokens);
    // Alma stores AI SDK total input/output counts in input_tokens and
    // output_tokens: input_tokens includes cached_input_tokens (and Anthropic
    // cache_write_input_tokens), and output_tokens includes reasoning_tokens.
    // Subtract cached reads and reasoning per row so aggregateToBuckets() and
    // downstream totals do not double-count them, while preserving cache writes
    // without double-counting them or letting a row go negative.
    const inputTokens = Math.max(cacheWriteInputTokens, rawInput - cachedInputTokens);
    const outputTokens = Math.max(0, rawOutput - reasoningOutputTokens);
    if (inputTokens + outputTokens + cachedInputTokens + reasoningOutputTokens === 0) continue;

    entries.push({
      source: 'alma',
      model: normalizeAlmaModel(row.model),
      project: safeWorkspaceName(row.workspaceName),
      timestamp,
      inputTokens,
      outputTokens,
      cachedInputTokens,
      reasoningOutputTokens,
    });
  }

  return {
    buckets: aggregateToBuckets(entries),
    sessions: [],
  };
}
