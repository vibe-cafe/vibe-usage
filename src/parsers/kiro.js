import {
  createReadStream,
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  statSync,
} from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { aggregateToBuckets } from './aggregate.js';
import { estimateKiroInput } from './kiro-context.js';
import { readKiroV3Sessions } from './kiro-v3.js';
import { queryDbJsonSnapshotOnLock, sqliteUnavailableError, isSqliteUnavailableError } from './sqlite.js';

const KIRO_AGENT_RELATIVE = join('User', 'globalStorage', 'kiro.kiroagent');
const KIRO_USER_RELATIVE = 'User';
const CREDIT_MODEL = 'kiro-credits';
const ESTIMATE_MODEL = 'kiro-token-estimate';
// Shown once by `sync` (reportParserInfoChanges()), always by `status` and `doctor`.
export const KIRO_CREDITS_NOTICE = '按 IDE 积分统计（整个账号的积分，含 CLI），Kiro CLI 的 token 没有计入；积分不计价，金额为 $0';
const IDE_CREDIT_WAIT_MS = 7 * 24 * 60 * 60 * 1000;
const CHARS_PER_TOKEN = 4;
const IMAGE_TOKENS = 1600;

// The official Kiro CLI persists each conversation as a `{version, kind, data}`
// event stream under ~/.kiro/sessions/cli/<uuid>.jsonl (companion <uuid>.json
// holds cwd + model). It carries NO token counts, so tokens are estimated from
// text length (chars/CHARS_PER_TOKEN), the same heuristic used elsewhere here.
//
// String values that are NOT linguistic tokens are excluded from the count.
// The big one is `signature`: extended-thinking blocks carry a ~500-char crypto
// signature; counting it as text inflates "output" by well over 100%.
const NON_TEXT_KEYS = new Set([
  'signature', 'redactedContent', 'toolUseId', 'modelId', 'message_id', 'format', 'id',
]);

// System prompt + tool JSON schemas are injected on every request but never
// written to the session log, so the stream alone counts none of them. They are
// a near-constant per-call overhead. Keep the default at 0 so the parser reports
// only observed log text unless the user explicitly opts into an estimate.
const DEFAULT_KIRO_CLI_SYSTEM_OVERHEAD_TOKENS = 0;

function getDefaultAppPath() {
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Kiro');
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA?.trim() || join(homedir(), 'AppData', 'Roaming');
    return join(appData, 'Kiro');
  }
  const xdgConfigHome = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config');
  return join(xdgConfigHome, 'Kiro');
}

function getDefaultUserPath() {
  return join(getDefaultAppPath(), KIRO_USER_RELATIVE);
}

export function getKiroBasePath() {
  const explicit = process.env.KIRO_BASE_PATH?.trim();
  if (explicit) {
    const r = resolve(explicit);
    return existsSync(r) ? r : null;
  }
  const def = join(getDefaultAppPath(), KIRO_AGENT_RELATIVE);
  return existsSync(def) ? def : null;
}

export function getKiroUserPath() {
  const explicitUser = process.env.KIRO_USER_PATH?.trim();
  if (explicitUser) {
    const r = resolve(explicitUser);
    return existsSync(r) ? r : null;
  }

  const explicitBase = process.env.KIRO_BASE_PATH?.trim();
  if (explicitBase) {
    const base = resolve(explicitBase);
    const userPath = resolve(base, '..', '..');
    return existsSync(userPath) ? userPath : null;
  }

  const def = getDefaultUserPath();
  return existsSync(def) ? def : null;
}

// Optional stores may not be installed. A permissions or I/O error, unlike
// ENOENT, must not look like an empty history and enable a different source.
function optionalStorePath(path) {
  // A dangling link still denotes an installed store: let the read fail.
  return lstatSync(path, { throwIfNoEntry: false }) ? path : null;
}

export function getKiroCliDbPath() {
  const explicit = process.env.KIRO_CLI_DB_PATH?.trim();
  if (explicit) {
    const r = resolve(explicit);
    return optionalStorePath(r);
  }
  let def;
  if (process.platform === 'darwin') {
    def = join(homedir(), 'Library', 'Application Support', 'kiro-cli', 'data.sqlite3');
  } else if (process.platform === 'win32') {
    const appData = process.env.APPDATA?.trim() || join(homedir(), 'AppData', 'Roaming');
    def = join(appData, 'kiro-cli', 'data.sqlite3');
  } else {
    def = join(homedir(), '.local', 'share', 'kiro-cli', 'data.sqlite3');
  }
  return optionalStorePath(def);
}

export function getKiroSessionsDir() {
  const explicit = process.env.KIRO_SESSIONS_DIR?.trim();
  if (explicit) {
    const r = resolve(explicit);
    return optionalStorePath(r);
  }
  const def = join(homedir(), '.kiro_sessions');
  return optionalStorePath(def);
}

// Root of the native Kiro CLI sessions: v2 in cli/, v3 in <workspace>/sess_*/
export function getKiroCliSessionsRoot() {
  const explicit = process.env.KIRO_CLI_SESSIONS_DIR?.trim();
  return explicit ? resolve(explicit) : join(homedir(), '.kiro', 'sessions');
}

// Native Kiro CLI session event streams: ~/.kiro/sessions/cli/*.jsonl
export function getKiroCliSessionsDir() {
  const explicit = process.env.KIRO_CLI_SESSIONS_DIR?.trim();
  if (explicit) {
    const r = resolve(explicit);
    return optionalStorePath(r);
  }
  const def = join(homedir(), '.kiro', 'sessions', 'cli');
  return optionalStorePath(def);
}

function queryOptionalDb(dbPath, sql) {
  try {
    return queryDbJsonSnapshotOnLock(dbPath, sql, { tempPrefix: 'vibe-usage-kiro-' });
  } catch (err) {
    const msg = err && typeof err.message === 'string' ? err.message : '';
    if (/no such table/i.test(msg)) return [];
    throw err;
  }
}

const TOKENS_SQL =
  'SELECT id, model, tokens_prompt, tokens_generated, timestamp ' +
  'FROM tokens_generated ' +
  'WHERE tokens_prompt > 0 OR tokens_generated > 0 ' +
  'ORDER BY id ASC';

function readLegacyDb(dbPath) {
  return queryDbJsonSnapshotOnLock(dbPath, TOKENS_SQL, { tempPrefix: 'vibe-usage-kiro-' });
}

// Legacy Kiro dev telemetry fallback. This is opt-in because recent Kiro builds
// bill by server-side credits, while this table is often empty, estimated, or
// populated with placeholder model names such as "agent".
function readLegacyJsonl(jsonlPath) {
  let raw;
  try { raw = readFileSync(jsonlPath, 'utf-8'); } catch { return []; }
  const lines = raw.split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length === 0) return [];
  let mtime;
  try { mtime = statSync(jsonlPath).mtime; } catch { mtime = new Date(); }
  const ts = mtime.toISOString().replace('T', ' ').replace('Z', '').slice(0, 19);
  const rows = [];
  for (let i = 0; i < lines.length; i++) {
    try {
      const obj = JSON.parse(lines[i]);
      rows.push({
        id: i + 1,
        model: obj.model || ESTIMATE_MODEL,
        tokens_prompt: obj.promptTokens || 0,
        tokens_generated: obj.generatedTokens || 0,
        timestamp: ts,
      });
    } catch {
      // skip malformed lines
    }
  }
  return rows;
}

function parseDbTimestamp(value) {
  if (!value) return null;
  const s = String(value).trim();
  const hasZone = /(?:Z|[+-]\d\d:?\d\d)$/.test(s);
  const d = new Date(hasZone ? s.replace(' ', 'T') : `${s.replace(' ', 'T')}Z`);
  return isNaN(d.getTime()) ? null : d;
}

function normalizeLegacyModel(raw) {
  const model = typeof raw === 'string' ? raw.trim() : '';
  if (!model || model.toLowerCase() === 'agent') return ESTIMATE_MODEL;
  if (model === model.toLowerCase() && model.includes('-')) return model;
  return model
    .replace(/_\d{8}_V\d+_\d+$/i, '')
    .replace(/_V\d+$/i, '')
    .toLowerCase()
    .replace(/_/g, '-') || ESTIMATE_MODEL;
}

function rowsToLegacyEntries(rows) {
  const entries = [];
  for (const row of rows) {
    const inputTokens = Math.max(0, Number(row.tokens_prompt) || 0);
    const outputTokens = Math.max(0, Number(row.tokens_generated) || 0);
    if (inputTokens === 0 && outputTokens === 0) continue;
    const timestamp = parseDbTimestamp(row.timestamp);
    if (!timestamp) continue;
    entries.push({
      source: 'kiro',
      model: normalizeLegacyModel(row.model),
      project: 'unknown',
      timestamp,
      inputTokens,
      outputTokens,
      cachedInputTokens: 0,
      reasoningOutputTokens: 0,
    });
  }
  return entries;
}

function textLength(field) {
  if (!field) return 0;
  if (typeof field !== 'object' || Array.isArray(field)) return String(field).length;
  let len = 0;
  for (const [key, value] of Object.entries(field)) {
    if (key === 'images') continue;
    len += String(value ?? '').length;
  }
  return len;
}

function imageTokens(field) {
  if (!field || typeof field !== 'object' || Array.isArray(field)) return 0;
  const images = field.images;
  if (!Array.isArray(images)) return 0;
  let total = 0;
  for (const image of images) {
    const source = image && typeof image === 'object' ? image.source || {} : {};
    const rawData = source.Bytes;
    try {
      let buf;
      if (Array.isArray(rawData)) {
        buf = Buffer.from(rawData);
      } else if (typeof rawData === 'string') {
        buf = Buffer.from(rawData, 'base64');
      }
      if (buf?.length >= 24 && buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) {
        total += Math.floor((buf.readUInt32BE(16) * buf.readUInt32BE(20)) / 750);
        continue;
      }
    } catch {
      // fall back below
    }
    total += 1600;
  }
  return total;
}

function estimateTextTokens(field) {
  return Math.floor(textLength(field) / CHARS_PER_TOKEN);
}

function normalizeCliModel(raw) {
  const model = typeof raw === 'string' ? raw.trim() : '';
  return model || ESTIMATE_MODEL;
}

function parseMsTimestamp(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  const d = new Date(n);
  return isNaN(d.getTime()) ? null : d;
}

function extractConversationTimes(data) {
  const turns = Array.isArray(data?.history) ? data.history : [];
  const first = turns[0]?.request_metadata?.request_start_timestamp_ms;
  const last = turns[turns.length - 1]?.request_metadata?.request_start_timestamp_ms;
  return {
    createdAt: Number(first) || 0,
    updatedAt: Number(last) || Number(first) || 0,
  };
}

function conversationToEntries(conversation) {
  const data = conversation?.value;
  const turns = Array.isArray(data?.history) ? data.history : [];
  const summary = data?.latest_summary || [];
  const summaryTokens = summary ? Math.floor(String(summary).length / CHARS_PER_TOKEN) : 0;
  let cumulative = summaryTokens;
  let prevAssistantTokens = 0;
  const entries = [];

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i] || {};
    const meta = turn.request_metadata || {};
    const timestamp = parseMsTimestamp(meta.request_start_timestamp_ms);
    if (!timestamp) continue;

    const userTokens = estimateTextTokens(turn.user) + imageTokens(turn.user);
    const assistantTokens = estimateTextTokens(turn.assistant);
    const outputTokens = Array.isArray(meta.time_between_chunks) ? meta.time_between_chunks.length : 0;
    const cachedInputTokens = i > 0 ? cumulative : 0;
    const inputTokens = userTokens + (i > 0 ? prevAssistantTokens : 0);

    cumulative += userTokens + assistantTokens;
    prevAssistantTokens = assistantTokens;

    if (inputTokens === 0 && outputTokens === 0 && cachedInputTokens === 0) continue;
    entries.push({
      source: 'kiro',
      model: normalizeCliModel(meta.model_id),
      project: conversation.cwd || 'unknown',
      timestamp,
      inputTokens,
      outputTokens,
      cachedInputTokens,
      reasoningOutputTokens: 0,
    });
  }

  return entries;
}

export function conversationsToEstimateEntries(conversations) {
  const entries = [];
  const byId = new Map();
  for (const conversation of conversations) {
    const id = conversation?.conversation_id;
    if (!id) continue;
    const updatedAt = Number(conversation.updated_at) || 0;
    const existing = byId.get(id);
    if (!existing || updatedAt >= (Number(existing.updated_at) || 0)) {
      byId.set(id, conversation);
    }
  }
  for (const conversation of byId.values()) {
    for (const entry of conversationToEntries(conversation)) entries.push(entry);
  }
  return entries;
}

function readArchivedConversations(sessionsDir) {
  if (!sessionsDir) return [];
  const conversations = [];
  for (const file of readdirSync(sessionsDir)) {
    if (!file.endsWith('.json')) continue;
    const obj = JSON.parse(readFileSync(join(sessionsDir, file), 'utf-8'));
    if (obj?.conversation_id && obj?.value) conversations.push(obj);
  }
  return conversations;
}

function readCliDbConversations(dbPath) {
  if (!dbPath) return [];
  const db = statSync(dbPath);
  // SQLite treats a truncated zero-byte database as a fresh empty one.
  if (!db.isFile() || !db.size) throw new Error('incomplete session database');
  const conversations = [];
  for (const row of queryOptionalDb(
    dbPath,
    'SELECT conversation_id, key as cwd, created_at, updated_at, value FROM conversations_v2',
  )) {
    conversations.push({
      conversation_id: row.conversation_id,
      cwd: row.cwd || 'unknown',
      created_at: Number(row.created_at) || 0,
      updated_at: Number(row.updated_at) || 0,
      value: JSON.parse(row.value),
    });
  }

  for (const row of queryOptionalDb(dbPath, 'SELECT key as cwd, value FROM conversations')) {
    const data = JSON.parse(row.value);
    const conversationId = data?.conversation_id;
    if (!conversationId) continue;
    const { createdAt, updatedAt } = extractConversationTimes(data);
    conversations.push({
      conversation_id: conversationId,
      cwd: row.cwd || 'unknown',
      created_at: createdAt,
      updated_at: updatedAt,
      value: data,
    });
  }
  return conversations;
}

// ---------------------------------------------------------------------------
// Native Kiro CLI event-stream sessions: ~/.kiro/sessions/cli/<uuid>.jsonl
// Each line is a {version, kind, data} event. Relevant kinds:
//   Prompt           user turn; data.content[] (text/image); data.meta.timestamp
//                    is the ONLY timestamp (epoch SECONDS).
//   AssistantMessage data.content[] items: text (reply), thinking (reasoning +
//                    modelId + crypto signature), toolUse (name + input).
//   ToolResults      tool output fed back as context for the next turn.
//   Compaction       context was summarized; resets the running context size.
// ---------------------------------------------------------------------------

// Sum of string-leaf character lengths, skipping non-linguistic keys.
function textLeafChars(value) {
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value)) {
    let n = 0;
    for (const v of value) n += textLeafChars(v);
    return n;
  }
  if (value && typeof value === 'object') {
    let n = 0;
    for (const [k, v] of Object.entries(value)) {
      if (NON_TEXT_KEYS.has(k)) continue;
      n += textLeafChars(v);
    }
    return n;
  }
  return 0;
}

function estTokens(value) {
  return Math.floor(textLeafChars(value) / CHARS_PER_TOKEN);
}

function getKiroCliSystemOverheadTokens() {
  const raw = process.env.KIRO_CLI_SYSTEM_OVERHEAD_TOKENS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_KIRO_CLI_SYSTEM_OVERHEAD_TOKENS;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function loadCliSessionMeta(sessionsDir, sessionId) {
  try {
    const d = JSON.parse(readFileSync(join(sessionsDir, `${sessionId}.json`), 'utf-8'));
    const modelInfo = d?.session_state?.rts_model_state?.model_info;
    const turns = d?.session_state?.conversation_metadata?.user_turn_metadatas;
    const snapshots = new Map();
    for (const turn of Array.isArray(turns) ? turns : []) {
      const ids = turn?.message_ids;
      if (!Array.isArray(ids) || ids.length < 2 || !ids[0] || !ids.at(-1)) continue;
      // This is a turn-level summary. The final percentage applies to the
      // last response, not retroactively to every tool call in the turn.
      snapshots.set(ids.at(-1), {
        promptId: ids[0],
        model: turn.model,
        usagePercentage: turn.final_context_usage_percentage ??
          (turn.total_request_count === 1 ? turn.context_usage_percentage : null),
        contextWindowTokens: turn.context_window_tokens,
      });
    }
    return {
      cwd: (d && typeof d.cwd === 'string' && d.cwd) || 'unknown',
      model: modelInfo?.model_id || null,
      snapshots,
    };
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return { cwd: 'unknown', model: null };
  }
}

async function readCliSessionEntries(sessionsDir, fileName) {
  const sessionId = fileName.replace(/\.jsonl$/, '');
  const { cwd, model: metaModel, snapshots } = loadCliSessionMeta(sessionsDir, sessionId);
  const filePath = join(sessionsDir, fileName);

  const { mtime } = statSync(filePath);

  const events = [];
  const promptIds = [];
  const rl = createInterface({
    input: createReadStream(filePath, { encoding: 'utf-8' }),
    crlfDelay: Infinity,
  });
  for await (const raw of rl) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const event = JSON.parse(line);
      if (event?.kind === 'Prompt') promptIds.push(event.data?.message_id);
      events.push(event);
    } catch {
      // Still estimate readable v2 calls, but don't infer a cross-store join.
      promptIds.push(null);
    }
  }

  const entries = cliEventsToEntries(events, { cwd, model: metaModel, fallbackTimestamp: mtime, snapshots });
  if (!entries.length && promptIds.includes(null)) throw new Error('incomplete v2 stream');
  return { entries, promptIds: entries.length ? promptIds : [] };
}

// Pure state machine over a Kiro CLI session's ordered events. Exposed for tests.
export function cliEventsToEntries(events, { cwd = 'unknown', model = null, fallbackTimestamp = null, snapshots } = {}) {
  const entries = [];
  let curTs = null;      // Date from the enclosing Prompt (epoch seconds)
  let cumulative = 0;    // running conversation context, re-sent every turn
  let pendingInput = 0;  // fresh input accumulated since the last assistant turn
  let curModel = model;
  let promptId;
  let promptTimestamp;
  let previousContext;

  for (const ev of events) {
    const data = ev?.data;
    if (!data || typeof data !== 'object') continue;
    const content = Array.isArray(data.content) ? data.content : [];

    if (ev.kind === 'Prompt') {
      promptId = data.message_id;
      const ts = data.meta?.timestamp;
      // A fallback timestamp can bucket an undated call, not date its window.
      promptTimestamp = Number.isFinite(ts) && ts > 0 ? new Date(ts * 1000) : null;
      if (promptTimestamp) curTs = promptTimestamp;
      for (const item of content) {
        pendingInput += item?.kind === 'image' ? IMAGE_TOKENS : estTokens(item?.data);
      }
    } else if (ev.kind === 'ToolResults') {
      for (const item of content) pendingInput += estTokens(item?.data);
    } else if (ev.kind === 'AssistantMessage') {
      let output = 0;
      let reasoning = 0;
      let signatureTokens = 0;
      for (const item of content) {
        const cd = item?.data;
        if (cd && typeof cd === 'object' && typeof cd.modelId === 'string' && cd.modelId) {
          curModel = cd.modelId;
        }
        if (item?.kind === 'thinking' && cd && typeof cd === 'object') {
          reasoning += Math.floor(String(cd.text ?? '').length / CHARS_PER_TOKEN);
          // Signature persists in history and is re-sent as context on every
          // later turn, but it is NOT model output — keep it out of output.
          signatureTokens += Math.floor(String(cd.signature ?? '').length / CHARS_PER_TOKEN);
        } else {
          output += estTokens(cd);
        }
      }

      const snapshot = snapshots?.get(data.message_id);
      const matched = snapshot && snapshot.promptId === promptId && snapshot.model === curModel;
      previousContext = estimateKiroInput(matched ? snapshot : null, curModel, previousContext,
        pendingInput, cumulative, getKiroCliSystemOverheadTokens(), promptTimestamp);
      const { inputTokens, cachedInputTokens, calibrated } = previousContext;

      if (inputTokens > 0 || output > 0 || reasoning > 0 || calibrated) {
        entries.push({
          source: 'kiro',
          model: curModel || ESTIMATE_MODEL,
          project: cwd,
          timestamp: curTs || fallbackTimestamp || new Date(),
          inputTokens,
          outputTokens: output,
          cachedInputTokens,
          reasoningOutputTokens: reasoning,
        });
      }

      // Grow the running context: fresh input + everything generated this turn,
      // including the thinking signature (it persists in history and is re-sent).
      cumulative += pendingInput + output + reasoning + signatureTokens;
      pendingInput = 0;
    } else if (ev.kind === 'Compaction') {
      cumulative = estTokens(data.summary);
      pendingInput = 0;
      previousContext = { model: previousContext?.model };
    }
  }

  return entries;
}

async function readCliSessionStreamEntries(dir) {
  const sessions = new Map();
  if (!dir) return sessions;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.jsonl')) continue;
    const session = await readCliSessionEntries(dir, name);
    // Even a prompt-only file is not proof of an independent v3 session.
    sessions.set(name.slice(0, -6), session);
  }
  return sessions;
}

function parseLogTimestamp(raw) {
  const d = new Date(String(raw).replace(' ', 'T'));
  return isNaN(d.getTime()) ? null : d;
}

function parseLogLine(line) {
  const match = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}) \[[^\]]+\] (\{.*\})$/.exec(line);
  if (!match) return null;
  const timestamp = parseLogTimestamp(match[1]);
  if (!timestamp) return null;
  try {
    return { timestamp, obj: JSON.parse(match[2]) };
  } catch {
    return null;
  }
}

function usageBreakdownsFromCommand(obj) {
  if (obj?.commandName !== 'GetUsageLimitsCommand') return [];
  const out = obj.output || {};
  if (Array.isArray(out.usageBreakdownList)) return out.usageBreakdownList;
  if (Array.isArray(out.usageBreakdowns)) return out.usageBreakdowns;
  return [];
}

function numberFrom(...values) {
  for (const value of values) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function maxNumberFrom(...values) {
  const nums = values
    .filter(value => typeof value === 'number' || (typeof value === 'string' && value.trim()))
    .map(Number)
    .filter(n => Number.isFinite(n) && n >= 0);
  if (nums.length === 0) return null;
  return Math.max(...nums);
}

function snapshotFromBreakdown(timestamp, breakdown) {
  const type = String(breakdown.resourceType || breakdown.type || '').toUpperCase();
  const unit = String(breakdown.unit || '').toUpperCase();
  if (type !== 'CREDIT' || unit !== 'INVOCATIONS') return null;

  const currentUsage = maxNumberFrom(
    breakdown.currentUsageWithPrecision,
    breakdown.currentUsage,
    breakdown.freeTrialInfo?.currentUsageWithPrecision,
    breakdown.freeTrialInfo?.currentUsage,
    breakdown.freeTrialUsage?.currentUsage,
  );
  if (currentUsage === null) return null;

  return {
    timestamp,
    currentUsage,
    resetDate: String(breakdown.nextDateReset || breakdown.resetDate || ''),
    usageLimit: numberFrom(
      breakdown.usageLimitWithPrecision,
      breakdown.usageLimit,
      breakdown.freeTrialInfo?.usageLimitWithPrecision,
      breakdown.freeTrialInfo?.usageLimit,
      breakdown.freeTrialUsage?.usageLimit,
    ),
  };
}

function findQClientLogs(logsRoot) {
  const files = [];
  const stack = [logsRoot];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(p);
      } else if (entry.isFile() && /^q-client\.log(?:\.\d+)?$/.test(entry.name)) {
        files.push(p);
      }
    }
  }
  return files.sort();
}

async function readLogSnapshots(logPath) {
  const snapshots = [];
  const rl = createInterface({
    input: createReadStream(logPath, { encoding: 'utf-8' }),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    const parsed = parseLogLine(line);
    if (!parsed) continue;
    for (const breakdown of usageBreakdownsFromCommand(parsed.obj)) {
      const snapshot = snapshotFromBreakdown(parsed.timestamp, breakdown);
      if (snapshot) snapshots.push(snapshot);
    }
  }
  return snapshots;
}

async function readUsageSnapshots(userPath) {
  const appPath = dirname(userPath);
  const logsRoot = join(appPath, 'logs');
  const files = findQClientLogs(logsRoot);
  const snapshots = [];
  for (const file of files) {
    try {
      for (const snapshot of await readLogSnapshots(file)) snapshots.push(snapshot);
    } catch {
      // skip unreadable / concurrently rotated logs
    }
  }
  return snapshots;
}

function dedupeSnapshots(snapshots) {
  const map = new Map();
  for (const s of snapshots) {
    const key = `${s.timestamp.toISOString()}|${s.resetDate}|${s.currentUsage}`;
    map.set(key, s);
  }
  return Array.from(map.values()).sort((a, b) => a.timestamp - b.timestamp);
}

export function snapshotsToCreditEntries(snapshots) {
  const ordered = dedupeSnapshots(snapshots);
  const entries = [];
  let prev = null;

  for (const snapshot of ordered) {
    if (!prev || snapshot.resetDate !== prev.resetDate || snapshot.currentUsage < prev.currentUsage) {
      prev = snapshot;
      continue;
    }

    // The server's token columns are bigint, so fractional credit deltas
    // cannot be uploaded as-is. Diff floored cumulative values instead of
    // rounding each delta: the diffs telescope, so sub-integer usage is never
    // lost or double-counted — it surfaces on whichever snapshot crosses the
    // next whole-credit boundary.
    const delta = Math.floor(snapshot.currentUsage) - Math.floor(prev.currentUsage);
    if (delta > 0) {
      entries.push({
        source: 'kiro',
        model: CREDIT_MODEL,
        project: 'unknown',
        timestamp: snapshot.timestamp,
        inputTokens: 0,
        outputTokens: delta,
        cachedInputTokens: 0,
        reasoningOutputTokens: 0,
      });
    }
    prev = snapshot;
  }

  return entries;
}

function parseLegacyTokens(base) {
  const dbPath = join(base, 'dev_data', 'devdata.sqlite');
  const jsonlPath = join(base, 'dev_data', 'tokens_generated.jsonl');
  let rows;
  if (existsSync(dbPath)) {
    rows = readLegacyDb(dbPath);
  } else if (existsSync(jsonlPath)) {
    rows = readLegacyJsonl(jsonlPath);
  } else {
    rows = [];
  }
  return rowsToLegacyEntries(rows);
}

function readFailure(store) {
  // `skipped` prevents state pruning, not upload. Don't send partial totals,
  // v3 copies of shipped calls, or newly exposed archive paths during a gap.
  return { buckets: [], sessions: [], skipped: true, warnings: [`kiro: failed to read the ${store}.`] };
}

function withholdUpload(reason) {
  const withheld = `kiro: upload withheld: ${reason}.`;
  return { buckets: [], sessions: [], skipped: true, warnings: [withheld], withheld };
}

/** Whether these uploaded keys put the target on whole IDE credits (see parse()). */
export function kiroOnCredits(bucketKeys) {
  return bucketKeys.some(key => key.startsWith(`kiro|${CREDIT_MODEL}|`));
}

async function readCredits() {
  const userPath = getKiroUserPath();
  const snapshots = userPath ? await readUsageSnapshots(userPath) : [];
  let latestAt = -Infinity;
  for (const { timestamp } of snapshots) latestAt = Math.max(latestAt, timestamp.getTime());
  return { entries: snapshotsToCreditEntries(snapshots), latestAt };
}

/**
 * `info` (local, per upload target) also keeps what a sync has already
 * explained, so it is said once and not every 30 minutes (#294): `measure` is
 * 'credits' while the target counts IDE credits, `withheld` the warning of the
 * hold in force. Both go once they no longer apply.
 */
export async function parse(options = {}) {
  const { withheld, measure, ...result } = await readUsage(options);
  // A store that could not be read settles neither.
  if (result.skipped && !withheld) return result;
  const { measure: _measure, withheld: _withheld, ...kept } = options.previousInfo ?? {};
  const info = { ...kept, ...result.info, ...(measure ? { measure } : {}), ...(withheld ? { withheld } : {}) };
  return options.previousInfo || Object.keys(info).length ? { ...result, info } : result;
}

async function readUsage({ previousBucketKeys = [], previousInfo, uploadKey }) {
  // IDE snapshots cover the whole account, not just IDE calls. Stick to one
  // unit for this upload target, even through rotation of the active log.
  if (kiroOnCredits(previousBucketKeys)) {
    const { entries: credits } = await readCredits();
    if (!credits.length) return { ...withholdUpload('no whole-credit delta available'), measure: 'credits' };
    return { buckets: aggregateToBuckets(credits), sessions: [], measure: 'credits' };
  }

  const override = process.env.KIRO_CLI_SESSIONS_DIR?.trim();
  const sessionRoot = getKiroCliSessionsRoot();
  let sessions;
  try {
    const v2Dir = getKiroCliSessionsDir();
    sessions = await readCliSessionStreamEntries(v2Dir);
    if (override && v2Dir) {
      const nested = optionalStorePath(join(v2Dir, 'cli'));
      for (const [id, session] of await readCliSessionStreamEntries(nested)) {
        if (!sessions.has(id)) sessions.set(id, session);
      }
    }
  } catch {
    return readFailure('v2 session store');
  }
  const v3 = await readKiroV3Sessions(sessionRoot, estTokens, IMAGE_TOKENS, getKiroCliSystemOverheadTokens(), sessions);
  const native = Array.from(sessions.values()).flatMap(session => session.entries);
  if (native.length && !v3.size) return { buckets: aggregateToBuckets(native), sessions: [] };

  let conversations;
  try {
    conversations = readArchivedConversations(getKiroSessionsDir());
  } catch {
    return readFailure('session archive');
  }
  try {
    conversations = conversations.concat(readCliDbConversations(getKiroCliDbPath()));
  } catch (err) {
    if (isSqliteUnavailableError(err)) throw sqliteUnavailableError('Kiro CLI');
    return readFailure('legacy session database');
  }

  const entries = native.length ? native : conversationsToEstimateEntries(conversations);
  const archiveFallback = !native.length && entries.length > 0;
  const chooseUnit = !entries.length && !previousBucketKeys.length;
  const legacyIds = new Set(conversations.filter(c => c.value?.history?.length).map(c => c.conversation_id));
  let newestV3CallAt = -Infinity;
  for (const [id, calls] of v3) {
    if (legacyIds.has(id)) continue;
    for (const entry of calls) {
      if (chooseUnit) newestV3CallAt = Math.max(newestV3CallAt, entry.timestamp.getTime());
      entries.push(entry);
    }
  }
  // Preserve v2 > SQLite/archive > shared credits, and never add credits to
  // a target that has token buckets. With only v3, an IDE reading may indicate
  // ongoing shared-credit use, but old readings must not block CLI indefinitely.
  if (chooseUnit) {
    const credits = await readCredits();
    const latestIdeCreditAt = Math.max(
      credits.latestAt,
      Number.isFinite(previousInfo?.latestIdeCreditAt) ? previousInfo.latestIdeCreditAt : -Infinity,
    );
    if (Number.isFinite(latestIdeCreditAt) && newestV3CallAt <= latestIdeCreditAt + IDE_CREDIT_WAIT_MS) {
      if (credits.entries.length) return { buckets: aggregateToBuckets(credits.entries), sessions: [], measure: 'credits' };
      // Reuse target-scoped parser metadata to protect the wait even if the
      // last reading disappears on rotation. It never goes to the server.
      const info = { latestIdeCreditAt };
      if (entries.length) return { ...withholdUpload('waiting for the first whole IDE credit'), info };
      return { buckets: [], sessions: [], info };
    }
  }
  if (entries.length) {
    const buckets = aggregateToBuckets(entries);
    // An empty or prompt-only v2 store could be a temporary truncation.
    // Don't expose archive projects if we can no longer reproduce old keys.
    // A new empty placeholder alone must not stop independent v3 uploads.
    if (archiveFallback && sessions.size && previousBucketKeys.length) {
      const keys = new Set(uploadKey ? buckets.map(uploadKey) : []);
      if (previousBucketKeys.some(key => !keys.has(key))) {
        return withholdUpload('prior token keys cannot be reproduced');
      }
    }
    return { buckets, sessions: [] };
  }

  // Keep old token telemetry available for explicit debugging, but do not use
  // it by default: it is not Kiro's billing source and causes false model rows.
  if (process.env.VIBE_USAGE_KIRO_LEGACY_TOKENS === '1' && getKiroUserPath()) {
    const base = getKiroBasePath();
    const legacyEntries = base ? parseLegacyTokens(base) : [];
    if (legacyEntries.length) return { buckets: aggregateToBuckets(legacyEntries), sessions: [] };
  }

  if (previousBucketKeys.length) return withholdUpload('no token history available');

  // state.vscdb contains only the latest cumulative credit snapshot. The parser
  // stays stateless, so a single cumulative point cannot be uploaded as a bucket
  // without double-counting on later syncs.
  return { buckets: [], sessions: [] };
}
