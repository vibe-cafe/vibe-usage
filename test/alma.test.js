import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { normalizeAlmaModel, parse, resolveAlmaDbPath } from '../src/parsers/alma.js';
import { parsers } from '../src/parsers/index.js';
import { detectInstalledTools, TOOLS } from '../src/tools.js';

let DatabaseSync;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  // Node 20 exercises the sqlite3 CLI fallback used by queryDbJson().
}

async function createFixtureDb(dbPath, sql) {
  if (DatabaseSync) {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
    return;
  }
  execFileSync('sqlite3', [dbPath, sql]);
}

async function withAlmaDb(sql, run) {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-alma-test-'));
  const dbPath = join(root, 'chat_threads.db');
  await createFixtureDb(dbPath, sql);
  const previous = process.env.VIBE_USAGE_ALMA_DB;
  process.env.VIBE_USAGE_ALMA_DB = dbPath;
  try {
    return await run(dbPath);
  } finally {
    if (previous === undefined) delete process.env.VIBE_USAGE_ALMA_DB;
    else process.env.VIBE_USAGE_ALMA_DB = previous;
    rmSync(root, { recursive: true, force: true });
  }
}

const schema = `
  CREATE TABLE usage_records (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    model TEXT,
    provider_id TEXT,
    input_tokens INTEGER DEFAULT 0,
    output_tokens INTEGER DEFAULT 0,
    cached_input_tokens INTEGER DEFAULT 0,
    reasoning_tokens INTEGER DEFAULT 0,
    timestamp TEXT NOT NULL,
    cache_write_input_tokens INTEGER DEFAULT 0
  );
  CREATE TABLE chat_threads (
    id TEXT PRIMARY KEY,
    workspace_id TEXT
  );
  CREATE TABLE workspaces (
    id TEXT PRIMARY KEY,
    path TEXT,
    name TEXT
  );
  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    body TEXT,
    metadata TEXT
  );
`;

const schemaWithAux = `${schema}
  CREATE TABLE aux_usage_records (
    purpose TEXT NOT NULL,
    thread_id TEXT,
    model TEXT,
    input_tokens INTEGER DEFAULT 0,
    output_tokens INTEGER DEFAULT 0,
    cached_input_tokens INTEGER DEFAULT 0,
    reasoning_tokens INTEGER DEFAULT 0,
    timestamp TEXT NOT NULL,
    cache_write_input_tokens INTEGER DEFAULT 0
  );
`;

const traceSchema = `${schemaWithAux}
  ALTER TABLE aux_usage_records ADD COLUMN provider_id TEXT;
  CREATE TABLE agent_op_traces (
    id TEXT PRIMARY KEY, message_id TEXT, thread_id TEXT, surface TEXT DEFAULT 'chat',
    model TEXT, provider_id TEXT, started_at TEXT, ended_at TEXT,
    input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0,
    cached_input_tokens INTEGER DEFAULT 0, cache_write_input_tokens INTEGER DEFAULT 0,
    reasoning_tokens INTEGER DEFAULT 0
  );
  CREATE TABLE agent_op_trace_steps (
    op_id TEXT, created_at TEXT,
    input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0,
    cached_input_tokens INTEGER DEFAULT 0, cache_write_input_tokens INTEGER DEFAULT 0,
    reasoning_tokens INTEGER DEFAULT 0
  );
`;

test('Alma is registered as a parser and detected tool', () => {
  assert.equal(typeof parsers.alma, 'function');
  assert.equal(TOOLS.find(tool => tool.id === 'alma')?.name, 'Alma');
});

test('resolveAlmaDbPath follows Electron platform paths and fixture override', () => {
  assert.equal(
    resolveAlmaDbPath({ VIBE_USAGE_ALMA_DB: '/tmp/alma.db' }, 'darwin', '/Users/test'),
    '/tmp/alma.db'
  );
  assert.equal(
    resolveAlmaDbPath({ VIBE_USAGE_ALMA_DB: 'C:\\fixtures\\alma.db' }, 'win32', 'C:\\Users\\test'),
    'C:\\fixtures\\alma.db'
  );
  assert.equal(
    resolveAlmaDbPath({}, 'darwin', '/Users/test'),
    '/Users/test/Library/Application Support/alma/chat_threads.db'
  );
  assert.equal(
    resolveAlmaDbPath({ APPDATA: 'C:\\Users\\test\\AppData\\Roaming' }, 'win32', 'C:\\Users\\test'),
    'C:\\Users\\test\\AppData\\Roaming\\alma\\chat_threads.db'
  );
  assert.equal(
    resolveAlmaDbPath({ XDG_CONFIG_HOME: '/tmp/config' }, 'linux', '/home/test'),
    '/tmp/config/alma/chat_threads.db'
  );
});

test('Alma on Linux falls back to the headless XDG data store without displacing the desktop', async t => {
  const root = mkdtempSync(join(tmpdir(), 'alma-xdg-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data') };
  const desktop = posix.join(env.XDG_CONFIG_HOME, 'alma', 'chat_threads.db');
  const server = posix.join(env.XDG_DATA_HOME, 'alma', 'chat_threads.db');
  mkdirSync(join(env.XDG_DATA_HOME, 'alma'), { recursive: true });
  await createFixtureDb(server, schema);
  assert.equal(resolveAlmaDbPath(env, 'linux', root), server);
  mkdirSync(join(env.XDG_CONFIG_HOME, 'alma'), { recursive: true });
  await createFixtureDb(desktop, schema);
  assert.equal(resolveAlmaDbPath(env, 'linux', root), desktop);
});

test('tool detection honors the Alma database override', async () => {
  await withAlmaDb(schema, async () => {
    assert.equal(detectInstalledTools().some(tool => tool.id === 'alma'), true);
  });
});

test('normalizeAlmaModel strips provider prefixes and handles invalid values', () => {
  assert.equal(normalizeAlmaModel('plugin:openai-codex-auth:openai-codex:gpt-oss:20b'), 'gpt-oss:20b');
  assert.equal(normalizeAlmaModel('local:gpt-oss:20b'), 'gpt-oss:20b');
  assert.equal(normalizeAlmaModel('gpt-oss:20b'), 'gpt-oss:20b');
  assert.equal(normalizeAlmaModel('plugin:openai-codex-auth:openai-codex:gpt-5.4'), 'gpt-5.4');
  assert.equal(normalizeAlmaModel('plugin:openai-codex-auth:openai-codex:gpt-5.6-sol'), 'gpt-5.6-sol');
  assert.equal(normalizeAlmaModel('motw9woq9az6u1r1cw:gpt-5.6-sol'), 'gpt-5.6-sol');
  assert.equal(normalizeAlmaModel('claude-sonnet'), 'claude-sonnet');
  assert.equal(normalizeAlmaModel('  claude-sonnet  '), 'claude-sonnet');
  assert.equal(normalizeAlmaModel(null), 'unknown');
  assert.equal(normalizeAlmaModel('   '), 'unknown');
  assert.equal(normalizeAlmaModel('provider:'), 'unknown');
});

test('Alma merges provider-prefixed forms of the same model into one bucket', async () => {
  await withAlmaDb(`${schema}
    INSERT INTO workspaces (id, path, name) VALUES
      ('ws_shared', '/Users/private/shared-project', 'Shared Project');
    INSERT INTO chat_threads (id, workspace_id) VALUES
      ('thread_1', 'ws_shared');
    INSERT INTO usage_records (
      id, message_id, thread_id, model, provider_id,
      input_tokens, output_tokens, cached_input_tokens, reasoning_tokens,
      timestamp, cache_write_input_tokens
    ) VALUES
      ('usage_1', 'message_1', 'thread_1', 'plugin:openai-codex-auth:openai-codex:gpt-5.6-sol', NULL,
       10, 3, 0, 0, '2026-08-06T09:05:00.000Z', 0),
      ('usage_2', 'message_2', 'thread_1', 'motw9woq9az6u1r1cw:gpt-5.6-sol', NULL,
       20, 7, 0, 0, '2026-08-06T09:25:00.000Z', 0);
  `, async () => {
    const result = await parse();
    assert.deepEqual(result.buckets, [
      {
        source: 'alma',
        model: 'gpt-5.6-sol',
        project: 'Shared Project',
        bucketStart: '2026-08-06T09:00:00.000Z',
        inputTokens: 30,
        outputTokens: 10,
        cachedInputTokens: 0,
        reasoningOutputTokens: 0,
        cacheCreation5mTokens: 0,
        cacheCreation1hTokens: 0,
        totalTokens: 40,
      },
    ]);
  });
});

test('Alma emits usage buckets without chat content or session metadata', async () => {
  await withAlmaDb(`${schema}
    INSERT INTO workspaces (id, path, name) VALUES
      ('ws_named', '/Users/private/secret-repo', 'Public Project'),
      ('ws_path_name', '/Users/private/another-secret', '/Users/private/safe-basename');
    INSERT INTO chat_threads (id, workspace_id) VALUES
      ('thread_1', 'ws_named'),
      ('thread_2', 'ws_path_name');
    INSERT INTO messages (id, body, metadata) VALUES
      ('message_1', 'PRIVATE_ALMA_MESSAGE', 'PRIVATE_ALMA_METADATA');
    INSERT INTO usage_records (
      id, message_id, thread_id, model, provider_id,
      input_tokens, output_tokens, cached_input_tokens, reasoning_tokens,
      timestamp, cache_write_input_tokens
    ) VALUES
      ('usage_1', 'message_1', 'thread_1', 'claude-sonnet', 'private-provider',
       520, 30, 400, 10, '2026-08-06T09:05:00.000Z', 20),
      ('usage_2', 'message_2', 'thread_1', 'claude-sonnet', 'private-provider',
       50, 15, 0, 5, '2026-08-06T09:25:00.000Z', 0),
      ('usage_3', 'message_3', 'thread_2', NULL, NULL,
       7, 3, 2, 0, '2026-08-06T09:35:00.000Z', 1),
      ('usage_4', 'message_4', 'thread_2', 'model-x', NULL,
       1, 1, 0, 0, 'not-a-date', 0);
  `, async () => {
    const result = await parse();
    assert.deepEqual(result.buckets, [
      {
        source: 'alma',
        model: 'claude-sonnet',
        project: 'Public Project',
        bucketStart: '2026-08-06T09:00:00.000Z',
        inputTokens: 170,
        outputTokens: 30,
        cachedInputTokens: 400,
        reasoningOutputTokens: 15,
        cacheCreation5mTokens: 0,
        cacheCreation1hTokens: 0,
        totalTokens: 215,
      },
      {
        source: 'alma',
        model: 'unknown',
        project: 'safe-basename',
        bucketStart: '2026-08-06T09:30:00.000Z',
        inputTokens: 5,
        outputTokens: 3,
        cachedInputTokens: 2,
        reasoningOutputTokens: 0,
        cacheCreation5mTokens: 0,
        cacheCreation1hTokens: 0,
        totalTokens: 8,
      },
    ]);
    assert.deepEqual(result.sessions, []);
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes('PRIVATE_ALMA'), false);
    assert.equal(serialized.includes('/Users/private'), false);
    assert.equal(serialized.includes('private-provider'), false);
  });
});

test('Alma deducts cached input and reasoning tokens from inclusive usage_records', async () => {
  await withAlmaDb(`${schema}
    INSERT INTO workspaces (id, path, name) VALUES
      ('ws_1', '/Users/private/demo', 'Demo');
    INSERT INTO chat_threads (id, workspace_id) VALUES
      ('thread_1', 'ws_1');
    INSERT INTO usage_records (
      id, message_id, thread_id, model, provider_id,
      input_tokens, output_tokens, cached_input_tokens, reasoning_tokens,
      timestamp, cache_write_input_tokens
    ) VALUES
      ('usage_1', 'message_1', 'thread_1', 'provider:model-reasoning', NULL,
       175675, 42067, 166093, 11963, '2026-08-06T10:05:00.000Z', 0),
      ('usage_2', 'message_2', 'thread_1', 'provider:model-cached', NULL,
       244359, 881, 244111, 0, '2026-08-06T10:35:00.000Z', 0);
  `, async () => {
    const result = await parse();
    assert.deepEqual(result.buckets, [
      {
        source: 'alma',
        model: 'model-reasoning',
        project: 'Demo',
        bucketStart: '2026-08-06T10:00:00.000Z',
        inputTokens: 9582,
        outputTokens: 30104,
        cachedInputTokens: 166093,
        reasoningOutputTokens: 11963,
        cacheCreation5mTokens: 0,
        cacheCreation1hTokens: 0,
        totalTokens: 51649,
      },
      {
        source: 'alma',
        model: 'model-cached',
        project: 'Demo',
        bucketStart: '2026-08-06T10:30:00.000Z',
        inputTokens: 248,
        outputTokens: 881,
        cachedInputTokens: 244111,
        reasoningOutputTokens: 0,
        cacheCreation5mTokens: 0,
        cacheCreation1hTokens: 0,
        totalTokens: 1129,
      },
    ]);
  });
});

test('Alma does not double-count Anthropic cache_write_input_tokens included in input_tokens', async () => {
  await withAlmaDb(`${schema}
    INSERT INTO workspaces (id, path, name) VALUES
      ('ws_1', '/Users/private/demo', 'Demo');
    INSERT INTO chat_threads (id, workspace_id) VALUES
      ('thread_1', 'ws_1');
    INSERT INTO usage_records (
      id, message_id, thread_id, model, provider_id,
      input_tokens, output_tokens, cached_input_tokens, reasoning_tokens,
      timestamp, cache_write_input_tokens
    ) VALUES
      ('usage_1', 'message_1', 'thread_1', 'anthropic:claude-sonnet', NULL,
       700, 100, 400, 30, '2026-08-06T11:05:00.000Z', 200);
  `, async () => {
    const result = await parse();
    assert.deepEqual(result.buckets, [
      {
        source: 'alma',
        model: 'claude-sonnet',
        project: 'Demo',
        bucketStart: '2026-08-06T11:00:00.000Z',
        inputTokens: 300,
        outputTokens: 70,
        cachedInputTokens: 400,
        reasoningOutputTokens: 30,
        cacheCreation5mTokens: 0,
        cacheCreation1hTokens: 0,
        totalTokens: 400,
      },
    ]);
  });
});

test('Alma clamps negative deductions per row so malformed rows cannot erode other rows in the same bucket', async () => {
  await withAlmaDb(`${schema}
    INSERT INTO workspaces (id, path, name) VALUES
      ('ws_1', '/Users/private/demo', 'Demo');
    INSERT INTO chat_threads (id, workspace_id) VALUES
      ('thread_1', 'ws_1');
    INSERT INTO usage_records (
      id, message_id, thread_id, model, provider_id,
      input_tokens, output_tokens, cached_input_tokens, reasoning_tokens,
      timestamp, cache_write_input_tokens
    ) VALUES
      ('usage_1', 'message_1', 'thread_1', 'claude-sonnet', NULL,
       100, 10, 400, 25, '2026-08-06T09:05:00.000Z', 20),
      ('usage_2', 'message_2', 'thread_1', 'claude-sonnet', NULL,
       50, 30, 0, 0, '2026-08-06T09:25:00.000Z', 0);
  `, async () => {
    const result = await parse();
    assert.deepEqual(result.buckets, [
      {
        source: 'alma',
        model: 'claude-sonnet',
        project: 'Demo',
        bucketStart: '2026-08-06T09:00:00.000Z',
        inputTokens: 70,
        outputTokens: 30,
        cachedInputTokens: 400,
        reasoningOutputTokens: 25,
        cacheCreation5mTokens: 0,
        cacheCreation1hTokens: 0,
        totalTokens: 125,
      },
    ]);
  });
});

test('Alma merges subagent usage into the workspace bucket and keeps threadless tool usage under unknown', async () => {
  await withAlmaDb(`${schemaWithAux}
    INSERT INTO workspaces (id, path, name) VALUES ('ws_1', '/private-path/repo', '/private-path/Demo');
    INSERT INTO chat_threads (id, workspace_id) VALUES ('thread_1', 'ws_1');
    INSERT INTO usage_records (
      id, message_id, thread_id, model, input_tokens, output_tokens, timestamp
    ) VALUES ('usage_1', 'message_1', 'thread_1', 'private-provider:model-a', 10, 4, '2026-08-06T09:05:00Z');
    -- Independent calls can match on every selected column. Both must count.
    INSERT INTO aux_usage_records (
      purpose, thread_id, model, input_tokens, output_tokens, timestamp
    ) VALUES
      ('subagent', 'thread_1', 'private-provider:model-a', 10, 4, '2026-08-06T09:05:00Z'),
      ('tool', NULL, 'private-provider:model-a', 8, 3, '2026-08-06T09:25:00Z');
  `, async () => {
    const result = await parse();
    assert.deepEqual(result.buckets, [
      {
        source: 'alma',
        model: 'model-a',
        project: 'Demo',
        bucketStart: '2026-08-06T09:00:00.000Z',
        inputTokens: 20,
        outputTokens: 8,
        cachedInputTokens: 0,
        reasoningOutputTokens: 0,
        cacheCreation5mTokens: 0,
        cacheCreation1hTokens: 0,
        totalTokens: 28,
      },
      {
        source: 'alma',
        model: 'model-a',
        project: 'unknown',
        bucketStart: '2026-08-06T09:00:00.000Z',
        inputTokens: 8,
        outputTokens: 3,
        cachedInputTokens: 0,
        reasoningOutputTokens: 0,
        cacheCreation5mTokens: 0,
        cacheCreation1hTokens: 0,
        totalTokens: 11,
      },
    ]);
    assert.deepEqual(result.sessions, []);
    assert.doesNotMatch(JSON.stringify(result), /purpose|subagent|tool|private-path|private-provider/);
  });
});

test('Alma deducts cache reads and reasoning with per-row floors when only aux_usage_records has data', async () => {
  await withAlmaDb(`${schemaWithAux}
    INSERT INTO aux_usage_records (
      purpose, thread_id, model, input_tokens, output_tokens, cached_input_tokens,
      reasoning_tokens, timestamp, cache_write_input_tokens
    ) VALUES
      ('tool', NULL, 'model-a', 100, 30, 70, 10, '2026-08-06T09:05:00Z', 20),
      ('tool', NULL, 'model-a', 2, 1, 4, 5, '2026-08-06T09:25:00Z', 6);
  `, async () => {
    const result = await parse();
    assert.deepEqual(result.buckets, [
      {
        source: 'alma',
        model: 'model-a',
        project: 'unknown',
        bucketStart: '2026-08-06T09:00:00.000Z',
        inputTokens: 36,
        outputTokens: 20,
        cachedInputTokens: 74,
        reasoningOutputTokens: 15,
        cacheCreation5mTokens: 0,
        cacheCreation1hTokens: 0,
        totalTokens: 71,
      },
    ]);
    assert.deepEqual(result.sessions, []);
  });
});

test('Alma skips both ledgers rather than returning partial usage when aux_usage_records lacks a column', async () => {
  await withAlmaDb(`${schemaWithAux}
    ALTER TABLE aux_usage_records RENAME COLUMN cache_write_input_tokens TO other_tokens;
    INSERT INTO usage_records (id, message_id, thread_id, model, input_tokens, timestamp)
      VALUES ('usage_1', 'message_1', 'thread_1', 'model-a', 10, '2026-08-06T09:05:00Z');
  `, async () => {
    const result = await parse();
    assert.deepEqual(result.buckets, []);
    assert.deepEqual(result.sessions, []);
    assert.equal(result.skipped, true);
    assert.match(result.warnings[0], /incompatible database schema/);
  });
});

test('Alma counts each step once whether the reply stores only the last step or the full turn', async () => {
  await withAlmaDb(`${traceSchema}
    INSERT INTO workspaces (id, name) VALUES ('w', 'Demo');
    INSERT INTO chat_threads VALUES ('t', 'w');
    WITH RECURSIVE turns(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM turns WHERE n<106)
    INSERT INTO agent_op_traces (
      id, message_id, thread_id, model, provider_id, started_at, ended_at,
      input_tokens, output_tokens, cached_input_tokens, cache_write_input_tokens, reasoning_tokens
    )
    SELECT 'op_'||n, 'm'||n, 't', 'plugin:demo:local:gpt-oss:20b', 'plugin',
           '2026-08-06T09:21:00Z', '2026-08-06T09:35:00Z', 120, 35, 60, 22, 8 FROM turns;
    INSERT INTO agent_op_trace_steps
      SELECT id, '2026-08-06T09:25:00Z', 100, 30, 50, 20, 7 FROM agent_op_traces
      UNION ALL
      SELECT id, '2026-08-06T09:35:00Z', 20, 5, 10, 2, 1 FROM agent_op_traces;
    INSERT INTO usage_records (
      id, message_id, thread_id, model, timestamp, input_tokens, output_tokens,
      cached_input_tokens, cache_write_input_tokens, reasoning_tokens
    )
    SELECT id, message_id, thread_id, model, ended_at, 20, 5, 10, 2, 1 FROM agent_op_traces WHERE rowid <= 52
    UNION ALL
    SELECT id, message_id, thread_id, model, ended_at, 120, 35, 60, 22, 8 FROM agent_op_traces WHERE rowid > 52;
  `, async () => {
    const result = await parse();
    assert.deepEqual(result.sessions, []);
    assert.deepEqual(result.buckets.map(b => [
      b.project, b.model, b.bucketStart, b.inputTokens, b.outputTokens, b.cachedInputTokens, b.reasoningOutputTokens,
    ]), [
      ['Demo', 'gpt-oss:20b', '2026-08-06T09:00:00.000Z', 106 * 50, 106 * 23, 106 * 50, 106 * 7],
      ['Demo', 'gpt-oss:20b', '2026-08-06T09:30:00.000Z', 106 * 10, 106 * 4, 106 * 10, 106],
    ]);
    assert.doesNotMatch(JSON.stringify(result), /plugin|op_|messageId|threadId|providerId/);
  });
});

test('Alma falls back to replies after pruning and fills only missing steps of a partial trace', async () => {
  await withAlmaDb(`${traceSchema}
    INSERT INTO agent_op_traces (id, message_id, thread_id, model, started_at, ended_at, input_tokens) VALUES
      ('a', 'pruned', 't', 'p:old', '2026-08-06T09:01:00Z', '2026-08-06T09:02:00Z', 90),
      ('b', 'partial', 't', 'p:partial', '2026-08-06T09:03:00Z', '2026-08-06T09:05:00Z', 30);
    INSERT INTO agent_op_trace_steps (op_id, created_at, input_tokens)
      VALUES ('b', '2026-08-06T09:05:00Z', 10);
    INSERT INTO usage_records (id, message_id, thread_id, model, timestamp, input_tokens) VALUES
      ('u1', 'pruned', 't', 'p:old', '2026-08-06T09:02:00Z', 12),
      ('u2', 'partial', 't', 'p:partial', '2026-08-06T09:05:00Z', 10),
      ('u3', 'legacy', 't', 'p:legacy', '2026-08-06T09:06:00Z', 45);
  `, async () => {
    const { buckets } = await parse();
    assert.deepEqual(Object.fromEntries(buckets.map(b => [b.model, b.totalTokens])), { old: 12, partial: 30, legacy: 45 });
  });
});

test('Alma does not move a pruned step into an already uploaded later bucket', async () => {
  await withAlmaDb(`${traceSchema}
    INSERT INTO agent_op_traces (id, message_id, thread_id, model, started_at, ended_at, input_tokens)
      VALUES ('a', 'm', 't', 'p:x', '2026-08-06T09:01:00Z', '2026-08-06T09:36:00Z', 120);
    INSERT INTO agent_op_trace_steps (op_id, created_at, input_tokens) VALUES
      ('a', '2026-08-06T09:05:00Z', 100), ('a', '2026-08-06T09:35:00Z', 20);
    INSERT INTO usage_records (id, message_id, thread_id, model, timestamp, input_tokens)
      VALUES ('u', 'm', 't', 'p:x', '2026-08-06T09:36:00Z', 120);
  `, async path => {
    const inputs = async () => (await parse()).buckets.map(b => [b.bucketStart, b.inputTokens]);
    const before = await inputs();
    assert.deepEqual(before, [['2026-08-06T09:00:00.000Z', 100], ['2026-08-06T09:30:00.000Z', 20]]);
    await createFixtureDb(path, "DELETE FROM agent_op_trace_steps WHERE created_at = '2026-08-06T09:05:00Z'");
    const after = await inputs();
    assert.deepEqual(after, [['2026-08-06T09:30:00.000Z', 20]]);

    // Ingest keeps missing keys and never decreases an existing row.
    const uploaded = new Map(before);
    for (const [key, count] of after) uploaded.set(key, Math.max(uploaded.get(key) || 0, count));
    assert.deepEqual([...uploaded], before);
  });
});

test('Alma recovers the missing counts when pruning stays within one half hour', async () => {
  await withAlmaDb(`${traceSchema}
    INSERT INTO agent_op_traces (id, model, started_at, ended_at, input_tokens, output_tokens,
      cached_input_tokens, cache_write_input_tokens, reasoning_tokens)
      VALUES ('a', 'p:x', '2026-08-06T09:00:00Z', '2026-08-06T09:29:59Z', 120, 30, 50, 10, 5);
    INSERT INTO agent_op_trace_steps VALUES
      ('a', '2026-08-06T09:05:00Z', 100, 25, 40, 8, 4),
      ('a', '2026-08-06T09:25:00Z', 20, 5, 10, 2, 1);
  `, async path => {
    const { buckets } = await parse();
    assert.deepEqual(buckets.map(b => [b.bucketStart, b.inputTokens, b.outputTokens, b.cachedInputTokens,
      b.reasoningOutputTokens]), [['2026-08-06T09:00:00.000Z', 70, 25, 50, 5]]);
    await createFixtureDb(path, 'DELETE FROM agent_op_trace_steps WHERE input_tokens = 100');
    assert.deepEqual((await parse()).buckets, buckets);
    await createFixtureDb(path, 'DELETE FROM agent_op_trace_steps');
    assert.deepEqual((await parse()).buckets, buckets);
  });
});

test('Alma cannot infer a missing step from the start, end or earliest surviving step', async () => {
  await withAlmaDb(`${traceSchema}
    INSERT INTO agent_op_traces (id, model, started_at, ended_at, input_tokens)
      VALUES ('a', 'p:x', '2026-08-06T09:05:00Z', '2026-08-06T10:35:00Z', 150);
    INSERT INTO agent_op_trace_steps (op_id, created_at, input_tokens) VALUES
      ('a', '2026-08-06T09:30:00Z', 100),
      ('a', '2026-08-06T10:05:00Z', 30),
      ('a', '2026-08-06T10:35:00Z', 20);
  `, async path => {
    const { buckets } = await parse();
    assert.deepEqual(buckets.map(b => [b.bucketStart, b.inputTokens]), [
      ['2026-08-06T09:30:00.000Z', 100], ['2026-08-06T10:00:00.000Z', 30], ['2026-08-06T10:30:00.000Z', 20],
    ]);
    await createFixtureDb(path, 'DELETE FROM agent_op_trace_steps WHERE input_tokens = 100');
    assert.deepEqual((await parse()).buckets, buckets.slice(1));
    await createFixtureDb(path, 'UPDATE agent_op_traces SET ended_at = NULL');
    assert.deepEqual((await parse()).buckets, buckets.slice(1));
  });
});

test('Alma checks every retained step and does not use a start time alone for open traces', async () => {
  await withAlmaDb(`${traceSchema}
    INSERT INTO agent_op_traces (id, model, started_at, input_tokens) VALUES
      ('a', 'p:x', '2026-08-06T09:05:00Z', 150), ('b', 'p:y', '2026-08-06T09:15:00Z', 80);
    INSERT INTO agent_op_trace_steps (op_id, created_at, input_tokens) VALUES
      ('a', '2026-08-06T09:30:00Z', 20), ('a', '2026-08-06T09:25:00Z', 30);
  `, async () => {
    const { buckets } = await parse();
    assert.deepEqual(buckets.map(b => [b.bucketStart, b.inputTokens]).sort(), [
      ['2026-08-06T09:00:00.000Z', 30], ['2026-08-06T09:30:00.000Z', 20],
    ]);
  });
});

test('Alma still matches run and turn summaries when cross-bucket operation totals are withheld', async () => {
  await withAlmaDb(`${traceSchema}
    INSERT INTO agent_op_traces (id, thread_id, surface, model, started_at, ended_at, input_tokens) VALUES
      ('a', 't', 'chat', 'p:x', '2026-08-06T09:01:00Z', '2026-08-06T09:35:00Z', 120),
      ('b', 't', 'subagent', 'y', '2026-08-06T09:01:00Z', '2026-08-06T09:35:00Z', 120);
    INSERT INTO agent_op_trace_steps (op_id, created_at, input_tokens)
      SELECT id, started_at, 100 FROM agent_op_traces UNION ALL SELECT id, ended_at, 20 FROM agent_op_traces;
    INSERT INTO aux_usage_records (purpose, thread_id, model, timestamp, input_tokens) VALUES
      ('turn', 't', 'p:x', '2026-08-06T09:35:00Z', 130),
      ('subagent', 't', 'p:y', '2026-08-06T09:35:00Z', 120);
  `, async path => {
    await createFixtureDb(path, 'DELETE FROM agent_op_trace_steps WHERE input_tokens = 100');
    const inputs = async () => (await parse()).buckets.map(b => [b.model, b.bucketStart, b.inputTokens]);
    assert.deepEqual(await inputs(), [['x', '2026-08-06T09:30:00.000Z', 30], ['y', '2026-08-06T09:30:00.000Z', 20]]);
    await createFixtureDb(path, 'DELETE FROM agent_op_trace_steps');
    assert.deepEqual(await inputs(), [['x', '2026-08-06T09:30:00.000Z', 10]]);
    await createFixtureDb(path, `
      ALTER TABLE agent_op_traces ADD COLUMN updated_at TEXT;
      UPDATE agent_op_traces SET updated_at = ended_at, ended_at = NULL WHERE id = 'b';
    `);
    assert.deepEqual(await inputs(), [['x', '2026-08-06T09:30:00.000Z', 10]]);
  });
});

test('Alma does not reintroduce pruned usage through a steered reply before cleanup', async () => {
  await withAlmaDb(`${traceSchema}
    ALTER TABLE agent_op_traces ADD COLUMN updated_at TEXT;
    INSERT INTO agent_op_traces (id, message_id, thread_id, model, started_at, ended_at, updated_at, input_tokens)
      VALUES ('a', 'first', 't', 'p:x', '2026-08-06T09:01:00Z', '2026-08-06T09:30:00Z', '2026-08-06T10:00:00Z', 120);
    INSERT INTO agent_op_trace_steps (op_id, created_at, input_tokens) VALUES ('a', '2026-08-06T09:30:00Z', 20);
    INSERT INTO usage_records (id, message_id, thread_id, model, timestamp, input_tokens)
      VALUES ('u', 'steered', 't', 'p:x', '2026-08-06T09:30:10Z', 150);
  `, async path => {
    assert.deepEqual((await parse()).buckets.map(b => b.inputTokens), [20 + 30]);
    await createFixtureDb(path, 'DELETE FROM agent_op_trace_steps');
    assert.deepEqual((await parse()).buckets.map(b => b.inputTokens), [30]);
  });
});

test('Alma keeps step coverage when an empty operation reuses a reply ID in either insertion order', async () => {
  await withAlmaDb(`${traceSchema}
    INSERT INTO agent_op_traces (id, message_id, thread_id, model, started_at, input_tokens) VALUES
      ('a', 'first', 't', 'p:x', '2026-08-06T09:00:00Z', 100),
      ('b', 'first', 't', 'p:x', '2026-08-06T09:10:00Z', 0),
      ('d', 'second', 't', 'p:x', '2026-08-06T09:40:00Z', 0),
      ('c', 'second', 't', 'p:x', '2026-08-06T09:30:00Z', 70),
      ('e', 'second', 't', 'p:x', '2026-08-06T09:32:00Z', 70);
    INSERT INTO agent_op_trace_steps (op_id, created_at, input_tokens) VALUES
      ('a', '2026-08-06T09:05:00Z', 100), ('c', '2026-08-06T09:35:00Z', 30);
    INSERT INTO usage_records (id, message_id, thread_id, model, timestamp, input_tokens) VALUES
      ('u1', 'first', 't', 'p:x', '2026-08-06T09:04:00Z', 100),
      ('u2', 'second', 't', 'p:x', '2026-08-06T09:34:00Z', 70);
  `, async () => {
    const { buckets } = await parse();
    assert.deepEqual(buckets.map(b => b.inputTokens), [100, 70]);
  });
});

test('Alma keeps fallback replies when only unrelated or empty steps share the ID', async () => {
  await withAlmaDb(`${traceSchema}
    INSERT INTO agent_op_traces (id, message_id, thread_id, model, started_at, ended_at, input_tokens) VALUES
      ('a', 'later', 't', 'p:x', '2026-08-06T09:40:00Z', NULL, 8),
      ('b', 'native', 't', 'pi-acp:y', '2026-08-06T09:00:00Z', NULL, 20),
      ('c', 'empty', 't', 'p:z', '2026-08-06T09:01:00Z', NULL, 0),
      ('d', 'retry', 't', 'p:r', '2026-08-06T09:08:00Z', '2026-08-06T09:09:00Z', 50),
      ('e', 'retry', 't', 'p:r', '2026-08-06T09:10:00Z', '2026-08-06T09:12:00Z', 45);
    INSERT INTO agent_op_trace_steps (op_id, created_at, input_tokens)
      SELECT id, started_at, input_tokens FROM agent_op_traces WHERE id <> 'e';
    INSERT INTO usage_records (id, message_id, thread_id, model, timestamp, input_tokens) VALUES
      ('u1', 'later', 't', 'p:x', '2026-08-06T09:04:00Z', 15),
      ('u2', 'native', 't', 'p:y', '2026-08-06T09:05:00Z', 21),
      ('u3', 'empty', 't', 'p:z', '2026-08-06T09:06:00Z', 31),
      ('u4', 'retry', 't', 'p:r', '2026-08-06T09:11:00Z', 32);
  `, async () => {
    const { buckets } = await parse();
    assert.deepEqual(buckets.map(b => [b.model, b.inputTokens]), [
      ['x', 8], ['r', 50 + 32], ['x', 15], ['y', 21], ['z', 31],
    ]);
  });
});

test('Alma counts only the untraced part of a steered reply or a turn summary', async () => {
  await withAlmaDb(`${traceSchema}
    INSERT INTO agent_op_traces (
      id, message_id, thread_id, model, started_at, input_tokens, output_tokens,
      cached_input_tokens, cache_write_input_tokens, reasoning_tokens
    ) VALUES ('a', 'first', 't', 'p:x', '2026-08-06T09:01:00Z', 100, 30, 40, 10, 5);
    INSERT INTO agent_op_trace_steps VALUES ('a', '2026-08-06T09:04:00Z', 100, 30, 40, 10, 5);
    INSERT INTO usage_records (
      id, message_id, thread_id, model, timestamp, input_tokens, output_tokens,
      cached_input_tokens, cache_write_input_tokens, reasoning_tokens
    ) VALUES ('u', 'steered', 't', 'p:x', '2026-08-06T09:31:00Z', 150, 42, 60, 20, 7);
    INSERT INTO aux_usage_records (
      purpose, thread_id, model, timestamp, input_tokens, output_tokens,
      cached_input_tokens, cache_write_input_tokens, reasoning_tokens
    ) VALUES
      ('turn', 't', 'p:x', '2026-08-06T09:05:00Z', 100, 30, 40, 10, 5),
      ('turn', 't', 'p:x', '2026-08-06T09:06:00Z', 40, 10, 12, 4, 1),
      ('turn', 't', 'p:x', '2026-08-06T10:00:00Z', 108, 32, 43, 11, 6);
  `, async () => {
    const { buckets } = await parse();
    assert.deepEqual(buckets.map(b => [b.inputTokens, b.outputTokens, b.cachedInputTokens, b.reasoningOutputTokens]), [
      [60, 25, 40, 5], [30, 10, 20, 2], [5, 1, 3, 1],
    ]);
  });
});

test('Alma keeps independent turn totals after a completed reply, even for the same model', async () => {
  await withAlmaDb(`${traceSchema}
    INSERT INTO agent_op_traces (id, message_id, thread_id, model, started_at, ended_at, input_tokens)
      VALUES ('a', 'first', 't', 'p:a', '2026-08-06T09:00:00Z', '2026-08-06T09:05:00Z', 100);
    INSERT INTO agent_op_trace_steps (op_id, created_at, input_tokens) VALUES ('a', '2026-08-06T09:05:00Z', 100);
    INSERT INTO usage_records (id, message_id, thread_id, model, timestamp, input_tokens)
      VALUES ('u', 'first', 't', 'p:a', '2026-08-06T09:04:00Z', 100);
    INSERT INTO aux_usage_records (purpose, thread_id, model, timestamp, input_tokens) VALUES
      ('turn', 't', 'p:b', '2026-08-06T09:15:00Z', 150),
      ('turn', 't', 'p:b', '2026-08-06T09:35:00Z', 40),
      ('turn', 't', 'p:a', '2026-08-06T09:45:00Z', 80);
  `, async () => {
    const { buckets } = await parse();
    assert.deepEqual(buckets.map(b => [b.model, b.inputTokens]), [['a', 100], ['b', 150], ['b', 40], ['a', 80]]);
  });
});

test('Alma matches turn totals by normalized model and inclusive end time only before a reply', async () => {
  await withAlmaDb(`${traceSchema}
    INSERT INTO agent_op_traces (id, message_id, thread_id, model, started_at, ended_at, input_tokens) VALUES
      ('a', 'first', 't', 'p:a', '2026-08-06T09:00:00Z', NULL, 100),
      ('native', 'other', 't', 'pi-acp:a', '2026-08-06T09:05:00Z', NULL, 90),
      ('b', 'second', 't', 'p:b', '2026-08-06T09:10:00Z', '2026-08-06T09:15:00.000Z', 60),
      ('c', 'third', 't', 'p:c', '2026-08-06T09:30:00Z', NULL, 30);
    INSERT INTO agent_op_trace_steps (op_id, created_at, input_tokens)
      SELECT id, started_at, input_tokens FROM agent_op_traces;
    INSERT INTO usage_records (id, message_id, thread_id, model, timestamp, input_tokens) VALUES
      ('u1', 'different', 't', 'p:d', '2026-08-06T09:03:00Z', 110),
      ('u2', 'later', 't', 'p:b', '2026-08-06T09:17:00Z', 90),
      ('u3', 'third', 't', 'p:c', '2026-08-06T09:32:00Z', 30);
    INSERT INTO aux_usage_records (purpose, thread_id, model, timestamp, input_tokens) VALUES
      ('turn', 't', 'p:a', '2026-08-06T09:08:00Z', 20),
      ('turn', 't', 'p:a', '2026-08-06T09:12:00Z', 40),
      ('turn', 't', 'other:b', '2026-08-06T09:15:00Z', 60),
      ('turn', 't', 'p:b', '2026-08-06T09:15:00.001Z', 50),
      ('turn', 't', 'p:c', '2026-08-06T09:33:00Z', 10);
  `, async () => {
    const { buckets } = await parse();
    assert.deepEqual(Object.fromEntries(buckets.map(b => [b.model, b.inputTokens])), {
      a: 100 + 20 + 40, b: 60 + 90 + 50, c: 30 + 10, d: 110,
    });
  });
});

test('Alma recognizes a steered reply before trace cleanup without extending the turn summary window', async () => {
  await withAlmaDb(`${traceSchema}
    ALTER TABLE agent_op_traces ADD COLUMN updated_at TEXT;
    INSERT INTO agent_op_traces (id, message_id, thread_id, model, started_at, ended_at, updated_at, input_tokens)
      VALUES ('a', 'first', 't', 'p:x', '2026-08-06T09:00:00Z', '2026-08-06T09:05:00Z', '2026-08-06T09:25:00Z', 100);
    INSERT INTO agent_op_trace_steps (op_id, created_at, input_tokens) VALUES ('a', '2026-08-06T09:05:00Z', 100);
    INSERT INTO usage_records (id, message_id, thread_id, model, timestamp, input_tokens) VALUES
      ('u1', 'steered', 't', 'p:x', '2026-08-06T09:05:12Z', 130),
      ('u2', 'later', 't', 'p:x', '2026-08-06T09:35:00Z', 150);
    INSERT INTO aux_usage_records (purpose, thread_id, model, timestamp, input_tokens)
      VALUES ('turn', 't', 'p:x', '2026-08-06T09:15:00Z', 40);
  `, async () => {
    const { buckets } = await parse();
    assert.deepEqual(buckets.map(b => b.inputTokens), [100 + 30 + 40, 150]);
  });
});

test('Alma matches split subagent totals to overlapping runs without hiding independent auxiliary calls', async () => {
  await withAlmaDb(`${traceSchema}
    INSERT INTO workspaces (id, name) VALUES ('w', 'Demo');
    INSERT INTO chat_threads VALUES ('t', 'w');
    INSERT INTO agent_op_traces (id, thread_id, surface, model, started_at, ended_at, input_tokens) VALUES
      ('outer', 't', 'subagent', 'gpt-oss:20b', '2026-08-06T09:00:00Z', '2026-08-06T09:20:00Z', 100),
      ('inner', 't', 'subagent', 'gpt-oss:20b', '2026-08-06T09:01:00Z', '2026-08-06T09:04:00Z', 40);
    INSERT INTO agent_op_trace_steps (op_id, created_at, input_tokens) VALUES
      ('outer', '2026-08-06T09:12:00Z', 30), ('outer', '2026-08-06T09:20:00Z', 70),
      ('inner', '2026-08-06T09:04:00Z', 40);
    INSERT INTO aux_usage_records (purpose, thread_id, model, timestamp, input_tokens) VALUES
      ('subagent', 't', 'local:gpt-oss:20b', '2026-08-06T09:04:00.010Z', 40),
      ('subagent', 't', 'local:gpt-oss:20b', '2026-08-06T09:12:00Z', 30),
      ('subagent', 't', 'local:gpt-oss:20b', '2026-08-06T09:20:00Z', 70),
      ('subagent', 't', 'local:gpt-oss:20b', '2026-08-06T09:20:00.025Z', 100),
      ('subagent', 't', 'local:gpt-oss:20b', '2026-08-06T09:25:00Z', 40),
      ('subagent', 't', 'local:other', '2026-08-06T09:04:00Z', 16),
      ('tool', 't', 'local:gpt-oss:20b', '2026-08-06T09:04:00Z', 40),
      ('title', NULL, 'p:x', '2026-08-06T09:10:00Z', 1),
      ('memory', NULL, 'p:x', '2026-08-06T09:10:00Z', 2),
      ('summarization', NULL, 'p:x', '2026-08-06T09:10:00Z', 4);
  `, async () => {
    const result = await parse();
    assert.deepEqual(result.buckets.map(b => [b.project, b.model, b.totalTokens]), [
      ['Demo', 'gpt-oss:20b', 220], ['Demo', 'other', 16], ['unknown', 'x', 7],
    ]);
    assert.deepEqual(result.sessions, []);
  });
});

test('Alma excludes ACP by provider or raw model prefix on replies, operations and auxiliary calls', async () => {
  await withAlmaDb(`${traceSchema}
    INSERT INTO usage_records (id, message_id, thread_id, model, provider_id, timestamp, input_tokens) VALUES
      ('u1', 'm1', 't', 'model', 'antigravity-acp', '2026-08-06T09:05:00Z', 100),
      ('u2', 'm2', 't', 'codex-acp:model', NULL, '2026-08-06T09:05:00Z', 200),
      ('u3', 'm3', 't', 'plugin:openai-codex-auth:openai-codex:model', 'plugin', '2026-08-06T09:05:00Z', 7);
    INSERT INTO agent_op_traces (id, message_id, thread_id, model, provider_id, started_at, input_tokens) VALUES
      ('a', 'ma', 't', 'model', 'pi-acp', '2026-08-06T09:01:00Z', 300),
      ('b', 'mb', 't', 'claude-acp:model', NULL, '2026-08-06T09:02:00Z', 400);
    INSERT INTO agent_op_trace_steps (op_id, created_at, input_tokens)
      SELECT id, started_at, input_tokens FROM agent_op_traces;
    INSERT INTO aux_usage_records (purpose, model, provider_id, timestamp, input_tokens) VALUES
      ('tool', 'model', 'codex-acp', '2026-08-06T09:03:00Z', 500),
      ('tool', 'pi-acp:model', NULL, '2026-08-06T09:04:00Z', 600),
      ('subagent', 'model', 'acp', '2026-08-06T09:05:00Z', 700);
  `, async () => {
    const result = await parse();
    assert.deepEqual(result.buckets.map(b => [b.model, b.totalTokens]), [['model', 7]]);
    assert.doesNotMatch(JSON.stringify(result), /acp|plugin|openai-codex/);
  });
});

test('Alma does not return partial usage when a trace column is missing', async () => {
  await withAlmaDb(`${traceSchema}
    ALTER TABLE agent_op_trace_steps RENAME COLUMN reasoning_tokens TO other_tokens;
    INSERT INTO usage_records (id, message_id, thread_id, model, timestamp, input_tokens)
      VALUES ('u', 'm', 't', 'model', '2026-08-06T09:00:00Z', 10);
  `, async () => {
    const result = await parse();
    assert.equal(result.skipped, true);
    assert.deepEqual(result.buckets, []);
    assert.match(result.warnings[0], /incompatible database schema/);
  });
});

test('Alma preserves state on an exclusive lock', { skip: !DatabaseSync && 'requires node:sqlite to hold a lock' }, async () => {
  await withAlmaDb(traceSchema, async path => {
    const writer = new DatabaseSync(path);
    try {
      writer.exec('BEGIN EXCLUSIVE');
      const result = await parse();
      assert.equal(result.skipped, true);
      assert.deepEqual(result.buckets, []);
      assert.deepEqual(result.sessions, []);
      assert.match(result.warnings[0], /database is locked/);
    } finally {
      writer.close();
    }
  });
});

test('Alma queries only accounting fields and workspace names', () => {
  const code = readFileSync(new URL('../src/parsers/alma.js', import.meta.url), 'utf8');
  assert.doesNotMatch(code, /SELECT\s+(?:\w+\.)?\*/i);
  assert.doesNotMatch(code, /\b(chat_messages|messages|providers|text_preview|tool_names|error_message|metadata|prompt|body)\b/i);
  assert.doesNotMatch(code, /\bw\.path\b/i);
});

test('Alma returns an empty successful result when its database is missing', async () => {
  const previous = process.env.VIBE_USAGE_ALMA_DB;
  process.env.VIBE_USAGE_ALMA_DB = join(tmpdir(), `missing-alma-${process.pid}.db`);
  try {
    assert.deepEqual(await parse(), { buckets: [], sessions: [] });
  } finally {
    if (previous === undefined) delete process.env.VIBE_USAGE_ALMA_DB;
    else process.env.VIBE_USAGE_ALMA_DB = previous;
  }
});

test('Alma protects prior state when its schema is incompatible', async () => {
  await withAlmaDb('CREATE TABLE unrelated (id TEXT PRIMARY KEY);', async () => {
    const result = await parse();
    assert.deepEqual(result.buckets, []);
    assert.deepEqual(result.sessions, []);
    assert.equal(result.skipped, true);
    assert.match(result.warnings[0], /incompatible database schema/);
  });
});
