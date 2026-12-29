import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';
import { findGrokDataDirs, getGrokSessionsDir } from '../tools.js';
import { grokSessionsDir, normalizeExtraRoot } from '../extra-roots.js';
import { aggregateToBuckets, extractSessions } from './aggregate.js';
import { projectFromPath } from './fs-utils.js';
import {
  commitFileEntries,
  hashManifest,
  loadFileEntries,
  localTimeZoneToken,
  parserCacheAvailable,
  pruneFileEntries,
  statToken,
} from './parser-cache.js';

const SOURCE = 'grok';
const GROK_CACHE_ALGO = 1;
const CACHE_BATCH_SIZE = 512;
const SESSION_INPUTS = ['summary.json', 'updates.jsonl', 'events.jsonl', 'usage.json', 'signals.json'];

/**
 * Grok (Grok Build TUI / CLI) parser.
 *
 * Layout (see ~/.grok/docs/user-guide/17-sessions.md):
 *   $GROK_HOME/sessions/<url-encoded-cwd>/<session-id>/
 *     summary.json     — cwd, model, timestamps
 *     updates.jsonl    — ACP session updates; turn_completed carries exact usage
 *     events.jsonl     — turn_started / turn_ended timing
 *
 * GROK_HOME defaults to ~/.grok. Override with GROK_HOME or
 * VIBE_USAGE_GROK_SESSIONS (tests / relocated session trees).
 *
 * Token usage comes from updates.jsonl `turn_completed.usage` (and per-model
 * `modelUsage` when present). inputTokens is non-cached prompt (total − cache
 * reads), matching Codex/Copilot so totalTokens does not double-count cache.
 */

// Resolve the shared sidecar once, and only on a miss. A changed .cwd
// invalidates the group even when its session directories did not change.
function projectFromGroupDir(group, strict) {
  const { cwdFile, name: groupName } = group;
  if (existsSync(cwdFile)) {
    try {
      const raw = readFileSync(cwdFile, 'utf-8').trim();
      if (raw) return projectFromPath(raw);
    } catch (err) {
      if (strict) throw err;
      group.failed = true;
    }
  }
  try {
    const decoded = decodeURIComponent(groupName);
    if (decoded.includes('/') || decoded.includes('\\')) {
      return projectFromPath(decoded);
    }
  } catch {
    // not URI-encoded
  }
  return groupName || 'unknown';
}

function toDate(value) {
  if (value == null) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Unix seconds (Grok updates.jsonl) vs milliseconds
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof value === 'string' && value.trim()) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

function pushUsageEntry(entries, { model, timestamp, usage }) {
  if (!usage || typeof usage !== 'object') return;
  if (!timestamp) return;

  const totalInput = Math.max(0, Number(usage.inputTokens) || 0);
  const cached = Math.max(0, Number(usage.cachedReadTokens) || 0);
  const output = Math.max(0, Number(usage.outputTokens) || 0);
  const reasoning = Math.max(0, Number(usage.reasoningTokens) || 0);

  // Prefer exclusive fields when both are present (Codex-style).
  const inputTokens = Math.max(0, totalInput - cached);
  const outputTokens = Math.max(0, output - reasoning);

  if (inputTokens + outputTokens + cached + reasoning === 0) return;

  entries.push({
    model: model || 'unknown',
    timestamp: timestamp.getTime(),
    inputTokens,
    outputTokens,
    cachedInputTokens: cached,
    reasoningOutputTokens: reasoning,
  });
}

function emitTurnUsage(entries, usage, timestamp, fallbackModel) {
  if (!usage || typeof usage !== 'object') return;

  const modelUsage = usage.modelUsage;
  if (modelUsage && typeof modelUsage === 'object' && Object.keys(modelUsage).length > 0) {
    for (const [model, mUsage] of Object.entries(modelUsage)) {
      pushUsageEntry(entries, {
        model,
        timestamp,
        usage: mUsage && typeof mUsage === 'object' ? mUsage : usage,
      });
    }
    return;
  }

  pushUsageEntry(entries, {
    model: fallbackModel,
    timestamp,
    usage,
  });
}

async function forEachJsonlLine(filePath, session, onLine) {
  if (!existsSync(filePath)) return;
  let stream;
  try {
    stream = createReadStream(filePath, { encoding: 'utf-8' });
  } catch (err) {
    if (session.strict) throw err;
    session.failed = true;
    return;
  }

  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        session.failed = true;
        continue;
      }
      onLine(obj);
    }
  } catch (err) {
    if (session.strict) throw err;
    session.failed = true;
    // unreadable / truncated mid-write — keep what we have
  } finally {
    rl.close();
    stream.destroy();
  }
}

function readSessionJson(session, name, strict = session.strict) {
  const path = join(session.sessionPath, name);
  if (!existsSync(path)) return;
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch (err) {
    if (strict) throw err;
    session.failed = true;
    return null;
  }
}

/**
 * Grok 1.0 moved per-turn token accounting out of the ACP stream into a
 * dedicated `<session>/usage.json` ledger — `grok usage <session-id>` is its
 * documented reader, and the sessions guide says to use that "instead of
 * reading session files". Older builds (0.2.x) wrote the same numbers into
 * `updates.jsonl` `turn_completed.usage`; those sessions have no usage.json.
 *
 * The ledger holds token totals per turn but neither timestamps nor a model
 * id, so callers pair its turns with the session's `turn_completed` events by
 * order and fall back to the summary's model.
 */
function readUsageLedger(input) {
  const parsed = readSessionJson(input, 'usage.json');
  if (!parsed || typeof parsed !== 'object') return null;
  const turns = Array.isArray(parsed.turns) ? parsed.turns : [];
  const session = parsed.session && typeof parsed.session === 'object' ? parsed.session : null;
  if (turns.length === 0 && !session) return null;
  return { session, turns };
}

/** Map one ledger record (turn or session totals) onto the usage shape the
 *  ACP stream uses. Cache writes are folded into input — Grok publishes no
 *  separate cache-write rate and pre-1.0 those tokens were part of
 *  `inputTokens`, so folding keeps cross-version totals identical and leaves
 *  the Anthropic-only cache-creation columns untouched. Any per-model
 *  `modelUsage` map is carried through (and folded the same way) so the
 *  caller's model attribution works exactly like the ACP path. */
function ledgerRecordUsage(record) {
  if (!record || typeof record !== 'object') return null;
  const fold = (entry) => {
    if (!entry || typeof entry !== 'object') return entry;
    const input = Math.max(0, Number(entry.inputTokens) || 0);
    const cacheCreation = Math.max(0, Number(entry.cacheCreationTokens) || 0);
    return { ...entry, inputTokens: input + cacheCreation };
  };
  const folded = fold(record);
  const modelUsage = record.modelUsage && typeof record.modelUsage === 'object'
    ? Object.fromEntries(Object.entries(record.modelUsage).map(([model, entry]) => [model, fold(entry)]))
    : null;
  const usage = { ...folded, ...(modelUsage ? { modelUsage } : {}) };
  const total =
    Number(usage.inputTokens || 0) +
    Number(usage.cachedReadTokens || 0) +
    Number(usage.outputTokens || 0) +
    Number(usage.reasoningTokens || 0);
  return total > 0 ? usage : null;
}

function listSessionDirs(sessionsDir, strict, scannedDirs) {
  const results = [];
  let complete = true;
  if (!existsSync(sessionsDir)) {
    if (strict) throw new Error(`missing sessions directory: ${sessionsDir}`);
    return results;
  }

  let groups;
  try {
    groups = readdirSync(sessionsDir, { withFileTypes: true });
  } catch (err) {
    if (strict) throw err;
    return results;
  }

  for (const group of groups) {
    if (!group.isDirectory()) continue;
    // Skip non-project group dirs (e.g. future index folders).
    const groupPath = resolve(sessionsDir, group.name);
    let children;
    try {
      children = readdirSync(groupPath, { withFileTypes: true });
    } catch (err) {
      if (strict) throw err;
      complete = false;
      continue;
    }

    const projectGroup = { name: group.name, cwdFile: join(groupPath, '.cwd') };

    for (const child of children) {
      if (!child.isDirectory()) continue;
      const sessionPath = join(groupPath, child.name);
      // A real session always has summary.json (or at least updates/chat history).
      if (
        !existsSync(join(sessionPath, 'summary.json')) &&
        !existsSync(join(sessionPath, 'updates.jsonl'))
      ) {
        continue;
      }
      results.push({
        sessionId: child.name,
        sessionPath,
        group: projectGroup,
        strict,
        configuredRoot: sessionsDir,
      });
    }
  }

  if (complete) scannedDirs.push(resolve(sessionsDir));
  return results;
}

// Only copies need ranking. Keep the first on a tie, and never consult the
// contents of a losing copy (including its .cwd) to choose the winner.
function copyScore(session) {
  return session.score ??= ['updates.jsonl', 'events.jsonl', 'summary.json'].map(name => {
    try {
      return statSync(join(session.sessionPath, name), { throwIfNoEntry: false })?.size ?? 0;
    } catch {
      return 0;
    }
  });
}

function selectCopies(candidates) {
  const selected = new Map();
  for (const session of candidates) {
    const previous = selected.get(session.sessionId);
    if (previous) {
      const score = copyScore(session);
      const other = copyScore(previous);
      const index = score.findIndex((value, i) => value !== other[i]);
      if (index === -1 || score[index] < other[index]) continue;
    }
    selected.set(session.sessionId, session);
  }
  return [...selected.values()];
}

// Absence is a real input (e.g. a ledger can appear later). An error
// inspecting a file, on the other hand, cannot establish a cache hit.
function inputToken(path) {
  try {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat) return '-';
    return stat.isFile() ? statToken(stat) + ':' + stat.mode : null;
  } catch {
    return null;
  }
}

function sessionSignature({ sessionPath, group, strict }, context) {
  const tokens = SESSION_INPUTS.map(name => inputToken(join(sessionPath, name)));
  if (tokens.includes(null) || group.cwdToken === null) return null;
  return [context, strict, group.cwdToken, ...tokens].join('|');
}

// Bind the payload too: even damage that leaves well-formed JSON is a miss.
function cachedSession(row, signature) {
  if (!row || !signature || typeof row.payload !== 'string') return null;
  if (row.sig !== hashManifest([signature, row.payload])) return null;
  try {
    return JSON.parse(row.payload);
  } catch {
    return null;
  }
}

function stageSession(updates, cacheAlgo, key, signature, parsed) {
  // JSON would turn a non-finite counter into null, changing the sum when
  // combined with another session. Never persist an unexpected model object.
  if (!Number.isFinite(parsed.unreadTurns) || parsed.entries.some(entry =>
    typeof entry.model !== 'string' || !Number.isFinite(entry.inputTokens + entry.outputTokens
      + entry.cachedInputTokens + entry.reasoningOutputTokens))) return;
  try {
    const payload = JSON.stringify(parsed);
    updates.push({ key, sig: hashManifest([signature, payload]), payload });
  } catch {
    // A session too large to serialize still contributes to this run.
    return;
  }
  // A cold history can outlast a desktop sync. Keep completed work for
  // the next run without holding a transaction while reading source files.
  if (updates.length >= CACHE_BATCH_SIZE) {
    commitFileEntries(SOURCE, cacheAlgo, updates);
    updates.length = 0;
  }
}

// Keep only accounting and timing data. Aggregation still runs across all
// sessions in discovery order, including rounding after summing token counts.
async function readSession(session) {
  const { sessionPath, group, strict } = session;
  group.project ??= projectFromGroupDir(group, strict);
  const summary = readSessionJson(session, 'summary.json');
  if (strict && summary === null) throw new Error('Invalid Grok summary');
  const cwd = summary?.info?.cwd || summary?.git_root_dir;
  const project = cwd ? projectFromPath(cwd) : group.project;
  const fallbackModel = summary?.current_model_id || 'unknown';
  const entries = [];
  const events = [];
  const turnTimestamps = [];
  let unreadTurns = 0;

  await forEachJsonlLine(join(sessionPath, 'updates.jsonl'), session, (obj) => {
    const kind = obj?.params?.update?.sessionUpdate;
    const timestamp = toDate(obj?.timestamp);
    if (!timestamp) return;
    if (kind === 'turn_completed') {
      turnTimestamps.push(timestamp);
      emitTurnUsage(entries, obj.params.update.usage, timestamp, fallbackModel);
    }
    if (kind === 'user_message_chunk') events.push([timestamp.getTime(), 'user']);
    else if (kind === 'agent_message_chunk' || kind === 'turn_completed') {
      events.push([timestamp.getTime(), 'assistant']);
    }
  });

  // Pair 1.x ledger turns with the completion times in order. ACP usage
  // takes precedence for the whole session, even if a ledger exists too.
  if (!entries.length) {
    const ledger = readUsageLedger(session);
    const records = ledger?.turns?.length ? ledger.turns : (ledger?.session ? [ledger.session] : []);
    const sessionTimestamp = toDate(summary?.updated_at || summary?.last_active_at || summary?.created_at);
    for (const [index, record] of records.entries()) {
      const usage = ledgerRecordUsage(record);
      const timestamp = turnTimestamps[index] || sessionTimestamp;
      if (usage && timestamp) emitTurnUsage(entries, usage, timestamp, fallbackModel);
    }
  }

  // Format canary: preserve the warning on hits without storing the signals.
  if (!entries.length) {
    const signals = readSessionJson(session, 'signals.json', false);
    const count = Number(signals?.turnCount);
    if (count > 0 && Array.isArray(signals?.modelsUsed) && signals.modelsUsed.some(Boolean)) {
      unreadTurns = count;
    }
  }

  if (!events.length) {
    await forEachJsonlLine(join(sessionPath, 'events.jsonl'), session, (obj) => {
      const timestamp = toDate(obj.ts || obj.timestamp);
      if (!timestamp) return;
      if (obj.type === 'turn_started') events.push([timestamp.getTime(), 'user']);
      else if (obj.type === 'turn_ended' || obj.type === 'first_token') {
        events.push([timestamp.getTime(), 'assistant']);
      }
    });
  }

  const envelope = !events.length;
  if (envelope) {
    const created = toDate(summary?.created_at || summary?.info?.created_at);
    const updated = toDate(summary?.updated_at || summary?.last_active_at);
    if (created) events.push([created.getTime(), 'user']);
    if (updated && updated.getTime() !== created?.getTime()) events.push([updated.getTime(), 'assistant']);
  }
  return { project, entries, events, envelope, unreadTurns };
}

/**
 * Parse all Grok sessions under the configured sessions root(s).
 * @returns {Promise<{ buckets: object[], sessions: object[] }>}
 */
export async function parse({ extraRoots = [] } = {}) {
  if (!process.env.VIBE_USAGE_GROK_SESSIONS?.trim()) {
    for (const root of extraRoots) {
      const sessionsDir = grokSessionsDir(root);
      try {
        if (!statSync(sessionsDir).isDirectory()) throw new Error('not a directory');
      } catch {
        return {
          buckets: [],
          sessions: [],
          skipped: true,
          warnings: [`grok: 额外根目录不可用，已跳过本次 Grok 同步: ${normalizeExtraRoot(root)}`],
        };
      }
    }
  }
  const strictRoots = process.env.VIBE_USAGE_GROK_SESSIONS?.trim()
    ? new Set()
    : new Set(extraRoots.map(grokSessionsDir));
  const sessionRoots = findGrokDataDirs(extraRoots);
  for (const configuredRoot of strictRoots) {
    if (!sessionRoots.includes(configuredRoot)) sessionRoots.push(configuredRoot);
  }
  // findGrokDataDirs returns sessions dirs; also allow empty → try default once
  const roots = sessionRoots.length > 0 ? sessionRoots : [getGrokSessionsDir()].filter(existsSync);
  if (roots.length === 0) return { buckets: [], sessions: [] };

  const candidates = [];
  const scannedDirs = [];
  for (const sessionsDir of roots) {
    try {
      for (const session of listSessionDirs(sessionsDir, strictRoots.has(sessionsDir), scannedDirs)) {
        candidates.push(session);
      }
    } catch {
      return {
        buckets: [], sessions: [], skipped: true,
        warnings: [`grok: 额外根目录读取失败，已保留上次同步数据: ${sessionsDir}`],
      };
    }
  }

  const selected = roots.length > 1 ? selectCopies(candidates) : candidates;
  const cacheOn = parserCacheAvailable();
  // Node majors differ in how readline splits JSON strings containing Unicode
  // line separators, so none may use another's result. Each has its own rows:
  // the desktop app bundles its Node, a background service uses the user's, and
  // with the major in the signature they replaced each other's on every sync.
  const cacheAlgo = GROK_CACHE_ALGO * 1000 + Number(process.versions.node.split('.')[0]);
  // Local dates depend on TZ.
  const context = cacheOn ? localTimeZoneToken() : null;
  const cached = cacheOn
    ? loadFileEntries(SOURCE, cacheAlgo, selected.map(s => s.sessionPath))
    : null;
  const updates = [];
  const entries = [];
  const sessionEvents = [];
  const timed = new Set();
  const unreadSessions = [];

  for (const session of selected) {
    const { sessionId, sessionPath, group, strict, configuredRoot } = session;
    if (cacheOn && group.cwdToken === undefined) group.cwdToken = inputToken(group.cwdFile);
    const signature = cacheOn ? sessionSignature(session, context) : null;
    let parsed = cachedSession(cached?.get(sessionPath), signature);
    cached?.delete(sessionPath);
    if (!parsed) {
      try {
        parsed = await readSession(session);
      } catch (err) {
        if (!strict) throw err;
        return {
          buckets: [], sessions: [], skipped: true,
          warnings: [`grok: 额外根目录读取失败，已保留上次同步数据: ${configuredRoot}`],
        };
      }
      // Never stamp a partial read with the newer stat of a growing file.
      if (signature && !session.failed && !group.failed
        && inputToken(group.cwdFile) === group.cwdToken
        && sessionSignature(session, context) === signature) {
        stageSession(updates, cacheAlgo, sessionPath, signature, parsed);
      }
    }

    const { project, events, envelope, unreadTurns } = parsed;
    for (const entry of parsed.entries) entries.push({ source: SOURCE, project, ...entry });
    if (unreadTurns) unreadSessions.push({ sessionId, turnCount: unreadTurns });
    // Within a single root the same id can occur in two project groups.
    // Use summary timestamps only if no earlier copy supplied any timing.
    if (envelope && timed.has(sessionId)) continue;
    for (const [ms, role] of events) {
      sessionEvents.push({ sessionId, source: SOURCE, project, timestamp: new Date(ms), role });
    }
    if (events.length) timed.add(sessionId);
  }

  if (cacheOn) {
    commitFileEntries(SOURCE, cacheAlgo, updates);
    // An unselected copy is still live and may win on the next run.
    pruneFileEntries(SOURCE, cacheAlgo, scannedDirs, candidates.map(s => s.sessionPath));
  }

  return {
    buckets: aggregateToBuckets(entries),
    sessions: extractSessions(sessionEvents),
    ...(unreadSessions.length > 0 && {
      warnings: [
        `grok: ${unreadSessions.length} 个会话有已完成轮次但未读到用量（例如 ${unreadSessions[0].sessionId}，${unreadSessions[0].turnCount} 轮），` +
        '可能是 Grok 又更改了用量落盘格式，请反馈；本次未上传这些会话的用量。',
      ],
    }),
  };
}
