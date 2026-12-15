import { createReadStream, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { projectFromCwd, readJsonSafe } from './fs-utils.js';
import { estimateKiroInput } from './kiro-context.js';

function childDirectories(path) {
  try {
    return readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
  } catch {
    return [];
  }
}

function findSessions(root) {
  const sessions = [];
  for (const workspace of childDirectories(root)) {
    if (workspace === 'cli') continue;
    const workspaceDir = join(root, workspace);
    for (const id of childDirectories(workspaceDir)) {
      // Kiro imports a resumed v2 chat into cli_<uuid>_<suffix>. Its
      // imported replies can carry the import time instead of the call time.
      // Skip that entire copy, including later turns: no safe boundary yet.
      if (!id.startsWith('sess_')) continue;
      const dir = join(workspaceDir, id);
      const meta = readJsonSafe(join(dir, 'session.json'));
      if (!meta || (meta.id && meta.id !== id)) continue;
      const path = join(dir, 'messages.jsonl');
      try {
        const file = statSync(path);
        if (file.isFile() && file.size > 0) sessions.push({ id, path, meta, size: file.size });
      } catch {
        // A session can be removed while the dashboard is being scanned.
      }
    }
  }
  // Prefer the longest copy of the same session. Original sessions precede
  // forks when both contain copies of the same response records.
  return sessions.sort((a, b) => String(a.meta.createdAt || '').localeCompare(String(b.meta.createdAt || '')) ||
    a.id.localeCompare(b.id) || b.size - a.size || a.path.localeCompare(b.path));
}

async function readSession({ path, meta, size }, estimateTokens, imageTokens, overhead) {
  const project = projectFromCwd(meta.workspacePaths?.[0] || meta.rootPaths?.[0] || meta.cwd);
  const calls = [];
  const promptIds = [];
  let promptId;
  const seen = new Set();
  const contextBefore = new Map();
  let pendingInput = 0;
  let cumulative = 0;
  let previousContext;
  let call = null;

  function callTokens() {
    return call ? call.inputTokens + call.outputTokens + call.reasoningOutputTokens + call.signatureTokens : 0;
  }

  function flush() {
    if (!call) return;
    const { key, timestamp, outputTokens, reasoningOutputTokens } = call;
    previousContext = estimateKiroInput(call.contextUsage, call.model, previousContext,
      call.inputTokens, cumulative, overhead, timestamp);
    const { inputTokens, cachedInputTokens, calibrated } = previousContext;
    if (inputTokens || outputTokens || reasoningOutputTokens || calibrated) {
      calls.push({ key, entry: {
        source: 'kiro',
        model: call.model || 'kiro-token-estimate',
        project,
        timestamp,
        inputTokens,
        outputTokens,
        reasoningOutputTokens,
        cachedInputTokens,
      }, promptId: call.promptId });
    }
    cumulative += callTokens();
    call = null;
  }

  const input = createReadStream(path, { encoding: 'utf8', end: size - 1 });
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch {
      if (line.trim()) promptIds.push(null);
      continue;
    }
    const payload = row?.payload;
    if (!payload) continue;
    const timestamp = typeof row.timestamp === 'string' ? new Date(row.timestamp) : null;
    if (!timestamp || !Number.isFinite(timestamp.getTime())) {
      if (payload.type === 'user') promptIds.push(null);
      continue;
    }
    const key = typeof row.id === 'string' ? `${row.id}|${row.timestamp}` : null;
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);

    if (payload.type === 'tombstone' &&
      (payload.kind === 'summarization' || payload.kind === 'checkpoint_revert')) {
      flush();
      const boundary = payload.effectiveFromMessageId;
      cumulative = contextBefore.get(boundary) ?? 0;
      previousContext = { model: previousContext?.model };
      promptId = undefined;
      pendingInput = 0;
      // Checkpoints in the removed suffix can no longer be rewind targets.
      let removed = !contextBefore.has(boundary);
      for (const id of contextBefore.keys()) {
        if (id === boundary) removed = true;
        if (removed) contextBefore.delete(id);
      }
      continue;
    }
    if (typeof row.id === 'string') {
      contextBefore.set(row.id, cumulative + callTokens() + pendingInput);
    }
    if (payload.type === 'assistant' && payload.operationType === 'Summary') {
      flush();
      previousContext = { model: previousContext?.model };
      cumulative += estimateTokens(payload.content);
      continue;
    }

    if (payload.type === 'user' || payload.type === 'tool_result') {
      if (payload.type === 'user') {
        promptId = row.id;
        promptIds.push(promptId);
      }
      pendingInput += estimateTokens(payload.content) + (Array.isArray(payload.images) ? payload.images.length * imageTokens : 0);
      if (call) call.receivedInput = true;
      continue;
    }
    if (payload.type === 'turn_start' || payload.type === 'turn_end' || payload.type === 'usage_summary') {
      flush();
      if (payload.type !== 'turn_start') {
        promptId = undefined;
        pendingInput = 0;
      }
      continue;
    }
    if (payload.type === 'session_metadata' && payload.key === 'contextUsage') {
      // executionId identifies the turn, not the individual response. After
      // a tool result the next snapshot may precede the next assistant row.
      if (call && !call.receivedInput && typeof payload.executionId === 'string' &&
        payload.executionId && payload.executionId === call.executionId &&
        (!payload.responseMessageId || payload.responseMessageId === call.responseMessageId)) {
        call.contextUsage ??= payload.value;
      }
      continue;
    }
    if (payload.type !== 'assistant' && payload.type !== 'tool_call') continue;

    const { responseMessageId, executionId } = payload;
    const sameResponse = responseMessageId && responseMessageId === call?.responseMessageId;
    if (call && ((executionId && call.executionId && executionId !== call.executionId) ||
      (responseMessageId && call.responseMessageId && !sameResponse) || (call.receivedInput && !sameResponse))) {
      flush();
    }
    if (!call) {
      call = {
        key, timestamp, executionId, responseMessageId, promptId, inputTokens: pendingInput,
        outputTokens: 0, reasoningOutputTokens: 0, signatureTokens: 0, receivedInput: false,
      };
      pendingInput = 0;
    }
    // The session header describes the latest selection and is rewritten on
    // resume. A call's label comes only from records for that call.
    const model = typeof payload.reasoningModelId === 'string' ? payload.reasoningModelId.trim() : '';
    if (model && !/^(?:[^:]+::)*auto$/i.test(model)) call.model ||= model;
    call.executionId ||= executionId;
    call.responseMessageId ||= responseMessageId;
    if (payload.type === 'tool_call') {
      call.outputTokens += estimateTokens({ name: payload.toolName, args: payload.args });
    } else if (payload.operationType === 'Reasoning') {
      call.reasoningOutputTokens += estimateTokens(payload.content);
      call.signatureTokens += estimateTokens(payload.reasoningSignature);
    } else {
      call.outputTokens += estimateTokens(payload.content);
    }
  }
  // A transcript can still be growing. Wait for a closing boundary before
  // assigning a bucket to a tail whose Reasoning row might arrive later.
  return { calls, promptIds };
}

// Only an exact v2 suffix / v3 prefix of user-message IDs establishes a
// continuation. A shared session ID alone, text and timestamps do not. Keep
// every call (including tool rounds) of an overlapping prompt on its v2 key.
function continuationIds(previous, current) {
  const prior = new Set(previous);
  const valid = id => typeof id === 'string' && id.length > 0 && id.trim() === id;
  if (!previous.every(valid) || !current.every(valid) ||
      prior.size !== previous.length || new Set(current).size !== current.length) return new Set();

  const start = previous.indexOf(current[0]);
  if (start === -1) return new Set();
  const overlap = previous.length - start;
  if (overlap >= current.length) return new Set();
  for (let i = 0; i < overlap; i++) {
    if (previous[start + i] !== current[i]) return new Set();
  }
  const tail = current.slice(overlap);
  return tail.some(id => prior.has(id)) ? new Set() : new Set(tail);
}

export async function readKiroV3Sessions(root, estimateTokens, imageTokens, overhead, v2Sessions = new Map()) {
  const sessions = new Map();
  const seenCalls = new Set();
  const v2Prompts = new Set();
  for (const { promptIds } of v2Sessions.values()) {
    for (const id of promptIds) {
      if (typeof id === 'string' && id.trim()) v2Prompts.add(id);
    }
  }
  for (const session of findSessions(root)) {
    if (sessions.has(session.id)) continue;
    let history;
    try {
      history = await readSession(session, estimateTokens, imageTokens, overhead);
    } catch {
      continue;
    }
    if (!history.calls.length) continue;
    const previous = v2Sessions.get(session.id);
    // A fork of an import can have a native-looking name but still contain
    // v2 prompts. Only a same-ID continuation has a provable cut point.
    if (!previous && history.promptIds.some(id => v2Prompts.has(id))) continue;
    const keep = previous && continuationIds(previous.promptIds, history.promptIds);
    const entries = [];
    for (const { key, entry, promptId } of history.calls) {
      if (key && seenCalls.has(key)) continue;
      if (key) seenCalls.add(key);
      if (!keep || keep.has(promptId)) entries.push(entry);
    }
    sessions.set(session.id, entries);
  }
  return sessions;
}
