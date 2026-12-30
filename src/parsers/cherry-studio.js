import { realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { getClaudeRoots } from '../claude-roots.js';
import { findCherryStudioDbs } from '../cherry-studio-roots.js';
import { aggregateToBuckets } from './aggregate.js';
import { toCount } from './fs-utils.js';
import { withoutLocation } from './qwenpaw.js';
import { isSqliteUnavailableError, queryDbJson, sqliteUnavailableError } from './sqlite.js';

const SOURCE = 'cherry-studio';

/**
 * Only calls known to be recorded nowhere else. The server never lowers a row,
 * so a call counted twice cannot be taken back. Left out:
 *   - `legacy-aggregate`: 1.x history, cache not separated, some of it estimated;
 *   - no source: translation and titles, but also calls other programs send
 *     through Cherry Studio's gateway, which look the same;
 *   - `external-cli`: Agents on the user's Claude subscription write to the
 *     user's own `~/.claude`;
 *   - `local-agent:` providers and Agents of any other type (`local`: Codex,
 *     OpenCode, ... started from Cherry Studio) write to their own stores.
 * `message_kind` and `message_id` are filled in later, so no rule may use them.
 */
const USAGE_SQL = `
  SELECT
    r.request_id AS requestId,
    r.model_id AS model,
    r.created_at AS createdAt,
    r.input_tokens AS input,
    r.cache_read_tokens AS cacheRead,
    r.cache_write_tokens AS cacheWrite,
    r.output_tokens AS output,
    r.reasoning_tokens AS reasoning,
    a.type AS agentType
  FROM ai_usage_record r
  LEFT JOIN agent a ON r.source_type = 'agent' AND a.id = r.source_id
  WHERE r.record_kind = 'invocation'
    AND r.auth_method IS NOT 'external-cli'
    AND r.provider_id NOT LIKE 'local-agent:%'
    AND (r.source_type IN ('assistant', 'mini-app') OR a.type IN ('claude-code', 'pi-durable'))
`;

function realPath(path) {
  try {
    // The native form returns the case on disk, so a root typed in another case
    // still matches on Windows and macOS.
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Whether Claude Code already reads the transcripts the Agents of this data
 * directory write (`Data/Agents/.claude`), because the user added them to it.
 * Those calls then stay with `claude-code`, where their history was uploaded:
 * dropping the directory there instead would leave that history on the server
 * and add it again under this source.
 */
function claudeCodeReadsAgents(dbPath, extraRoots) {
  const projects = realPath(join(dirname(dbPath), 'Agents', '.claude', 'projects'));
  return getClaudeRoots({ extraRoots }).some(root => realPath(join(root, 'projects')) === projects);
}

function modelName(value) {
  const model = withoutLocation(typeof value === 'string' ? value.trim() : '') || 'unknown';
  // A bare `auto` would be priced as another vendor's router.
  return model.toLowerCase() === 'auto' ? 'cherry-studio-auto' : model;
}

/**
 * Cherry Studio 2.x `ai_usage_record`: one row per completed model call, with
 * the time it completed. Names of assistants, Agents and providers, key hints
 * and message content are never selected; there is no stable project, and no
 * user prompt to build sessions from.
 */
export async function parse({ claudeExtraRoots = [] } = {}) {
  const dbPaths = findCherryStudioDbs();
  // A changed data directory leaves the previous one behind, with the same rows.
  const calls = new Map();
  const claudeCodeCalls = new Set();
  const warnings = [];
  for (const dbPath of dbPaths) {
    let rows;
    try {
      rows = queryDbJson(dbPath, USAGE_SQL);
    } catch (err) {
      if (isSqliteUnavailableError(err)) throw sqliteUnavailableError('Cherry Studio');
      const message = err?.message || String(err);
      if (/no such table: ai_usage_record/.test(message)) continue;
      const reason = /no such (table|column)/.test(message) ? '不认识的表结构' : message;
      warnings.push(`Cherry Studio: 无法读取 ${dbPath}: ${reason}`);
      continue;
    }
    // Per directory: after a move Claude Code may read the previous one only.
    const claudeAgentCalls = rows.filter(row => row.agentType === 'claude-code');
    if (claudeAgentCalls.length > 0 && claudeCodeReadsAgents(dbPath, claudeExtraRoots)) {
      for (const row of claudeAgentCalls) claudeCodeCalls.add(row.requestId);
    }
    for (const row of rows) {
      if (!calls.has(row.requestId)) calls.set(row.requestId, row);
    }
  }

  const entries = [];
  for (const row of calls.values()) {
    if (claudeCodeCalls.has(row.requestId)) continue;
    // Input includes cache reads and writes, output includes reasoning. NULL
    // means the provider did not report it.
    const cachedInputTokens = toCount(row.cacheRead);
    const cacheCreation5mTokens = toCount(row.cacheWrite);
    const reasoningOutputTokens = toCount(row.reasoning);
    const tokens = {
      inputTokens: Math.max(0, toCount(row.input) - cachedInputTokens - cacheCreation5mTokens),
      cachedInputTokens,
      cacheCreation5mTokens,
      outputTokens: Math.max(0, toCount(row.output) - reasoningOutputTokens),
      reasoningOutputTokens,
    };
    if (!Object.values(tokens).some(Boolean)) continue;
    entries.push({
      source: SOURCE,
      model: modelName(row.model),
      project: 'unknown',
      timestamp: new Date(row.createdAt),
      ...tokens,
    });
  }

  return {
    buckets: aggregateToBuckets(entries),
    sessions: [],
    // The stores that could be read still upload; `skipped` keeps the upload
    // state of the one that could not.
    ...(warnings.length > 0 ? { skipped: true, warnings } : {}),
  };
}
