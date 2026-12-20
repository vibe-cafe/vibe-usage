import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parse } from '../src/parsers/artex.js';
import { parsers } from '../src/parsers/index.js';
import { TOOLS, detectInstalledTools, getArtexConfigPath } from '../src/tools.js';

const FAKE_PASSWORD = 'FIXTURE_ONLY_NOT_A_REAL_SECRET';

function writeFakePsql(dir, mode = 'ok') {
  const binDir = join(dir, 'pgsql', 'bin');
  mkdirSync(binDir, { recursive: true });
  const psqlPath = join(binDir, process.platform === 'win32' ? 'psql.exe' : 'psql');
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const mode = process.env.ARTEX_FIXTURE_MODE || 'ok';
if (mode === 'fail') process.exit(1);
const rowsFile = process.env.ARTEX_FIXTURE_ROWS_FILE;
if (rowsFile && fs.existsSync(rowsFile)) {
  const lines = fs.readFileSync(rowsFile, 'utf-8').split(/\\r?\\n/).filter(l => l.trim());
  for (const line of lines) console.log(line);
}
process.exit(0);
`;
  writeFileSync(psqlPath, script, { mode: 0o755 });
  return psqlPath;
}

function setupFixture({ rows, mode = 'ok', extraConfig = {}, psqlOverride } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'vibe-artex-'));
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    database: {
      host: 'db.internal',
      port: 5432,
      user: 'artex',
      dbname: 'artex',
      password: FAKE_PASSWORD,
      ...extraConfig,
    },
  }));
  writeFakePsql(dir, mode);
  const rowsFile = join(dir, 'rows.jsonl');
  if (rows) writeFileSync(rowsFile, rows.map(r => JSON.stringify(r)).join('\n'));

  const previousEnv = { ...process.env };
  delete process.env.ARTEX_CONFIG;
  delete process.env.VIBE_USAGE_ARTEX_CONFIG;
  delete process.env.ARTEX_FIXTURE_MODE;
  delete process.env.ARTEX_FIXTURE_ROWS_FILE;
  delete process.env.VIBE_USAGE_ARTEX_PSQL;

  process.env.VIBE_USAGE_ARTEX_CONFIG = configPath;
  process.env.ARTEX_FIXTURE_MODE = mode;
  if (rowsFile) process.env.ARTEX_FIXTURE_ROWS_FILE = rowsFile;
  if (psqlOverride) process.env.VIBE_USAGE_ARTEX_PSQL = psqlOverride;

  return {
    dir,
    configPath,
    restoreEnv() {
      for (const key of ['ARTEX_CONFIG', 'VIBE_USAGE_ARTEX_CONFIG', 'ARTEX_FIXTURE_MODE',
        'ARTEX_FIXTURE_ROWS_FILE', 'VIBE_USAGE_ARTEX_PSQL']) {
        if (previousEnv[key] === undefined) delete process.env[key];
        else process.env[key] = previousEnv[key];
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const row = (id, timestamp, model, inputTokens, outputTokens, cacheRead, cacheWrite) => ({
  id, timestamp, model, input_tokens: inputTokens, output_tokens: outputTokens,
  cache_read: cacheRead, cache_write: cacheWrite,
});

test('artex parser is registered and exposed in the tools list', () => {
  assert.equal(typeof parsers.artex, 'function');
  const tool = TOOLS.find(t => t.id === 'artex');
  assert.ok(tool);
  assert.equal(tool.name, 'ARTEX');
});

test('detection stays inactive without a configured absolute config path', () => {
  const previous = { ...process.env };
  delete process.env.ARTEX_CONFIG;
  delete process.env.VIBE_USAGE_ARTEX_CONFIG;
  try {
    assert.deepEqual(detectInstalledTools(), []);
    assert.equal(getArtexConfigPath(), null);
  } finally {
    Object.assign(process.env, previous);
  }
});

test('normal aggregation: half-hour buckets, cache mapping, unknown model, session-less output', async () => {
  const morning = new Date('2026-08-06T09:05:00.000Z').getTime();
  const later = new Date('2026-08-06T09:35:00.000Z').getTime();
  const fixture = setupFixture({
    rows: [
      row(1, morning, 'deepseek-v4.1-flash', 100, 12, 70, 10),
      row(2, morning, null, 50, 10, 0, 0),
      row(3, later, 'gpt-5', 200, 20, 50, 20),
    ],
  });
  try {
    const result = await parse();
    assert.deepEqual(result.sessions, []);
    assert.equal(result.skipped, undefined);
    assert.equal(result.warnings, undefined);

    assert.equal(result.buckets.length, 3);
    const firstStart = new Date('2026-08-06T09:00:00.000Z').toISOString();
    const secondStart = new Date('2026-08-06T09:30:00.000Z').toISOString();

    const deepseek = result.buckets.find(b => b.bucketStart === firstStart && b.model === 'deepseek-v4.1-flash');
    const unknown = result.buckets.find(b => b.bucketStart === firstStart && b.model === 'unknown');
    const gpt5 = result.buckets.find(b => b.bucketStart === secondStart && b.model === 'gpt-5');
    assert.ok(deepseek);
    assert.ok(unknown);
    assert.ok(gpt5);

    assert.equal(deepseek.project, 'unknown');
    assert.equal(deepseek.inputTokens, 20); // 100 - 70 - 10
    assert.equal(deepseek.cachedInputTokens, 70);
    assert.equal(deepseek.cacheCreation5mTokens, 10);
    assert.equal(deepseek.outputTokens, 12);
    assert.equal(deepseek.reasoningOutputTokens, 0);

    assert.equal(unknown.inputTokens, 50);
    assert.equal(unknown.outputTokens, 10);

    assert.equal(gpt5.inputTokens, 130); // 200 - 50 - 20
    assert.equal(gpt5.cachedInputTokens, 50);
    assert.equal(gpt5.cacheCreation5mTokens, 20);
    assert.equal(gpt5.outputTokens, 20);
  } finally {
    fixture.restoreEnv();
  }
});

test('token totals are conserved across the cache mapping', async () => {
  const morning = new Date('2026-08-06T09:05:00.000Z').getTime();
  const fixture = setupFixture({
    rows: [
      row(1, morning, 'gemini-2.5-flash', 1234, 56, 789, 34),
      row(2, morning, '', 100, 20, 10, 5),
    ],
  });
  try {
    const result = await parse();
    const gemini = result.buckets.find(b => b.model === 'gemini-2.5-flash');
    const unknown = result.buckets.find(b => b.model === 'unknown');
    // Cache fields map through one-to-one; the uncached input is the remainder.
    assert.equal(gemini.cachedInputTokens, 789);
    assert.equal(gemini.cacheCreation5mTokens, 34);
    assert.equal(gemini.inputTokens, 1234 - 789 - 34);
    // The partitioned counters still cover the ledger's input + output totals:
    // cache read/write are views into input_tokens, not extra traffic.
    const totals = result.buckets.map(m =>
      m.inputTokens + m.cachedInputTokens + m.cacheCreation5mTokens + m.outputTokens);
    assert.deepEqual(totals.sort(), [120, 1290]); // row 2: 100+20; row 1: 1234+56
    assert.equal(unknown.inputTokens, 100 - 10 - 5);
  } finally {
    fixture.restoreEnv();
  }
});

const dirtyCases = [
  ['negative count', row(1, Date.now(), 'gpt-5', 10, -1, 0, 0)],
  ['input below cache sum', row(2, Date.now(), 'gpt-5', 9, 5, 10, 0)],
  ['invalid timestamp', row(3, 'not-a-time', 'gpt-5', 10, 5, 0, 0)],
];

for (const [label, dirtyRow] of dirtyCases) {
  test(`dirty row rejects the whole read without partial buckets: ${label}`, async () => {
    const fixture = setupFixture({ rows: [dirtyRow] });
    try {
      const result = await parse();
      assert.equal(result.skipped, true);
      assert.deepEqual(result.buckets, []);
      assert.deepEqual(result.sessions, []);
      assert.equal(result.warnings.length, 1);
      assert.match(result.warnings[0], /inconsistent token counts|unreadable row/);
    } finally {
      fixture.restoreEnv();
    }
  });
}

test('unset configuration returns an empty silent result', async () => {
  const previous = { ...process.env };
  delete process.env.ARTEX_CONFIG;
  delete process.env.VIBE_USAGE_ARTEX_CONFIG;
  try {
    const result = await parse();
    assert.deepEqual(result, { buckets: [], sessions: [] });
  } finally {
    Object.assign(process.env, previous);
  }
});

test('relative config path is a configuration error with a warning', async () => {
  const previous = { ...process.env };
  delete process.env.ARTEX_CONFIG;
  process.env.VIBE_USAGE_ARTEX_CONFIG = 'relative/config.json';
  try {
    const result = await parse();
    assert.equal(result.skipped, true);
    assert.deepEqual(result.buckets, []);
    assert.match(result.warnings[0], /absolute path/);
  } finally {
    if (previous.VIBE_USAGE_ARTEX_CONFIG === undefined) delete process.env.VIBE_USAGE_ARTEX_CONFIG;
    else process.env.VIBE_USAGE_ARTEX_CONFIG = previous.VIBE_USAGE_ARTEX_CONFIG;
    delete process.env.ARTEX_CONFIG;
  }
});

test('missing config file returns an empty silent result', async () => {
  const previous = { ...process.env };
  delete process.env.ARTEX_CONFIG;
  process.env.VIBE_USAGE_ARTEX_CONFIG = join(tmpdir(), 'does-not-exist-artex-config.json');
  try {
    const result = await parse();
    assert.deepEqual(result, { buckets: [], sessions: [] });
  } finally {
    if (previous.VIBE_USAGE_ARTEX_CONFIG === undefined) delete process.env.VIBE_USAGE_ARTEX_CONFIG;
    else process.env.VIBE_USAGE_ARTEX_CONFIG = previous.VIBE_USAGE_ARTEX_CONFIG;
    delete process.env.ARTEX_CONFIG;
  }
});

test('missing psql binary skips the source with an install hint', async () => {
  const fixture = setupFixture({ psqlOverride: join(tmpdir(), 'no-such-psql') });
  try {
    const result = await parse();
    assert.equal(result.skipped, true);
    assert.deepEqual(result.buckets, []);
    assert.match(result.warnings[0], /psql CLI not found/i);
  } finally {
    fixture.restoreEnv();
  }
});

test('psql connection failure skips the source and never leaks the password', async () => {
  const fixture = setupFixture({ mode: 'fail' });
  try {
    const result = await parse();
    assert.equal(result.skipped, true);
    assert.deepEqual(result.buckets, []);
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes(FAKE_PASSWORD), false);
    assert.equal(result.warnings[0].includes(FAKE_PASSWORD), false);
    assert.match(result.warnings[0], /could not read the ARTEX usage ledger/);
  } finally {
    fixture.restoreEnv();
  }
});

test('incomplete database configuration skips the source', async () => {
  const fixture = setupFixture({ extraConfig: { host: '', dbname: '' } });
  try {
    const result = await parse();
    assert.equal(result.skipped, true);
    assert.match(result.warnings[0], /host, port, user and dbname/);
  } finally {
    fixture.restoreEnv();
  }
});

test('successful run does not surface the password in buckets or warnings', async () => {
  const morning = new Date('2026-08-06T09:05:00.000Z').getTime();
  const fixture = setupFixture({ rows: [row(1, morning, 'gpt-5', 100, 10, 20, 5)] });
  try {
    const result = await parse();
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes(FAKE_PASSWORD), false);
  } finally {
    fixture.restoreEnv();
  }
});
