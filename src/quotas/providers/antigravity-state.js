import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { normalizeMeter } from '../schema.js';

/**
 * What the Antigravity quota reader remembers between runs: the last good
 * reading (shown, marked as cached, when a read fails), agy's version check,
 * and whose turn the next read is (`readAntigravityQuota`; `turnSince` is when
 * the desktop first answered on its turn, which ends a day later). It does not decide
 * whether to read: every call does (approved 2026-12-31). The one exception is
 * a Windows app before 0.7.9, which asks every minute: `reading` and, only for
 * that app, `failedPoll` (when its last read failed, and how) answer it for 5
 * minutes. Never a credential, account, or conversation content.
 */
const VERSION = 1;

export function antigravityStatePath(environment = process.env, home) {
  const root = environment.VIBE_USAGE_QUOTA_CACHE_DIR?.trim() || join(home, '.vibe-usage');
  return join(root, 'antigravity-quota.json');
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const FAILURES = new Set(['retryable_error', 'unauthorized']);
const isDate = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

/**
 * A missing, unreadable or malformed file is a first run: every field is
 * checked on its own, and the fields earlier releases kept (conversation
 * fingerprint, attempts and backoff, agy's block, `desktopFirst`) are dropped.
 */
export function loadAntigravityState(path) {
  const state = { reading: null, agyVersion: null, turn: null, turnSince: null, failedPoll: null };
  let raw;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch { return state; }
  if (!isRecord(raw) || raw.version !== VERSION) return state;
  if (isRecord(raw.reading) && isDate(raw.reading.readAt) && Array.isArray(raw.reading.meters)) {
    try {
      state.reading = { readAt: raw.reading.readAt, meters: raw.reading.meters.map(normalizeMeter) };
    } catch { /* A malformed reading is no reading. */ }
  }
  if (isRecord(raw.agyVersion) && typeof raw.agyVersion.binary === 'string'
    && typeof raw.agyVersion.supported === 'boolean') {
    // `dataDirFlag: false`: this agy refused --gemini_dir, so /usage runs without a mirror.
    state.agyVersion = { binary: raw.agyVersion.binary, supported: raw.agyVersion.supported,
      ...(raw.agyVersion.dataDirFlag === false ? { dataDirFlag: false } : {}) };
  }
  if (raw.turn === 'agy' || raw.turn === 'desktop') state.turn = raw.turn;
  if (isDate(raw.turnSince)) state.turnSince = raw.turnSince;
  if (isRecord(raw.failedPoll) && isDate(raw.failedPoll.at) && FAILURES.has(raw.failedPoll.status)) {
    state.failedPoll = { at: raw.failedPoll.at, status: raw.failedPoll.status };
  }
  return state;
}

/** Atomic and owner-only. A record that cannot be kept must not cost the reading. */
export function saveAntigravityState(path, state) {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({ ...state, version: VERSION })}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(temporary, path);
  } catch { /* The next read starts without a record. */ }
}

/** The windows of a reading that have not reset by `now`. After its reset a window's usage is unknown. */
export function unexpiredMeters(reading, now) {
  return reading.meters.filter(meter => (meter.resetsAt ? Date.parse(meter.resetsAt)
    : Date.parse(reading.readAt) + (meter.windowSeconds ?? 0) * 1000) > now.getTime());
}
