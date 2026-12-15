import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { parse, resolveDevinDbPath, resolveDevinDbPaths } from '../src/parsers/devin.js';
import { validateExtraRoot } from '../src/extra-roots.js';
import { roundToHalfHour } from '../src/parsers/aggregate.js';
import { parsers } from '../src/parsers/index.js';
import { TOOLS } from '../src/tools.js';

function sql(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

async function fixtureDb(schema, rows = '') {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-devin-'));
  const path = join(root, 'sessions.db');
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    // Node 20 exercises the sqlite3 CLI fallback used by queryDbJson().
  }
  if (DatabaseSync) {
    const db = new DatabaseSync(path);
    try {
      db.exec(`${schema}${rows}`);
    } finally {
      db.close();
    }
  } else {
    execFileSync('sqlite3', [path, `${schema}${rows}`]);
  }
  return { root, path };
}

const schema = `
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  working_directory TEXT NOT NULL,
  backend_type TEXT NOT NULL,
  model TEXT NOT NULL,
  agent_mode TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  title TEXT, main_chain_id INTEGER, shell_last_seen_index INTEGER DEFAULT 0,
  cogs_json TEXT, workspace_dirs TEXT, hidden INTEGER NOT NULL DEFAULT 0,
  metadata TEXT
);
CREATE TABLE message_nodes (
  row_id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  node_id INTEGER NOT NULL,
  parent_node_id INTEGER,
  chat_message TEXT NOT NULL,
  created_at INTEGER NOT NULL, metadata TEXT
);
`;

function insertSession(id, dir, model = 'swe-2-high', hidden = 0) {
  return `INSERT INTO sessions (id, working_directory, backend_type, model, agent_mode,
    created_at, last_activity_at, workspace_dirs, hidden, metadata)
    VALUES (${sql(id)}, ${sql(dir)}, 'windsurf', ${sql(model)}, 'accept-edits',
    1789525600, 1789526800, '[]', ${hidden}, '{"total_credit_cost":0,"total_acu_cost":1.5}');`;
}

function msg(session, node, role, createdSec, extra = {}) {
  const chat = {
    message_id: extra.messageId ?? `m-${session}-${node}`,
    role,
    content: 'body',
    metadata: {
      num_tokens: extra.numTokens ?? null,
      is_user_input: extra.isUserInput ?? null,
      request_id: extra.requestId ?? null,
      metrics: extra.metrics ?? null,
      finish_reason: null,
      created_at: extra.iso ?? null,
      generation_model: extra.generationModel ?? null,
      telemetry: { source: role, operation: 'inference' },
    },
  };
  return `INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message, created_at)
    VALUES (${sql(session)}, ${node}, NULL, ${sql(JSON.stringify(chat))}, ${createdSec});`;
}

function metrics(input, output, cacheRead, cacheCreation) {
  return {
    ttft_ms: 10, total_time_ms: 100, tpot_ms: 1, tokens_per_sec: 50,
    input_tokens: input, output_tokens: output,
    cache_read_tokens: cacheRead, cache_creation_tokens: cacheCreation,
  };
}

async function withDb(path, fn) {
  const previous = process.env.VIBE_USAGE_DEVIN_DB;
  process.env.VIBE_USAGE_DEVIN_DB = path;
  try { return await fn(); } finally {
    if (previous === undefined) delete process.env.VIBE_USAGE_DEVIN_DB;
    else process.env.VIBE_USAGE_DEVIN_DB = previous;
  }
}

test('devin is registered and resolves env/XDG paths', () => {
  assert.equal(typeof parsers.devin, 'function');
  assert.equal(TOOLS.find(tool => tool.id === 'devin')?.name, 'Devin');
  assert.equal(
    resolveDevinDbPath({ VIBE_USAGE_DEVIN_DB: '/tmp/devin.db' }),
    '/tmp/devin.db',
  );
  // The XDG rule is the macOS / Linux one; Windows is covered below.
  assert.equal(
    resolveDevinDbPath({ XDG_DATA_HOME: '/tmp/xdg' }, undefined, 'linux'),
    '/tmp/xdg/devin/cli/sessions.db',
  );
  assert.equal(
    resolveDevinDbPath({}, '/home/u', 'linux'),
    '/home/u/.local/share/devin/cli/sessions.db',
  );
});

// #244: Windows keeps the store under %APPDATA%\Devin\cli, not the XDG data home.
test('devin resolves the Windows store under APPDATA and keeps other platforms as they were', () => {
  const home = 'C:\\Users\\u';
  assert.equal(
    resolveDevinDbPath({ APPDATA: 'D:\\Roaming' }, home, 'win32'),
    'D:\\Roaming\\Devin\\cli\\sessions.db',
  );
  assert.equal(
    resolveDevinDbPath({}, home, 'win32'),
    'C:\\Users\\u\\AppData\\Roaming\\Devin\\cli\\sessions.db',
  );
  // XDG_DATA_HOME is not where Devin writes on Windows.
  assert.equal(
    resolveDevinDbPath({ APPDATA: 'D:\\Roaming', XDG_DATA_HOME: 'D:\\xdg' }, home, 'win32'),
    'D:\\Roaming\\Devin\\cli\\sessions.db',
  );
  // The override still wins on every platform.
  assert.equal(
    resolveDevinDbPath({ VIBE_USAGE_DEVIN_DB: 'E:\\devin.db', APPDATA: 'D:\\Roaming' }, home, 'win32'),
    'E:\\devin.db',
  );
  assert.equal(
    resolveDevinDbPath({ VIBE_USAGE_DEVIN_DB: '/tmp/devin.db', XDG_DATA_HOME: '/tmp/xdg' }, '/home/u', 'linux'),
    '/tmp/devin.db',
  );
  for (const platform of ['linux', 'darwin']) {
    assert.equal(
      resolveDevinDbPath({ APPDATA: '/ignored' }, '/home/u', platform),
      '/home/u/.local/share/devin/cli/sessions.db',
    );
    assert.equal(
      resolveDevinDbPath({ XDG_DATA_HOME: '/tmp/xdg', APPDATA: '/ignored' }, '/home/u', platform),
      '/tmp/xdg/devin/cli/sessions.db',
    );
  }
});

test('devin aggregates metrics with cache creation folded into input', async () => {
  const db = await fixtureDb(schema, `
    ${insertSession('s1', '/Users/x/Coding/proj-a')}
    ${msg('s1', 1, 'user', 1789525600, { isUserInput: 1, iso: '2026-09-16T02:27:00.000Z' })}
    ${msg('s1', 2, 'assistant', 1789525640, {
      iso: '2026-09-16T02:27:20.000Z',
      generationModel: 'claude-fable-5-1-medium',
      metrics: metrics(4, 203, 19126, 8804),
    })}
    ${msg('s1', 3, 'assistant', 1789525700, {
      iso: '2026-09-16T02:28:20.000Z',
      generationModel: 'claude-fable-5-1-medium',
      metrics: metrics(320, 103, 17533, null),
    })}
  `);
  try {
    const result = await withDb(db.path, parse);
    assert.equal(result.skipped, undefined);
    assert.equal(result.buckets.length, 1);
    const bucket = result.buckets[0];
    assert.equal(bucket.source, 'devin');
    assert.equal(bucket.project, 'proj-a');
    assert.equal(bucket.model, 'claude-fable-5-1-medium');
    assert.equal(bucket.inputTokens, 4 + 8804 + 320);
    assert.equal(bucket.outputTokens, 203 + 103);
    assert.equal(bucket.cachedInputTokens, 19126 + 17533);
    assert.equal(bucket.reasoningOutputTokens, 0);
    assert.equal(
      bucket.totalTokens,
      bucket.inputTokens + bucket.outputTokens + bucket.reasoningOutputTokens,
    );
  } finally { rmSync(db.root, { recursive: true, force: true }); }
});

test('devin deduplicates forest-copied message nodes by message_id', async () => {
  const shared = {
    messageId: 'dup-1',
    iso: '2026-09-16T02:27:20.000Z',
    metrics: metrics(10, 20, 30, 40),
  };
  const db = await fixtureDb(schema, `
    ${insertSession('s1', '/p/proj')}
    ${msg('s1', 1, 'user', 1789525600, { isUserInput: 1, iso: '2026-09-16T02:26:00.000Z' })}
    ${msg('s1', 2, 'assistant', 1789525640, shared)}
    ${msg('s1', 3, 'assistant', 1789525640, shared)}
  `);
  try {
    const result = await withDb(db.path, parse);
    assert.equal(result.buckets.length, 1);
    assert.equal(result.buckets[0].inputTokens, 50);
    assert.equal(result.buckets[0].outputTokens, 20);
    assert.equal(result.buckets[0].cachedInputTokens, 30);
    // The duplicated node must not double-count session messages either.
    assert.equal(result.sessions.length, 1);
    assert.equal(result.sessions[0].messageCount, 2);
    assert.equal(result.sessions[0].userMessageCount, 1);
  } finally { rmSync(db.root, { recursive: true, force: true }); }
});

test('devin splits models per message and falls back to the session model', async () => {
  const db = await fixtureDb(schema, `
    ${insertSession('s1', '/p/proj', 'swe-2-high')}
    ${msg('s1', 1, 'user', 1789525600, { isUserInput: 1, iso: '2026-09-16T02:27:00.000Z' })}
    ${msg('s1', 2, 'assistant', 1789525640, {
      iso: '2026-09-16T02:27:20.000Z',
      generationModel: 'claude-opus-5-medium',
      metrics: metrics(1, 2, 0, 0),
    })}
    ${msg('s1', 3, 'assistant', 1789525700, {
      iso: '2026-09-16T02:28:20.000Z',
      metrics: metrics(3, 4, 0, 0),
    })}
  `);
  try {
    const result = await withDb(db.path, parse);
    const byModel = Object.fromEntries(result.buckets.map(b => [b.model, b]));
    assert.equal(byModel['claude-opus-5-medium'].outputTokens, 2);
    assert.equal(byModel['swe-2-high'].outputTokens, 4);
  } finally { rmSync(db.root, { recursive: true, force: true }); }
});

test('devin counts only is_user_input prompts and skips system/keepalive rows', async () => {
  const db = await fixtureDb(schema, `
    ${insertSession('s1', '/p/proj')}
    ${msg('s1', 1, 'system', 1789525500, { iso: '2026-09-16T02:25:00.000Z' })}
    ${msg('s1', 2, 'user', 1789525600, { isUserInput: 1, iso: '2026-09-16T02:26:40.000Z' })}
    ${msg('s1', 3, 'assistant', 1789525640, {
      iso: '2026-09-16T02:27:20.000Z', metrics: metrics(5, 10, 0, 0),
    })}
    ${msg('s1', 4, 'tool', 1789525660, { iso: '2026-09-16T02:27:40.000Z' })}
    ${msg('s1', 5, 'user', 1789525800, {
      iso: '2026-09-16T02:30:00.000Z', isUserInput: null,
    })}
    ${msg('s1', 6, 'assistant', 1789525810, {
      iso: '2026-09-16T02:30:10.000Z', metrics: metrics(2, 3, 0, 0),
    })}
    ${insertSession('keepalive-only', '/p/idle')}
    ${msg('keepalive-only', 1, 'user', 1789526000, { isUserInput: null })}
    ${msg('keepalive-only', 2, 'assistant', 1789526010, {
      iso: '2026-09-16T02:33:30.000Z', metrics: metrics(7, 8, 0, 0),
    })}
  `);
  try {
    const result = await withDb(db.path, parse);
    // Keepalive-only session still contributes its real token usage. The
    // three assistant metrics land in three distinct (project × half-hour)
    // buckets: s1@02:00, s1@02:30 and keepalive-only@02:30.
    assert.equal(result.buckets.length, 3);
    assert.equal(result.sessions.length, 1);
    const session = result.sessions[0];
    assert.equal(session.source, 'devin');
    assert.equal(session.userMessageCount, 1);
    // system row excluded; user + 2 assistant + tool + keepalive-as-assistant
    assert.equal(session.messageCount, 5);
    assert.equal(session.firstMessageAt, '2026-09-16T02:26:40.000Z');
    assert.equal(session.lastMessageAt, '2026-09-16T02:30:10.000Z');
  } finally { rmSync(db.root, { recursive: true, force: true }); }
});

test('devin falls back to node created_at seconds when ISO is missing', async () => {
  const db = await fixtureDb(schema, `
    ${insertSession('s1', '/p/proj')}
    ${msg('s1', 1, 'user', 1789525600, { isUserInput: 1 })}
    ${msg('s1', 2, 'assistant', 1789525640, { metrics: metrics(1, 1, 0, 0) })}
  `);
  try {
    const result = await withDb(db.path, parse);
    assert.equal(result.buckets.length, 1);
    assert.equal(
      result.buckets[0].bucketStart,
      roundToHalfHour(new Date(1789525640 * 1000)).toISOString(),
    );
    assert.equal(result.sessions.length, 1);
    assert.equal(result.sessions[0].firstMessageAt, new Date(1789525600 * 1000).toISOString());
  } finally { rmSync(db.root, { recursive: true, force: true }); }
});

test('devin returns skipped for missing or incompatible databases', async () => {
  const missing = await withDb('/tmp/does-not-exist-devin.db', parse);
  assert.deepEqual(missing, { buckets: [], sessions: [] });
  const db = await fixtureDb(`CREATE TABLE message_nodes (session_id TEXT);`);
  try {
    const result = await withDb(db.path, parse);
    assert.equal(result.skipped, true);
    assert.deepEqual(result.buckets, []);
  } finally { rmSync(db.root, { recursive: true, force: true }); }
});

test('devin merges Orca managed databases and dedupes shared message nodes', async t => {
  const primary = await fixtureDb(schema, `
    ${insertSession('s1', '/p/proj')}
    ${msg('s1', 1, 'user', 1789525600, { isUserInput: 1, iso: '2026-09-16T02:26:00.000Z' })}
    ${msg('s1', 2, 'assistant', 1789525640, {
      iso: '2026-09-16T02:27:00.000Z', metrics: metrics(10, 20, 30, 40),
    })}
  `);
  const orphan = await fixtureDb(schema, `
    ${insertSession('s2', '/p/other')}
    ${msg('s2', 1, 'user', 1789525600, { isUserInput: 1, iso: '2026-09-16T02:26:00.000Z' })}
    ${msg('s2', 2, 'assistant', 1789525640, {
      iso: '2026-09-16T02:27:00.000Z', metrics: metrics(100, 200, 0, 0),
    })}
  `);
  const orca = mkdtempSync(join(tmpdir(), 'vibe-devin-orca-'));
  t.after(() => {
    for (const root of [primary.root, orphan.root, orca]) {
      rmSync(root, { recursive: true, force: true });
    }
  });
  const copyInto = (source, account, relative) => {
    const dir = join(orca, 'managed-data-accounts', 'devin', account, relative);
    mkdirSync(dir, { recursive: true });
    copyFileSync(source, join(dir, 'sessions.db'));
  };
  copyInto(primary.path, 'acct-1', join('data', 'devin', 'cli'));
  copyInto(orphan.path, 'acct-2', join('devin', 'cli'));

  // The primary store is the ordinary default location, not the fixture
  // override: setting VIBE_USAGE_DEVIN_DB now disables Orca discovery, so a
  // test that merged through it would never see the managed accounts.
  const dataHome = mkdtempSync(join(tmpdir(), 'vibe-devin-default-'));
  t.after(() => rmSync(dataHome, { recursive: true, force: true }));
  const defaultDir = process.platform === 'win32'
    ? join(dataHome, 'Devin', 'cli') : join(dataHome, 'devin', 'cli');
  mkdirSync(defaultDir, { recursive: true });
  copyFileSync(primary.path, join(defaultDir, 'sessions.db'));
  const env = { XDG_DATA_HOME: dataHome, APPDATA: dataHome, ORCA_CONFIG_DIR: orca };
  const result = await parse({ env, home: tmpdir() });
  assert.equal(result.skipped, undefined);
  const totals = result.buckets.reduce((sum, b) => ({
    input: sum.input + b.inputTokens,
    output: sum.output + b.outputTokens,
    cache: sum.cache + b.cachedInputTokens,
  }), { input: 0, output: 0, cache: 0 });
  // The duplicate managed copy of s1 is deduped by (session_id, message_id).
  assert.equal(totals.input, 10 + 40 + 100);
  assert.equal(totals.output, 20 + 200);
  assert.equal(totals.cache, 30);
  assert.equal(result.sessions.length, 2);

  // A half-written managed store only warns; the primary store is still read.
  const broken = join(orca, 'managed-data-accounts', 'devin', 'acct-3', 'data', 'devin', 'cli');
  mkdirSync(broken, { recursive: true });
  writeFileSync(join(broken, 'sessions.db'), 'not sqlite');
  const still = await parse({ env, home: tmpdir() });
  assert.equal(
    still.buckets.reduce((sum, b) => sum + b.inputTokens, 0),
    totals.input,
  );
  assert.ok(still.warnings?.some(w => /sessions\.db/.test(w)));

  // Orca-only user: no default database exists, and a broken managed account
  // that sorts first must not discard the healthy accounts behind it.
  const brokenFirst = join(orca, 'managed-data-accounts', 'devin', 'acct-0', 'data', 'devin', 'cli');
  mkdirSync(brokenFirst, { recursive: true });
  writeFileSync(join(brokenFirst, 'sessions.db'), 'not sqlite');
  const emptyData = mkdtempSync(join(tmpdir(), 'vibe-devin-empty-'));
  t.after(() => rmSync(emptyData, { recursive: true, force: true }));
  const orcaOnly = await parse({
    env: { XDG_DATA_HOME: emptyData, APPDATA: emptyData, ORCA_CONFIG_DIR: orca },
    home: tmpdir(),
  });
  assert.equal(orcaOnly.skipped, undefined);
  assert.equal(
    orcaOnly.buckets.reduce((sum, b) => sum + b.inputTokens, 0),
    totals.input,
  );
  assert.ok(orcaOnly.warnings?.some(w => /acct-0/.test(w)));

  // When every store is unreadable the source skips instead of reporting an
  // empty success that would prune prior upload state.
  const brokenRoot = mkdtempSync(join(tmpdir(), 'vibe-devin-broken-'));
  t.after(() => rmSync(brokenRoot, { recursive: true, force: true }));
  const onlyBrokenDir = join(brokenRoot, 'managed-data-accounts', 'devin', 'acct-0', 'data', 'devin', 'cli');
  mkdirSync(onlyBrokenDir, { recursive: true });
  writeFileSync(join(onlyBrokenDir, 'sessions.db'), 'not sqlite');
  const skipped = await parse({
    env: { XDG_DATA_HOME: emptyData, APPDATA: emptyData, ORCA_CONFIG_DIR: brokenRoot },
    home: tmpdir(),
  });
  assert.equal(skipped.skipped, true);
  assert.deepEqual(skipped.buckets, []);
  assert.ok(skipped.warnings?.length >= 1);
});

test('devin reads a large database without spreading its rows into call arguments', async () => {
  // Past ~110k rows rows.push(...rows) throws RangeError; generate 200k
  // assistant rows inside sqlite so the fixture itself stays a single statement.
  const db = await fixtureDb(schema, `
    ${insertSession('s1', '/p/large')}
    ${msg('s1', 1, 'user', 1789525600, { isUserInput: 1, iso: '2026-09-16T02:26:00.000Z' })}
    INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message, created_at)
    WITH RECURSIVE seq(n) AS (
      SELECT 2 UNION ALL SELECT n + 1 FROM seq WHERE n < 200001
    )
    SELECT 's1', n, NULL,
      json_object(
        'message_id', 'm-' || n,
        'role', 'assistant',
        'metadata', json_object(
          'created_at', '2026-09-16T02:27:00.000Z',
          'generation_model', 'large-model',
          'metrics', json_object(
            'input_tokens', 1, 'output_tokens', 1,
            'cache_read_tokens', 0, 'cache_creation_tokens', 0
          )
        )
      ),
      1789525640
    FROM seq;
  `);
  try {
    const result = await withDb(db.path, parse);
    assert.equal(result.skipped, undefined);
    assert.equal(result.buckets.length, 1);
    assert.equal(result.buckets[0].inputTokens, 200000);
    assert.equal(result.buckets[0].outputTokens, 200000);
  } finally { rmSync(db.root, { recursive: true, force: true }); }
});

test('devin accepts path-delimited overrides and configured roots', async () => {
  const first = await fixtureDb(schema, `
    ${insertSession('s1', '/p/a')}
    ${msg('s1', 1, 'user', 1789525600, { isUserInput: 1, iso: '2026-09-16T02:26:00.000Z' })}
    ${msg('s1', 2, 'assistant', 1789525640, {
      iso: '2026-09-16T02:27:00.000Z', metrics: metrics(1, 2, 0, 0),
    })}
  `);
  const second = await fixtureDb(schema, `
    ${insertSession('s2', '/p/b')}
    ${msg('s2', 1, 'user', 1789525600, { isUserInput: 1, iso: '2026-09-16T02:26:00.000Z' })}
    ${msg('s2', 2, 'assistant', 1789525640, {
      iso: '2026-09-16T02:27:00.000Z', metrics: metrics(3, 4, 0, 0),
    })}
  `);
  try {
    const env = {
      ORCA_CONFIG_DIR: join(tmpdir(), 'vibe-devin-no-orca'),
      VIBE_USAGE_DEVIN_DB: [first.path, second.path].join(delimiter),
    };
    const paths = resolveDevinDbPaths({ env, home: tmpdir() });
    assert.equal(paths.length, 2);
    const result = await parse({ env, home: tmpdir() });
    assert.equal(result.buckets.reduce((sum, b) => sum + b.inputTokens, 0), 4);
    assert.equal(result.sessions.length, 2);

    assert.equal(validateExtraRoot('devin', second.path).ok, true);
    assert.equal(validateExtraRoot('devin', second.root).ok, true);
    const withRoot = await parse({
      env: { ORCA_CONFIG_DIR: env.ORCA_CONFIG_DIR, VIBE_USAGE_DEVIN_DB: first.path },
      home: tmpdir(),
      extraRoots: [second.root],
    });
    assert.equal(withRoot.buckets.reduce((sum, b) => sum + b.inputTokens, 0), 4);

    // A configured root that resolves to no database skips the source instead
    // of an empty success that would prune prior upload state.
    const missingRoot = await parse({
      env: { ORCA_CONFIG_DIR: env.ORCA_CONFIG_DIR },
      home: tmpdir(),
      extraRoots: [join(tmpdir(), 'vibe-devin-missing-root')],
    });
    assert.equal(missingRoot.skipped, true);
    assert.deepEqual(missingRoot.buckets, []);
    assert.match(missingRoot.warnings[0], /额外根目录不可用/);
  } finally {
    rmSync(first.root, { recursive: true, force: true });
    rmSync(second.root, { recursive: true, force: true });
  }
});

test('devin query selects only allow-listed fields', async () => {
  const source = await import('node:fs/promises')
    .then(fs => fs.readFile(new URL('../src/parsers/devin.js', import.meta.url), 'utf8'));
  assert.doesNotMatch(source, /SELECT\s+\*/i);
  // chat_message content, cogs_json and session billing metadata stay unread.
  assert.doesNotMatch(source, /SELECT[^;]*(?:cogs_json|s\.metadata|m\.metadata|content)/is);
  assert.match(source, /json_extract\(m\.chat_message, '\$\.metadata\.metrics\.input_tokens'\)/);
});
