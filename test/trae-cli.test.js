import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parse, selectTraeUsageSpans } from '../src/parsers/trae-cli.js';

test('parse reads Trae CLI session cache logs and aggregates tokens', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-trae-cli-test-'));
  const sessionsDir = join(root, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });

  const sessionUUID = '892e9718-b764-4dad-ab5c-ea2e3d2a5828';
  const sessionPath = join(sessionsDir, sessionUUID);
  mkdirSync(sessionPath, { recursive: true });

  // Mock session.json
  writeFileSync(join(sessionPath, 'session.json'), JSON.stringify({
    id: sessionUUID,
    created_at: '2026-07-07T20:57:03.162922+08:00',
    updated_at: '2026-07-07T21:58:38.438473+08:00',
    metadata: {
      cwd: '/Users/park0er/coding/Foundations/AgentSetups',
      model_name: 'GLM-5.2',
      permission_mode: 'bypass_permissions',
      title: '扫码完成了'
    }
  }));

  // Mock traces.jsonl
  writeFileSync(join(sessionPath, 'traces.jsonl'), [
    JSON.stringify({
      traceID: '8ee89a9cbeb9641ebdbe9fe16e9129c9',
      spanID: 'c24432205ceac7a5',
      operationName: 'Doubao-Seed-2.1-Pro',
      startTime: 1783429023825200,
      tags: [
        { key: 'span.category', type: 'string', value: 'model.stream.eino' },
        { key: 'model.name', type: 'string', value: 'Doubao-Seed-2.1-Pro' },
        { key: 'usage.input_tokens', type: 'int64', value: 22503 },
        { key: 'usage.output_tokens', type: 'int64', value: 641 },
        { key: 'usage.total_tokens', type: 'int64', value: 23144 },
        { key: 'usage.cache_read_tokens', type: 'int64', value: 5944 },
        { key: 'usage.reasoning_tokens', type: 'int64', value: 578 }
      ]
    }),
    JSON.stringify({
      traceID: '8ee89a9cbeb9641ebdbe9fe16e9129c9',
      spanID: '4d01c049e62044ef',
      operationName: 'Doubao-Seed-2.1-Pro',
      startTime: 1783429023825100,
      tags: [
        { key: 'span.category', type: 'string', value: 'model.real_call' },
        { key: 'usage.input_tokens', type: 'int64', value: 22503 },
        { key: 'usage.output_tokens', type: 'int64', value: 641 },
        { key: 'usage.cache_read_tokens', type: 'int64', value: 5944 },
        { key: 'usage.reasoning_tokens', type: 'int64', value: 0 }
      ]
    }),
    JSON.stringify({
      traceID: 'invalid-time',
      startTime: 'not-a-timestamp',
      tags: [
        { key: 'usage.input_tokens', type: 'int64', value: 999 }
      ]
    })
  ].join('\n') + '\n');

  // Mock events.jsonl
  writeFileSync(join(sessionPath, 'events.jsonl'), [
    JSON.stringify({
      id: 'e0bcb513-39b4-4447-8e22-93c74144ce56',
      session_id: sessionUUID,
      created_at: '2026-07-07T20:57:03.2208+08:00',
      agent_start: {}
    }),
    JSON.stringify({
      id: '2752eeb1-d99f-4b0c-9bf4-35c59660d241',
      session_id: sessionUUID,
      created_at: '2026-07-07T20:57:03.521842+08:00',
      message: { message: { role: 'assistant', content: 'hello' } }
    }),
    JSON.stringify({
      id: 'invalid-time-event',
      session_id: sessionUUID,
      created_at: 'not-a-timestamp',
      agent_start: {}
    })
  ].join('\n') + '\n');

  // Override env path for test
  const prevTraeCliSessions = process.env.VIBE_USAGE_TRAE_CLI_SESSIONS;
  process.env.VIBE_USAGE_TRAE_CLI_SESSIONS = sessionsDir;

  try {
    const result = await parse();

    assert.equal(result.sessions.length, 1);
    assert.equal(result.sessions[0].source, 'trae-cli');
    assert.equal(result.sessions[0].project, 'AgentSetups');

    assert.equal(result.buckets.length, 1);
    const bucket = result.buckets[0];
    assert.equal(bucket.source, 'trae-cli');
    assert.equal(bucket.model, 'Doubao-Seed-2.1-Pro');
    assert.equal(bucket.project, 'AgentSetups');
    assert.equal(bucket.inputTokens, 22503);
    assert.equal(bucket.outputTokens, 641);
    assert.equal(bucket.cachedInputTokens, 5944);
    assert.equal(bucket.reasoningOutputTokens, 578);
    assert.equal(bucket.totalTokens, 22503 + 641 + 578);
  } finally {
    if (prevTraeCliSessions) {
      process.env.VIBE_USAGE_TRAE_CLI_SESSIONS = prevTraeCliSessions;
    } else {
      delete process.env.VIBE_USAGE_TRAE_CLI_SESSIONS;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

function usageSpan(category, usage, startTime = 1783429023825200, model = 'GLM-5.3') {
  return { category, model, startTime, usage };
}

test('selectTraeUsageSpans keeps one layer per LLM call and sums sequential calls', () => {
  const u1 = { inputTokens: 100, outputTokens: 10, cacheReadTokens: 50, reasoningTokens: 5 };
  const u2 = { inputTokens: 200, outputTokens: 20, cacheReadTokens: 80, reasoningTokens: 8 };
  const selected = selectTraeUsageSpans([
    usageSpan('model.stream.eino', u1),
    usageSpan('model.real_call', u1),
    usageSpan('model.call', u1),
    usageSpan('model.stream.eino', u2, 1783429023900000),
    usageSpan('model.real_call', u2, 1783429023900000),
    usageSpan('model.call', u2, 1783429023900000),
  ]);
  assert.equal(selected.length, 2);
  assert.deepEqual(selected.map((s) => s.category), ['model.stream.eino', 'model.stream.eino']);
  assert.equal(selected.reduce((n, s) => n + s.usage.inputTokens, 0), 300);
});

test('selectTraeUsageSpans includes failover generate spans alongside stream.eino', () => {
  const glm = { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, reasoningTokens: 4 };
  const doubao = { inputTokens: 80, outputTokens: 70, cacheReadTokens: 0, reasoningTokens: 0 };
  const selected = selectTraeUsageSpans([
    usageSpan('model.stream.eino', glm, 1, 'GLM-5.3'),
    usageSpan('model.generate', doubao, 2, 'Doubao-Seed-Evolving'),
  ]);
  assert.equal(selected.length, 2);
  assert.deepEqual(selected.map((s) => s.model).sort(), ['Doubao-Seed-Evolving', 'GLM-5.3']);
});

test('selectTraeUsageSpans falls back to model.real_call when stream.eino is absent', () => {
  const usage = { inputTokens: 40, outputTokens: 2, cacheReadTokens: 0, reasoningTokens: 0 };
  const selected = selectTraeUsageSpans([
    usageSpan('model.real_call', usage),
    usageSpan('model.call', usage),
  ]);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].category, 'model.real_call');
});

test('parse sums sequential LLM calls that share one session traceID', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-trae-cli-sum-'));
  const sessionsDir = join(root, 'sessions');
  const sessionPath = join(sessionsDir, 'same-trace');
  mkdirSync(sessionPath, { recursive: true });
  writeFileSync(join(sessionPath, 'session.json'), JSON.stringify({
    id: 'same-trace',
    metadata: { cwd: '/tmp/demo', model_name: 'GLM-5.3' },
  }));
  const traceID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  function span(category, input, output, startTime, reasoning = 0) {
    return JSON.stringify({
      traceID,
      startTime,
      tags: [
        { key: 'span.category', value: category },
        { key: 'model.name', value: 'GLM-5.3' },
        { key: 'usage.input_tokens', value: input },
        { key: 'usage.output_tokens', value: output },
        { key: 'usage.cache_read_tokens', value: 0 },
        { key: 'usage.reasoning_tokens', value: reasoning },
      ],
    });
  }
  writeFileSync(join(sessionPath, 'traces.jsonl'), [
    span('model.stream.eino', 1000, 10, 1787345117880722, 4),
    span('model.real_call', 1000, 10, 1787345117880722, 0),
    span('model.call', 1000, 10, 1787345117880722, 0),
    span('model.stream.eino', 2000, 20, 1787345118880722, 6),
    span('model.real_call', 2000, 20, 1787345118880722, 0),
    span('model.call', 2000, 20, 1787345118880722, 0),
  ].join('\n') + '\n');
  writeFileSync(join(sessionPath, 'events.jsonl'), '');

  const prev = process.env.VIBE_USAGE_TRAE_CLI_SESSIONS;
  process.env.VIBE_USAGE_TRAE_CLI_SESSIONS = sessionsDir;
  try {
    const result = await parse();
    assert.equal(result.buckets.length, 1);
    assert.equal(result.buckets[0].inputTokens, 3000);
    assert.equal(result.buckets[0].outputTokens, 30);
    assert.equal(result.buckets[0].reasoningOutputTokens, 10);
    assert.equal(result.buckets[0].model, 'GLM-5.3');
  } finally {
    if (prev) process.env.VIBE_USAGE_TRAE_CLI_SESSIONS = prev;
    else delete process.env.VIBE_USAGE_TRAE_CLI_SESSIONS;
    rmSync(root, { recursive: true, force: true });
  }
});

test('parse merges early and native 2.0 usage, suppresses copies, and handles counter resets', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-trae-rollout-'));
  const runtime = join(root, 'cli-runtime');
  const live = join(runtime, 'sessions', '2026', '12', '08');
  const archive = join(runtime, 'archived_sessions');
  mkdirSync(live, { recursive: true });
  mkdirSync(archive, { recursive: true });

  const meta = (id, forkedFromId) => ({
    type: 'session_meta',
    payload: { id, forked_from_id: forkedFromId, cwd: 'C:\\workspace\\demo' },
  });
  const first = {
    input_tokens: 100, cached_input_tokens: 70, output_tokens: 15, reasoning_output_tokens: 6,
  };
  const second = {
    input_tokens: 60, cached_input_tokens: 10, output_tokens: 10, reasoning_output_tokens: 3,
  };
  const standalone = { input_tokens: 40, output_tokens: 0 };
  const usage = (timestamp, thread, counts, total) => ({
    timestamp,
    type: 'token_usage_record',
    payload: {
      thread_id: thread,
      session_id: 'main',
      turn_id: 'same-turn',
      response_id: 'reused-id',
      model_identity: { model: 'native-model' },
      usage: counts,
      thread_token_usage: { total_tokens: total },
    },
  });
  const status = (timestamp, total, counts) => ({
    timestamp,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      context: { model: 'display-model' },
      info: { last_token_usage: counts, total_token_usage: { total_tokens: total } },
    },
  });
  const writeRollout = (dir, id, rows) => {
    writeFileSync(join(dir, `rollout-${id}.jsonl`), rows.map(row => JSON.stringify(row)).join('\n'));
  };
  const beforeUpgrade = status('2026-12-07T23:40:00Z', 40, standalone);
  const call1 = usage('2026-12-08T00:05:00Z', 'main', first, 155);
  const call2 = usage('2026-12-08T00:40:00Z', 'main', second, 225);
  const child = usage('2026-12-08T00:41:00Z', 'child', second, 70);
  const mirror = status('2026-12-08T00:05:01Z', 155, first);
  const native = [meta('main'), beforeUpgrade, call1, mirror, call2];
  writeRollout(live, 'main', native);
  writeRollout(archive, 'main', native);
  writeRollout(live, 'fork', [meta('fork', 'main'), beforeUpgrade, call1, mirror]);
  writeRollout(live, 'child', [meta('child'), child]);
  const earlyCall = status('2026-12-08T01:05:00Z', 115, first);
  writeRollout(archive, 'early', [
    meta('early'),
    status('invalid', 115, first),
    earlyCall,
    status('2026-12-08T01:05:01Z', 115, first),
    status('2026-12-08T01:07:00Z', 185, second),
  ]);
  writeRollout(live, 'early-fork', [
    meta('early-fork', 'early'),
    earlyCall,
    status('2026-12-08T01:05:02Z', 115, first),
    status('2026-12-08T01:31:00Z', 155, standalone),
  ]);
  writeRollout(live, 'reset', [
    meta('reset'),
    status('2026-12-08T02:01:00Z', 40, standalone),
    status('2026-12-08T02:05:00Z', 0),
    status('2026-12-08T02:31:00Z', 40, standalone),
  ]);

  const previousRuntime = process.env.TRAECLI_HOME;
  const previousOverride = process.env.VIBE_USAGE_TRAE_CLI_SESSIONS;
  process.env.TRAECLI_HOME = runtime;
  delete process.env.VIBE_USAGE_TRAE_CLI_SESSIONS;
  try {
    // Use the public parser through the same layout override as other tests so
    // the fixture stays isolated from the real legacy cache.
    const { findTraeCliDataDirs } = await import('../src/tools.js');
    const dirs = findTraeCliDataDirs();
    assert.ok(dirs.includes(join(runtime, 'sessions')));
    assert.ok(dirs.includes(archive));
    const fixtureRoot = join(root, 'fixture');
    mkdirSync(fixtureRoot);
    cpSync(join(runtime, 'sessions', '2026'), join(fixtureRoot, '2026'), { recursive: true });
    cpSync(archive, fixtureRoot, { recursive: true });
    process.env.VIBE_USAGE_TRAE_CLI_SESSIONS = fixtureRoot;
    const { buckets, sessions } = await parse();
    assert.equal(sessions.length, 0);
    assert.deepEqual(buckets.map(bucket => [
      bucket.source, bucket.project, bucket.model, bucket.bucketStart,
      bucket.inputTokens, bucket.outputTokens, bucket.cachedInputTokens,
      bucket.reasoningOutputTokens, bucket.totalTokens,
    ]).sort((a, b) => a[3].localeCompare(b[3])), [
      ['trae-cli', 'demo', 'display-model', '2026-12-07T23:30:00.000Z', 40, 0, 0, 0, 40],
      ['trae-cli', 'demo', 'native-model', '2026-12-08T00:00:00.000Z', 30, 9, 70, 6, 45],
      ['trae-cli', 'demo', 'native-model', '2026-12-08T00:30:00.000Z', 100, 14, 20, 6, 120],
      ['trae-cli', 'demo', 'display-model', '2026-12-08T01:00:00.000Z', 80, 16, 80, 9, 105],
      ['trae-cli', 'demo', 'display-model', '2026-12-08T01:30:00.000Z', 40, 0, 0, 0, 40],
      ['trae-cli', 'demo', 'display-model', '2026-12-08T02:00:00.000Z', 40, 0, 0, 0, 40],
      ['trae-cli', 'demo', 'display-model', '2026-12-08T02:30:00.000Z', 40, 0, 0, 0, 40],
    ]);
  } finally {
    if (previousRuntime === undefined) delete process.env.TRAECLI_HOME;
    else process.env.TRAECLI_HOME = previousRuntime;
    if (previousOverride === undefined) delete process.env.VIBE_USAGE_TRAE_CLI_SESSIONS;
    else process.env.VIBE_USAGE_TRAE_CLI_SESSIONS = previousOverride;
    rmSync(root, { recursive: true, force: true });
  }
});

test('parse skips the full source after a rollout directory or file read error', {
  skip: typeof process.getuid !== 'function' || process.getuid() === 0,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-trae-unreadable-'));
  const previousOverride = process.env.VIBE_USAGE_TRAE_CLI_SESSIONS;
  process.env.VIBE_USAGE_TRAE_CLI_SESSIONS = root;
  try {
    const visible = join(root, 'rollout-visible.jsonl');
    const day = join(root, '2026', '12', '08');
    const nested = join(day, 'rollout-nested.jsonl');
    mkdirSync(day, { recursive: true });
    const body = JSON.stringify({
      type: 'token_usage_record',
      timestamp: '2026-12-08T00:00:00Z',
      payload: { usage: { input_tokens: 40 } },
    });
    writeFileSync(visible, body);
    writeFileSync(nested, body);
    assert.equal((await parse()).buckets[0].inputTokens, 80);

    for (const path of [day, nested]) {
      chmodSync(path, 0);
      try {
        const { buckets, sessions, skipped, warnings } = await parse();
        assert.deepEqual(buckets, []);
        assert.deepEqual(sessions, []);
        assert.equal(skipped, true);
        assert.equal(warnings.length, 1);
      } finally {
        chmodSync(path, 0o700);
      }
    }
  } finally {
    if (previousOverride === undefined) delete process.env.VIBE_USAGE_TRAE_CLI_SESSIONS;
    else process.env.VIBE_USAGE_TRAE_CLI_SESSIONS = previousOverride;
    rmSync(root, { recursive: true, force: true });
  }
});

function rolloutFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-trae-replay-'));
  const previous = process.env.VIBE_USAGE_TRAE_CLI_SESSIONS;
  process.env.VIBE_USAGE_TRAE_CLI_SESSIONS = root;
  t.after(() => {
    if (previous === undefined) delete process.env.VIBE_USAGE_TRAE_CLI_SESSIONS;
    else process.env.VIBE_USAGE_TRAE_CLI_SESSIONS = previous;
    rmSync(root, { recursive: true, force: true });
  });
  return (id, records) => {
    const path = join(root, `rollout-${id}.jsonl`);
    writeFileSync(path, records.map(record => JSON.stringify(record)).join('\n'));
    return path;
  };
}

const fixtureMeta = (id, forkedFromId, timestamp) => ({
  type: 'session_meta',
  payload: { id, forked_from_id: forkedFromId, cwd: `/fixture/${id}`, timestamp },
});

function fixtureTask(type, originalTime) {
  const when = Date.parse(originalTime) / 1000;
  return {
    type: 'event_msg',
    payload: {
      type, turn_id: 'turn',
      [type === 'task_started' ? 'started_at' : 'completed_at']: when,
    },
  };
}

const fixtureNative = (timestamp, threadId, input, total) => ({
  timestamp,
  type: 'token_usage_record',
  payload: {
    thread_id: threadId,
    turn_id: 'turn',
    response_id: 'same-response',
    model_identity: { model: 'fixture-model' },
    usage: { input_tokens: input, output_tokens: input / 10 },
    thread_token_usage: { total_tokens: total },
  },
});

const fixtureDisplay = (timestamp, input, total) => ({
  timestamp,
  type: 'event_msg',
  payload: {
    type: 'token_count',
    context: { model: 'fixture-model' },
    info: {
      last_token_usage: { input_tokens: input, output_tokens: input / 10 },
      total_token_usage: { total_tokens: total },
    },
  },
});

test('parse matches each display mirror by request usage after an interrupted call', async t => {
  const writeRollout = rolloutFixture(t);
  writeRollout('interrupted', [
    fixtureMeta('interrupted'),
    fixtureNative('2026-12-08T00:01:00Z', 'interrupted', 100, 110),
    fixtureDisplay('2026-12-08T00:01:01Z', 100, 110),
    fixtureNative('2026-12-08T00:02:00Z', 'interrupted', 200, 330),
    fixtureNative('2026-12-08T00:03:00Z', 'interrupted', 300, 660),
    fixtureDisplay('2026-12-08T00:03:01Z', 300, 440),
    fixtureNative('2026-12-08T00:04:00Z', 'interrupted', 400, 1100),
    fixtureDisplay('2026-12-08T00:04:01Z', 400, 880),
  ]);
  const { buckets } = await parse();
  assert.equal(buckets.length, 1);
  assert.equal(buckets[0].inputTokens, 1000);
  assert.equal(buckets[0].outputTokens, 100);
});

for (const withNativeReplay of [true, false]) {
  test(`parse keeps one copy of re-stamped fork history when native replay is ${withNativeReplay ? 'present' : 'absent'}`, async t => {
    const writeRollout = rolloutFixture(t);
    const parentMeta = fixtureMeta('parent');
    const parentPath = writeRollout('parent', [
      parentMeta,
      fixtureNative('2026-12-08T00:01:00Z', 'parent', 100, 110),
      fixtureDisplay('2026-12-08T00:01:01Z', 100, 110),
    ]);
    const replay = [parentMeta, fixtureTask('task_started', '2026-12-08T00:00:30Z')];
    if (withNativeReplay) {
      replay.push(fixtureNative('2026-12-08T02:01:00Z', 'parent', 100, 110));
    }
    replay.push(
      fixtureDisplay('2026-12-08T02:01:01Z', 100, 110),
      fixtureTask('task_complete', '2026-12-08T00:01:02Z'),
    );
    writeRollout('child', [
      fixtureMeta('child', 'parent'),
      ...replay,
      { type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: 'child' } },
      fixtureDisplay('2026-12-08T03:01:00Z', 100, 220),
    ]);

    const totals = async () => (await parse()).buckets.map(bucket =>
      [bucket.project, bucket.bucketStart, bucket.totalTokens]);
    assert.deepEqual(await totals(), [
      ['parent', '2026-12-08T00:00:00.000Z', 110],
      ['child', '2026-12-08T03:00:00.000Z', 110],
    ]);
    rmSync(parentPath);
    assert.deepEqual((await totals()).sort((a, b) => a[1].localeCompare(b[1])), [
      ['parent', '2026-12-08T00:00:00.000Z', 110],
      ['child', '2026-12-08T03:00:00.000Z', 110],
    ]);
  });
}

test('parse reconciles native and display-only copies of a missing parent across forks', async t => {
  const writeRollout = rolloutFixture(t);
  const parent = fixtureMeta('missing-parent');
  writeRollout('display-fork', [
    fixtureMeta('display-fork', 'missing-parent'),
    parent,
    fixtureTask('task_started', '2026-12-08T00:00:00Z'),
    fixtureDisplay('2026-12-08T01:00:00Z', 100, 110),
    fixtureTask('task_complete', '2026-12-08T00:00:01Z'),
  ]);
  writeRollout('native-fork', [
    fixtureMeta('native-fork', 'missing-parent'),
    parent,
    fixtureTask('task_started', '2026-12-08T00:00:00Z'),
    fixtureNative('2026-12-08T02:00:00Z', 'missing-parent', 100, 110),
    fixtureDisplay('2026-12-08T02:00:01Z', 100, 110),
    fixtureTask('task_complete', '2026-12-08T00:00:01Z'),
  ]);
  const { buckets } = await parse();
  assert.equal(buckets.length, 1);
  assert.equal(buckets[0].totalTokens, 110);
});

test('parse keeps distinct fork replay events stamped within the same millisecond', async t => {
  const writeRollout = rolloutFixture(t);
  writeRollout('fork', [
    fixtureMeta('fork', 'missing-parent'),
    fixtureMeta('missing-parent'),
    fixtureTask('task_started', '2026-12-08T00:00:00Z'),
    fixtureDisplay('2026-12-08T01:00:00.123100Z', 100, 110),
    fixtureDisplay('2026-12-08T01:00:00.123200Z', 0, 0),
    fixtureDisplay('2026-12-08T01:00:00.123300Z', 100, 110),
    fixtureTask('task_complete', '2026-12-08T00:00:01Z'),
  ]);
  const { buckets } = await parse();
  assert.equal(buckets.length, 1);
  assert.equal(buckets[0].totalTokens, 220);
});

test('parse uses the preserved display sampling second across a half-hour boundary', async t => {
  const writeRollout = rolloutFixture(t);
  const replay = fixtureDisplay('2026-12-08T02:00:01Z', 100, 110);
  replay.payload.context.contextUsage = {
    threadId: 'missing-parent',
    sampledAt: Date.parse('2026-12-08T00:42:00Z') / 1000,
  };
  writeRollout('fork', [
    fixtureMeta('fork', 'missing-parent', '2026-12-08T02:00:00Z'),
    fixtureMeta('missing-parent'),
    fixtureTask('task_started', '2026-12-08T00:21:00Z'),
    replay,
    fixtureTask('task_complete', '2026-12-08T00:44:00Z'),
  ]);
  const { buckets } = await parse();
  assert.equal(buckets.length, 1);
  assert.equal(buckets[0].bucketStart, '2026-12-08T00:30:00.000Z');
  assert.equal(buckets[0].totalTokens, 110);
});

test('parse withholds re-stamped native usage when the source turn spans two buckets', async t => {
  const writeRollout = rolloutFixture(t);
  writeRollout('fork', [
    fixtureMeta('fork', 'missing-parent', '2026-12-08T02:00:00Z'),
    fixtureMeta('missing-parent'),
    fixtureTask('task_started', '2026-12-08T00:29:59Z'),
    fixtureNative('2026-12-08T02:00:01Z', 'missing-parent', 100, 110),
    fixtureDisplay('2026-12-08T02:00:01Z', 100, 110),
    fixtureTask('task_complete', '2026-12-08T00:30:00Z'),
    { type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: 'fork' } },
    fixtureNative('2026-12-08T02:01:00Z', 'fork', 200, 220),
  ]);
  const { buckets, warnings } = await parse();
  assert.equal(buckets.length, 1);
  assert.equal(buckets[0].totalTokens, 220);
  assert.match(warnings[0], /original time bucket unavailable for 1 copied usage record/);
});

test('parse retains an orphan copy whose event time predates the fork', async t => {
  const writeRollout = rolloutFixture(t);
  writeRollout('fork', [
    fixtureMeta('fork', 'missing-parent', '2026-12-08T02:00:00Z'),
    fixtureNative('2026-12-08T00:01:00Z', 'missing-parent', 100, 110),
    fixtureDisplay('2026-12-08T00:01:01Z', 100, 110),
  ]);
  const { buckets } = await parse();
  assert.equal(buckets.length, 1);
  assert.equal(buckets[0].bucketStart, '2026-12-08T00:00:00.000Z');
  assert.equal(buckets[0].totalTokens, 110);
});

function writeRecordedRollout(writeRollout, group, role) {
  const path = new URL(`./fixtures/trae-cli-v2/${group}/rollout-${role}.jsonl`, import.meta.url);
  const records = readFileSync(path, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  return writeRollout(role, records);
}

async function recordedBuckets() {
  const { buckets, skipped, warnings } = await parse();
  assert.notEqual(skipped, true);
  assert.equal(warnings, undefined);
  return buckets.sort((a, b) => a.bucketStart.localeCompare(b.bucketStart));
}

function recordedUsageTotals(buckets) {
  return ['inputTokens', 'outputTokens', 'cachedInputTokens', 'reasoningOutputTokens']
    .map(field => buckets.reduce((total, bucket) => total + bucket[field], 0));
}

test('recorded paginated resume, fork, and subagent account for six calls once', async t => {
  const writeRollout = rolloutFixture(t);
  for (const role of ['parent', 'fork', 'subagent']) writeRecordedRollout(writeRollout, 'lifecycle', role);
  assert.deepEqual(recordedUsageTotals(await recordedBuckets()), [1890, 189, 210, 21]);
});

test('recorded cross-day UI replay retains the same buckets after the parent disappears', async t => {
  const writeRollout = rolloutFixture(t);
  const parent = writeRecordedRollout(writeRollout, 'ui-only-fork', 'parent');
  writeRecordedRollout(writeRollout, 'ui-only-fork', 'fork');
  const withParent = await recordedBuckets();
  assert.equal(withParent.length, 2);
  assert.notEqual(withParent[0].bucketStart.slice(0, 10), withParent[1].bucketStart.slice(0, 10));
  assert.deepEqual(recordedUsageTotals(withParent), [900, 90, 100, 10]);
  rmSync(parent);
  assert.deepEqual(await recordedBuckets(), withParent);
});

test('recorded cross-day native replay retains the original bucket after the parent disappears', async t => {
  const writeRollout = rolloutFixture(t);
  const parent = writeRecordedRollout(writeRollout, 'native-fork', 'parent');
  writeRecordedRollout(writeRollout, 'native-fork', 'fork');
  const withParent = await recordedBuckets();
  assert.equal(withParent.length, 1);
  assert.deepEqual(recordedUsageTotals(withParent), [270, 27, 30, 3]);
  rmSync(parent);
  assert.deepEqual(await recordedBuckets(), withParent);
});
