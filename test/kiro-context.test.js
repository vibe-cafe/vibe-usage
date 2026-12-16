import test from 'node:test';
import assert from 'node:assert/strict';
import { calibrateKiroContext, estimateKiroInput } from '../src/parsers/kiro-context.js';
import { cliEventsToEntries } from '../src/parsers/kiro.js';

test('v2 estimates visible history as fresh input when the new model has no matching snapshot', () => {
  const first = 'claude-sonnet-4.5';
  const second = 'claude-haiku-4.5';
  const prompt = (id, tokens) => ({ kind: 'Prompt', data: { message_id: id,
    content: [{ kind: 'text', data: 'abcd'.repeat(tokens) }] } });
  const reply = (id, modelId, tokens) => ({ kind: 'AssistantMessage', data: { message_id: id,
    content: [{ kind: 'thinking', data: { modelId, text: 'abcd'.repeat(tokens) } }] } });
  const events = [
    prompt('p1', 1000), reply('r1', first, 40),
    prompt('p2', 1), reply('r2', second, 1),
    prompt('p3', 2), reply('r3', second, 1),
  ];
  for (const snapshots of [undefined, new Map([['r2', {
    promptId: 'p2', model: first, usagePercentage: 5,
  }]])]) {
    const entries = cliEventsToEntries(events, { snapshots });
    assert.deepEqual(entries.map(e => [e.inputTokens, e.cachedInputTokens]), [
      [1000, 0], [1041, 0], [2, 1042],
    ]);
  }
});

test('Kiro context estimation uses an explicit or dated window and bounds cache reuse', () => {
  const fivePercent = { usagePercentage: 5 };
  const total = (model, date, recorded) => calibrateKiroContext(
    { ...fivePercent, contextWindowTokens: recorded }, model, null, 0, 0, new Date(date))?.total;
  for (const tier of ['sol', 'luna', 'terra']) {
    const model = 'gpt-5.6-' + tier;
    assert.equal(total(model, '2026-07-01'), undefined);
    assert.equal(total(model, '2026-09-01'), 13_600);
    assert.equal(total(model, '2026-09-14'), undefined); // gradual rollout
    assert.equal(total(model, '2026-09-15', 272_000), 13_600);
    assert.equal(total(model, '2026-12-12'), 49_300);
    assert.equal(total(model, '2026-12-12', 272_000), 13_600);
  }
  for (const model of ['claude-opus-4.6', 'claude-sonnet-4.6']) {
    assert.equal(total(model, '2026-03-23'), 10_000);
    assert.equal(total(model, '2026-03-24T23:59:59Z'), 10_000);
    assert.equal(total(model, '2026-03-24', 1_000_000), 50_000);
    assert.equal(total(model, '2026-03-25'), 50_000);
  }
  assert.equal(total('deepseek-3.2', '2026-12-14'), 6400);
  assert.equal(total('claude-sonnet-5.5', '2026-03-01'), undefined);
  assert.equal(calibrateKiroContext(fivePercent, 'claude-sonnet-5.5', null, 0, 0), null);
  assert.equal(total('future-model', '2026-12-12'), undefined);
  assert.equal(total('future-model', undefined, 100_000), 5000);
  const date = new Date('2026-12-12');
  assert.equal(calibrateKiroContext({ usagePercentage: 120 }, 'claude-sonnet-5.5', null, 0, 0, date), null);
  assert.deepEqual(calibrateKiroContext(fivePercent, 'claude-sonnet-5.5', { model: 'claude-sonnet-5.5', total: 40_000 }, 20, 0, date), {
    total: 50_000, inputTokens: 10_000, cachedInputTokens: 40_000,
  });
  assert.equal(calibrateKiroContext(fivePercent, 'claude-sonnet-5.5', { model: 'claude-sonnet-5.5', total: 90_000 }, 20, 0, date).cachedInputTokens, 0);
});

test('v2 window uses the prompt date, never the preceding prompt or file mtime', () => {
  const model = 'gpt-5.6-sol';
  const events = [
    { kind: 'Prompt', data: { message_id: 'p1', meta: { timestamp: Date.parse('2026-09-01') / 1000 } } },
    { kind: 'AssistantMessage', data: { message_id: 'r1', content: [{ kind: 'text', data: 'abcd' }] } },
    { kind: 'Prompt', data: { message_id: 'p2', content: [{ kind: 'text', data: 'abcd' }] } },
    { kind: 'AssistantMessage', data: { message_id: 'r2', content: [{ kind: 'text', data: 'abcd' }] } },
  ];
  const snapshots = new Map([
    ['r1', { promptId: 'p1', model, usagePercentage: 5 }],
    ['r2', { promptId: 'p2', model, usagePercentage: 10 }],
  ]);
  const entries = cliEventsToEntries(events, { model, snapshots, fallbackTimestamp: new Date('2026-12-12') });
  assert.deepEqual(entries.map(e => e.inputTokens), [13_600, 1]);
});

test('v2 preserves the last known occupancy across unsampled calls but not compaction', () => {
  const model = 'claude-sonnet-4.5';
  const content = [{ kind: 'text', data: 'abcd' }];
  const reply = message_id => ({ kind: 'AssistantMessage', data: { message_id, content } });
  const result = { kind: 'ToolResults', data: { content } };
  const events = [
    { kind: 'Prompt', data: { message_id: 'p1', content } }, reply('r1'),
    { kind: 'Prompt', data: { message_id: 'p2', content } }, reply('r2'),
    result, reply('r3'), result, reply('r4'), result, reply('r5'),
    { kind: 'Compaction', data: { summary: 'abcd' } },
    { kind: 'Prompt', data: { message_id: 'p3', content } }, reply('r6'),
  ];
  const snapshots = new Map([
    ['r1', { promptId: 'p1', model, usagePercentage: 5, contextWindowTokens: 200_000 }],
    ['r5', { promptId: 'p2', model, usagePercentage: 5.1, contextWindowTokens: 200_000 }],
    ['r6', { promptId: 'p3', model, usagePercentage: 5.2, contextWindowTokens: 200_000 }],
  ]);
  const entries = cliEventsToEntries(events, { model, snapshots });
  assert.deepEqual(entries.map(e => [e.inputTokens, e.cachedInputTokens]), [
    [10_000, 0], [1, 2], [1, 4], [1, 6], [197, 10_003], [10_399, 1],
  ]);
});

test('v2 does not bill a large tool result again at the final snapshot of a turn', () => {
  const model = 'claude-sonnet-4.5';
  const message = (kind, message_id, tokens = 100) => ({ kind, data: { message_id,
    content: [{ kind: 'text', data: 'abcd'.repeat(tokens) }] } });
  const events = [
    message('Prompt', 'p1'), message('AssistantMessage', 'r1'),
    message('Prompt', 'p2'), message('AssistantMessage', 'r2'),
    message('ToolResults', 'tool1', 30_000), message('AssistantMessage', 'r3'),
    message('ToolResults', 'tool2'), message('AssistantMessage', 'r4'),
  ];
  const snapshots = new Map([
    ['r1', { promptId: 'p1', model, usagePercentage: 5, contextWindowTokens: 200_000 }],
    ['r4', { promptId: 'p2', model, usagePercentage: 20.25, contextWindowTokens: 200_000 }],
  ]);
  const entries = cliEventsToEntries(events, { model, snapshots });
  // Of the 30,500-token increase, 30,100 were already reported by text.
  assert.deepEqual(entries.map(e => [e.inputTokens, e.cachedInputTokens, e.outputTokens]), [
    [10_000, 0, 100], [100, 200, 100], [30_000, 400, 100], [400, 40_100, 100],
  ]);
});

test('a text overestimate does not signal a reset or discount later snapshots', () => {
  const estimate = (previous, usagePercentage, input) => estimateKiroInput(
    { usagePercentage, contextWindowTokens: 100_000 }, 'model', previous, input, 0, 0);
  const first = estimate(null, 10, 1);
  const gap = estimate(first, undefined, 30_000);
  const capped = estimate(gap, 11, 100);
  const next = estimate(capped, 12, 100);
  const reset = estimate(gap, 9, 100);
  assert.deepEqual([capped, next, reset].map(e => [e.inputTokens, e.cachedInputTokens]), [
    [100, 10_900], [1_000, 11_000], [9_000, 0],
  ]);
});

test('Kiro v2 calibrates only the response identified by both turn and message ids', () => {
  const model = 'claude-sonnet-4.5';
  const timestamp = 1782720000;
  const events = [
    { kind: 'Prompt', data: { message_id: 'prompt', meta: { timestamp }, content: [{ kind: 'text', data: 'abcdefgh' }] } },
    { kind: 'AssistantMessage', data: { message_id: 'intermediate', content: [{ kind: 'text', data: 'abcdefgh' }] } },
    { kind: 'ToolResults', data: { content: [{ kind: 'text', data: 'abcdefgh' }] } },
    { kind: 'AssistantMessage', data: { message_id: 'last', content: [{ kind: 'text', data: 'abcdefgh' }] } },
  ];
  const snapshots = new Map([
    ['intermediate', { promptId: 'different-prompt', model, usagePercentage: 39 }],
    ['last', { promptId: 'prompt', model, usagePercentage: 5 }],
  ]);
  const entries = cliEventsToEntries(events, { model, snapshots });
  assert.deepEqual(entries.map(e => [e.timestamp.getTime(), e.inputTokens, e.cachedInputTokens, e.outputTokens]), [
    [timestamp * 1000, 2, 0, 2],
    [timestamp * 1000, 9996, 4, 2],
  ]);
});

test('v2 auto with a recorded window still counts text, not the full context on each turn', () => {
  const model = 'auto';
  const content = [{ kind: 'text', data: 'abcd'.repeat(100) }];
  const events = [];
  const snapshots = new Map();
  for (let i = 0; i < 5; i++) {
    const promptId = 'p' + i;
    const replyId = 'r' + i;
    events.push({ kind: 'Prompt', data: { message_id: promptId, content } },
      { kind: 'AssistantMessage', data: { message_id: replyId, content } });
    snapshots.set(replyId, { promptId, model, usagePercentage: 5 + i / 10, contextWindowTokens: 200_000 });
  }
  const entries = cliEventsToEntries(events, { model, snapshots });
  assert.deepEqual(entries.map(e => [e.inputTokens, e.cachedInputTokens]), [
    [100, 0], [100, 200], [100, 400], [100, 600], [100, 800],
  ]);
});
