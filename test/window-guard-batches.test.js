import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBatches } from '../src/window-guard-batches.js';
import { planWindows, readWindowSettings } from '../src/window-guard.js';
import { createMagpieContext } from '../src/parsers/magpie.js';

const hostname = 'host';
const guard = readWindowSettings({ uploadProject: true, windowGuard: { version: 1, resetGeneration: 5, hostname,
  enrollmentEnabled: true, antigravity: { rule: 'ag-call-v1', enabled: false } } }, hostname);
function prepare(sizes, options = {}) {
  const rows = sizes.flatMap((n, i) => Array.from({ length: n }, (_, j) => ({ hostname, source: 'antigravity',
    bucketStart: new Date(1800000 * i).toISOString(), inputTokens: 1, project: 'x', model: 'm' + j })));
  const plan = planWindows(rows, { buckets: {} }, guard, { host: hostname, magpie: createMagpieContext(),
    okSources: new Set(['antigravity']), incomplete: new Map(), replayWindows: [] });
  const batches = buildBatches({ buckets: [], sessions: [], activity: [], guard, plan, client: { hostname }, ...options });
  return { batches, plan };
}

test('99/100/101/1000/1001 rows and 100 window ids, never split a DB window', () => {
  const { batches, plan } = prepare([99, 1, 100, 101, 1000, 1001, 3]);
  assert.deepEqual(batches.map(b => b.windowGuard.windows.map(w => w.changed.length)),
    [[99, 1], [100], [101], [1000], [3]]);
  assert.equal(plan.held.length, 1);
  assert.equal(plan.held[0].code, 'window_too_large');
  assert.deepEqual(prepare(Array(101).fill(1)).batches.map(b => b.windowGuard.windows.length), [100, 1]);
  const mixed = prepare([1, 50], { buckets: Array(99).fill({ source: 'grok' }) });
  assert.equal(mixed.batches[0].windowGuard.windows.length, 1);
  assert.equal(mixed.batches[1].buckets.length, 0);
});
test('preflight both byte limits and retain a smaller window or a normal batch', () => {
  for (const limits of [{ rawLimit: 850 }, { gzipLimit: 330 }]) {
    const { batches, plan } = prepare([1000], { ...limits, buckets: [{ source: 'grok' }] });
    assert.equal(plan.held[0].code, 'window_too_large');
    assert.equal(batches.length, 1);
    assert.equal(batches[0].windowGuard, undefined);
  }
  const { batches } = prepare([10, 10], { rawLimit: 1000 });
  assert.deepEqual(batches.map(b => b.units.length), [1, 1]);
});
