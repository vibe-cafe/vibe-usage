import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parse } from '../src/parsers/kiro.js';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-kiro-v3-'));
  const sessions = join(root, 'sessions');
  const archives = join(root, 'archives');
  mkdirSync(sessions);
  mkdirSync(archives);
  const env = {
    KIRO_CLI_SESSIONS_DIR: sessions,
    KIRO_SESSIONS_DIR: archives,
    KIRO_CLI_DB_PATH: join(root, 'missing.sqlite3'),
    KIRO_USER_PATH: join(root, 'missing-ide'),
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { force: true, recursive: true });
  });
  return { sessions, archives };
}

function event(id, timestamp, type, fields = {}) {
  return { id, timestamp, payload: { type, ...fields } };
}

function writeSession(sessions, workspace, id, events, meta = {}) {
  const dir = join(sessions, workspace, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'session.json'), JSON.stringify({
    id, modelId: 'claude-sonnet-5.5', workspacePaths: ['C:\\work\\project'], ...meta,
  }));
  writeFileSync(join(dir, 'messages.jsonl'), events.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n'));
}

test('Kiro v3 replays retained calls by date and counts one response with parallel tools once', async t => {
  const { sessions } = fixture(t);
  const first = '2026-10-30T10:05:00Z';
  const second = '2026-10-31T10:42:00Z';
  const parallelTool = event('tool-2', first, 'tool_call', { responseMessageId: 'response-1', args: { query: 'qrstuvwx' } });
  const events = [
    event('user-1', first, 'user', { content: 'abcdefgh' }),
    event('thinking', first, 'assistant', { responseMessageId: 'response-1', operationType: 'Reasoning', content: 'ijkl', reasoningSignature: 'S'.repeat(40) }),
    event('tool-1', first, 'tool_call', { responseMessageId: 'response-1', args: { query: 'mnop' } }),
    event('result-1', first, 'tool_result', { content: 'abcd' }),
    parallelTool,
    parallelTool,
    event('result-2', first, 'tool_result', { content: 'efgh' }),
    event('assistant-1', first, 'assistant', { responseMessageId: 'response-2', content: 'abcdefgh' }),
    event('end-1', first, 'usage_summary', { promptTurnSummaries: [{ unit: 'credit', usage: 999 }] }),
    event('user-2', second, 'user', { content: 'ijklmnop' }),
    event('assistant-2', second, 'assistant', { content: 'qrstuvwx' }),
    '{unfinished',
  ];
  writeSession(sessions, 'primary', 'sess_original', events, { createdAt: first });
  writeSession(sessions, 'copy', 'sess_original', events.slice(0, 5), { createdAt: first });
  writeSession(sessions, 'fork', 'sess_fork', events, { modelId: 'auto', createdAt: second });
  const result = await parse();
  assert.deepEqual(result.buckets.map(bucket => ({
    day: bucket.bucketStart.slice(0, 10),
    project: bucket.project,
    model: bucket.model,
    input: bucket.inputTokens,
    cache: bucket.cachedInputTokens,
    output: bucket.outputTokens,
    reasoning: bucket.reasoningOutputTokens,
  })), [
    { day: '2026-10-30', project: 'project', model: 'claude-sonnet-5.5', input: 4, cache: 16, output: 5, reasoning: 1 },
    { day: '2026-10-31', project: 'project', model: 'claude-sonnet-5.5', input: 2, cache: 20, output: 2, reasoning: 0 },
  ]);
  assert.deepEqual(await parse(), result);
});

test('Kiro v3, flat v2 and archive-only sessions share one local snapshot', async t => {
  const { sessions, archives } = fixture(t);
  const timestamp = '2026-10-30T10:05:00Z';
  writeSession(sessions, 'workspace', 'sess_v3', [
    event('u', timestamp, 'user', { content: 'abcdefgh' }),
    event('a', timestamp, 'assistant', { content: 'ijklmnop' }),
  ]);
  const v2 = join(sessions, 'cli');
  mkdirSync(v2);
  writeFileSync(join(v2, 'classic.json'), JSON.stringify({ cwd: '/fixtures/classic' }));
  writeFileSync(join(v2, 'classic.jsonl'), [
    { kind: 'Prompt', data: { meta: { timestamp: Date.parse(timestamp) / 1000 }, content: [{ kind: 'text', data: 'abcd' }] } },
    { kind: 'AssistantMessage', data: { content: [{ kind: 'thinking', data: { text: 'efgh', modelId: 'claude-sonnet-4.5' } }] } },
  ].map(row => JSON.stringify(row)).join('\n'));

  for (const id of ['classic', 'sess_v3', 'archive-only']) {
    writeFileSync(join(archives, `${id}.json`), JSON.stringify({
      conversation_id: id,
      cwd: '/fixtures/archive',
      value: { history: [{
        user: { text: 'abcdefgh' },
        request_metadata: { request_start_timestamp_ms: Date.parse(timestamp), model_id: 'claude-opus-4.5' },
      }] },
    }));
  }
  const result = await parse();
  assert.deepEqual(result.buckets.map(({ model, inputTokens, totalTokens }) => [model, inputTokens, totalTokens]), [
    ['claude-sonnet-4.5', 1, 2],
    ['claude-sonnet-5.5', 2, 4],
    ['claude-opus-4.5', 2, 2],
  ]);
});

test('an unreadable legacy database preserves native usage and existing sync state', async t => {
  const { sessions } = fixture(t);
  const timestamp = '2026-10-30T10:05:00Z';
  writeSession(sessions, 'workspace', 'sess_v3', [
    event('u', timestamp, 'user', { content: 'abcdefgh' }),
    event('a', timestamp, 'assistant', { content: 'ijklmnop' }),
  ]);
  writeFileSync(process.env.KIRO_CLI_DB_PATH, 'this file is not a SQLite database');
  const result = await parse();
  assert.equal(result.buckets[0].totalTokens, 4);
  assert.equal(result.skipped, true);
});

test('Kiro v3 calibrates the recorded model and includes output after its context snapshot', async t => {
  const { sessions } = fixture(t);
  const first = '2026-10-30T10:05:00Z';
  const second = '2026-10-31T10:42:00Z';
  writeSession(sessions, 'workspace', 'sess_calibrated', [
    event('user-1', first, 'user', { content: 'abcdefgh' }),
    event('reasoning-1', first, 'assistant', {
      executionId: 'turn-1', responseMessageId: 'r-1', operationType: 'Reasoning',
      reasoningModelId: 'claude-sonnet-4.5', content: 'ijkl',
    }),
    event('wrong-snapshot', first, 'session_metadata', { executionId: 'other-turn', key: 'contextUsage', value: { usagePercentage: 80 } }),
    event('snapshot-1', first, 'session_metadata', { executionId: 'turn-1', key: 'contextUsage', value: { usagePercentage: 5 } }),
    event('answer-1', first, 'assistant', { executionId: 'turn-1', responseMessageId: 'r-1', content: 'abcdefgh' }),
    event('end-1', first, 'turn_end', { executionId: 'turn-1' }),
    event('user-2', second, 'user', { content: 'abcdefgh' }),
    event('reasoning-2', second, 'assistant', {
      executionId: 'turn-2', responseMessageId: 'r-2', operationType: 'Reasoning',
      reasoningModelId: 'claude-sonnet-5.5', content: 'ijkl',
    }),
    event('snapshot-2', second, 'session_metadata', { executionId: 'turn-2', key: 'contextUsage', value: { usagePercentage: 5 } }),
    event('answer-2', second, 'assistant', { executionId: 'turn-2', responseMessageId: 'r-2', content: 'abcdefgh' }),
  ]);
  const result = await parse();
  assert.deepEqual(result.buckets.map(b => [b.model, b.inputTokens, b.cachedInputTokens, b.outputTokens, b.reasoningOutputTokens]), [
    ['claude-sonnet-4.5', 10_000, 0, 2, 1],
    ['claude-sonnet-5.5', 50_000, 0, 2, 1],
  ]);
});

test('Kiro v3 cannot calibrate a response using missing execution ids or the final session model', async t => {
  const { sessions } = fixture(t);
  const timestamp = '2026-10-30T10:05:00Z';
  writeSession(sessions, 'workspace', 'sess_no_execution', [
    event('u-1', timestamp, 'user', { content: 'abcdefgh' }),
    event('a-1', timestamp, 'assistant', { reasoningModelId: 'claude-sonnet-5.5', content: 'ijklmnop' }),
    event('s-1', timestamp, 'session_metadata', { key: 'contextUsage', value: { usagePercentage: 50 } }),
    event('end-1', timestamp, 'turn_end'),
  ]);
  writeSession(sessions, 'workspace', 'sess_no_model', [
    event('u-2', timestamp, 'user', { content: 'abcdefgh' }),
    event('a-2', timestamp, 'assistant', { executionId: 'turn-2', content: 'ijklmnop' }),
    event('s-2', timestamp, 'session_metadata', { executionId: 'turn-2', key: 'contextUsage', value: { usagePercentage: 50 } }),
  ]);
  const result = await parse();
  assert.deepEqual(result.buckets.map(b => [b.model, b.inputTokens, b.outputTokens]), [
    ['claude-sonnet-5.5', 4, 4],
  ]);
});

test('Kiro v2 cannot apply the final window of an unverified model retroactively', async t => {
  const { sessions } = fixture(t);
  const timestamp = Date.parse('2026-10-30T10:05:00Z') / 1000;
  const model = 'future-model';
  writeFileSync(join(sessions, 'classic.jsonl'), [
    { kind: 'Prompt', data: { message_id: 'prompt', meta: { timestamp }, content: [{ kind: 'text', data: 'abcdefgh' }] } },
    { kind: 'AssistantMessage', data: { message_id: 'response', content: [{ kind: 'text', data: 'ijklmnop' }] } },
  ].map(row => JSON.stringify(row)).join('\n'));
  const metadata = (turn) => writeFileSync(join(sessions, 'classic.json'), JSON.stringify({
    session_state: {
      rts_model_state: { model_info: { model_id: model, context_window_tokens: 1_000_000 } },
      conversation_metadata: { user_turn_metadatas: [{ model, message_ids: ['prompt', 'response'], final_context_usage_percentage: 5, ...turn }] },
    },
  }));
  metadata({});
  assert.equal((await parse()).buckets[0].inputTokens, 2);
  metadata({ context_window_tokens: 200_000 });
  assert.equal((await parse()).buckets[0].inputTokens, 10_000);
});
