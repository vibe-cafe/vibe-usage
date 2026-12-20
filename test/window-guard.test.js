import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { digestWindow, receipts, readWindowSettings, planWindows } from '../src/window-guard.js';
import { createMagpieContext } from '../src/parsers/magpie.js';
import { bucketKey, bucketHash } from '../src/state.js';

const source = 'antigravity';
const rule = 'ag-call-v1';
const hostname = 'machine';
const time = '2026-12-20T10:00:00.000Z';
const guard = readWindowSettings({ uploadProject: true, windowGuard: { hostname, version: 1,
  resetGeneration: 7, enrollmentEnabled: true, antigravity: { rule, enabled: false } } }, hostname);
const high = ['unknown', 'High', 100, 0, 0, 0, 0, 0];
const medium = ['unknown', 'Medium', 40, 0, 0, 0, 0, 0];

test('v1 fixed service vectors, UTF-8 vs UTF-16, all six amounts', () => {
  assert.equal(digestWindow([high]), '168fd4e5a77efeb64e2952839c921f975822f2c34fddbafa60fb876b469d68f5');
  assert.equal(digestWindow([medium, high]), '7a42adc1f20030fa6fbd7a3a0fc56cc51b778d839673a0b20550cfea6783dff3');
  assert.equal(digestWindow([['unknown', 'High', 60, 0, 0, 0, 0, 0], ['unknown', 'unknown', 40, 0, 0, 0, 0, 0]]),
    '7f75cf6b1547a5a5c2e66d12b01c013cee5d03f15a57cc5cdcd51532cda358ce');
  const ordered = [
    ['Z', 'z', 1, 2, 3, 4, 5, 6], ['Z', 'ä', 6, 5, 4, 3, 2, 1],
    ['\ue000', 'B', 1, 2, 3, 4, 5, 6], ['😀', 'a', 1, 2, 3, 4, 5, 6],
  ];
  assert.equal(digestWindow([...ordered].reverse()), createHash('sha256').update(JSON.stringify(ordered)).digest('hex'));
});

const row = (model, inputTokens, project = 'unknown', bucketStart = time) => ({
  model, inputTokens, project, source, hostname, bucketStart,
});
function plan(rows, old = []) {
  return planWindows(rows, { buckets: Object.fromEntries(old.map(b => [bucketKey(b), bucketHash(b)])) }, guard,
    { okSources: new Set([source]), magpie: createMagpieContext(), host: hostname, incomplete: new Map(), replayWindows: [] });
}
test('billing markers, quarters coalesced, all projects in proof and only changed rows sent', () => {
  const a = row('High#billing=api', 100);
  const b = row('Medium', 40, 'another|project');
  const [unit] = plan([a, b], [a]).send;
  assert.deepEqual(unit.windows[0].changed, [['another|project', ...medium.slice(1)]]);
  assert.equal(unit.windows[0].targetSha256, digestWindow([high, ['another|project', ...medium.slice(1)]]));
  const other = row('High', 40, 'unknown', time.replace(':00:', ':15:'));
  const { windows } = plan([row('High', 60), other], [other]).send[0];
  assert.equal(windows.length, 2);
  for (const w of windows) {
    assert.equal(w.rowCount, 1);
    assert.equal(w.targetSha256, digestWindow([high]));
    assert.equal(w.changed.length, 1);
  }
  for (const bad of [row('High', -1), row('\udc00', 1), row('bad\0name', 1), row('x'.repeat(101), 1),
    row('zero', 0), row('n', 1.1), row('unsafe', 2 ** 53)]) {
    assert.equal(plan([bad]).held[0].code, 'invalid_window');
  }
});

const request = { version: 1, resetGeneration: 7, scopes: [{ source, rule, action: 'check' }],
  windows: [{ source, bucketStart: time, id: 0, changed: [high] }] };
const ack = { version: 1, resetGeneration: 7, scopes: [{ source, rule, enabled: true }],
  windows: [{ id: 0, status: 'accepted', code: 'applied', written: 1 }] };

test('accept only consistent decisions from the closed v1 vocabulary', () => {
  for (const [status, codes] of Object.entries({
    accepted: ['applied', 'already_current'],
    held: ['row_regression', 'retained_rows', 'missing_base', 'snapshot_mismatch', 'cut_changed',
      'privacy_changed', 'reset_changed', 'enrollment_paused'],
    rejected: ['rule_mismatch', 'codex_ultrafast_cut', 'invalid_window', 'implausible', 'future_window'],
  })) for (const code of codes) {
    const reply = structuredClone(ack);
    if (code === 'reset_changed') reply.resetGeneration++;
    reply.windows = [{ id: 0, status, code, written: code === 'applied' ? 1 : 0 }];
    assert.equal([...receipts(request, reply).values()][0].code, code);
  }
  for (const update of [
    { version: 2 }, { resetGeneration: 8 }, { scopes: [] }, { scopes: [{ source, rule, enabled: false }] },
    { scopes: [{ source: 'omp', rule, enabled: true }] }, { windows: [] }, { windows: [...ack.windows, ...ack.windows] },
    ...[{ id: 3 }, { written: 2 }, { written: 0 }, { code: 'new' }, { status: 'held' }].map(patch =>
      ({ windows: [{ ...ack.windows[0], ...patch }] })),
  ]) assert.equal(receipts(request, { ...ack, ...update }), null);
  const paired = { ...request, windows: [...request.windows, { ...request.windows[0], id: 1, bucketStart: time.replace(':00:', ':15:') }] };
  const two = { ...ack, windows: [{ ...ack.windows[0], id: 1, written: 0 }, ...ack.windows] };
  assert.equal(receipts(paired, two).size, 1);
  two.windows[0].written = 1;
  assert.equal(receipts(paired, two), null);
});

test('an absent capability is legacy, wrong host and missing candidate never imply epoch', () => {
  assert.equal(readWindowSettings({}, hostname), null);
  const settings = { windowGuard: { ...guard, version: 1, enrollmentEnabled: true, magpie: { rule: 'mg-tier-v2',
    sources: { omp: { startAt: null } } } } };
  assert.equal(readWindowSettings(settings, 'another').valid, false);
  assert.equal(readWindowSettings(settings, hostname).tierCuts.size, 0);
});
