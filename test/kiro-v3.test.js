import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { parse } from '../src/parsers/kiro.js';
import { bucketKey } from '../src/state.js';

const execFileAsync = promisify(execFile);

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
  return { root, sessions, archives };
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
  const model = 'claude-sonnet-5.5';
  const parallelTool = event('tool-2', first, 'tool_call', { responseMessageId: 'response-1', args: { query: 'qrstuvwx' } });
  const events = [
    event('user-1', first, 'user', { content: 'abcdefgh' }),
    event('thinking', first, 'assistant', { responseMessageId: 'response-1', operationType: 'Reasoning', reasoningModelId: model, content: 'ijkl', reasoningSignature: 'S'.repeat(40) }),
    event('tool-1', first, 'tool_call', { responseMessageId: 'response-1', args: { query: 'mnop' } }),
    event('result-1', first, 'tool_result', { content: 'abcd' }),
    parallelTool,
    parallelTool,
    event('result-2', first, 'tool_result', { content: 'efgh' }),
    event('assistant-1', first, 'assistant', { responseMessageId: 'response-2', content: 'abcdefgh' }),
    event('end-1', first, 'usage_summary', { promptTurnSummaries: [{ unit: 'credit', usage: 999 }] }),
    event('user-2', second, 'user', { content: 'ijklmnop' }),
    event('assistant-2', second, 'assistant', { content: 'qrstuvwx' }),
    event('end-2', second, 'turn_end'),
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
    { day: '2026-10-30', project: 'project', model, input: 2, cache: 0, output: 3, reasoning: 1 },
    { day: '2026-10-30', project: 'project', model: 'kiro-token-estimate', input: 2, cache: 16, output: 2, reasoning: 0 },
    { day: '2026-10-31', project: 'project', model: 'kiro-token-estimate', input: 2, cache: 20, output: 2, reasoning: 0 },
  ]);
  assert.deepEqual(await parse(), result);
});

test('Kiro keeps native v2 and independent v3 without exposing backfilled archive paths', async t => {
  const { sessions, archives } = fixture(t);
  const timestamp = '2026-10-30T10:05:00Z';
  writeSession(sessions, 'workspace', 'sess_v3', [
    event('u', timestamp, 'user', { content: 'abcdefgh' }),
    event('a', timestamp, 'assistant', { content: 'ijklmnop' }),
    event('done', timestamp, 'turn_end'),
  ]);
  const v2 = join(sessions, 'cli');
  mkdirSync(v2);
  writeFileSync(join(v2, 'classic.json'), JSON.stringify({ cwd: '/fixtures/classic' }));
  writeFileSync(join(v2, 'classic.jsonl'), [
    { kind: 'Prompt', data: { meta: { timestamp: Date.parse(timestamp) / 1000 }, content: [{ kind: 'text', data: 'abcd' }] } },
    { kind: 'AssistantMessage', data: { content: [{ kind: 'thinking', data: { text: 'efgh', modelId: 'claude-sonnet-4.5' } }] } },
  ].map(row => JSON.stringify(row)).join('\n'));

  for (const id of ['classic', 'archive-only']) {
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
    ['kiro-token-estimate', 2, 4],
  ]);
});

test('Kiro never re-keys shipped archive history under a v3 basename, even if v2 later appears', async t => {
  const { sessions, archives } = fixture(t);
  const timestamp = '2026-10-30T10:05:00Z';
  const id = 'sess_archive';
  writeFileSync(join(archives, id + '.json'), JSON.stringify({
    conversation_id: id,
    cwd: '/fixtures/project',
    value: { history: [{
      user: { text: 'abcdefgh' },
      request_metadata: { request_start_timestamp_ms: Date.parse(timestamp), model_id: 'claude-opus-4.5' },
    }] },
  }));
  const shipped = await parse();
  assert.deepEqual(shipped.buckets.map(b => b.project), ['/fixtures/project']);
  writeSession(sessions, 'workspace', id, [
    event('u', timestamp, 'user', { content: 'abcdefgh' }),
    event('a', timestamp, 'assistant', { content: 'ijklmnop' }),
    event('done', timestamp, 'turn_end'),
  ]);
  assert.deepEqual(await parse(), shipped);
  writeFileSync(join(sessions, 'other.jsonl'), [
    { kind: 'Prompt', data: { meta: { timestamp: Date.parse(timestamp) / 1000 } } },
    { kind: 'AssistantMessage', data: { content: [{ kind: 'text', data: 'abcd' }] } },
  ].map(row => JSON.stringify(row)).join('\n'));
  assert.deepEqual((await parse()).buckets.map(b => b.project), ['unknown']);
});

test('Kiro requires an ordered, unambiguous prompt overlap and keeps every tool round on its own side', async t => {
  const { sessions } = fixture(t);
  const id = 'sess_resume';
  const timestamp = '2026-10-30T10:05:00Z';
  const v2 = ids => writeFileSync(join(sessions, id + '.jsonl'), ids.flatMap(message_id => [
    { kind: 'Prompt', data: { message_id, meta: { timestamp: Date.parse(timestamp) / 1000 } } },
    { kind: 'AssistantMessage', data: { content: [{ kind: 'text', data: 'abcd' }] } },
  ]).map(row => JSON.stringify(row)).join('\n'));
  const v3 = ids => writeSession(sessions, 'workspace', id, ids.flatMap((prompt, i) => {
    // Different timestamps and content from v2; only the prompt IDs can match.
    const at = '2026-10-31T1' + i + ':05:00Z';
    return [
      event(prompt, at, 'user', { content: 'abcd' }),
      event('first' + i, at, 'assistant', { content: 'efgh' }),
      event('tool' + i, at, 'tool_result', { content: 'ijkl' }),
      event('last' + i, at, 'assistant', { content: 'mnop' }),
      event('end' + i, at, 'turn_end'),
    ];
  }));
  v2(['a', 'b']);
  const before = await parse();
  for (const ids of [['c'], ['a', 'c'], ['b', 'a'], ['b', 'c', 'a'], ['b', 'c', 'c'], ['b', ' '], ['b', ' a '], ['b', null]]) {
    v3(ids);
    assert.deepEqual(await parse(), before, JSON.stringify(ids));
  }
  v3(['a', 'b', 'c', 'd']);
  assert.deepEqual((await parse()).buckets.map(b => [b.project, b.totalTokens]), [
    ['unknown', 2], ['project', 4], ['project', 4],
  ]);
  v2(['a', 'b', 'b']);
  v3(['b', 'c']);
  assert.deepEqual((await parse()).buckets.map(b => b.project), ['unknown']);
});

test('an unreadable legacy database holds v3 calls and retains existing sync state', async t => {
  const { sessions } = fixture(t);
  const timestamp = '2026-10-30T10:05:00Z';
  writeSession(sessions, 'workspace', 'sess_v3', [
    event('u', timestamp, 'user', { content: 'abcdefgh' }),
    event('a', timestamp, 'assistant', { content: 'ijklmnop' }),
    event('done', timestamp, 'turn_end'),
  ]);
  writeFileSync(process.env.KIRO_CLI_DB_PATH, 'this file is not a SQLite database');
  const result = await parse();
  assert.deepEqual(result.buckets, []);
  assert.equal(result.skipped, true);
  assert.deepEqual(result.warnings, ['kiro: failed to read the legacy session database.']);
});

test('Kiro v3 uses call-local Reasoning even without a response ID and ignores header changes', async t => {
  const { sessions } = fixture(t);
  const timestamp = '2026-10-30T10:05:00Z';
  const rows = [
    event('u1', timestamp, 'user', { content: 'abcdefgh' }),
    event('start1', timestamp, 'turn_start', { executionId: 'execution-1' }),
    event('say1', timestamp, 'assistant', { operationType: 'Say', executionId: 'execution-1', content: 'abcdefgh' }),
    event('think1', timestamp, 'assistant', { operationType: 'Reasoning', executionId: 'execution-1', reasoningModelId: 'qdev::auto', content: 'abcd' }),
    event('done1', timestamp, 'turn_end', { executionId: 'execution-1' }),
    event('u2', timestamp, 'user', { content: 'abcdefgh' }),
    event('say2', timestamp, 'assistant', { operationType: 'Say', executionId: 'execution-2', content: 'abcdefgh' }),
  ];
  writeSession(sessions, 'workspace', 'sess_resume', rows);
  const before = await parse();
  assert.deepEqual(before.buckets.map(({ model, totalTokens }) => [model, totalTokens]), [['kiro-token-estimate', 5]]);
  writeSession(sessions, 'workspace', 'sess_resume', rows, { modelId: 'claude-haiku-5.5' });
  assert.deepEqual(await parse(), before);

  rows.push(
    event('think2', timestamp, 'assistant', { operationType: 'Reasoning', executionId: 'execution-2', reasoningModelId: 'qdev::claude-opus-5.5', content: 'abcd' }),
    event('done2', timestamp, 'usage_summary', { executionId: 'execution-2' }),
  );
  writeSession(sessions, 'workspace', 'sess_resume', rows, { modelId: 'claude-haiku-5.5' });
  assert.deepEqual((await parse()).buckets.map(({ model, totalTokens, cachedInputTokens }) =>
    [model, totalTokens, cachedInputTokens]), [
    ['kiro-token-estimate', 5, 0],
    ['qdev::claude-opus-5.5', 5, 5],
  ]);
});

// Control rows follow the shape of Atuin's compacted Kiro transcript. All
// message contents, IDs, and timestamps below are synthetic.
test('Kiro v3 compaction and checkpoint revert trim context and keep historical usage', async t => {
  const { sessions } = fixture(t);
  const timestamps = ['10:05', '10:35', '11:05', '11:35'].map(time => `2026-10-30T${time}:00Z`);
  const turn = index => [
    event(`user-${index}`, timestamps[index], 'user', { content: 'abcdefgh' }),
    event(`start-${index}`, timestamps[index], 'turn_start', { executionId: `execution-${index}` }),
    event(`say-${index}`, timestamps[index], 'assistant', { operationType: 'Say', executionId: `execution-${index}`, content: 'abcdefgh' }),
    event(`done-${index}`, timestamps[index], 'turn_end', { executionId: `execution-${index}` }),
  ];
  writeSession(sessions, 'workspace', 'sess_compacted', [
    ...turn(0),
    ...turn(1),
    event('compact', timestamps[1], 'tombstone', { kind: 'summarization', effectiveFromMessageId: 'user-0', metadata: { truncatedMessageCount: 8 } }),
    event('summary', timestamps[1], 'assistant', { operationType: 'Summary', content: 'abcd'.repeat(3) }),
    ...turn(2),
    event('rewind', timestamps[2], 'tombstone', { kind: 'checkpoint_revert', effectiveFromMessageId: 'user-2' }),
    ...turn(3),
  ]);
  assert.deepEqual((await parse()).buckets.map(({ inputTokens, outputTokens, cachedInputTokens }) =>
    [inputTokens, outputTokens, cachedInputTokens]), [
    [2, 2, 0],
    [2, 2, 4],
    [2, 2, 3],
    [2, 2, 3],
  ]);
});

test('adding a v3 reader preserves the previously uploaded v2 key across syncs', async t => {
  const { root, sessions } = fixture(t);
  const configDir = join(root, 'config');
  const v2 = join(sessions, 'cli');
  mkdirSync(configDir);
  mkdirSync(v2);
  const timestamp = '2026-10-30T10:05:00Z';
  writeFileSync(join(v2, 'classic.json'), JSON.stringify({ cwd: '/fixture/classic' }));
  writeFileSync(join(v2, 'classic.jsonl'), [
    { kind: 'Prompt', data: { meta: { timestamp: Date.parse(timestamp) / 1000 }, content: [{ kind: 'text', data: 'abcd' }] } },
    { kind: 'AssistantMessage', data: { content: [{ kind: 'thinking', data: { text: 'efgh', modelId: 'claude-sonnet-4.5' } }] } },
  ].map(row => JSON.stringify(row)).join('\n'));

  const uploaded = [];
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url.split('?')[0] === '/api/usage/settings') {
      res.end(JSON.stringify({ uploadProject: true }));
    } else if (req.url === '/api/usage/ingest') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { buckets } = JSON.parse(gunzipSync(Buffer.concat(chunks)));
      uploaded.push(...buckets.map(bucketKey));
      res.end(JSON.stringify({ ingested: buckets.length, sessions: 0 }));
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({
    apiKey: 'vbu_kiro_keys_test',
    apiUrl: `http://127.0.0.1:${server.address().port}`,
    hostname: 'kiro-keys-test',
  }));
  const sync = () => execFileAsync(process.execPath, ['--input-type=module', '-e', `
    import { parsers } from './src/parsers/index.js';
    for (const source of Object.keys(parsers)) {
      if (source !== 'kiro') delete parsers[source];
    }
    const { runSync } = await import('./src/sync.js');
    await runSync({ throws: true, quiet: true });
  `], { env: {
    ...process.env,
    HOME: root,
    VIBE_USAGE_DEV: '0',
    VIBE_USAGE_CONFIG_DIR: configDir,
    VIBE_USAGE_STATE_DIR: join(root, 'state'),
  } });

  await sync();
  const v2Key = 'kiro|claude-sonnet-4.5|/fixture/classic|kiro-keys-test|2026-10-30T10:00:00.000Z';
  assert.deepEqual(uploaded, [v2Key]);
  const rows = [
    event('user', timestamp, 'user', { content: 'abcdefgh' }),
    event('reply', timestamp, 'assistant', { operationType: 'Say', content: 'abcdefgh' }),
    event('done', timestamp, 'turn_end'),
  ];
  writeSession(sessions, 'workspace', 'sess_resume', rows);
  await sync();
  const v3Key = 'kiro|kiro-token-estimate|project|kiro-keys-test|2026-10-30T10:00:00.000Z';
  assert.deepEqual(uploaded, [v2Key, v3Key]);
  writeSession(sessions, 'workspace', 'sess_resume', rows, { modelId: 'claude-haiku-5.5' });
  await sync();
  assert.deepEqual(uploaded, [v2Key, v3Key]);
});

test('no v2 or v3: a failed SQLite query never falls through to the archive', async t => {
  const { archives } = fixture(t);
  writeFileSync(join(archives, 'example.json'), JSON.stringify({
    conversation_id: 'archived',
    cwd: '/Users/example/private-archive',
    value: { history: [{
      user: { text: 'test message' },
      request_metadata: { request_start_timestamp_ms: Date.parse('2026-10-30T10:05:00Z') },
    }] },
  }));
  writeFileSync(process.env.KIRO_CLI_DB_PATH, 'not a database');
  const result = await parse();
  assert.deepEqual(result.buckets, []);
  assert.equal(result.skipped, true);
  assert.doesNotMatch(JSON.stringify(result), /private-archive/);
});

test('an unreadable archive or v2 directory is not evidence that v3 is independent', async t => {
  const { sessions, archives } = fixture(t);
  const timestamp = '2026-10-30T10:05:00Z';
  writeSession(sessions, 'workspace', 'sess_a', [
    event('u', timestamp, 'user', { content: 'test prompt' }),
    event('a', timestamp, 'assistant', { content: 'test answer' }),
    event('done', timestamp, 'turn_end'),
  ]);
  mkdirSync(join(archives, 'archive.json'));
  const missingArchive = await parse();
  assert.deepEqual(missingArchive.buckets, []);
  assert.equal(missingArchive.skipped, true);
  rmSync(join(archives, 'archive.json'), { recursive: true });
  writeFileSync(join(sessions, 'cli'), 'not a directory');
  const missingV2 = await parse();
  assert.deepEqual(missingV2.buckets, []);
  assert.equal(missingV2.skipped, true);
});

// Synthetic reconstruction of the copy layout described in the #248 review.
// The imported assistant row has the import time and no executionId.
test('Kiro v2 → v3 cli_<uuid>_<suffix> imports are deliberately excluded, including new turns in the copy', async t => {
  const { sessions } = fixture(t);
  const id = '11111111-2222-4333-8444-555555555555';
  const classic = join(sessions, 'cli');
  mkdirSync(classic);
  const original = '2026-10-30T10:05:00Z';
  const imported = '2026-10-31T10:05:00Z';
  const later = '2026-11-01T10:05:00Z';
  writeFileSync(join(classic, id + '.json'), JSON.stringify({ cwd: '/fixture/classic' }));
  writeFileSync(join(classic, id + '.jsonl'), [
    { kind: 'Prompt', data: { message_id: 'prompt-1', meta: { timestamp: Date.parse(original) / 1000 },
      content: [{ kind: 'text', data: 'test prompt' }] } },
    { kind: 'AssistantMessage', data: { content: [{ kind: 'text', data: 'test answer' }] } },
  ].map(row => JSON.stringify(row)).join('\n'));
  const before = await parse();
  assert.equal(before.buckets.length, 1);
  const newTurn = [
    event('prompt-2', later, 'user', { content: 'new prompt' }),
    event('a2', later, 'assistant', { operationType: 'Say', executionId: 'exec2', content: 'new answer' }),
    event('e2', later, 'turn_end', { executionId: 'exec2' }),
  ];
  writeSession(sessions, 'abcd1234', 'cli_' + id + '_a1b2c3', [
    event('prompt-1', original, 'user', { content: 'test prompt' }),
    event('a1', imported, 'assistant', { operationType: 'Say', content: 'test answer' }),
    ...newTurn,
  ]);
  assert.deepEqual(await parse(), before);
  rmSync(classic, { recursive: true });
  assert.deepEqual((await parse()).buckets, [], 'a missing original does not make an import a native session');
  writeSession(sessions, 'abcd1234', 'sess_native', newTurn);
  assert.deepEqual((await parse()).buckets.map(b => b.bucketStart), ['2026-11-01T10:00:00.000Z']);
});

test('truncated v2 and SQLite data cannot enable an archive fallback', async t => {
  const { sessions, archives } = fixture(t);
  writeFileSync(join(archives, 'example.json'), JSON.stringify({
    conversation_id: 'archived', cwd: '/Users/example/private-archive',
    value: { history: [{
      user: { text: 'test message' },
      request_metadata: { request_start_timestamp_ms: Date.parse('2026-10-30T10:05:00Z') },
    }] },
  }));
  writeFileSync(join(sessions, 'stream.jsonl'), '{"kind":');
  assert.deepEqual((await parse()).buckets, []);
  rmSync(join(sessions, 'stream.jsonl'));
  writeFileSync(process.env.KIRO_CLI_DB_PATH, '');
  assert.deepEqual((await parse()).buckets, []);
});
