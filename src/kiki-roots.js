import { closeSync, existsSync, opendirSync, openSync, realpathSync, statSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';
import { homedir } from 'node:os';
import { resolveKimiCodeRoots } from './kimi-roots.js';

// Kiki is a separate tool, even when it uses a Kimi model/provider.
export const KIKI_SOURCE_ID = 'kiki';

export function resolveKikiRoots(env = process.env, platform = process.platform, home = homedir()) {
  const pathImpl = platform === 'win32' ? win32 : posix;
  return [env.VIBE_USAGE_KIKI_DIR?.trim() || env.KIKI_HOME?.trim() || pathImpl.join(home, '.kiki')];
}

function checkReadableDir(dir) {
  let stat;
  try {
    stat = statSync(dir);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return { readable: false, error: null };
    return { readable: false, error: err };
  }
  if (!stat.isDirectory()) return { readable: false, error: null };
  let handle;
  try {
    handle = opendirSync(dir);
    return { readable: true, error: null };
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return { readable: false, error: null };
    return { readable: false, error: err };
  } finally {
    if (handle) {
      try { handle.closeSync(); } catch { /* already closed */ }
    }
  }
}

function checkOptionalReadableFile(filePath) {
  let stat;
  try {
    stat = statSync(filePath);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    return err;
  }
  if (!stat.isFile()) {
    return Object.assign(new Error(`not a file: ${filePath}`), { code: 'EISDIR' });
  }
  let fd;
  try {
    fd = openSync(filePath, 'r');
    return null;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    return err;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

// Validate a Kiki home root (<home>/sessions plus optional readable session_index.jsonl).
// Read errors (anything other than ENOENT/ENOTDIR on sessions/ or ENOENT on
// session_index.jsonl) surface in `error` so the parser skips the source instead
// of pruning prior upload state or emitting fallback project keys.
export function inspectKikiHome(homePath) {
  if (typeof homePath !== 'string' || !homePath.trim()) {
    return { ok: false, home: null, sessionsDir: null, error: null };
  }
  const sessionsDir = join(homePath, 'sessions');
  const sessions = checkReadableDir(sessionsDir);
  if (sessions.error) {
    return { ok: false, home: null, sessionsDir: null, error: sessions.error };
  }
  if (!sessions.readable) {
    return { ok: false, home: null, sessionsDir: null, error: null };
  }
  const indexError = checkOptionalReadableFile(join(homePath, 'session_index.jsonl'));
  if (indexError) {
    return { ok: false, home: null, sessionsDir: null, error: indexError };
  }
  return { ok: true, home: homePath, sessionsDir, error: null };
}

// Never collect the same physical home or sessions store under both tool identities.
export function independentKikiRoots(excludeRoots = [], roots = resolveKikiRoots()) {
  const identity = path => {
    try { return realpathSync(path); } catch { return path; }
  };
  const sessionsIdentity = root => {
    try { return realpathSync(join(root, 'sessions')); } catch { return null; }
  };
  const seenHomes = new Set();
  const seenSessions = new Set();
  for (const root of excludeRoots) {
    seenHomes.add(identity(root));
    const sessionsKey = sessionsIdentity(root);
    if (sessionsKey) seenSessions.add(sessionsKey);
  }
  return roots.filter(root => {
    const homeKey = identity(root);
    const sessionsKey = sessionsIdentity(root);
    if (seenHomes.has(homeKey) || (sessionsKey && seenSessions.has(sessionsKey))) return false;
    seenHomes.add(homeKey);
    if (sessionsKey) seenSessions.add(sessionsKey);
    return true;
  });
}

export function findKikiDataDirs(extraRoots = []) {
  const candidateRoots = [...resolveKikiRoots()];
  for (const root of extraRoots) {
    if (typeof root !== 'string' || !root.trim()) continue;
    // Detection is best-effort. The parser reports missing or unreadable extra
    // roots as skipped so sync cannot treat a failed read as empty.
    const inspected = inspectKikiHome(root);
    if (inspected.ok) candidateRoots.push(inspected.home);
  }
  return independentKikiRoots(resolveKimiCodeRoots(), candidateRoots)
    .map(root => join(root, 'sessions'))
    .filter(existsSync);
}
