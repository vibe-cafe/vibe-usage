import { encodeIngestBody } from './api.js';
import { forBatch } from './client-meta.js';

function envelope(guard, units) {
  if (!units.length) return undefined;
  const { hostname, uploadProject, resetGeneration } = guard;
  const scopes = new Map();
  const windows = [];
  for (const unit of units) {
    scopes.set(unit.source, unit.scope);
    for (const item of unit.windows) windows.push({ ...item, id: windows.length });
  }
  return { version: 1, hostname, uploadProject, resetGeneration, scopes: [...scopes.values()], windows };
}

// Keep the ordinary batch layout, then fill spare capacity with whole windows.
// Use maximum-width batch metadata to check both wire limits before sending.
export function buildBatches({ buckets, sessions, activity, guard, plan, client,
  bucketSize = 100, sessionSize = 500, activitySize = 500,
  rawLimit = 8 * 1024 * 1024, gzipLimit = 4 * 1024 * 1024 }) {
  const batches = [];
  const empty = () => ({ buckets: [], sessions: [], activity: [], units: [] });
  const slice = (rows, i, size) => rows.slice(i * size, (i + 1) * size);
  const n = Math.max(Math.ceil(buckets.length / bucketSize), Math.ceil(sessions.length / sessionSize),
    Math.ceil(activity.length / activitySize));
  for (let i = 0; i < n; i++) batches.push({
    buckets: slice(buckets, i, bucketSize), sessions: slice(sessions, i, sessionSize),
    activity: slice(activity, i, activitySize), units: [],
  });
  let i = 0;
  for (const unit of plan.send) {
    while (true) {
      const batch = batches[i] ??= empty();
      const occupied = batch.buckets.length || batch.sessions.length || batch.activity.length || batch.units.length;
      const rows = batch.units.reduce((sum, x) => sum + x.size, batch.buckets.length);
      const ids = batch.units.reduce((sum, x) => sum + x.windows.length, 0);
      if (occupied && (rows + unit.size > bucketSize || ids + unit.windows.length > 100)) { i++; continue; }
      batch.units.push(unit);
      break;
    }
  }
  const metadata = forBatch(client, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  function check(batch) {
    if (!batch.units.length) return [batch];
    const windowGuard = envelope(guard, batch.units);
    const { body, rawBytes } = encodeIngestBody(batch.buckets, { client: metadata, windowGuard },
      batch.sessions, batch.activity);
    if (rawBytes <= rawLimit && body.length <= gzipLimit) return [{ ...batch, windowGuard }];
    if (batch.buckets.length || batch.sessions.length || batch.activity.length) {
      return [{ ...batch, units: [] }, ...check({ ...empty(), units: batch.units })];
    }
    if (batch.units.length === 1) {
      plan.held.push({ ...batch.units[0], code: 'window_too_large' });
      return [];
    }
    const mid = Math.floor(batch.units.length / 2);
    return [batch.units.slice(0, mid), batch.units.slice(mid)].flatMap(units => check({ ...empty(), units }));
  }
  return batches.flatMap(check);
}
