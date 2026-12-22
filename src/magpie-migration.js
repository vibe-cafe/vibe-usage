import { bucketHash, bucketKey } from './state.js';
import { HALF_HOUR_MS, chooseCutStartAt, splitBucketKey as splitKey } from './cut-start.js';

export const MAGPIE_SOURCES = new Set(['claude-code', 'codex', 'pi-coding-agent', 'omp', 'opencode']);
export { HALF_HOUR_MS };

export function magpieStartTime(value) {
  if (value === undefined) return null;
  if (value === 'none') return -Infinity;
  const time = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:(?:00|30):00(?:\.000)?Z$/.test(value)
    ? Date.parse(value) : NaN;
  if (!Number.isSafeInteger(time) || time < 0
    || new Date(time).toISOString() !== value.replace(/(?:\.000)?Z$/, '.000Z')) {
    throw new Error('magpieStartAt 必须是 UTC 半小时边界或 none，例如 2026-11-06T12:30:00Z');
  }
  return time;
}

// The selection rule is shared with the Codex Ultrafast cut: cut-start.js.
export function chooseMagpieStartAt(state, options) {
  return chooseCutStartAt(state, MAGPIE_SOURCES, options);
}

const coordinate = b => `${b.source}|${b.project}|${b.hostname}|${b.bucketStart}`;

// Ingest cannot retire the old row or reduce its total. A recovered call
// can merge into an existing Magpie row, or split off a still-live original.
// Hashes tell us equality, not the direction of a change. If both ends of
// an archive match changed, we cannot safely upload the new distribution.
function archiveFlip(oldKeys, current, uploaded, moves) {
  if (!moves?.size) return false;
  const changed = key => !current.has(key) || bucketHash(current.get(key)) !== uploaded[key];
  for (const from of oldKeys) {
    const targets = moves.get(from);
    if (!targets || !changed(from)) continue;
    for (const to of targets) {
      if (current.has(to) && changed(to)) return true;
    }
  }
  return false;
}

// Apply after hostname/privacy mapping. Only whole token windows are withheld;
// session identities do not depend on model attribution.
export function planMagpieMigration(buckets, state, {
  startAt, failed = false, pending = [], archiveMoves, incompleteThrough, replayWindows = [], guardedSources, okSources,
} = {}) {
  const start = magpieStartTime(startAt);
  const afterCut = (coord, throughMs = Infinity) => {
    if (start === null) return false;
    const time = Date.parse(coord.slice(coord.lastIndexOf('|') + 1));
    return time >= start && time <= throughMs;
  };
  const current = new Map();
  const previous = new Map();
  for (const b of buckets) {
    if (!MAGPIE_SOURCES.has(b.source)) continue;
    const coord = coordinate(b);
    if (!current.has(coord)) current.set(coord, new Map());
    current.get(coord).set(bucketKey(b), b);
  }
  for (const key of Object.keys(state.buckets)) {
    const b = splitKey(key);
    if (!MAGPIE_SOURCES.has(b.source) || guardedSources?.has(b.source) || (okSources && !okSources.has(b.source))) continue;
    const coord = coordinate(b);
    if (!previous.has(coord)) previous.set(coord, new Set());
    previous.get(coord).add(key);
  }
  const held = new Map();
  const preserveBuckets = new Set();
  const isMagpie = key => splitKey(key).model?.startsWith('magpie/');
  for (const [coord, oldKeys] of previous) {
    const rows = current.get(coord);
    // The missing rollout may be the only evidence of an archive move.
    // Keep even vanished keys, and never commit a partial sum over an old
    // hash. New windows (including today's first upload) have no old keys.
    const throughMs = incompleteThrough?.get(coord.slice(0, coord.indexOf('|')));
    if (throughMs != null && afterCut(coord, throughMs)) {
      for (const key of oldKeys) preserveBuckets.add(key);
      if (rows && [...rows].some(([key, b]) => bucketHash(b) !== state.buckets[key])) {
        held.set(coord, '本次用量读取不完整；用量读全后再核对归档');
      }
      continue;
    }
    // Entirely vanished windows follow ordinary source-scoped pruning.
    if (!rows) continue;
    const missing = [...oldKeys].filter(key => !rows.has(key));
    if (missing.some(isMagpie)
      || (missing.length && [...rows.keys()].some(key => isMagpie(key) && !oldKeys.has(key)))
      || archiveFlip(oldKeys, rows, state.buckets, archiveMoves)) {
      held.set(coord, '模型归属发生翻转；请恢复本机账本、检查 XDG_CONFIG_HOME，并升级所有采集器后重启后台服务');
    }
  }
  for (const b of pending) if (!guardedSources?.has(b.source)) held.set(coordinate(b), '最近 10 分钟的请求尚未与账本配对；请等待下次同步');
  for (const b of replayWindows) {
    if (guardedSources?.has(b.source)) continue;
    held.set(coordinate(b), 'Codex 分支或子代理无法核对父会话；父会话可读后再同步');
  }
  if (failed && start !== null) {
    for (const coord of new Set([...current.keys(), ...previous.keys()])) {
      if (afterCut(coord)) {
        held.set(coord, '本机账本读取失败；请检查账本路径和读取权限后重试');
      }
    }
  }
  for (const coord of held.keys()) {
    for (const key of previous.get(coord) || []) preserveBuckets.add(key);
  }
  return {
    buckets: buckets.filter(b => !held.has(coordinate(b))),
    preserveBuckets,
    withheld: [...held].map(([window, reason]) => ({ window, reason })),
  };
}
