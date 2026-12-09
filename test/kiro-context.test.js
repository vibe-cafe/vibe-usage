import test from 'node:test';
import assert from 'node:assert/strict';
import { calibrateKiroContext } from '../src/parsers/kiro-context.js';
import { cliEventsToEntries } from '../src/parsers/kiro.js';

test('Kiro context estimation uses an explicit or known window and bounds cache reuse', () => {
  const fivePercent = { usagePercentage: 5 };
  assert.equal(calibrateKiroContext(fivePercent, 'gpt-5.6-sol', null, 0, 0).total, 49_300);
  assert.equal(calibrateKiroContext(fivePercent, 'future-model', null, 0, 0), null);
  assert.equal(calibrateKiroContext({ ...fivePercent, contextWindowTokens: 100_000 }, 'future-model', null, 0, 0).total, 5000);
  assert.equal(calibrateKiroContext({ usagePercentage: 120 }, 'claude-sonnet-5.5', null, 0, 0), null);
  assert.deepEqual(calibrateKiroContext(fivePercent, 'claude-sonnet-5.5', { model: 'claude-sonnet-5.5', total: 40_000 }, 20, 0), {
    total: 50_000, inputTokens: 10_000, cachedInputTokens: 40_000,
  });
  assert.equal(calibrateKiroContext(fivePercent, 'claude-sonnet-5.5', { model: 'claude-sonnet-5.5', total: 90_000 }, 20, 0).cachedInputTokens, 0);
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
