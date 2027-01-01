import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { cherryStudioDataDirs, findCherryStudioDbs } from '../src/cherry-studio-roots.js';
import { parse } from '../src/parsers/cherry-studio.js';
import { parsers } from '../src/parsers/index.js';
import { queryDbJson } from '../src/parsers/sqlite.js';
import { detectInstalledTools, TOOLS } from '../src/tools.js';

const execFileAsync = promisify(execFile);

let DatabaseSync;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  // Node 20 exercises the sqlite3 CLI fallback used by queryDbJson().
}

// The two tables as Cherry Studio v2.2.12 leaves them after all its migrations
// (`0000_orange_jasper_sitwell.sql`, `0018_dashing_firebird.sql`): every column,
// and the checks that decide which kinds of rows can exist at all.
const SCHEMA = `
  PRAGMA foreign_keys = OFF;
  CREATE TABLE agent (
    id text PRIMARY KEY NOT NULL, type text NOT NULL, name text NOT NULL,
    description text DEFAULT '' NOT NULL, instructions text NOT NULL,
    model text, plan_model text, small_model text,
    disabled_tools text DEFAULT '[]' NOT NULL, configuration text DEFAULT '{}' NOT NULL,
    order_key text NOT NULL, created_at integer NOT NULL, updated_at integer NOT NULL, deleted_at integer
  );
  CREATE TABLE ai_usage_record (
    id text PRIMARY KEY NOT NULL, request_id text NOT NULL, record_kind text NOT NULL, request_count integer NOT NULL,
    message_kind text, message_id text,
    provider_id text, provider_name text, model_id text, model_name text,
    source_type text, source_id text, source_name text, source_icon text,
    modality text NOT NULL,
    api_key_id text, api_key_label text, api_key_masked text, api_key_attribution text NOT NULL, auth_method text,
    input_tokens integer, output_tokens integer, total_tokens integer, reasoning_tokens integer,
    no_cache_tokens integer, cache_read_tokens integer, cache_write_tokens integer, image_count integer,
    cost real, cost_currency text, cost_source text, cost_breakdown text, pricing_snapshot text,
    time_first_token_ms integer, time_completion_ms integer, time_thinking_ms integer,
    created_at integer NOT NULL,
    CHECK (record_kind IN ('invocation', 'legacy-aggregate')),
    CHECK (message_kind IN ('chat', 'agent-session')),
    CHECK (source_type IN ('assistant', 'agent', 'mini-app')),
    CHECK (modality IN ('language', 'embedding', 'image', 'rerank')),
    CHECK (api_key_attribution IN ('explicit', 'matched', 'auth', 'unknown')),
    CHECK (auth_method IN ('oauth', 'external-cli', 'iam-aws', 'api-key-aws', 'iam-gcp', 'iam-azure')),
    CHECK ((record_kind = 'invocation' AND request_count = 1 AND provider_id IS NOT NULL AND model_id IS NOT NULL)
      OR (record_kind = 'legacy-aggregate' AND request_count >= 1 AND message_kind IS NOT NULL AND message_id IS NOT NULL)),
    CHECK ((message_kind IS NULL) = (message_id IS NULL)),
    CHECK ((source_type IS NULL AND source_id IS NULL AND source_name IS NULL AND source_icon IS NULL)
      OR (source_type IS NOT NULL AND source_id IS NOT NULL)),
    CHECK ((api_key_attribution IN ('explicit', 'matched') AND api_key_id IS NOT NULL AND auth_method IS NULL)
      OR (api_key_attribution = 'auth' AND api_key_id IS NULL AND auth_method IS NOT NULL)
      OR (api_key_attribution = 'unknown' AND api_key_id IS NULL AND auth_method IS NULL)),
    CHECK ((modality = 'image') = (image_count IS NOT NULL))
  );
  CREATE UNIQUE INDEX ai_usage_record_request_id_idx ON ai_usage_record (request_id);
`;

const sqlValue = value => (value === null || value === undefined ? 'NULL'
  : typeof value === 'number' ? String(value) : `'${value.replaceAll("'", "''")}'`);

function insert(table, row) {
  return `INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).map(sqlValue).join(', ')});`;
}

const agent = (id, type) => insert('agent', {
  id, type, name: `private agent ${id}`, instructions: 'private instructions', order_key: 'a0', created_at: 1, updated_at: 1,
});

const NOON = Date.UTC(2026, 11, 29, 12, 5);
let nextId = 0;

/** One call of a chat with an assistant, unless `row` says otherwise. */
function record(row = {}) {
  nextId += 1;
  return insert('ai_usage_record', {
    id: `id-${nextId}`,
    request_id: `ai-sdk:private-provider:${nextId}`,
    record_kind: 'invocation',
    request_count: 1,
    provider_id: 'private-provider',
    provider_name: 'private provider name',
    model_id: 'glm-5.2',
    model_name: 'private model label',
    source_type: 'assistant',
    source_id: 'assistant-1',
    source_name: 'private assistant',
    modality: 'language',
    api_key_id: 'key-1',
    api_key_label: 'private key label',
    api_key_masked: 'sk-private****',
    api_key_attribution: 'explicit',
    input_tokens: 100,
    output_tokens: 10,
    created_at: NOON,
    ...row,
  });
}
const NO_SOURCE = { source_type: null, source_id: null, source_name: null };
const fromAgent = id => ({ source_type: 'agent', source_id: id, source_name: 'private agent' });
const legacy = row => ({
  record_kind: 'legacy-aggregate', request_count: 3, message_kind: 'chat', message_id: `m-${nextId}`,
  api_key_attribution: 'unknown', api_key_id: null, api_key_label: null, api_key_masked: null, ...row,
});

function exec(path, sql) {
  if (!DatabaseSync) return execFileSync('sqlite3', [path], { input: sql });
  const db = new DatabaseSync(path);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

/** Write `Data/cherrystudio.sqlite` below a data directory. */
function writeStore(dataDir, rows, schema = SCHEMA) {
  const path = join(dataDir, 'Data', 'cherrystudio.sqlite');
  mkdirSync(dirname(path), { recursive: true });
  exec(path, `${schema} BEGIN; ${rows.join('\n')} COMMIT;`);
  return path;
}

const HOME_ENV = home => ({
  HOME: home,
  USERPROFILE: home,
  APPDATA: join(home, 'AppData', 'Roaming'),
  XDG_CONFIG_HOME: join(home, '.config'),
  CLAUDE_CONFIG_DIR: undefined,
  VIBE_USAGE_CLAUDE_DIRS: undefined,
  VIBE_USAGE_CLAUDE_DESKTOP_DIRS: undefined,
});

/** An empty home directory for the parser; nothing of the developer's is read. */
async function withHome(run) {
  const home = mkdtempSync(join(tmpdir(), 'vibe-usage-cherry-studio-test-'));
  const env = HOME_ENV(home);
  const previous = Object.keys(env).map(name => [name, process.env[name]]);
  const apply = entries => {
    for (const [name, value] of entries) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  apply(Object.entries(env));
  const bootConfig = content => {
    mkdirSync(join(home, '.cherrystudio'), { recursive: true });
    writeFileSync(join(home, '.cherrystudio', 'boot-config.json'), typeof content === 'string' ? content : JSON.stringify(content));
  };
  try {
    const [defaultDir] = cherryStudioDataDirs(null);
    assert.ok(defaultDir.startsWith(home));
    return await run({ home, defaultDir, bootConfig });
  } finally {
    apply(previous);
    rmSync(home, { recursive: true, force: true });
  }
}

const inputByModel = result => Object.fromEntries(result.buckets.map(b => [b.model, b.inputTokens]));
const total = (result, field) => result.buckets.reduce((sum, b) => sum + b[field], 0);

test('Cherry Studio is registered, and detected by its 2.x database only', async () => {
  assert.equal(typeof parsers['cherry-studio'], 'function');
  assert.equal(TOOLS.find(tool => tool.id === 'cherry-studio')?.name, 'Cherry Studio');
  await withHome(async ({ defaultDir }) => {
    const detected = () => detectInstalledTools().some(tool => tool.id === 'cherry-studio');
    assert.equal(detected(), false);
    assert.deepEqual(await parse(), { buckets: [], sessions: [] });
    // 1.x keeps an unrelated database of the same name directly in the data directory.
    mkdirSync(join(defaultDir, 'Data'), { recursive: true });
    exec(join(defaultDir, 'cherrystudio.sqlite'), 'CREATE TABLE files (id text);');
    assert.equal(detected(), false);
    assert.deepEqual(await parse(), { buckets: [], sessions: [] });
    writeStore(defaultDir, []);
    assert.equal(detected(), true);
  });
});

test('Cherry Studio data directories: the platform default plus every configured absolute path', () => {
  assert.deepEqual(cherryStudioDataDirs(null, {}, 'darwin', '/Users/a'), ['/Users/a/Library/Application Support/CherryStudio']);
  assert.deepEqual(cherryStudioDataDirs(null, {}, 'linux', '/home/a'), ['/home/a/.config/CherryStudio']);
  assert.deepEqual(cherryStudioDataDirs(null, { XDG_CONFIG_HOME: '/cfg' }, 'linux', '/home/a'), ['/cfg/CherryStudio']);
  assert.deepEqual(cherryStudioDataDirs(null, {}, 'win32', 'C:\\Users\\a'), ['C:\\Users\\a\\AppData\\Roaming\\CherryStudio']);

  assert.deepEqual(cherryStudioDataDirs({
    'app.user_data_path': {
      '/Applications/Cherry Studio.app/Contents/MacOS/Cherry Studio': '/Volumes/数据/Cherry',
      '/Applications/Other.app/Contents/MacOS/Cherry Studio': '/Volumes/other',
      '/Applications/Same.app/Contents/MacOS/Cherry Studio': '/Volumes/other',
      '/relative': 'data/cherry',
      '/empty': '',
      '/number': 7,
    },
  }, {}, 'darwin', '/Users/a').slice(1), ['/Volumes/数据/Cherry', '/Volumes/other']);
  assert.deepEqual(cherryStudioDataDirs({
    'app.user_data_path': {
      'C:\\Program Files\\Cherry Studio\\Cherry Studio.exe': 'D:\\Cherry 数据',
      'C:\\other\\Cherry Studio.exe': 'E:/Cherry',
      'C:\\relative\\Cherry Studio.exe': 'Cherry',
    },
  }, { APPDATA: 'C:\\Users\\a\\AppData\\Roaming' }, 'win32', 'C:\\Users\\a'), [
    'C:\\Users\\a\\AppData\\Roaming\\CherryStudio', 'D:\\Cherry 数据', 'E:/Cherry',
  ]);
});

test('Cherry Studio counts only calls that are recorded nowhere else', async () => {
  await withHome(async ({ defaultDir }) => {
    const auth = method => ({ api_key_attribution: 'auth', auth_method: method, api_key_id: null, api_key_label: null, api_key_masked: null });
    writeStore(defaultDir, [
      agent('a-claude', 'claude-code'), agent('a-pi', 'pi-durable'), agent('a-local', 'local'),
      // Counted.
      record({ model_id: 'chat', message_kind: 'chat', message_id: 'm-1' }),
      record({ model_id: 'chat-message-not-linked-yet' }),
      record({ model_id: 'chat-oauth', ...auth('oauth') }),
      record({ model_id: 'mini-app', source_type: 'mini-app', source_id: 'app-1' }),
      record({ model_id: 'agent-claude-api', ...fromAgent('a-claude'), request_id: 'claude-agent:msg_1' }),
      record({ model_id: 'agent-pi', ...fromAgent('a-pi'), message_kind: 'agent-session', message_id: 'm-2' }),
      // Written to the user's own ~/.claude as well.
      record({ model_id: 'x-subscription', ...fromAgent('a-claude'), request_id: 'claude-agent:msg_2', ...auth('external-cli') }),
      // Codex, OpenCode, ... started from Cherry Studio.
      record({ model_id: 'x-local-agent', ...fromAgent('a-local') }),
      record({ model_id: 'x-local-provider', ...fromAgent('a-claude'), provider_id: 'local-agent:codex' }),
      record({ model_id: 'x-deleted-agent', ...fromAgent('a-gone') }),
      // Translation and titles, or another program through the gateway.
      record({ model_id: 'x-no-source', ...NO_SOURCE }),
      // 1.x history.
      record({ model_id: 'x-legacy', ...legacy() }),
      record({ model_id: 'x-legacy-no-source', ...legacy(NO_SOURCE) }),
      record({ model_id: 'x-legacy-agent', ...legacy({ ...fromAgent('a-claude'), message_kind: 'agent-session' }) }),
    ]);
    const result = await parse();
    assert.deepEqual(result.buckets.map(b => b.model).sort(), [
      'agent-claude-api', 'agent-pi', 'chat', 'chat-message-not-linked-yet', 'chat-oauth', 'mini-app',
    ]);
    assert.ok(result.buckets.every(b => b.source === 'cherry-studio' && b.project === 'unknown' && b.inputTokens === 100));
    assert.deepEqual(result.sessions, []);
    assert.equal(result.skipped, undefined);
    assert.doesNotMatch(JSON.stringify(result), /private|assistant-1|key-1/);
  });
});

test('Cherry Studio input loses the cache and output the reasoning it includes', async () => {
  await withHome(async ({ defaultDir }) => {
    const usage = (model_id, input, read, write, output, reasoning) => record({
      model_id, input_tokens: input, cache_read_tokens: read, cache_write_tokens: write, output_tokens: output, reasoning_tokens: reasoning,
    });
    writeStore(defaultDir, [
      usage('all', 1000, 600, 150, 90, 40),
      usage('not-reported', 1000, null, null, 90, null),
      usage('cache-only-input', 600, 600, 0, 5, 5),
      // Not seen in real data; such a call must not lower the others of its bucket.
      usage('inconsistent', 100, 600, 0, 5, 40),
      usage('inconsistent', 50, 0, 0, 20, 0),
      usage('input-only', 30, null, null, null, null),
      usage('nothing', null, null, null, null, null),
      usage('zero', 0, 0, 0, 0, 0),
    ]);
    const { buckets } = await parse();
    assert.deepEqual(Object.fromEntries(buckets.map(b => [b.model, [
      b.inputTokens, b.cachedInputTokens, b.cacheCreation5mTokens, b.cacheCreation1hTokens, b.outputTokens, b.reasoningOutputTokens,
    ]])), {
      all: [250, 600, 150, 0, 50, 40],
      'not-reported': [1000, 0, 0, 0, 90, 0],
      'cache-only-input': [0, 600, 0, 0, 0, 5],
      inconsistent: [50, 600, 0, 0, 20, 40],
      'input-only': [30, 0, 0, 0, 0, 0],
    });
  });
});

test('Cherry Studio calls land in the half hour they completed in', async () => {
  await withHome(async ({ defaultDir }) => {
    writeStore(defaultDir, [
      record({ created_at: Date.UTC(2026, 11, 29, 12, 0) }),
      record({ created_at: Date.UTC(2026, 11, 29, 12, 29, 59, 999) }),
      record({ created_at: Date.UTC(2026, 11, 29, 12, 30) }),
    ]);
    const { buckets } = await parse();
    assert.deepEqual(buckets.map(b => [b.bucketStart, b.inputTokens]), [
      ['2026-12-29T12:00:00.000Z', 200], ['2026-12-29T12:30:00.000Z', 100],
    ]);
  });
});

test('Cherry Studio model ids: no local path, no borrowed auto price, local models under their own name', async () => {
  await withHome(async ({ defaultDir }) => {
    writeStore(defaultDir, [
      record({ model_id: 'Auto', input_tokens: 1 }),
      record({ model_id: '/Users/private/models/Qwen3.5-9B.gguf', provider_id: 'local-llm', input_tokens: 2 }),
      record({ model_id: 'C:\\private\\models\\gemma-4.gguf', provider_id: 'lmstudio', input_tokens: 3 }),
      record({ model_id: 'qwen3:8b', provider_id: 'ollama', input_tokens: 4 }),
      record({ model_id: 'anthropic/claude-sonnet-4.6', input_tokens: 5 }),
    ]);
    assert.deepEqual(inputByModel(await parse()), {
      'cherry-studio-auto': 1, 'Qwen3.5-9B.gguf': 2, 'gemma-4.gguf': 3, 'qwen3:8b': 4, 'anthropic/claude-sonnet-4.6': 5,
    });
  });
});

test('Cherry Studio reads a changed data directory, and each call once across directories', async () => {
  await withHome(async ({ home, defaultDir, bootConfig }) => {
    const moved = join(home, '数据 盘', 'Cherry');
    const second = join(home, 'second');
    bootConfig({
      'app.disable_hardware_acceleration': false,
      'app.user_data_path': { '/Applications/Cherry Studio.app': moved, '/opt/other': second, '/opt/gone': join(home, 'gone') },
    });
    // Only the changed directory exists, as after a clean install.
    const copied = [record({ model_id: 'before-move', request_id: 'r-1' }), record({ model_id: 'before-move', request_id: 'r-2' })];
    writeStore(moved, [...copied, record({ model_id: 'after-move', request_id: 'r-3' })]);
    assert.deepEqual(findCherryStudioDbs(), [join(moved, 'Data', 'cherrystudio.sqlite')]);
    assert.deepEqual(inputByModel(await parse()), { 'before-move': 200, 'after-move': 100 });
    assert.equal(detectInstalledTools().some(tool => tool.id === 'cherry-studio'), true);

    // The previous directory is left behind with the same rows, another
    // installation has its own.
    writeStore(defaultDir, [...copied, record({ model_id: 'old-directory-only', request_id: 'r-4' })]);
    writeStore(second, [record({ model_id: 'second-installation', request_id: 'r-5' })]);
    assert.equal(findCherryStudioDbs().length, 3);
    const result = await parse();
    assert.deepEqual(inputByModel(result), {
      'before-move': 200, 'after-move': 100, 'old-directory-only': 100, 'second-installation': 100,
    });
    assert.equal(result.skipped, undefined);
  });
});

test('Cherry Studio ignores an unusable boot-config.json', async () => {
  await withHome(async ({ defaultDir, bootConfig }) => {
    writeStore(defaultDir, [record()]);
    for (const content of [
      '', '{"app.user_data_path": {', '[]', 'null', '{}',
      { 'app.user_data_path': null }, { 'app.user_data_path': [] }, { 'app.user_data_path': '/tmp' },
      { 'app.user_data_path': { exe: 'relative/dir', other: null } },
    ]) {
      bootConfig(content);
      const result = await parse();
      assert.deepEqual(inputByModel(result), { 'glm-5.2': 100 }, JSON.stringify(content));
      assert.equal(result.warnings, undefined);
    }
  });
});

test('Cherry Studio without the usage table is empty; an unreadable store keeps its state and the others count', async () => {
  await withHome(async ({ home, defaultDir, bootConfig }) => {
    const other = join(home, 'other');
    bootConfig({ 'app.user_data_path': { exe: other } });
    const path = writeStore(defaultDir, [], 'CREATE TABLE app_state (id text);');
    assert.deepEqual(await parse(), { buckets: [], sessions: [] });

    writeStore(other, [record()]);
    assert.equal((await parse()).skipped, undefined);

    rmSync(path);
    writeStore(defaultDir, [], 'CREATE TABLE ai_usage_record (request_id text); CREATE TABLE agent (id text, type text);');
    const incompatible = await parse();
    assert.equal(incompatible.skipped, true);
    assert.deepEqual(incompatible.warnings, [`Cherry Studio: 无法读取 ${path}: 不认识的表结构`]);
    assert.deepEqual(inputByModel(incompatible), { 'glm-5.2': 100 });

    writeFileSync(path, 'not a database, only text that is long enough to be read as one'.repeat(20));
    const damaged = await parse();
    assert.equal(damaged.skipped, true);
    assert.equal(damaged.warnings.length, 1);
    assert.deepEqual(inputByModel(damaged), { 'glm-5.2': 100 });
  });
});

test('Cherry Studio is read while it is open, and nothing is left beside its closed database', { skip: !DatabaseSync }, async () => {
  await withHome(async ({ defaultDir }) => {
    const path = writeStore(defaultDir, [record()], `PRAGMA journal_mode = WAL; ${SCHEMA}`);
    const files = () => readdirSync(dirname(path)).sort();
    assert.deepEqual(files(), ['cherrystudio.sqlite']);
    assert.equal(total(await parse(), 'inputTokens'), 100);
    assert.deepEqual(files(), ['cherrystudio.sqlite']);

    const app = new DatabaseSync(path);
    try {
      app.exec(`PRAGMA foreign_keys = OFF; PRAGMA wal_autocheckpoint = 0; ${record()}`);
      app.exec(`BEGIN IMMEDIATE; ${record({ input_tokens: 7 })}`);
      const result = await parse();
      assert.equal(total(result, 'inputTokens'), 200, 'committed rows in the -wal, not the open transaction');
      assert.equal(result.skipped, undefined);
      app.exec('COMMIT');
      assert.equal(total(await parse(), 'inputTokens'), 207);
    } finally {
      app.close();
    }
  });
});

test('Cherry Studio leaves its Agents to Claude Code when that directory was added there', async () => {
  await withHome(async ({ home, defaultDir }) => {
    writeStore(defaultDir, [
      agent('a-claude', 'claude-code'), agent('a-pi', 'pi-durable'),
      record({ model_id: 'chat' }),
      record({ model_id: 'claude-agent', ...fromAgent('a-claude') }),
      record({ model_id: 'pi-agent', ...fromAgent('a-pi') }),
    ]);
    const agentsHome = join(defaultDir, 'Data', 'Agents', '.claude');
    const elsewhere = join(home, 'work', '.claude');
    for (const dir of [agentsHome, elsewhere]) mkdirSync(join(dir, 'projects'), { recursive: true });
    const models = async options => (await parse(options)).buckets.map(b => b.model).sort();

    assert.deepEqual(await models(), ['chat', 'claude-agent', 'pi-agent']);
    assert.deepEqual(await models({ claudeExtraRoots: [elsewhere] }), ['chat', 'claude-agent', 'pi-agent']);
    assert.deepEqual(await models({ claudeExtraRoots: [agentsHome] }), ['chat', 'pi-agent']);
    process.env.CLAUDE_CONFIG_DIR = agentsHome;
    assert.deepEqual(await models(), ['chat', 'pi-agent']);
    delete process.env.CLAUDE_CONFIG_DIR;
    if (process.platform !== 'win32') {
      const link = join(home, 'cherry-agents');
      symlinkSync(agentsHome, link);
      assert.deepEqual(await models({ claudeExtraRoots: [link] }), ['chat', 'pi-agent']);
    }
    // Typed in another case, as Windows and macOS allow.
    assert.deepEqual(await models({ claudeExtraRoots: [join(defaultDir, 'data', 'agents', '.claude')] }), ['chat', 'pi-agent']);
    // Added earlier, then emptied: its history is still in the cloud.
    rmSync(agentsHome, { recursive: true });
    assert.deepEqual(await models({ claudeExtraRoots: [agentsHome] }), ['chat', 'pi-agent']);
  });
});

test('Cherry Studio leaves all Claude Agents to Claude Code when it reads any of the data directories', async () => {
  await withHome(async ({ home, defaultDir, bootConfig }) => {
    const [previous, moved] = [join(home, 'previous'), join(home, 'moved')];
    const claudeAgent = request_id => record({ model_id: 'claude-agent', request_id, ...fromAgent('a-claude') });
    // Each move copied the first call and left the previous directory behind.
    const copied = claudeAgent('claude-agent:msg_1');
    const paths = [defaultDir, previous, moved].map(dir => writeStore(dir, [
      agent('a-claude', 'claude-code'), copied, record({ model_id: 'chat', request_id: `chat-${dir}` }),
    ]));
    exec(paths[2], claudeAgent('claude-agent:msg_2'));
    const agentsHome = dir => join(dir, 'Data', 'Agents', '.claude');
    for (const dir of [defaultDir, previous, moved]) mkdirSync(join(agentsHome(dir), 'projects'), { recursive: true });
    // Only the last directory stays in the configuration.
    bootConfig({ 'app.user_data_path': { exe: moved } });
    const read = async dirs => inputByModel(await parse({ claudeExtraRoots: dirs.map(agentsHome) }));

    assert.deepEqual(await read([]), { chat: 200, 'claude-agent': 200 });
    for (const dir of [defaultDir, previous, moved]) assert.deepEqual(await read([dir]), { chat: 200 }, dir);
    // The directory Claude Code reads cannot be read here.
    writeFileSync(paths[0], 'not a database, only text that is long enough to be read as one'.repeat(20));
    assert.deepEqual(await read([defaultDir]), { chat: 100 });
    // Deleted after the move, or on a disk that is not connected.
    rmSync(defaultDir, { recursive: true });
    assert.deepEqual(await read([defaultDir]), { chat: 100 });
    writeStore(defaultDir, [agent('a-claude', 'claude-code'), copied]);
    rmSync(moved, { recursive: true });
    assert.deepEqual(await read([moved]), {});
    assert.deepEqual(await read([]), { 'claude-agent': 100 });
  });
});

/** `count` rows whose token columns add up to exactly `sums`; null stays NULL in every row. */
function rowsAddingUp(count, sums, row) {
  return Array.from({ length: count }, (_, i) => record({
    ...row(i),
    ...Object.fromEntries(Object.entries(sums).map(([column, sum]) => [
      column, sum === null ? null : Math.floor(sum / count) + (i < sum % count ? 1 : 0),
    ])),
    created_at: NOON - i * 7 * 60_000,
  }));
}

test('Cherry Studio totals match the summary its requester posted (#329, 2026-12-30)', async () => {
  await withHome(async ({ home, bootConfig }) => {
    // He uses a changed data directory.
    const dataDir = join(home, 'moved', 'CherryStudio');
    bootConfig({ 'app.user_data_path': { '/Applications/Cherry Studio.app/Contents/MacOS/Cherry Studio': dataDir } });
    const chat = i => ({ message_kind: 'chat', message_id: `m-${i}` });
    const sums = (input_tokens, cache_read_tokens, output_tokens, reasoning_tokens) => (
      { input_tokens, cache_read_tokens, cache_write_tokens: null, output_tokens, reasoning_tokens });
    const path = writeStore(dataDir, [
      agent('a-pi', 'pi-durable'),
      ...rowsAddingUp(1131, sums(59_598_365, 52_167_792, 875_153, 415_312), chat),
      ...rowsAddingUp(275, sums(3_498_784, null, 412_031, null), i => legacy(chat(i))),
      ...rowsAddingUp(70, sums(78_975, 2_569, 13_870, 12_559), () => NO_SOURCE),
      ...rowsAddingUp(6, sums(12_143, null, 3_859, null), i => legacy({ ...chat(i), ...NO_SOURCE })),
      ...rowsAddingUp(4, sums(106_217, 77_440, 1_561, 757), i => ({ ...fromAgent('a-pi'), message_kind: 'agent-session', message_id: `m-${i}` })),
    ]);

    // The query he ran, so that the fixture is his table.
    const summary = queryDbJson(path, `
      SELECT r.record_kind, r.message_kind, r.source_type, r.auth_method, r.modality, a.type AS agent_type,
             COUNT(*) AS n, SUM(r.source_id IS NULL) AS no_source,
             SUM(r.input_tokens) AS input, SUM(r.cache_read_tokens) AS cache_read, SUM(r.cache_write_tokens) AS cache_write,
             SUM(r.output_tokens) AS output, SUM(r.reasoning_tokens) AS reasoning,
             SUM(r.input_tokens < COALESCE(r.cache_read_tokens,0) + COALESCE(r.cache_write_tokens,0)) AS bad_input,
             SUM(r.output_tokens < r.reasoning_tokens) AS bad_output
      FROM ai_usage_record r LEFT JOIN agent a ON a.id = r.source_id
      GROUP BY 1,2,3,4,5,6 ORDER BY n DESC;`);
    assert.deepEqual(summary.map(row => Object.values(row)), [
      ['invocation', 'chat', 'assistant', null, 'language', null, 1131, 0, 59598365, 52167792, null, 875153, 415312, 0, 0],
      ['legacy-aggregate', 'chat', 'assistant', null, 'language', null, 275, 0, 3498784, null, null, 412031, null, 0, null],
      ['invocation', null, null, null, 'language', null, 70, 70, 78975, 2569, null, 13870, 12559, 0, 0],
      ['legacy-aggregate', 'chat', null, null, 'language', null, 6, 6, 12143, null, null, 3859, null, 0, null],
      ['invocation', 'agent-session', 'agent', null, 'language', 'pi-durable', 4, 0, 106217, 77440, null, 1561, 757, 0, 0],
    ]);

    // 1131 chat calls and 4 Agent calls.
    const result = await parse();
    assert.equal(total(result, 'inputTokens') + total(result, 'cachedInputTokens'), 59_598_365 + 106_217);
    assert.equal(total(result, 'cachedInputTokens'), 52_167_792 + 77_440);
    assert.equal(total(result, 'cacheCreation5mTokens'), 0);
    assert.equal(total(result, 'outputTokens') + total(result, 'reasoningOutputTokens'), 875_153 + 1_561);
    assert.equal(total(result, 'reasoningOutputTokens'), 415_312 + 757);
    assert.ok(result.buckets.length > 200, 'spread over half hours, not one bucket');
  });
});

test('a sync uploads Cherry Studio beside Claude Code without counting its Agents twice', async () => {
  await withHome(async ({ home, defaultDir }) => {
    writeStore(defaultDir, [
      agent('a-claude', 'claude-code'),
      record({ model_id: 'glm-5.2' }),
      record({ model_id: 'claude-sonnet-4-6', ...fromAgent('a-claude') }),
    ]);
    const agentsHome = join(defaultDir, 'Data', 'Agents', '.claude');
    mkdirSync(join(agentsHome, 'projects', '-tmp-p'), { recursive: true });
    writeFileSync(join(agentsHome, 'projects', '-tmp-p', 's1.jsonl'), `${JSON.stringify({
      type: 'assistant', sessionId: 's1', uuid: 'u1', requestId: 'req_1', cwd: '/tmp/p', timestamp: new Date(NOON).toISOString(),
      message: { id: 'msg_1', role: 'assistant', model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: 10 } },
    })}\n`);

    const received = [];
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET') return res.end(JSON.stringify({ uploadProject: true }));
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const payload = JSON.parse(req.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body);
        received.push(payload);
        res.end(JSON.stringify({ ingested: payload.buckets.length, sessions: payload.sessions?.length ?? 0 }));
      });
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    try {
      const sync = async (name, extraRoots) => {
        const dir = join(home, name);
        mkdirSync(dir);
        writeFileSync(join(dir, 'config.json'), JSON.stringify({
          apiKey: 'vbu_cherry_test', apiUrl: `http://127.0.0.1:${server.address().port}`, hostname: 'cherry-test', extraRoots,
        }));
        received.length = 0;
        await execFileAsync(process.execPath, ['--input-type=module', '-e', `
          import { parsers } from './src/parsers/index.js';
          for (const source of Object.keys(parsers)) if (!['cherry-studio', 'claude-code'].includes(source)) delete parsers[source];
          const { runSync } = await import('./src/sync.js');
          await runSync({ throws: true });
        `], {
          cwd: process.cwd(),
          env: { ...process.env, VIBE_USAGE_DEV: '0', VIBE_USAGE_CONFIG_DIR: dir, VIBE_USAGE_STATE_DIR: dir, VIBE_USAGE_CACHE_DIR: join(dir, 'cache') },
        });
        assert.doesNotMatch(JSON.stringify(received), /private|assistant-1|key-1/);
        return received.flatMap(payload => payload.buckets).map(b => `${b.source} ${b.model} ${b.project}`).sort();
      };
      assert.deepEqual(await sync('plain', undefined), [
        'cherry-studio claude-sonnet-4-6 unknown', 'cherry-studio glm-5.2 unknown',
      ]);
      assert.deepEqual(await sync('added', { 'claude-code': [agentsHome] }), [
        'cherry-studio glm-5.2 unknown', 'claude-code claude-sonnet-4-6 p',
      ]);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});
