import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parse } from '../src/parsers/grok.js';
import { findGrokDataDirs } from '../src/tools.js';

test.beforeEach((t) => {
  const cache = mkdtempSync(join(tmpdir(), 'vibe-usage-grok-cache-'));
  const previous = process.env.VIBE_USAGE_CACHE_DIR;
  process.env.VIBE_USAGE_CACHE_DIR = cache;
  t.after(() => {
    if (previous === undefined) delete process.env.VIBE_USAGE_CACHE_DIR;
    else process.env.VIBE_USAGE_CACHE_DIR = previous;
    rmSync(cache, { recursive: true, force: true });
  });
});

test('parse reads Grok session turn_completed usage and session timings', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-grok-test-'));
  const sessionsDir = join(root, 'sessions');
  const group = encodeURIComponent('/Users/demo/Projects/my-app');
  const sessionId = '019f68b5-d856-7c20-9916-229c9fc365f9';
  const sessionPath = join(sessionsDir, group, sessionId);
  mkdirSync(sessionPath, { recursive: true });

  writeFileSync(join(sessionPath, 'summary.json'), JSON.stringify({
    info: {
      id: sessionId,
      cwd: '/Users/demo/Projects/my-app',
    },
    created_at: '2026-07-16T02:16:15.779835Z',
    updated_at: '2026-07-16T02:17:18.187735Z',
    current_model_id: 'grok-4.5',
  }));

  // timestamps are Unix seconds (Grok updates.jsonl)
  writeFileSync(join(sessionPath, 'updates.jsonl'), [
    JSON.stringify({
      timestamp: 1784168190,
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'hello' },
          _meta: { modelId: 'grok-4.5', promptIndex: 0 },
        },
      },
    }),
    JSON.stringify({
      timestamp: 1784168195,
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'hi' },
        },
      },
    }),
    JSON.stringify({
      timestamp: 1784168200,
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'turn_completed',
          prompt_id: '7316038c-9d46-48b2-8ef0-c572c990c1d4',
          stop_reason: 'end_turn',
          usage: {
            inputTokens: 46896,
            outputTokens: 1000,
            totalTokens: 47896,
            cachedReadTokens: 32512,
            reasoningTokens: 82,
            modelCalls: 2,
            modelUsage: {
              'grok-4.5': {
                inputTokens: 46896,
                outputTokens: 1000,
                totalTokens: 47896,
                cachedReadTokens: 32512,
                reasoningTokens: 82,
                modelCalls: 2,
              },
            },
            numTurns: 2,
          },
        },
      },
    }),
    // Second turn with a different model, no modelUsage map
    JSON.stringify({
      timestamp: 1784168300,
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'again' },
        },
      },
    }),
    JSON.stringify({
      timestamp: 1784168310,
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'turn_completed',
          prompt_id: 'aaaa',
          stop_reason: 'end_turn',
          usage: {
            inputTokens: 100,
            outputTokens: 50,
            cachedReadTokens: 20,
            reasoningTokens: 10,
          },
        },
      },
    }),
  ].join('\n') + '\n');

  const prev = process.env.VIBE_USAGE_GROK_SESSIONS;
  process.env.VIBE_USAGE_GROK_SESSIONS = sessionsDir;

  try {
    const result = await parse();

    assert.equal(result.sessions.length, 1);
    assert.equal(result.sessions[0].source, 'grok');
    assert.equal(result.sessions[0].project, 'my-app');
    assert.ok(result.sessions[0].userMessageCount >= 2);

    // Two turns → may land in same or different half-hour buckets; sum tokens.
    const buckets = result.buckets.filter((b) => b.source === 'grok');
    assert.ok(buckets.length >= 1);

    const sum = (key) => buckets.reduce((a, b) => a + (b[key] || 0), 0);
    // input = (46896-32512) + (100-20) = 14384 + 80
    assert.equal(sum('inputTokens'), 14384 + 80);
    // output = (1000-82) + (50-10) = 918 + 40
    assert.equal(sum('outputTokens'), 918 + 40);
    assert.equal(sum('cachedInputTokens'), 32512 + 20);
    assert.equal(sum('reasoningOutputTokens'), 82 + 10);

    const models = new Set(buckets.map((b) => b.model));
    assert.ok(models.has('grok-4.5'));
  } finally {
    if (prev !== undefined) {
      process.env.VIBE_USAGE_GROK_SESSIONS = prev;
    } else {
      delete process.env.VIBE_USAGE_GROK_SESSIONS;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('parse falls back to events.jsonl timing and group .cwd project', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-grok-cwd-'));
  const sessionsDir = join(root, 'sessions');
  // Long-path style group name with .cwd sidecar
  const group = 'my-project-a1b2c3d4';
  const sessionId = 'sess-events-only';
  const groupPath = join(sessionsDir, group);
  const sessionPath = join(groupPath, sessionId);
  mkdirSync(sessionPath, { recursive: true });
  writeFileSync(join(groupPath, '.cwd'), '/work/awesome-repo\n');
  writeFileSync(join(sessionPath, 'summary.json'), JSON.stringify({
    info: { id: sessionId },
    current_model_id: 'grok-3',
  }));
  writeFileSync(join(sessionPath, 'updates.jsonl'), '\n');
  writeFileSync(join(sessionPath, 'events.jsonl'), [
    JSON.stringify({ ts: '2026-07-16T01:00:00.000Z', type: 'turn_started', session_id: sessionId }),
    JSON.stringify({ ts: '2026-07-16T01:00:05.000Z', type: 'first_token' }),
    JSON.stringify({ ts: '2026-07-16T01:00:10.000Z', type: 'turn_ended', outcome: 'completed' }),
  ].join('\n') + '\n');

  const prev = process.env.VIBE_USAGE_GROK_SESSIONS;
  process.env.VIBE_USAGE_GROK_SESSIONS = sessionsDir;
  try {
    const result = await parse();
    assert.equal(result.sessions.length, 1);
    assert.equal(result.sessions[0].project, 'awesome-repo');
    assert.equal(result.sessions[0].source, 'grok');
    assert.equal(result.buckets.length, 0);
  } finally {
    if (prev !== undefined) process.env.VIBE_USAGE_GROK_SESSIONS = prev;
    else delete process.env.VIBE_USAGE_GROK_SESSIONS;
    rmSync(root, { recursive: true, force: true });
  }
});

test('parse merges configured Grok homes and keeps the more complete copy of a session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-grok-multi-root-'));
  const primaryHome = join(root, 'primary');
  const extraHome = join(root, 'extra');

  const writeSession = (home, sessionId, turns) => {
    const sessionPath = join(home, 'sessions', 'project', sessionId);
    mkdirSync(sessionPath, { recursive: true });
    writeFileSync(join(sessionPath, 'summary.json'), JSON.stringify({
      info: { id: sessionId, cwd: '/work/project' },
      current_model_id: 'grok-test',
    }));
    const lines = [];
    for (let index = 0; index < turns; index += 1) {
      lines.push(JSON.stringify({
        timestamp: 1784168190 + index * 10,
        params: { update: { sessionUpdate: 'user_message_chunk' } },
      }));
      lines.push(JSON.stringify({
        timestamp: 1784168195 + index * 10,
        params: { update: {
          sessionUpdate: 'turn_completed',
          usage: { inputTokens: 10, outputTokens: 2 },
        } },
      }));
    }
    writeFileSync(join(sessionPath, 'updates.jsonl'), `${lines.join('\n')}\n`);
  };

  writeSession(primaryHome, 'copied-session', 1);
  writeSession(primaryHome, 'primary-only', 1);
  writeSession(extraHome, 'copied-session', 2);
  writeSession(extraHome, 'extra-only', 1);

  const previousHome = process.env.GROK_HOME;
  const previousFixture = process.env.VIBE_USAGE_GROK_SESSIONS;
  process.env.GROK_HOME = primaryHome;
  delete process.env.VIBE_USAGE_GROK_SESSIONS;
  try {
    const result = await parse({ extraRoots: [extraHome] });
    assert.equal(result.sessions.length, 3);
    assert.equal(result.buckets.reduce((sum, bucket) => sum + bucket.inputTokens, 0), 40);
    assert.equal(result.buckets.reduce((sum, bucket) => sum + bucket.outputTokens, 0), 8);
  } finally {
    if (previousHome === undefined) delete process.env.GROK_HOME;
    else process.env.GROK_HOME = previousHome;
    if (previousFixture === undefined) delete process.env.VIBE_USAGE_GROK_SESSIONS;
    else process.env.VIBE_USAGE_GROK_SESSIONS = previousFixture;
    rmSync(root, { recursive: true, force: true });
  }
});

test('missing configured Grok home skips the source to protect upload state', async () => {
  const missing = join(tmpdir(), 'vibe-usage-grok-missing-root');
  const result = await parse({ extraRoots: [missing] });
  assert.equal(result.skipped, true);
  assert.deepEqual(result.buckets, []);
  assert.match(result.warnings[0], /额外根目录不可用/);
});

test('parse failure inside a configured Grok home skips the source', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-grok-invalid-root-'));
  const primaryHome = join(root, 'primary');
  const extraHome = join(root, 'extra');
  const sessionPath = join(extraHome, 'sessions', 'project', 'broken-session');
  mkdirSync(sessionPath, { recursive: true });
  writeFileSync(join(sessionPath, 'summary.json'), '{not-json');
  writeFileSync(join(sessionPath, 'updates.jsonl'), '');

  const previousHome = process.env.GROK_HOME;
  const previousFixture = process.env.VIBE_USAGE_GROK_SESSIONS;
  process.env.GROK_HOME = primaryHome;
  delete process.env.VIBE_USAGE_GROK_SESSIONS;
  try {
    const result = await parse({ extraRoots: [extraHome] });
    assert.equal(result.skipped, true);
    assert.deepEqual(result.buckets, []);
    assert.match(result.warnings[0], /额外根目录读取失败/);
  } finally {
    if (previousHome === undefined) delete process.env.GROK_HOME;
    else process.env.GROK_HOME = previousHome;
    if (previousFixture === undefined) delete process.env.VIBE_USAGE_GROK_SESSIONS;
    else process.env.VIBE_USAGE_GROK_SESSIONS = previousFixture;
    rmSync(root, { recursive: true, force: true });
  }
});

test('parse reads the Grok 1.0 usage.json ledger when updates carry no usage', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-grok-ledger-'));
  const sessionsDir = join(root, 'sessions');
  const group = encodeURIComponent('/Users/demo/Projects/my-app');
  const sessionId = '019fb111-0000-7000-8000-000000000001';
  const sessionPath = join(sessionsDir, group, sessionId);
  mkdirSync(sessionPath, { recursive: true });

  writeFileSync(join(sessionPath, 'summary.json'), JSON.stringify({
    info: { id: sessionId, cwd: '/Users/demo/Projects/my-app' },
    created_at: '2026-09-20T02:16:15.000Z',
    updated_at: '2026-09-20T02:20:00.000Z',
    current_model_id: 'grok-4.6',
  }));

  // 1.x builds keep token accounting out of the ACP stream: turn_completed
  // carries no usage, the totals live in usage.json (what `grok usage` reads).
  writeFileSync(join(sessionPath, 'updates.jsonl'), [
    JSON.stringify({ timestamp: 1790000000, params: { update: { sessionUpdate: 'user_message_chunk' } } }),
    JSON.stringify({ timestamp: 1790000010, params: { update: { sessionUpdate: 'turn_completed', stop_reason: 'end_turn' } } }),
    JSON.stringify({ timestamp: 1790001900, params: { update: { sessionUpdate: 'user_message_chunk' } } }),
    JSON.stringify({ timestamp: 1790002000, params: { update: { sessionUpdate: 'turn_completed', stop_reason: 'end_turn' } } }),
  ].join('\n') + '\n');

  writeFileSync(join(sessionPath, 'usage.json'), JSON.stringify({
    session: { inputTokens: 1100, outputTokens: 250, cachedReadTokens: 720, cacheCreationTokens: 50, reasoningTokens: 43, totalTokens: 1350, modelCalls: 4 },
    turns: [
      { turnNumber: 1, inputTokens: 1000, outputTokens: 200, cachedReadTokens: 700, cacheCreationTokens: 50, reasoningTokens: 33, totalTokens: 1200, modelCalls: 2, costUsdTicks: 100,
        modelUsage: { 'grok-4.6-build': { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 700, cacheCreationTokens: 50, reasoningTokens: 33, modelCalls: 2 } } },
      { turnNumber: 2, inputTokens: 100, outputTokens: 50, cachedReadTokens: 20, cacheCreationTokens: 0, reasoningTokens: 10, totalTokens: 150, modelCalls: 2, costUsdTicks: 5 },
    ],
  }));

  const prev = process.env.VIBE_USAGE_GROK_SESSIONS;
  process.env.VIBE_USAGE_GROK_SESSIONS = sessionsDir;
  try {
    const result = await parse();
    const buckets = result.buckets.filter((b) => b.source === 'grok');
    assert.ok(buckets.length >= 1);

    const sum = (key) => buckets.reduce((a, b) => a + (b[key] || 0), 0);
    // input = (1000 + 50 cache write) - 700 cache read + 100 - 20
    assert.equal(sum('inputTokens'), 350 + 80);
    assert.equal(sum('outputTokens'), 167 + 40);
    assert.equal(sum('cachedInputTokens'), 700 + 20);
    assert.equal(sum('reasoningOutputTokens'), 33 + 10);
    // A turn that carries modelUsage is attributed to the model it names; a
    // turn without one falls back to the summary's current_model_id.
    const models = new Set(buckets.map((b) => b.model));
    assert.ok(models.has('grok-4.6-build'));
    assert.ok(models.has('grok-4.6'));
    // both turns are attributed to their own turn_completed timestamps
    assert.equal(new Set(buckets.map((b) => b.bucketStart)).size, 2);
  } finally {
    if (prev !== undefined) process.env.VIBE_USAGE_GROK_SESSIONS = prev;
    else delete process.env.VIBE_USAGE_GROK_SESSIONS;
    rmSync(root, { recursive: true, force: true });
  }
});

test('usage.json is ignored when updates.jsonl already carries turn usage', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-grok-ledger-both-'));
  const sessionsDir = join(root, 'sessions');
  const group = encodeURIComponent('/Users/demo/Projects/my-app');
  const sessionId = '019fb111-0000-7000-8000-000000000002';
  const sessionPath = join(sessionsDir, group, sessionId);
  mkdirSync(sessionPath, { recursive: true });

  writeFileSync(join(sessionPath, 'summary.json'), JSON.stringify({
    info: { id: sessionId, cwd: '/Users/demo/Projects/my-app' },
    created_at: '2026-09-20T02:16:15.000Z',
    updated_at: '2026-09-20T02:20:00.000Z',
    current_model_id: 'grok-4.6',
  }));

  writeFileSync(join(sessionPath, 'updates.jsonl'), [
    JSON.stringify({ timestamp: 1790000010, params: { update: { sessionUpdate: 'turn_completed', usage: {
      inputTokens: 100, outputTokens: 50, cachedReadTokens: 20, reasoningTokens: 10,
    } } } }),
  ].join('\n') + '\n');

  // Same turn present in both places: the ACP copy is authoritative (it has the
  // timestamp and model), so the ledger must not add a second entry.
  writeFileSync(join(sessionPath, 'usage.json'), JSON.stringify({
    turns: [{ turnNumber: 1, inputTokens: 100, outputTokens: 50, cachedReadTokens: 20, cacheCreationTokens: 0, reasoningTokens: 10, modelCalls: 1 }],
  }));

  const prev = process.env.VIBE_USAGE_GROK_SESSIONS;
  process.env.VIBE_USAGE_GROK_SESSIONS = sessionsDir;
  try {
    const result = await parse();
    const buckets = result.buckets.filter((b) => b.source === 'grok');
    const sum = (key) => buckets.reduce((a, b) => a + (b[key] || 0), 0);
    assert.equal(sum('inputTokens'), 80);
    assert.equal(sum('outputTokens'), 40);
    assert.equal(sum('cachedInputTokens'), 20);
    assert.equal(sum('reasoningOutputTokens'), 10);
  } finally {
    if (prev !== undefined) process.env.VIBE_USAGE_GROK_SESSIONS = prev;
    else delete process.env.VIBE_USAGE_GROK_SESSIONS;
    rmSync(root, { recursive: true, force: true });
  }
});

test('parse warns when a session reports turns but no usage can be read', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-grok-canary-'));
  const sessionsDir = join(root, 'sessions');
  const group = encodeURIComponent('/Users/demo/Projects/my-app');
  const sessionId = '019fb111-0000-7000-8000-000000000003';
  const sessionPath = join(sessionsDir, group, sessionId);
  mkdirSync(sessionPath, { recursive: true });

  writeFileSync(join(sessionPath, 'summary.json'), JSON.stringify({
    info: { id: sessionId, cwd: '/Users/demo/Projects/my-app' },
    created_at: '2026-09-20T02:16:15.000Z',
    updated_at: '2026-09-20T02:20:00.000Z',
    current_model_id: 'grok-4.6',
  }));
  // Turn finished, but neither the ACP stream nor a usage.json ledger carries
  // the numbers — the shape of the next format move.
  writeFileSync(join(sessionPath, 'updates.jsonl'), [
    JSON.stringify({ timestamp: 1790000010, params: { update: { sessionUpdate: 'turn_completed', stop_reason: 'end_turn' } } }),
  ].join('\n') + '\n');
  writeFileSync(join(sessionPath, 'signals.json'), JSON.stringify({
    turnCount: 2,
    modelsUsed: ['grok-4.6'],
    primaryModelId: 'grok-4.6',
  }));

  const prev = process.env.VIBE_USAGE_GROK_SESSIONS;
  process.env.VIBE_USAGE_GROK_SESSIONS = sessionsDir;
  try {
    const result = await parse();
    assert.deepEqual(result.buckets, []);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /有已完成轮次但未读到用量/);
  } finally {
    if (prev !== undefined) process.env.VIBE_USAGE_GROK_SESSIONS = prev;
    else delete process.env.VIBE_USAGE_GROK_SESSIONS;
    rmSync(root, { recursive: true, force: true });
  }
});

function unifiedFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-grok-unified-'));
  const home = join(root, 'primary');
  const extra = join(root, 'extra');
  const previous = process.env.GROK_HOME;
  const override = process.env.VIBE_USAGE_GROK_SESSIONS;
  process.env.GROK_HOME = home;
  delete process.env.VIBE_USAGE_GROK_SESSIONS;
  t.after(() => {
    if (previous === undefined) delete process.env.GROK_HOME;
    else process.env.GROK_HOME = previous;
    if (override === undefined) delete process.env.VIBE_USAGE_GROK_SESSIONS;
    else process.env.VIBE_USAGE_GROK_SESSIONS = override;
    rmSync(root, { recursive: true, force: true });
  });

  function session(id, turns, { base = home, created = '10:00:00', paths = ['/work/app'], totals = {} } = {}) {
    const dir = join(base, 'agent-host', 'sessions', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({
      schemaVersion: 1, sessionId: id, createdAtMs: Date.parse(at(created)), workspacePaths: paths,
      title: 'private-title',
    }));
    if (turns) writeFileSync(join(dir, 'usage.json'), JSON.stringify({ sessionId: id, turns, session: totals }));
    return dir;
  }

  function prompts(id, times, sessionsDir = join(home, 'sessions')) {
    const group = join(sessionsDir, encodeURIComponent('/work/app'));
    mkdirSync(group, { recursive: true });
    writeFileSync(join(group, 'prompt_history.jsonl'), times.map(time => JSON.stringify({
      session_id: id, timestamp: at(time), prompt: 'private-prompt', is_bash: false,
    })).join('\n') + '\n');
    return group;
  }
  return { root, home, extra, session, prompts };
}

const at = time => `2026-12-27T${time}Z`;
const turn = (turnId, time, fields = {}) => ({
  turnId, turnNumber: 1, endedAt: at(time), primaryModelId: 'grok-test',
  inputTokens: 100, outputTokens: 20, ...fields,
});

test('Grok 2.x uses each end time and only matching prompt timestamps, including headless prompts', async t => {
  const { session, prompts } = unifiedFixture(t);
  session('a', [turn('first', '10:15:52'), turn('second', '10:48:09', { turnNumber: 2 })],
    { created: '10:15:41.944', paths: ['/work/first/', '/work/ignored'] });
  prompts('a', ['10:15:41.944661', '10:48:00']);
  const result = await parse();
  assert.deepEqual(result.buckets.map(b => [b.project, b.model, b.bucketStart, b.inputTokens]), [
    ['first', 'grok-test', at('10:00:00.000'), 100],
    ['first', 'grok-test', at('10:30:00.000'), 100],
  ]);
  assert.equal(result.sessions.length, 1);
  const [s] = result.sessions;
  assert.equal(s.firstMessageAt, at('10:15:41.944'));
  assert.equal(s.lastMessageAt, at('10:48:09.000'));
  assert.equal(s.messageCount, 4);
  assert.equal(s.userMessageCount, 2);
  assert.equal(s.activeSeconds, 19);
  assert.doesNotMatch(JSON.stringify(result), /private-|\/work\//);
});

test('Grok 2.x preserves aliases and splits inclusive counters once per model', async t => {
  const { session } = unifiedFixture(t);
  const counts = { inputTokens: 23100, cachedReadTokens: 20000, cacheCreationTokens: 3000,
    outputTokens: 80, reasoningTokens: 30, totalTokens: 23180 };
  session('a', [turn('both', '10:00:09', {
    inputTokens: 23150, outputTokens: 85,
    modelUsage: { 'My Alias': counts, other: { inputTokens: 50, outputTokens: 5 } },
  }), turn('empty', '10:00:12', { modelUsage: {}, inputTokens: 0, outputTokens: 0 })]);
  const { buckets, warnings } = await parse();
  assert.equal(warnings, undefined);
  assert.equal(buckets.length, 2);
  const [alias, other] = buckets;
  assert.deepEqual(alias, {
    source: 'grok', project: 'app', model: 'My Alias', bucketStart: at('10:00:00.000'),
    inputTokens: 3100, cachedInputTokens: 20000, outputTokens: 50, reasoningOutputTokens: 30,
    cacheCreation5mTokens: 0, cacheCreation1hTokens: 0, totalTokens: 3180,
  });
  assert.equal(alias.totalTokens + alias.cachedInputTokens, counts.totalTokens);
  assert.equal(other.model, 'other');
  assert.equal(other.totalTokens, 55);
});

test('Grok 2.x resumes a 1.x session with disjoint usage and one timeline', async t => {
  const { session, prompts } = unifiedFixture(t);
  const legacy = join(prompts('same', ['10:05:00']), 'same');
  mkdirSync(legacy);
  writeFileSync(join(legacy, 'summary.json'), JSON.stringify({
    created_at: at('10:01:00'), updated_at: at('10:01:05'), current_model_id: 'grok-test',
  }));
  writeFileSync(join(legacy, 'usage.json'), JSON.stringify({ turns: [{ inputTokens: 12, cacheCreationTokens: 3 }] }));
  const before = await parse();
  assert.equal(before.buckets[0].inputTokens, 15);
  assert.equal(before.sessions[0].userMessageCount, 1);
  session('same', [turn('new', '10:05:10')], { totals: { inputTokens: 115, outputTokens: 20 } });
  const { buckets, sessions } = await parse();
  assert.equal(buckets.length, 1);
  assert.equal(buckets[0].inputTokens, 115);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].sessionHash, before.sessions[0].sessionHash);
  assert.equal(sessions[0].messageCount, 4);
  assert.equal(sessions[0].durationSeconds, 250);
  assert.equal(sessions[0].activeSeconds, 15);
});

test('Grok 2.x ignores 1.x prompts in the shared history of a resumed session', async t => {
  const { session, prompts } = unifiedFixture(t);
  const legacy = join(prompts('same', ['10:01:00', '10:05:00']), 'same');
  mkdirSync(legacy);
  writeFileSync(join(legacy, 'summary.json'), JSON.stringify({ current_model_id: 'legacy' }));
  writeFileSync(join(legacy, 'updates.jsonl'), [
    { timestamp: at('10:01:00'), params: { update: { sessionUpdate: 'user_message_chunk' } } },
    { timestamp: at('10:01:05'), params: { update: { sessionUpdate: 'turn_completed', usage: { inputTokens: 12 } } } },
  ].map(row => JSON.stringify(row)).join('\n'));
  writeFileSync(join(legacy, 'events.jsonl'), JSON.stringify({ type: 'turn_started', ts: at('10:01:00') }));
  session('same', [turn('new', '10:05:10')], { created: '10:05:00' });
  const { buckets, sessions } = await parse();
  assert.deepEqual(buckets.map(b => b.inputTokens), [12, 100]);
  assert.deepEqual(sessions.map(s => [s.userMessageCount, s.messageCount, s.activeSeconds]), [[2, 4, 15]]);

  const local = await parse({ previousInfo: { cursorThroughMs: Date.parse(at('10:05:10')) } });
  assert.deepEqual(local.buckets.map(b => b.inputTokens), [12]);
  assert.deepEqual(local.sessions, sessions);
  assert.deepEqual(await parse({ cursorConnected: true }), local);
});

test('Grok 2.x filters only tokens by turn end and keeps all prompts, fallback starts and replies', async t => {
  const { session, prompts } = unifiedFixture(t);
  session('same', [turn('covered', '10:01:00'), turn('new', '10:01:10')]);
  prompts('same', ['10:00:05', '10:01:00', '10:01:01']);
  session('crossing', [turn('crossing', '10:01:02')], { created: '10:01:00' });
  session('old', [turn('old', '10:00:40')]);
  const { sessions } = await parse();
  assert.equal(sessions.length, 3);
  const previousInfo = { cursorThroughMs: Date.parse(at('10:01:00')) };
  const result = await parse({ previousInfo });
  assert.deepEqual(result.buckets.map(b => b.inputTokens), [200]);
  assert.deepEqual(result.sessions, sessions);
  assert.equal(result.info, undefined);
  const billed = await parse({ previousInfo, cursorConnected: true });
  assert.deepEqual(billed.buckets, []);
  assert.deepEqual(billed.sessions, sessions);
  assert.equal(billed.info, undefined);

  // Turns that end while the sync is running are still on the Cursor bill.
  const syncStartedMs = Date.parse(at('10:01:00'));
  const during = await parse({ cursorConnected: true, cursorAccountSaved: true, syncStartedMs });
  assert.deepEqual(during.buckets, []);
  assert.deepEqual(during.info, { cursorThroughMs: syncStartedMs });
});

test('Grok 2.x merges older and newer homes once, including prompts and turns without IDs', async t => {
  const { extra, session, prompts } = unifiedFixture(t);
  const first = turn(undefined, '10:01:04');
  session('same', [first]);
  prompts('same', ['10:01:00']);
  session('same', [first, turn('new', '10:02:05', { turnNumber: 2 })], { base: extra });
  prompts('same', ['10:01:00', '10:02:00'], join(extra, 'sessions'));
  const result = await parse({ extraRoots: [extra] });
  assert.equal(result.buckets[0].totalTokens, 240);
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].messageCount, 4);
  assert.equal(result.sessions[0].activeSeconds, 9);
  process.env.GROK_HOME = extra;
  assert.deepEqual(await parse(), result);
});

test('Grok 2.x attributes inherited turns to the earlier session across homes and breaks ties by id', async t => {
  const { extra, session } = unifiedFixture(t);
  const first = turn('parent', '10:00:05');
  const second = turn('fork', '10:01:09', { turnNumber: 2 });
  session('a-fork', [first, second], { created: '10:01:00', paths: ['/work/fork'] });
  session('z-parent', [first], { base: extra });
  session('b-fork', [first, second, turn('own', '10:01:10')], { created: '10:01:00', paths: ['/work/other'] });
  const { buckets, sessions, warnings } = await parse({ extraRoots: [extra] });
  assert.deepEqual(buckets.map(b => [b.project, b.totalTokens]), [['app', 120], ['fork', 120], ['other', 120]]);
  assert.deepEqual(sessions.map(s => [s.messageCount, s.durationSeconds]), [[2, 5], [2, 9], [2, 10]]);
  assert.equal(warnings, undefined);
});

test('Grok 2.x counts child usage without a separate reply or a warning for a missing ledger', async t => {
  const { session, prompts } = unifiedFixture(t);
  session('child');
  session('parent', [turn('usage:child:8:0:1798366880583', '10:00:03', { primaryModelId: undefined }),
    turn('parent', '10:00:07')], { paths: [] });
  prompts('unrelated', ['09:00:00']);
  const { buckets, sessions, warnings } = await parse();
  assert.equal(warnings, undefined);
  assert.deepEqual(buckets.map(b => [b.model, b.project, b.totalTokens]),
    [['unknown', 'unknown', 120], ['grok-test', 'unknown', 120]]);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].messageCount, 2);
  assert.equal(sessions[0].activeSeconds, 7);
});

test('Grok 2.x warns on totals without turns and never books inherited session totals', async t => {
  const { session } = unifiedFixture(t);
  session('missing', [], { totals: { turnCount: 4, totalTokens: 100 } });
  session('idle', [], { totals: { turnCount: 0, totalTokens: 0 } });
  const { buckets, warnings } = await parse();
  assert.deepEqual(buckets, []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /1 个会话有已完成轮次但未读到用量.*missing，4 轮/);
  assert.deepEqual((await parse({ cursorConnected: true })).warnings, warnings);
});

test('Grok 2.x isolates bad JSON in the default home and withholds the source for a broken extra home', async t => {
  const { extra, session } = unifiedFixture(t);
  session('ok', [turn('ok', '10:01:00')]);
  for (const name of ['usage.json', 'meta.json']) {
    const dir = session(name, [turn(name, '10:02:00')]);
    writeFileSync(join(dir, name), '{"private-title":');
  }
  const partial = await parse();
  assert.equal(partial.buckets[0].totalTokens, 120);
  assert.equal(partial.sessions.length, 1);
  assert.equal(partial.warnings.length, 2);
  assert.doesNotMatch(JSON.stringify(partial), /private-title/);
  const broken = session('bad', [], { base: extra });
  writeFileSync(join(broken, 'usage.json'), '{');
  const failed = await parse({ extraRoots: [extra] });
  assert.equal(failed.skipped, true);
  assert.deepEqual(failed.buckets, []);
  assert.deepEqual(failed.sessions, []);
  assert.match(failed.warnings[0], /额外根目录读取失败/);
});

test('Grok 2.x discovery accepts agent-host alone and the fixture override isolates both layouts', async t => {
  const { root, home, extra, session, prompts } = unifiedFixture(t);
  session('default', [turn('a', '10:01:00')]);
  session('extra', [turn('b', '10:02:00')], { base: extra });
  assert.deepEqual(findGrokDataDirs(), [join(home, 'agent-host', 'sessions')]);
  const isolated = join(root, 'isolated');
  const dir = join(isolated, 'custom-sessions');
  process.env.VIBE_USAGE_GROK_SESSIONS = dir;
  assert.deepEqual(await parse({ extraRoots: [extra] }), { buckets: [], sessions: [] });
  session('only', [turn('c', '10:03:00')], { base: isolated });
  assert.deepEqual(findGrokDataDirs([extra]), [join(isolated, 'agent-host', 'sessions')]);
  prompts('only', ['10:02:55'], dir);
  const { buckets, sessions } = await parse({ extraRoots: [extra, join(root, 'missing')] });
  assert.equal(buckets[0].totalTokens, 120);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].durationSeconds, 5);
});

test('Grok 2.x distinguishes an inaccessible session from an absent child ledger',
  { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async t => {
    const { home, extra, session } = unifiedFixture(t);
    const dir = session('locked', [turn('one', '10:00:05')]);
    chmodSync(dir, 0o000);
    try {
      const partial = await parse();
      assert.match(partial.warnings[0], /skipped unreadable session/);
      process.env.GROK_HOME = extra;
      const failed = await parse({ extraRoots: [home] });
      assert.equal(failed.skipped, true);
      assert.match(failed.warnings[0], /额外根目录读取失败/);
    } finally {
      chmodSync(dir, 0o700);
    }
  });

test('Grok skips malformed prompt lines in either home and keeps valid prompts and 1.x usage', async t => {
  const { home, extra, session, prompts } = unifiedFixture(t);
  session('a', [turn('a', '10:00:10')]);
  const group = prompts('a', []);
  const legacy = join(group, 'old');
  mkdirSync(legacy);
  writeFileSync(join(legacy, 'summary.json'), JSON.stringify({ updated_at: at('09:00:00') }));
  writeFileSync(join(legacy, 'usage.json'), JSON.stringify({ turns: [{ inputTokens: 12 }] }));
  writeFileSync(join(group, 'prompt_history.jsonl'), [
    '{"prompt":"private-prompt"',
    JSON.stringify({ session_id: 'a', timestamp: at('10:00:04') }),
    '{"prompt":',
  ].join('\n'));
  const local = await parse();
  assert.equal(local.warnings, undefined);
  assert.deepEqual(local.buckets.map(b => b.inputTokens), [12, 100]);
  assert.ok(local.sessions.some(s => s.activeSeconds === 6 && s.userMessageCount === 1));
  assert.doesNotMatch(JSON.stringify(local), /private-prompt/);
  process.env.GROK_HOME = extra;
  assert.deepEqual(await parse({ extraRoots: [home] }), local);
});

test('Grok reports an unreadable prompt file and withholds a failed extra home', async t => {
  const { home, extra, session, prompts } = unifiedFixture(t);
  session('a', [turn('a', '10:00:10')]);
  const file = join(prompts('a', []), 'prompt_history.jsonl');
  rmSync(file);
  mkdirSync(file);
  const partial = await parse();
  assert.equal(partial.sessions[0].activeSeconds, 10);
  assert.deepEqual(partial.warnings, [`grok: cannot read ${file}`]);
  process.env.GROK_HOME = extra;
  const failed = await parse({ extraRoots: [home], cursorConnected: true });
  assert.equal(failed.skipped, true);
  assert.deepEqual(failed.buckets, []);
  assert.deepEqual(failed.sessions, []);
  assert.match(failed.warnings[0], /额外根目录读取失败.*prompt_history.jsonl/);
  if (process.platform !== 'win32') {
    rmSync(file, { recursive: true });
    symlinkSync('missing', file);
    assert.equal((await parse({ extraRoots: [home] })).skipped, true);
  }
});
