import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse } from '../src/parsers/qwenpaw.js';
import { getQwenpawLedgerPath } from '../src/qwenpaw-roots.js';
import { detectInstalledTools } from '../src/tools.js';

const execFileAsync = promisify(execFile);
const ENV_KEYS = ['QWENPAW_WORKING_DIR', 'COPAW_WORKING_DIR', 'QWENPAW_TOKEN_USAGE_FILE'];

/** Ledger key since QwenPaw 2.2.0. */
const key = (agent, provider, model) => [agent, provider, model].join('\x1f');

/** One ledger row, all counters as QwenPaw writes them. */
const row = (provider, model, prompt, completion, { read = 0, write = 0, eligible = 0, agent = 'default' } = {}) => ({
  provider_id: provider,
  model_name: model,
  prompt_tokens: prompt,
  completion_tokens: completion,
  cache_read_tokens: read,
  cache_write_tokens: write,
  cache_eligible_input_tokens: eligible,
  cache_observed_calls: eligible ? 1 : 0,
  call_count: 1,
  agent_id: agent,
});

const midnight = (y, m, d) => new Date(y, m - 1, d).toISOString();

async function withLedger(content, run) {
  const dir = mkdtempSync(join(tmpdir(), 'vibe-usage-qwenpaw-'));
  const previous = ENV_KEYS.map(name => [name, process.env[name]]);
  for (const name of ENV_KEYS) delete process.env[name];
  process.env.QWENPAW_WORKING_DIR = dir;
  const file = join(dir, 'token_usage.json');
  const write = value => writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  try {
    if (content !== undefined) write(content);
    return await run({ dir, file, write });
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

const tokens = b => [b.inputTokens, b.cachedInputTokens, b.cacheCreation5mTokens, b.outputTokens];
const byModel = buckets => Object.fromEntries(buckets.map(b => [b.model, tokens(b)]));

test('QwenPaw ledger path follows QwenPaw\'s own directory and file rules', () => {
  const home = mkdtempSync(join(tmpdir(), 'vibe-usage-qwenpaw-home-'));
  try {
    const path = (env = {}) => getQwenpawLedgerPath(env, home);
    assert.equal(path(), join(home, '.qwenpaw', 'token_usage.json'));
    mkdirSync(join(home, '.qwenpaw'));
    mkdirSync(join(home, '.copaw'));
    assert.equal(path(), join(home, '.copaw', 'token_usage.json'), 'an existing former directory wins');
    assert.equal(path({ COPAW_WORKING_DIR: '~/old' }), join(home, 'old', 'token_usage.json'));
    assert.equal(
      path({ QWENPAW_WORKING_DIR: join(home, 'new'), COPAW_WORKING_DIR: join(home, 'old') }),
      join(home, 'new', 'token_usage.json'),
    );
    assert.equal(path({ QWENPAW_WORKING_DIR: '  ' }), join(home, '.copaw', 'token_usage.json'));
    assert.equal(path({ QWENPAW_TOKEN_USAGE_FILE: 'usage.json' }), join(home, '.copaw', 'usage.json'));
    const absolute = resolve(home, 'elsewhere', 'usage.json');
    assert.equal(path({ QWENPAW_WORKING_DIR: join(home, 'new'), QWENPAW_TOKEN_USAGE_FILE: absolute }), absolute);
    // QwenPaw joins the file name to the directory first, then expands `~`.
    assert.equal(
      path({ QWENPAW_WORKING_DIR: join(home, 'new'), QWENPAW_TOKEN_USAGE_FILE: '~/usage.json' }),
      join(home, 'new', '~', 'usage.json'),
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('QwenPaw is detected by its ledger file, not by its directory', async () => {
  await withLedger(undefined, ({ write }) => {
    const detected = () => detectInstalledTools().some(tool => tool.id === 'qwenpaw');
    assert.equal(detected(), false);
    write({});
    assert.equal(detected(), true);
  });
});

test('QwenPaw daily rows become one bucket per model at local midnight', async () => {
  await withLedger({
    '2026-12-20': {
      [key('default', 'dashscope', 'qwen3.7-plus')]: row('dashscope', 'qwen3.7-plus', 1000, 100, { read: 600, eligible: 1000 }),
      [key('private-agent', 'https-private-host', 'qwen3.7-plus')]:
        row('https-private-host', 'qwen3.7-plus', 200, 20, { read: 50, eligible: 200, agent: 'private-agent' }),
      [key('default', 'zhipu-cn', 'glm-5.2')]: row('zhipu-cn', 'glm-5.2', 30, 3, { eligible: 30 }),
      [key('default', 'custom', 'auto')]: row('custom', 'auto', 7, 1),
      [key('default', 'custom', 'idle')]: row('custom', 'idle', 0, 0),
    },
    '2026-12-21': {
      [key('default', 'zhipu-cn', 'glm-5.2')]: row('zhipu-cn', 'glm-5.2', 40, 4, { eligible: 40 }),
    },
    '2026-02-30': { x: row('p', 'not-a-day', 1, 1) },
    '2026-12-22': null,
  }, async () => {
    const result = await parse();
    assert.deepEqual(result.sessions, []);
    assert.equal(result.skipped, undefined);
    const day = result.buckets.filter(b => b.bucketStart === midnight(2026, 12, 20));
    assert.deepEqual(byModel(day), {
      'qwen3.7-plus': [550, 650, 0, 120],
      'glm-5.2': [30, 0, 0, 3],
      'qwenpaw-auto': [7, 0, 0, 1],
    });
    assert.deepEqual(byModel(result.buckets.filter(b => b.bucketStart === midnight(2026, 12, 21))), { 'glm-5.2': [40, 0, 0, 4] });
    assert.equal(result.buckets.length, 4);
    assert.ok(result.buckets.every(b => b.source === 'qwenpaw' && b.project === 'unknown'));
    assert.doesNotMatch(JSON.stringify(result), /private|dashscope|zhipu|custom/);
  });
});

test('QwenPaw input is split once whether or not the provider counts the cache in it', async () => {
  await withLedger({
    '2026-12-20': {
      // Anthropic protocol: prompt excludes the cache, eligible = prompt + read + write.
      a: row('anthropic', 'excluded', 100, 10, { read: 900, write: 50, eligible: 1050 }),
      // Everyone else: prompt includes it, eligible = prompt.
      b: row('openai', 'included', 1000, 10, { read: 900, write: 50, eligible: 1000 }),
      // Two calls of 1000, only the first reported cache usage.
      c: row('openai', 'included-partly-reported', 2000, 20, { read: 900, eligible: 1000 }),
      // No call reported cache usage.
      d: row('openai', 'included-never-reported', 500, 5),
      // One provider switched protocol during the day: 1050 excluded + 1000 included.
      e: row('gateway', 'both-kinds', 1100, 20, { read: 1800, write: 100, eligible: 2050 }),
    },
  }, async () => {
    assert.deepEqual(byModel((await parse()).buckets), {
      excluded: [100, 900, 50, 10],
      included: [50, 900, 50, 10],
      'included-partly-reported': [1100, 900, 0, 20],
      'included-never-reported': [500, 0, 0, 5],
      'both-kinds': [150, 1800, 100, 20],
    });
  });
});

test('QwenPaw rows written before 2.2.0 keep their model id and count as plain input', async () => {
  const old = (model, prompt, completion) => ({ ...(model ? { provider_id: 'p', model_name: model } : {}), prompt_tokens: prompt, completion_tokens: completion, call_count: 1 });
  await withLedger({
    '2026-06-01': {
      'dashscope:qwen3-max': old('qwen3-max', 100, 10),
      'ollama:qwen3:8b': old('', 20, 2),
      [key('default', 'openai', 'org/model-x')]: old('', 5, 1),
      // Left as it was by an upgrade during the day, next to the new-style row.
      [key('default', 'dashscope', 'qwen3-max')]: row('dashscope', 'qwen3-max', 50, 5, { read: 40, eligible: 50 }),
    },
  }, async () => {
    assert.deepEqual(byModel((await parse()).buckets), {
      'qwen3-max': [110, 40, 0, 15],
      'qwen3:8b': [20, 0, 0, 2],
      'org/model-x': [5, 0, 0, 1],
    });
  });
});

// Rows a QwenPaw 2.3.1.post1 user posted on #298; their totals match that user's usage page.
test('QwenPaw rows from a real ledger', async () => {
  await withLedger({
    '2026-03-18': {
      'deepseek:deepseek-chat': {
        provider_id: 'deepseek', model_name: 'deepseek-chat', prompt_tokens: 29095755, completion_tokens: 203173, call_count: 458,
      },
    },
    '2026-12-27': {
      [key('default', 'minimax-cn', 'MiniMax-M3.1-Flash')]:
        { ...row('minimax-cn', 'MiniMax-M3.1-Flash', 1304575, 169185, { read: 29036, eligible: 1333611 }), cache_observed_calls: 199, call_count: 199 },
      [key('default', 'mimo-tokenplan', 'mimo-v2.6-flash')]:
        { ...row('mimo-tokenplan', 'mimo-v2.6-flash', 789364, 14639, { read: 687424, eligible: 789364 }), cache_observed_calls: 9, call_count: 9 },
    },
  }, async () => {
    const { buckets } = await parse();
    assert.deepEqual(byModel(buckets), {
      'deepseek-chat': [29095755, 0, 0, 203173],
      // MiniMax speaks the Anthropic protocol, MiMo does not.
      'MiniMax-M3.1-Flash': [1304575, 29036, 0, 169185],
      'mimo-v2.6-flash': [101940, 687424, 0, 14639],
    });
    assert.equal(buckets.find(b => b.model === 'deepseek-chat').bucketStart, midnight(2026, 3, 18));
  });
});

test('QwenPaw uploads only the last name of a model id that is a path or URL', async () => {
  const locations = [
    '/home/alice/models/Qwen3.5', '/home/alice/models/Qwen3.5/', '~/alice/Qwen3.5', './alice/Qwen3.5', '../alice/Qwen3.5',
    'C:\\Users\\alice\\Qwen3.5', 'C:/Users/alice/Qwen3.5', '\\\\nas\\alice\\Qwen3.5\\',
    'file:///home/alice/Qwen3.5', 'file:///C:/Users/alice/Qwen3.5', 's3://alice-bucket/models/Qwen3.5',
    'https://alice.example.com/v1/Qwen3.5', 'http://alice.example.com:8000/Qwen3.5/?path=/home/alice',
  ];
  const nameless = ['/', '~/', 'https://alice.example.com', 'https://alice.example.com/?token=alice'];
  const kept = ['org/model-x', 'openrouter/auto', 'qwen3:8b', '@cf/meta/llama', '~anthropic/claude-latest'];
  // Rows without `model_name` take the model from their key.
  const { model_name: _, ...unnamed } = row('vllm', '', 1, 0);
  const day = Object.fromEntries([
    ...[...locations, ...nameless, ...kept, 'Qwen3.5', '/home/alice/auto']
      .map(model => [key('default', 'vllm', model), row('vllm', model, 1, 0)]),
    ...[...locations, ...nameless, ...kept].flatMap(model => [
      [key('no-name', 'vllm', model), unnamed],
      [`vllm:${model}`, unnamed],
    ]),
  ]);
  await withLedger({ '2026-12-20': day }, async () => {
    const result = await parse();
    assert.deepEqual(byModel(result.buckets), {
      'Qwen3.5': [3 * locations.length + 1, 0, 0, 0],
      unknown: [3 * nameless.length, 0, 0, 0],
      'qwenpaw-auto': [1, 0, 0, 0],
      ...Object.fromEntries(kept.map(model => [model, [3, 0, 0, 0]])),
    });
    assert.doesNotMatch(JSON.stringify(result), /alice|home|Users|example/);
  });
});

test('QwenPaw: no ledger is an empty result, an unusable one keeps the previous state', async () => {
  await withLedger(undefined, async ({ file, write }) => {
    assert.deepEqual(await parse(), { buckets: [], sessions: [] });
    write({});
    assert.deepEqual(await parse(), { buckets: [], sessions: [] });
    for (const broken of ['', '{"2026-12-20": {', '[]', 'null', '"text"']) {
      write(broken);
      const result = await parse();
      assert.equal(result.skipped, true, broken);
      assert.deepEqual(result.buckets, []);
      assert.deepEqual(result.warnings, ['qwenpaw: token_usage.json 结构不兼容或已损坏，已保留上次同步数据']);
    }
    rmSync(file);
    mkdirSync(file);
    const unreadable = await parse();
    assert.equal(unreadable.skipped, true);
    assert.match(unreadable.warnings[0], /^qwenpaw: 无法读取 token_usage\.json \(E\w+\)/);
  });
});

test('QwenPaw days already uploaded keep their bucket start after a time zone change', async () => {
  const day = model => ({ [key('default', 'p', model)]: row('p', model, 10, 1) });
  await withLedger({ '2026-12-20': day('m'), '2026-12-21': day('m') }, async () => {
    // Offsets on both sides of the test machine's own zone.
    for (const offsetHours of [13, 8, 0, -5, -9]) {
      const uploaded = new Date(Date.UTC(2026, 11, 20) - offsetHours * 3_600_000).toISOString();
      const { buckets } = await parse({ previousBucketKeys: [`qwenpaw|m|unknown|host|${uploaded}`] });
      assert.deepEqual(buckets.map(b => b.bucketStart).sort(), [uploaded, midnight(2026, 12, 21)].sort());
    }
    const same = [midnight(2026, 12, 20), midnight(2026, 12, 21)];
    const { buckets } = await parse({ previousBucketKeys: same.map(start => `qwenpaw|m|unknown|host|${start}`) });
    assert.deepEqual(buckets.map(b => b.bucketStart).sort(), same.sort());
  });
});

/** Run real syncs in child processes against a local stand-in server. */
async function withSync({ uploadProject = false }, run) {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-qwenpaw-e2e-'));
  const home = join(root, 'home');
  const configDir = join(root, 'config');
  const stateDir = join(root, 'state');
  const ledgerDir = join(home, '.qwenpaw');
  for (const dir of [configDir, stateDir, ledgerDir]) mkdirSync(dir, { recursive: true });
  const ledgerFile = join(ledgerDir, 'token_usage.json');
  const writeLedger = value => writeFileSync(ledgerFile, JSON.stringify(value));
  const received = [];
  const service = { known: true };
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET' && req.url.split('?')[0] === '/api/usage/settings') {
      res.end(JSON.stringify({ uploadProject }));
    } else if (req.method === 'POST' && req.url === '/api/usage/ingest') {
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const { buckets } = JSON.parse(req.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body);
        received.push(buckets);
        const dropped = service.known ? [] : buckets.filter(b => b.source === 'qwenpaw');
        res.end(JSON.stringify({
          ingested: buckets.length - dropped.length,
          sessions: 0,
          ...(dropped.length ? { dropped: { buckets: dropped.length, unknownSources: ['qwenpaw'] } } : {}),
        }));
      });
    } else {
      res.writeHead(404).end();
    }
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({
      apiKey: 'vbu_qwenpaw_test', apiUrl: `http://127.0.0.1:${server.address().port}`, hostname: 'qwenpaw-test',
    }));
    const command = `
      import { parsers } from './src/parsers/index.js';
      for (const source of Object.keys(parsers)) if (source !== 'qwenpaw') delete parsers[source];
      parsers.cola = async () => ({ sessions: [], buckets: [{
        source: 'cola', model: 'm', project: 'unknown', bucketStart: '2026-12-20T00:00:00.000Z',
        inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, reasoningOutputTokens: 0,
        cacheCreation5mTokens: 0, cacheCreation1hTokens: 0, totalTokens: 2,
      }] });
      const { runSync } = await import('./src/sync.js');
      await runSync({ throws: true });
    `;
    const childEnv = { ...process.env, HOME: home, USERPROFILE: home, VIBE_USAGE_DEV: '0',
      VIBE_USAGE_CONFIG_DIR: configDir, VIBE_USAGE_STATE_DIR: stateDir, VIBE_USAGE_CACHE_DIR: join(root, 'cache') };
    for (const name of ENV_KEYS) delete childEnv[name];
    const sync = async (extra = {}) => {
      received.length = 0;
      const { stdout, stderr } = await execFileAsync(process.execPath, ['--input-type=module', '-e', command], {
        cwd: process.cwd(), env: { ...childEnv, ...extra },
      });
      return { text: stdout + stderr, buckets: received.flat() };
    };
    const state = () => Object.keys(JSON.parse(readFileSync(join(stateDir, 'state.json'), 'utf8')).buckets).sort();
    await run({ service, sync, state, received, ledgerFile, writeLedger });
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
}

test('QwenPaw sync sends only what grew, survives a damaged or cleared ledger, and does not hold up other tools', async () => {
  await withSync({}, async ({ service, sync, state, received, ledgerFile, writeLedger }) => {
    const today = prompt => ({
      '2026-12-20': { [key('private-agent', 'private-host', 'glm-5.2')]: row('private-host', 'glm-5.2', 100, 10, { agent: 'private-agent' }) },
      '2026-12-21': { [key('private-agent', 'private-host', 'glm-5.2')]: row('private-host', 'glm-5.2', prompt, 20, { agent: 'private-agent' }) },
    });

    // A server from before this source: cola is committed, QwenPaw waits.
    service.known = false;
    writeLedger(today(200));
    const first = await sync();
    assert.deepEqual(first.buckets.map(b => b.source).sort(), ['cola', 'qwenpaw', 'qwenpaw']);
    assert.doesNotMatch(JSON.stringify(first.buckets), /private/);
    assert.ok(first.buckets.every(b => b.project === 'unknown'));
    assert.equal(state().length, 1);

    service.known = true;
    const second = await sync();
    assert.deepEqual(second.buckets.map(b => b.source), ['qwenpaw', 'qwenpaw']);
    const uploaded = state();
    assert.equal(uploaded.length, 3);

    const unchanged = await sync();
    assert.equal(received.length, 0);
    assert.match(unchanged.text, /无新增数据/);

    // The day grew: one bucket, same key.
    writeLedger(today(300));
    const grown = await sync();
    assert.deepEqual(grown.buckets.map(b => [b.bucketStart, b.inputTokens]), [[midnight(2026, 12, 21), 300]]);
    assert.deepEqual(state(), uploaded);

    // Same ledger read in other time zones: nothing is new. (Windows ignores TZ.)
    for (const TZ of ['America/New_York', 'Asia/Tokyo']) {
      assert.deepEqual((await sync({ TZ })).buckets, []);
      assert.deepEqual(state(), uploaded);
    }

    writeFileSync(ledgerFile, '{"2026-12-20": {');
    const damaged = await sync();
    assert.equal(received.length, 0);
    assert.match(damaged.text, /token_usage\.json 结构不兼容或已损坏/);
    assert.deepEqual(state(), uploaded);

    // `qwenpaw clean`: nothing is sent, so the server keeps what it has.
    rmSync(ledgerFile);
    await sync();
    assert.equal(received.length, 0);
  });
});

// Read in the next zone, the first one's midnight falls into the hour repeated
// when daylight saving time ends, or off the half hours of the local clock.
const JOURNEYS = [
  {
    zones: ['Asia/Singapore', 'Australia/Sydney', 'Asia/Singapore'],
    days: { '2026-04-04': '2026-04-03T16:00', '2026-04-05': '2026-04-04T16:00', '2026-04-06': '2026-04-05T16:00' },
  },
  { zones: ['Asia/Shanghai', 'Asia/Kathmandu'], days: { '2026-12-20': '2026-12-19T16:00', '2026-12-21': '2026-12-20T16:00' } },
  { zones: ['America/Denver', 'America/New_York'], days: { '2026-11-01': '2026-11-01T06:00', '2026-11-02': '2026-11-02T07:00' } },
];
for (const { zones, days } of JOURNEYS) {
  for (const uploadProject of [false, true]) {
    test(`QwenPaw keeps every uploaded key from ${zones.join(' to ')}, project names ${uploadProject ? 'on' : 'off'}`, async (t) => {
      const starts = Object.values(days).map(start => `${start}:00.000Z`);
      const ledger = prompt => Object.fromEntries(Object.keys(days)
        .map(day => [day, { [key('default', 'p', 'glm-5.2')]: row('p', 'glm-5.2', prompt, 1) }]));
      const sent = result => result.buckets.filter(b => b.source === 'qwenpaw').map(b => b.bucketStart).sort();
      await withSync({ uploadProject }, async ({ sync, state, writeLedger }) => {
        writeLedger(ledger(100));
        const { stdout } = await execFileAsync(process.execPath, ['-p', 'new Date(2026, 5, 1).toISOString()'],
          { env: { ...process.env, TZ: 'Asia/Shanghai' } });
        if (stdout.trim() !== '2026-05-31T16:00:00.000Z') return t.skip('this platform does not honor TZ');
        assert.deepEqual(sent(await sync({ TZ: zones[0] })), starts);
        const uploaded = state();
        for (const TZ of zones.slice(1)) {
          assert.deepEqual((await sync({ TZ })).buckets, [], TZ);
          assert.deepEqual(state(), uploaded, TZ);
        }
        // Growth abroad goes up under the same keys.
        writeLedger(ledger(200));
        assert.deepEqual(sent(await sync({ TZ: zones[1] })), starts);
        assert.deepEqual(state(), uploaded);
      });
    });
  }
}
