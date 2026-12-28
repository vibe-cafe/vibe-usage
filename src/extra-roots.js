import { accessSync, closeSync, constants, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { openCodeStore } from './opencode-roots.js';
import { codexSessionDirs } from './codex-roots.js';
import { inspectHermesHome } from './hermes-roots.js';
import { inspectKikiHome } from './kiki-roots.js';
import { orcaAntigravityConversationDirs } from './orca-roots.js';

export const EXTRA_ROOT_SOURCES = ['antigravity', 'claude-code', 'codex', 'devin', 'grok', 'opencode', 'pi-coding-agent', 'hermes', 'kiki'];

// Probing a candidate Pi store has three outcomes, never two: a confirmed
// session, a directory proven to hold none, and one that could not be read.
// Collapsing the last two into a single false is what let an unreadable subtree
// be treated as an empty one.
const PI_SESSIONS_FOUND = 'found';
const PI_SESSIONS_ABSENT = 'absent';
const PI_SESSIONS_UNREADABLE = 'unreadable';

export function extraRootList(value) {
  return Array.isArray(value) ? value.filter(root => typeof root === 'string' && root.trim()) : [];
}

export function normalizeExtraRoot(value) {
  const trimmed = value.trim();
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return resolve(homedir(), trimmed.slice(2));
  }
  return resolve(trimmed);
}

function isReadableDirectory(path) {
  try {
    if (!statSync(path).isDirectory()) return false;
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function isCodexHome(path) {
  return isReadableDirectory(path) && codexSessionDirs(path).some(isReadableDirectory);
}

// Multica stores task-local Codex homes below a bounded
// <container>/<workspace>/<task>/codex-home hierarchy. Do not follow symlinks
// or descend beyond that shape: configured containers may also contain large
// workdirs that are unrelated to usage logs.
export function discoverCodexHomes(value, maxDepth = 3) {
  const root = normalizeExtraRoot(value);
  if (isCodexHome(root)) return { root, homes: [root], readable: true };
  if (!isReadableDirectory(root)) return { root, homes: [], readable: false };

  const homes = [];
  const queue = [{ path: root, depth: 0 }];
  let readable = true;
  while (queue.length > 0) {
    const current = queue.shift();
    let children;
    try {
      children = readdirSync(current.path, { withFileTypes: true });
    } catch {
      readable = false;
      continue;
    }
    for (const child of children) {
      // Dirent#isDirectory is false for symbolic links, so traversal stays
      // inside the explicitly selected tree.
      if (!child.isDirectory()) continue;
      const childPath = join(current.path, child.name);
      const depth = current.depth + 1;
      if (basename(childPath) === 'codex-home' && isCodexHome(childPath)) {
        homes.push(childPath);
        continue;
      }
      if (depth < maxDepth) queue.push({ path: childPath, depth });
    }
  }
  return { root, homes: [...new Set(homes)], readable };
}

export function grokSessionsDir(value) {
  return join(normalizeExtraRoot(value), 'sessions');
}

export function grokAgentSessionsDir(sessionsDir) {
  return join(dirname(sessionsDir), 'agent-host', 'sessions');
}

export function antigravityConversationDirs(value) {
  const root = normalizeExtraRoot(value);
  return [
    join(root, '.gemini', 'antigravity', 'conversations'),
    join(root, '.gemini', 'antigravity-cli', 'conversations'),
    join(root, '.gemini', 'antigravity-ide', 'conversations'),
  ];
}

// Configured roots propagate read errors. Discovery warns and keeps scanning siblings.
function antigravityEntries(dir, warnings) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    if (!warnings) throw err;
    warnings.push(`antigravity: cannot read directory ${dir}: ${err.message}`);
    return null;
  }
}

function hasCascadeDb(dir, warnings) {
  return antigravityEntries(dir, warnings)?.some(entry =>
    (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith('.db'));
}

// --app-data-dir is a name chosen by the launcher. Only check immediate
// children of its --gemini-dir for the conversations/*.db layout.
function acpConversationDirs(geminiDir, warnings) {
  return (antigravityEntries(geminiDir, warnings) || [])
    .filter(entry => entry.isDirectory())
    .map(entry => join(geminiDir, entry.name, 'conversations'))
    .filter(dir => hasCascadeDb(dir, warnings));
}

function configuredAntigravityDirs(root) {
  const legacy = antigravityConversationDirs(root).filter(dir => antigravityEntries(dir));
  if (legacy.length) return legacy;
  if (basename(root) === 'conversations') return hasCascadeDb(root) ? [root] : [];
  const direct = join(root, 'conversations');
  if (hasCascadeDb(direct)) return [direct];
  return acpConversationDirs(root);
}

// Only the offline usage reader consumes these directories. The default .pb
// reader uses the three official stores; the quota activity fingerprint adds
// only the automatically discovered T3 stores to them.
export function additionalAntigravityDbDirs(extraRoots) {
  const dirs = new Set();
  const warnings = [];
  for (const root of extraRoots) {
    try {
      const path = normalizeExtraRoot(root);
      const configured = configuredAntigravityDirs(path);
      if (!configured.length) {
        warnings.push(`antigravity: 额外根目录不可用，已保留上次同步数据: ${path}`);
      }
      for (const dir of configured) dirs.add(dir);
    } catch (err) {
      warnings.push(`antigravity: 额外根目录读取失败，已保留上次同步数据: ${err.path}`);
    }
  }
  return { dirs: [...dirs], warnings };
}

export function t3AntigravityDbDirs(home, warnings = []) {
  if (process.env.VIBE_USAGE_ANTIGRAVITY_DIRS?.trim()) return [];
  const provider = join(home, '.t3', 'userdata', 'providers', 'antigravity');
  return (antigravityEntries(provider, warnings) || [])
    .filter(profile => profile.isDirectory())
    .flatMap(profile => acpConversationDirs(join(provider, profile.name), warnings));
}

/**
 * Orca isolates every agy session below <orca>/agy-sessions/<id>/conversations
 * (issue #252). Same non-strict, warning-only treatment as the T3 stores: a
 * damaged or partially written session must never blank the official stores.
 */
export function orcaAntigravityDbDirs(home = homedir()) {
  return orcaAntigravityConversationDirs(home, process.env, process.platform);
}

// Pi's own discoverable settings (PI_CODING_AGENT_SESSION_DIR, `sessionDir` in
// settings.json) name a sessions directory directly, and a harness that calls
// `pi --session <file>` writes bare session trees with no agent home above
// them. Accept either shape, but resolve to exactly one directory per root:
// the parser walks nested directories, so returning both a root and its
// `sessions/` child would read every file twice. Canonical-path dedup in the
// parser makes the overlap harmless even for a mixed root that holds sessions
// directly *and* under `sessions/`.
//
// Every candidate is confirmed by content, never by name alone. A readable but
// unconfirmed `sessions/` child used to win unconditionally, so creating an
// empty `<root>/sessions` was enough to redirect the scan away from a bare
// store's own files — a successful sync reporting zero, which then pruned the
// source's incremental state.
//
// The shape is re-resolved on every run rather than remembered from add-root
// time, and an unresolvable root returns null instead of falling back to the
// root itself. Falling back would turn an agent home that lost its `sessions/`
// child into a readable directory holding no sessions, i.e. exactly the silent
// zero this feature exists to prevent.
//
// Probing is tri-state on purpose. A boolean collapsed "holds no sessions" into
// "could not be read", so making one sibling store unreadable was enough to
// make a container look like an agent home and narrow the scan to `sessions/`,
// dropping every readable sibling with no `skipped` flag. Absence has to be
// proven; where it is only assumed, resolution gives up and the caller skips.
export function piSessionsDir(value) {
  const root = normalizeExtraRoot(value);
  if (!isReadableDirectory(root)) return null;
  // A bare store is identified by the session files it holds directly, and
  // outranks any `sessions/` child: those files are what the user configured.
  const direct = probePiSessions(root, 0);
  if (direct === PI_SESSIONS_FOUND) return root;

  const outside = probePiSessionsOutsideNested(root);
  // Both decisions below rest on absence: that the root holds no sessions
  // directly, and that no sibling of `sessions/` holds any. An unreadable
  // candidate proves neither, so stop rather than narrow past it.
  if (direct === PI_SESSIONS_UNREADABLE || outside === PI_SESSIONS_UNREADABLE) return null;

  const nested = join(root, 'sessions');
  // Agent-home shape: narrowing to the child is only safe when every confirmed
  // session lives below it. A container whose per-task stores happen to include
  // one named `sessions` is still a container, and resolving it to that child
  // would drop all its siblings — the same silent undercount as above.
  if (
    outside === PI_SESSIONS_ABSENT
    && isReadableDirectory(nested)
    && probePiSessions(nested) === PI_SESSIONS_FOUND
  ) {
    return nested;
  }
  // A configured container holding per-task stores somewhere below it. Anything
  // else — no sessions at all, or a subtree that could not be read — resolves
  // to null, which the parser reports as skipped instead of as an empty sync.
  return probePiSessions(root) === PI_SESSIONS_FOUND ? root : null;
}

// Confirmed sessions in some child other than `sessions/`. The per-child depth
// is one less than the root scan's own so both reach the same files.
function probePiSessionsOutsideNested(root) {
  let children;
  try {
    children = readdirSync(root, { withFileTypes: true });
  } catch {
    return PI_SESSIONS_UNREADABLE;
  }
  let unreadable = false;
  for (const child of children) {
    if (!child.isDirectory() || child.name === 'sessions') continue;
    const probe = probePiSessions(join(root, child.name), 1);
    if (probe === PI_SESSIONS_FOUND) return PI_SESSIONS_FOUND;
    if (probe === PI_SESSIONS_UNREADABLE) unreadable = true;
  }
  return unreadable ? PI_SESSIONS_UNREADABLE : PI_SESSIONS_ABSENT;
}

const PI_PROBE_BYTES = 16 * 1024;
const PI_PROBE_LINES = 10;
// Roles the Pi parser turns into events; anything else contributes nothing.
const PI_MESSAGE_ROLES = new Set(['user', 'assistant', 'toolResult']);

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

// Pi's session format opens a store with a full SessionHeader. `version` is
// written as both a number and a string across real stores, so only its
// presence is required.
function isPiSessionHeader(obj) {
  return obj.type === 'session'
    && obj.version !== undefined
    && obj.version !== null
    && isNonEmptyString(obj.id)
    && isNonEmptyString(obj.timestamp)
    && typeof obj.cwd === 'string';
}

// A store an external harness appends to may carry no header inside the probed
// prefix, so a message record alone can confirm the directory — but only a
// complete one. Matching on `type` and an object-valued `message` accepted
// `{"type":"message","message":{}}`, which the parser reads to exactly zero.
function isPiSessionMessage(obj) {
  return obj.type === 'message'
    && isNonEmptyString(obj.id)
    && 'parentId' in obj
    && isNonEmptyString(obj.timestamp)
    && Boolean(obj.message)
    && typeof obj.message === 'object'
    && PI_MESSAGE_ROLES.has(obj.message.role);
}

// A `.jsonl` extension proves nothing: an unrelated log would validate an
// entirely wrong directory, which the parser then ignores without complaining.
// Neither does a bare `type` name — validation has to require the fields the
// parser reads, or a malformed lookalike is accepted and still syncs zero.
// A file that cannot be opened is reported as unreadable, not as "not a
// session": it may well be the store the user configured.
function probePiSessionFile(filePath) {
  let text;
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const buffer = Buffer.alloc(PI_PROBE_BYTES);
    const read = readSync(fd, buffer, 0, PI_PROBE_BYTES, 0);
    text = buffer.subarray(0, read).toString('utf8');
    // A prefix read can cut the final line in half; drop the partial tail.
    if (read === PI_PROBE_BYTES) text = text.slice(0, text.lastIndexOf('\n') + 1);
  } catch {
    return PI_SESSIONS_UNREADABLE;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch { /* already closed */ }
    }
  }

  let checked = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    if (++checked > PI_PROBE_LINES) return PI_SESSIONS_ABSENT;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;
    if (isPiSessionHeader(obj) || isPiSessionMessage(obj)) return PI_SESSIONS_FOUND;
  }
  return PI_SESSIONS_ABSENT;
}

// A session store is only recognizable by the Pi session files in it. Stay
// shallow: a configured root may sit next to large unrelated trees.
//
// `found` outranks `unreadable`: one confirmed session is enough to resolve the
// shape, and the shared parser reports whatever it cannot read on the way in.
// `unreadable` outranks `absent`, so a caller never mistakes a subtree it could
// not open for one it proved empty.
function probePiSessions(dir, depth = 2) {
  let children;
  try {
    children = readdirSync(dir, { withFileTypes: true });
  } catch {
    return PI_SESSIONS_UNREADABLE;
  }
  let unreadable = false;
  // Dirent#isDirectory is false for symbolic links, matching the parser's own
  // walk: linked session files are read, linked directories are not entered.
  for (const child of children) {
    if (child.isDirectory() || !child.name.endsWith('.jsonl')) continue;
    const probe = probePiSessionFile(join(dir, child.name));
    if (probe === PI_SESSIONS_FOUND) return PI_SESSIONS_FOUND;
    if (probe === PI_SESSIONS_UNREADABLE) unreadable = true;
  }
  if (depth > 0) {
    for (const child of children) {
      if (!child.isDirectory()) continue;
      const probe = probePiSessions(join(dir, child.name), depth - 1);
      if (probe === PI_SESSIONS_FOUND) return PI_SESSIONS_FOUND;
      if (probe === PI_SESSIONS_UNREADABLE) unreadable = true;
    }
  }
  return unreadable ? PI_SESSIONS_UNREADABLE : PI_SESSIONS_ABSENT;
}

export function claudeProjectsDir(value) {
  const root = normalizeExtraRoot(value);
  return [join(root, 'projects'), join(root, 'transcripts')].filter(isReadableDirectory);
}

function isReadableFile(path) {
  try {
    accessSync(path, constants.R_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve a Devin root to one or more sessions.db files. Accepts the file
 * itself, a Devin data dir, or an Orca managed-data-accounts container. Bounded
 * to one child level so a large container is never walked recursively.
 */
export function devinDbPaths(value) {
  const root = normalizeExtraRoot(value);
  if (isReadableFile(root) && root.endsWith('.db')) return [root];
  if (!isReadableDirectory(root)) return [];

  const found = [];
  const consider = path => { if (isReadableFile(path)) found.push(path); };
  for (const relative of [
    'sessions.db',
    join('cli', 'sessions.db'),
    join('devin', 'cli', 'sessions.db'),
    join('data', 'devin', 'cli', 'sessions.db'),
  ]) consider(join(root, relative));

  let children = [];
  try {
    children = readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() || entry.isSymbolicLink())
      .map(entry => join(root, entry.name));
  } catch { /* Unreadable children are skipped, not fatal. */ }
  for (const child of children) {
    for (const relative of [
      'sessions.db',
      join('cli', 'sessions.db'),
      join('devin', 'cli', 'sessions.db'),
      join('data', 'devin', 'cli', 'sessions.db'),
    ]) consider(join(child, relative));
  }
  return [...new Set(found)].sort();
}

export function validateExtraRoot(source, value) {
  if (!EXTRA_ROOT_SOURCES.includes(source)) {
    return { ok: false, path: value, reason: `不支持的工具: ${source}` };
  }
  const path = normalizeExtraRoot(value);
  if (source === 'codex') {
    const result = discoverCodexHomes(path);
    return {
      ok: result.readable && result.homes.length > 0,
      path,
      reason: '需要是 Codex Home，或包含 */*/codex-home 的 Multica 容器',
    };
  }
  if (source === 'claude-code') {
    const dirs = claudeProjectsDir(path);
    return {
      ok: dirs.length > 0,
      path,
      reason: '需要包含 projects/ 或 transcripts/',
    };
  }
  if (source === 'opencode') {
    try {
      return { ok: openCodeStore(path) !== null, path,
        reason: '需要包含可读的 opencode.db 或 storage/message/' };
    } catch (err) {
      return { ok: false, path, reason: `无法读取 OpenCode 目录: ${err.message}` };
    }
  }
  if (source === 'pi-coding-agent') {
    // piSessionsDir only returns a directory it has already confirmed by
    // content, so there is nothing left to re-check here.
    return {
      ok: piSessionsDir(path) !== null,
      path,
      reason: '需要是直接包含 Pi 会话 .jsonl 的目录，或包含 sessions/ 的 Pi agent 目录',
    };
  }
  if (source === 'hermes') {
    const inspected = inspectHermesHome(path);
    return {
      ok: inspected.ok,
      path,
      reason: inspected.error
        ? `无法读取 Hermes 目录: ${inspected.error.message}`
        : '需要包含可读的 state.db 或 profiles/*/state.db',
    };
  }
  if (source === 'kiki') {
    const inspected = inspectKikiHome(path);
    return {
      ok: inspected.ok,
      path,
      reason: inspected.error
        ? `无法读取 Kiki 目录: ${inspected.error.message}`
        : '需要包含可读的 sessions/ 目录',
    };
  }
  if (source === 'devin') {
    const paths = devinDbPaths(path);
    return {
      ok: paths.length > 0, path,
      reason: '需要 sessions.db 文件，或包含 devin/cli/sessions.db 的 Devin 数据目录',
    };
  }
  if (source === 'antigravity') {
    const { dirs } = additionalAntigravityDbDirs([path]);
    return {
      ok: dirs.length > 0, path,
      reason: '请选择包含 .gemini/antigravity*/conversations/ 的 Home，或选择 T3 的 --gemini-dir（配置哈希目录）、--app-data-dir 或其中存有 .db 的 conversations 目录',
    };
  }
  const sessions = grokSessionsDir(path);
  return {
    ok: isReadableDirectory(sessions) || isReadableDirectory(grokAgentSessionsDir(sessions)),
    path,
    reason: '需要包含 sessions/ 或 agent-host/sessions/',
  };
}
