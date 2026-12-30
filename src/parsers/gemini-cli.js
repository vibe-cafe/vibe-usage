import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { homedir } from 'node:os';
import { aggregateToBuckets, extractSessions } from './aggregate.js';

const TMP_DIR = join(homedir(), '.gemini', 'tmp');

// Gemini CLI session storage:
//   ~/.gemini/tmp/<project_hash>/chats/session-<ts>-<id>.jsonl   (current, v0.39+)
//   ~/.gemini/tmp/<project_hash>/chats/session-<ts>-<id>.json    (legacy, single JSON object)
//   ~/.gemini/tmp/<project_hash>/chats/<parent_id>/<sub_id>.jsonl (subagent sessions, nested)
// The .jsonl migration (PR #23749, ~v0.39.0) made the old .json-only glob miss every new
// session — collect both extensions, and recurse one level for nested subagent files.

/**
 * Walk each project's chats/ directory and collect every session file
 * (both .json and .jsonl), descending into subagent subdirectories.
 */
function findSessionFiles(baseDir) {
  const results = [];
  if (!existsSync(baseDir)) return results;

  let projectDirs;
  try {
    projectDirs = readdirSync(baseDir, { withFileTypes: true });
  } catch {
    return results;
  }

  for (const entry of projectDirs) {
    if (!entry.isDirectory()) continue;
    collectChatFiles(join(baseDir, entry.name, 'chats'), results, 0);
  }
  return results;
}

function collectChatFiles(dir, out, depth) {
  if (depth > 2) return; // chats/ + nested subagent dirs is as deep as it goes
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      collectChatFiles(full, out, depth + 1);
    } else if (e.name.endsWith('.jsonl') || e.name.endsWith('.json')) {
      out.push(full);
    }
  }
}

/**
 * Read a session file into a uniform { messages, directories } shape.
 * .jsonl: line 1 is session metadata, each following line is one record.
 * .json:  a single ConversationRecord object with a messages[] array.
 */
function readRecords(filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }

  if (filePath.endsWith('.jsonl')) {
    const messages = [];
    const messageIndexById = new Map();
    let directories = null;
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        continue;
      }
      // The metadata line carries directories; message lines carry a `type`.
      if (!directories && Array.isArray(obj.directories)) directories = obj.directories;
      if (typeof obj.type !== 'string' && typeof obj.role !== 'string') continue;
      // v0.39+ appends the whole message again, with the same id, whenever its
      // tokens or tool calls change. Keep the last version, as Gemini CLI's own
      // loader does. Control lines carry no `type` and are skipped on purpose:
      // `$set.messages` (v0.44-v0.63) repeats messages that have their own line
      // and adds only ones without tokens, such as the startup environment
      // context; `$rewindTo` and `$patch` do not undo usage that happened.
      const id = typeof obj.id === 'string' ? obj.id : null;
      const index = id === null ? undefined : messageIndexById.get(id);
      if (index === undefined) {
        if (id !== null) messageIndexById.set(id, messages.length);
        messages.push(obj);
      } else {
        messages[index] = obj;
      }
    }
    return { messages, directories };
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  return {
    messages: data.messages || data.history || [],
    directories: Array.isArray(data.directories) ? data.directories : null,
  };
}

// Model/assistant messages are recorded as type 'gemini'; user turns as 'user'.
// info/error/warning are system noise and skipped. `role` is accepted as a
// fallback for any older format that used it.
function classifyRole(msg) {
  const t = msg.type ?? msg.role;
  if (t === 'user') return 'user';
  if (t === 'gemini' || t === 'model' || t === 'assistant') return 'assistant';
  return null;
}

// Tool results are `user` lines of their own since v0.44: the next reply starts
// there, but nobody typed them.
function isToolResult(content) {
  return Array.isArray(content) && content.some(part => part?.functionResponse);
}

// Context Gemini CLI writes as a `user` line at startup: the environment (since
// v0.64) and the output of a SessionStart hook (since v0.44). The closing tag is
// checked because `gemini -p` puts the hook output and the prompt in one text; a
// line with more parts is a prompt as well.
function isStartupContext(content) {
  const text = Array.isArray(content) && content.length === 1 ? content[0]?.text : content;
  return typeof text === 'string'
    && /^<(session|hook)_context>[^]*<\/\1_context>$/.test(text.trim());
}

// Tokens live in msg.tokens.{input,output,cached,thoughts} (TokensSummary, the
// API's counts: `input` includes cached, `output` does not include thoughts).
// Fall back to the raw Gemini API usageMetadata shape for any legacy record that
// stored it.
function extractTokens(msg) {
  const t = msg.tokens;
  if (t) {
    const cached = t.cached || 0;
    const thoughts = t.thoughts || 0;
    return {
      inputTokens: (t.input || 0) - cached,
      outputTokens: t.output || 0,
      cachedInputTokens: cached,
      reasoningOutputTokens: thoughts,
    };
  }
  const u = msg.usageMetadata || msg.usage;
  if (u) {
    const cached = u.cachedContentTokenCount || 0;
    const thoughts = u.thoughtsTokenCount || 0;
    return {
      inputTokens: (u.promptTokenCount || u.input_tokens || 0) - cached,
      outputTokens: u.candidatesTokenCount || u.output_tokens || 0,
      cachedInputTokens: cached,
      reasoningOutputTokens: thoughts,
    };
  }
  return null;
}

function projectFromDirectories(directories) {
  if (!directories || directories.length === 0) return 'unknown';
  const first = directories[0];
  if (!first) return 'unknown';
  return basename(String(first).replace(/[\\/]+$/, '')) || 'unknown';
}

export async function parse() {
  const sessionFiles = findSessionFiles(TMP_DIR);
  if (sessionFiles.length === 0) return { buckets: [], sessions: [] };

  const entries = [];
  const sessionEvents = [];

  for (const filePath of sessionFiles) {
    const record = readRecords(filePath);
    if (!record) continue;

    const project = projectFromDirectories(record.directories);

    for (const msg of record.messages) {
      const role = classifyRole(msg);
      if (!role) continue;
      if (role === 'user' && isStartupContext(msg.content)) continue;

      const stamp = msg.timestamp || msg.createTime;
      if (!stamp) continue;
      const ts = new Date(stamp);
      if (isNaN(ts.getTime())) continue;

      const tokens = role === 'assistant' ? extractTokens(msg) : null;
      sessionEvents.push({
        sessionId: filePath,
        source: 'gemini-cli',
        project,
        timestamp: ts,
        role,
        ...(role === 'user' && isToolResult(msg.content) ? { timingOnly: true } : {}),
        // Model time: the reply's output, thoughts included, sets its cap.
        ...(tokens ? { outputTokens: tokens.outputTokens + tokens.reasoningOutputTokens } : {}),
      });

      if (role !== 'assistant') continue;
      if (!tokens) continue;

      entries.push({
        source: 'gemini-cli',
        model: msg.model || 'unknown',
        project,
        timestamp: ts,
        ...tokens,
      });
    }
  }

  return { buckets: aggregateToBuckets(entries), sessions: extractSessions(sessionEvents) };
}
