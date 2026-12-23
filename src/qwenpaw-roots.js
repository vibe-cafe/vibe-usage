import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';

function expandHome(path, home) {
  return path === '~' || /^~[\\/]/.test(path) ? join(home, path.slice(1)) : path;
}

/**
 * QwenPaw's daily token ledger. The rule is QwenPaw's own (v2.3.1
 * `src/qwenpaw/constant.py:101-117,228-231`, `token_usage/manager.py:103-121`,
 * desktop launcher `console/src-tauri/src/backend/runtime.rs:109-131`):
 * `QWENPAW_WORKING_DIR`, then `COPAW_WORKING_DIR` (the project's former name),
 * then `~/.copaw` when it exists, then `~/.qwenpaw`; the file name is
 * `QWENPAW_TOKEN_USAGE_FILE`, and an absolute one replaces the directory.
 *
 * Exactly one ledger is read. QwenPaw uses one working directory at a time, and
 * a directory copied to the new name would hold the same days twice.
 */
export function getQwenpawLedgerPath(env = process.env, home = homedir()) {
  const configured = env.QWENPAW_WORKING_DIR?.trim() || env.COPAW_WORKING_DIR?.trim();
  const legacy = join(home, '.copaw');
  const workingDir = configured
    ? expandHome(configured, home)
    : existsSync(legacy) ? legacy : join(home, '.qwenpaw');
  const file = env.QWENPAW_TOKEN_USAGE_FILE?.trim() || 'token_usage.json';
  return resolve(workingDir, expandHome(file, home));
}

export function findQwenpawLedgers() {
  return [getQwenpawLedgerPath()].filter(existsSync);
}
