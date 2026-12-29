import { test } from 'node:test';
import assert from 'node:assert';
import childProcess from 'node:child_process';
import fs, { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import {
  listDbCascades,
  parseGenMetadataBlob,
  parseStepTimestamp,
  parseStepUsageBlob,
  readDbStepRows,
  readDbUsageRecords,
  readDbWorkspaceUri,
  resolveUsageTimestamp,
} from '../src/parsers/antigravity-db.js';
import { mergeCascadeUsage, parse, parseWinProcessList } from '../src/parsers/antigravity.js';
import { antigravityConversationDirs, validateExtraRoot } from '../src/extra-roots.js';
import { orcaConfigDir } from '../src/orca-roots.js';
import { findAntigravityDataDirs } from '../src/tools.js';
import { antigravityActivity } from '../src/quotas/providers/antigravity-state.js';
import { countCopies } from '../test-support/count-copies.js';

const parserCacheDir = mkdtempSync(join(tmpdir(), 'vibe-parser-cache-test-'));
const previousParserCacheDir = process.env.VIBE_USAGE_CACHE_DIR;
process.env.VIBE_USAGE_CACHE_DIR = parserCacheDir;
test.after(() => {
  if (previousParserCacheDir === undefined) delete process.env.VIBE_USAGE_CACHE_DIR;
  else process.env.VIBE_USAGE_CACHE_DIR = previousParserCacheDir;
  rmSync(parserCacheDir, { recursive: true, force: true });
});

// Discovery reads the machine's Orca root even when a test passes only `home`
// as a fixture. Clear the relocating variables for the whole file so tests
// never pick up a developer's real Orca stores (PR #255 review).
const orcaEnvKeys = ['ORCA_CONFIG_DIR', 'XDG_CONFIG_HOME', 'APPDATA'];
const previousOrcaEnv = Object.fromEntries(orcaEnvKeys.map(key => [key, process.env[key]]));
for (const key of orcaEnvKeys) delete process.env[key];
test.after(() => {
  for (const key of orcaEnvKeys) {
    if (previousOrcaEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousOrcaEnv[key];
  }
});

test('the same 44,095-token step survives the High to Medium switch once', () => {
  const gen = ['High', 'Medium'].map(displayName => ({ displayName, inputTokens: 1, responseId: displayName }));
  const steps = { usages: [{ usage: { inputTokens: 44095, responseId: 'missing' }, retryUsages: [] }] };
  const total = mode => {
    const uploaded = new Map();
    for (const history of [gen.slice(0, 1), gen]) {
      const call = mergeCascadeUsage(history, steps, mode).find(r => r.responseId === 'missing');
      uploaded.set(call.model, call.inputTokens);
    }
    return [...uploaded.values()].reduce((a, b) => a + b);
  };
  assert.equal(total(false), 88190);
  assert.equal(total(true), 44095);
});

test('ag-call-v1 never borrows a neighbor across tables, time ties, or repeated model switches', () => {
  const timestamp = new Date('2026-11-03T00:00:00Z');
  const gen = Array.from({ length: 10 }, (_, i) => ({
    responseId: 'r' + i, displayName: i % 2 ? 'Medium' : 'High', inputTokens: i + 1, timestamp,
  }));
  const steps = [{ usage: { inputTokens: 44095, responseId: 'missing', modelId: 1535 }, timestamp, retryUsages: [] },
    { usage: { inputTokens: 7, responseId: 'step' }, modelName: 'Explicit', timestamp,
      retryUsages: [{ responseId: 'other', inputTokens: 9 }, { responseId: 'step', inputTokens: 2 }] }];
  for (let i = 1; i <= gen.length; i++) {
    const calls = mergeCascadeUsage(gen.slice(0, i).reverse(), { usages: steps.reverse() }, true);
    assert.equal(calls.length, i + 3);
    assert.equal(calls.find(r => r.responseId === 'missing').model, 'unknown');
    assert.equal(calls.find(r => r.responseId === 'step').model, 'Explicit');
    assert.equal(calls.find(r => r.responseId === 'other').model, 'unknown');
    assert.equal(calls.reduce((sum, r) => sum + r.inputTokens, 0), 44095 + 7 + 9 + i * (i + 1) / 2);
  }
});

test('ag-call-v1 transitive identity, small copies, placeholder, conflict and confirmed ids', () => {
  const copies = [
    { inputTokens: 1, displayName: 'High', responseId: 'a' },
    { inputTokens: 3, providerMessageId: 'b', messageId: 'c', responseModel: 'slug' },
    { inputTokens: 2, responseId: 'a', messageId: 'c', displayName: 'gemini-default' },
  ];
  const usage = { inputTokens: 100, providerMessageId: 'b', modelId: 1319 };
  const merge = gen => mergeCascadeUsage(gen, { usages: [{ usage, modelName: 'Step', retryUsages: [] }] }, true);
  for (const order of [copies, [...copies].reverse()]) {
    const calls = merge(order);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].inputTokens, 100);
    assert.equal(calls[0].model, 'High');
  }
  assert.equal(merge([...copies, { ...copies[0], displayName: 'Medium' }])[0].model, 'unknown');
  assert.equal(merge(copies.slice(1))[0].model, 'slug');
  assert.equal(merge([{ ...copies[1], responseModel: 'gemini-default' }])[0].model, 'Step');
  const records = [1318, 1535, 1537].map((modelId, i) => ({ inputTokens: 10, chatModelId: modelId,
    responseId: String(i), responseModel: 'gemini-default' }));
  assert.deepEqual(mergeCascadeUsage(records, { usages: [] }, true).map(r => r.model),
    ['gemini-3.8-flash-high', 'unknown', 'unknown']);
});

// ── Minimal protobuf encoder (mirrors the wire format the decoder reads) ──
function varint(n) {
  const bytes = [];
  let v = BigInt(n);
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    bytes.push(b);
  } while (v > 0n);
  return Buffer.from(bytes);
}
const tag = (num, wire) => varint((num << 3) | wire);
const vfield = (num, val) => Buffer.concat([tag(num, 0), varint(val)]);
const lfield = (num, buf) => Buffer.concat([tag(num, 2), varint(buf.length), buf]);
const sfield = (num, str) => lfield(num, Buffer.from(str, 'utf-8'));

// Build a GeneratorMetadata blob: chatModel(1) { usage(4), chatStartMetadata(9),
// responseModel(19), modelDisplayName(21) }. Tag numbers cross-verified against
// the language server's GetCascadeTrajectory JSON. Usage field 3 is the *total*
// output (visible + thinking; verified 3 = 9 + 10 on a live store) and field 10
// is the visible part when the build emits it.
function buildBlob({ input, totalOutput, visible, cache, thinking, responseId, retries, seconds, responseModel, displayName }) {
  const usageParts = [];
  if (input != null) usageParts.push(vfield(2, input));
  if (totalOutput != null) usageParts.push(vfield(3, totalOutput));
  if (cache != null) usageParts.push(vfield(5, cache));
  if (thinking != null) usageParts.push(vfield(9, thinking));
  if (visible != null) usageParts.push(vfield(10, visible));
  if (responseId != null) usageParts.push(sfield(11, responseId));

  const chatModelParts = [];
  if (usageParts.length) chatModelParts.push(lfield(4, Buffer.concat(usageParts)));
  for (const retry of retries || []) chatModelParts.push(lfield(17, lfield(2, retry)));
  if (seconds != null) chatModelParts.push(lfield(9, lfield(4, vfield(1, seconds))));
  if (responseModel != null) chatModelParts.push(sfield(19, responseModel));
  if (displayName != null) chatModelParts.push(sfield(21, displayName));

  return lfield(1, Buffer.concat(chatModelParts));
}

test('parseGenMetadataBlob extracts token usage and the real display name', () => {
  const blob = buildBlob({
    input: 5528, totalOutput: 192, visible: 50, cache: 24481, thinking: 142,
    responseId: 'RESP_1', seconds: 1783484082,
    responseModel: 'gemini-3-flash-a', displayName: 'Gemini 3.5 Flash (High)',
  });
  const r = parseGenMetadataBlob(blob);
  assert.equal(r.inputTokens, 5528);
  // Thinking is one part of the total, never extra output: output + reasoning
  // must sum back to the store's own total (field 3) or every thinking token
  // is billed twice.
  assert.equal(r.totalOutputTokens, 192);
  assert.equal(r.outputTokens, 50);
  assert.equal(r.thinkingOutputTokens, 142);
  assert.equal(r.cacheReadTokens, 24481);
  assert.equal(r.responseId, 'RESP_1');
  assert.equal(r.responseModel, 'gemini-3-flash-a');
  assert.equal(r.displayName, 'Gemini 3.5 Flash (High)');
  assert.equal(r.timestamp.getTime(), 1783484082 * 1000);
});

test('parseGenMetadataBlob splits a total that carries no visible field', () => {
  const blob = buildBlob({ input: 10, totalOutput: 100, thinking: 30, visible: undefined, responseId: 'R' });
  const r = parseGenMetadataBlob(blob);
  assert.equal(r.outputTokens, 70);
  assert.equal(r.thinkingOutputTokens, 30);
  assert.equal(r.outputTokens + r.thinkingOutputTokens, r.totalOutputTokens);
});

test('parseGenMetadataBlob keeps the CLI display name even when responseModel is generic', () => {
  // CLI writes responseModel="gemini-default" (useless) but a real displayName.
  const blob = buildBlob({
    input: 1000, totalOutput: 50, seconds: 1783484000,
    responseModel: 'gemini-default', displayName: 'Gemini 3.5 Flash (Medium)',
  });
  const r = parseGenMetadataBlob(blob);
  assert.equal(r.displayName, 'Gemini 3.5 Flash (Medium)');
  assert.equal(r.responseModel, 'gemini-default');
});

test('parseGenMetadataBlob returns null for rows without token usage', () => {
  // Error / planning placeholders carry no usage sub-message.
  const blob = buildBlob({
    seconds: 1783484000, responseModel: 'gemini-default', displayName: 'Gemini 3.5 Flash (Medium)',
  });
  assert.equal(parseGenMetadataBlob(blob), null);
});

test('parseGenMetadataBlob tolerates missing timestamp', () => {
  const blob = buildBlob({ input: 10, totalOutput: 5, displayName: 'X' });
  const r = parseGenMetadataBlob(blob);
  assert.equal(r.inputTokens, 10);
  assert.equal(r.timestamp, null);
});

test('parseGenMetadataBlob keeps Gemini 3.7 CLI blobs that omit displayName and createdAt', () => {
  // 3.7 CLI writes responseModel (19) and usage (4), but dropped field 21
  // (modelDisplayName) and field 9.4 (chatStartMetadata.createdAt).
  const blob = buildBlob({
    input: 2386023, totalOutput: 151615, cache: 48601436, thinking: 88650,
    responseId: 'RESP_37',
    responseModel: 'gemini-3.7-flash-safety-le',
  });
  const r = parseGenMetadataBlob(blob);
  assert.equal(r.inputTokens, 2386023);
  assert.equal(r.outputTokens, 151615 - 88650);
  assert.equal(r.cacheReadTokens, 48601436);
  assert.equal(r.thinkingOutputTokens, 88650);
  assert.equal(r.responseModel, 'gemini-3.7-flash-safety-le');
  assert.equal(r.displayName, '');
  assert.equal(r.timestamp, null);
});

test('parseGenMetadataBlob collects retry usage entries', () => {
  // Every generator row carries at least one retry entry repeating the call's
  // usage under the same response id; a real retry keeps its own id.
  const main = Buffer.concat([vfield(2, 100), vfield(3, 10), sfield(11, 'resp-main')]);
  const retry = Buffer.concat([vfield(2, 100), vfield(3, 10), sfield(11, 'resp-main')]);
  const r = parseGenMetadataBlob(buildBlob({
    input: 1, totalOutput: 1, responseId: 'x', retries: [main, retry],
  }));
  assert.equal(r.retryUsages.length, 2);
  assert.equal(r.retryUsages[0].responseId, 'resp-main');
  assert.equal(r.retryUsages[0].inputTokens, 100);
});

test('resolveUsageTimestamp prefers blob createdAt then steps.idx join', () => {
  const blobTs = new Date(1787350732000);
  const stepTs = new Date(1787350800000);
  const byIdx = new Map([[7, stepTs]]);
  assert.equal(resolveUsageTimestamp({ timestamp: blobTs, idx: 7 }, byIdx).getTime(), blobTs.getTime());
  assert.equal(resolveUsageTimestamp({ timestamp: null, idx: 7 }, byIdx).getTime(), stepTs.getTime());
  assert.equal(resolveUsageTimestamp({ timestamp: null, idx: 8 }, byIdx), null);
  assert.equal(resolveUsageTimestamp({ timestamp: null }, byIdx), null);
});

// ── Step metadata (usage, timing, session events) ──
// steps.metadata: createdAt Timestamp at field 1 (seconds=1.1), source enum
// at field 3 (4=user, 2=model), usage at field 9, model info at field 24.
// Behavior-verified against payload contents.
function buildStep({ source, seconds, usage, modelName, modelId, retries }) {
  const parts = [];
  if (seconds != null) parts.push(lfield(1, vfield(1, seconds)));
  if (source != null) parts.push(vfield(3, source));
  if (usage) parts.push(lfield(9, usage));
  for (const retry of retries || []) parts.push(lfield(28, lfield(2, retry)));
  if (modelName != null || modelId != null) {
    const modelParts = [];
    if (modelId != null) modelParts.push(vfield(1, modelId));
    if (modelName != null) modelParts.push(sfield(12, modelName));
    parts.push(lfield(24, Buffer.concat(modelParts)));
  }
  return Buffer.concat(parts);
}

test('parseStepUsageBlob reads the usage and model a step carries itself', () => {
  const usage = Buffer.concat([vfield(1, 1318), vfield(2, 900), vfield(3, 120), vfield(9, 80), sfield(11, 'RESP_STEP')]);
  const step = buildStep({ source: 2, seconds: 1783508703, usage, modelName: 'Gemini 3.8 Flash (High)', modelId: 1318 });
  const parsed = parseStepUsageBlob(step);
  assert.equal(parsed.usage.inputTokens, 900);
  assert.equal(parsed.usage.totalOutputTokens, 120);
  assert.equal(parsed.usage.thinkingOutputTokens, 80);
  assert.equal(parsed.usage.outputTokens, 40);
  assert.equal(parsed.usage.modelId, 1318);
  assert.equal(parsed.usage.responseId, 'RESP_STEP');
  assert.equal(parsed.modelName, 'Gemini 3.8 Flash (High)');
  assert.equal(parsed.modelId, 1318);
});

test('readDbStepRows derives usage, timestamps, and session events in one scan', async (t) => {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    t.skip('node:sqlite is unavailable on this Node version');
    return;
  }

  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-antigravity-steps-'));
  const conversationsDir = join(root, 'conversations');
  mkdirSync(conversationsDir, { recursive: true });
  const cascadeId = 'cascade-steps';
  const db = new DatabaseSync(join(conversationsDir, `${cascadeId}.db`));
  try {
    db.exec('CREATE TABLE steps (idx INTEGER, metadata BLOB);');
    const usage = Buffer.concat([vfield(2, 500), vfield(3, 60), vfield(9, 50)]);
    db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(1, buildStep({ source: 4, seconds: 1783508701 }));
    db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(2, buildStep({ source: 2, seconds: 1783508703, usage }));
    // A tool step: no event, but its clock still feeds the idx → timestamp map.
    db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(3, buildStep({ source: 5, seconds: 1783508705 }));
  } finally {
    db.close();
  }

  try {
    const rows = readDbStepRows(conversationsDir, cascadeId);
    assert.deepEqual(rows.events.map((event) => event.role), ['user', 'assistant']);
    assert.equal(rows.events[1].timestamp.getTime(), 1783508703 * 1000);
    assert.equal(rows.timestamps.size, 3);
    assert.equal(rows.timestamps.get(3).getTime(), 1783508705 * 1000);
    assert.equal(rows.usages.length, 1);
    assert.equal(rows.usages[0].usage.inputTokens, 500);
    assert.equal(rows.usages[0].timestamp.getTime(), 1783508703 * 1000);
    assert.equal(parseStepTimestamp(buildStep({ source: 5, seconds: 1783508701 })).getTime(), 1783508701 * 1000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('step usage without a model name falls back to the id, then to the cascade', async (t) => {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    t.skip('node:sqlite is unavailable on this Node version');
    return;
  }

  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-antigravity-model-fallback-'));
  const conversationsDir = join(root, 'conversations');
  mkdirSync(conversationsDir, { recursive: true });
  const db = new DatabaseSync(join(conversationsDir, 'model-fallback.db'));
  try {
    db.exec(`
      CREATE TABLE gen_metadata (idx INTEGER, data BLOB);
      CREATE TABLE steps (idx INTEGER, metadata BLOB);
    `);
    // Real stores carry the model id instead of a step model name: 1318 is 3.8
    // Flash (High), and a row with no id at all borrows the cascade's last
    // named model.
    const byId = Buffer.concat([vfield(1, 1318), vfield(2, 100), vfield(3, 10), sfield(11, 'RESP_BY_ID')]);
    const noId = Buffer.concat([vfield(2, 200), vfield(3, 20), sfield(11, 'RESP_NO_ID')]);
    db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(1, buildStep({
      source: 2, seconds: 1783508703, usage: byId, modelName: 'Gemini 3.8 Flash (High)',
    }));
    db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(2, buildStep({ source: 2, seconds: 1783508800, usage: noId }));
    // Same idx, no model name: only the numeric id is left to identify it.
    db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(3, buildStep({
      source: 2, seconds: 1783508900, usage: Buffer.concat([vfield(1, 1318), vfield(2, 300), sfield(11, 'RESP_ID_ONLY')]),
    }));
  } finally {
    db.close();
  }

  const previous = process.env.VIBE_USAGE_ANTIGRAVITY_DIRS;
  process.env.VIBE_USAGE_ANTIGRAVITY_DIRS = conversationsDir;
  try {
    const result = await parse();
    // The named step and the id-only step keep their own labels (Flash effort
    // tiers are deliberately not merged); the unnamed step lands on the
    // cascade's model, i.e. its tokens join the first bucket.
    const byModel = new Map(result.buckets.map((bucket) => [bucket.model, bucket]));
    assert.deepEqual([...byModel.keys()].sort(), ['Gemini 3.8 Flash (High)', 'gemini-3.8-flash-high']);
    assert.equal(byModel.get('Gemini 3.8 Flash (High)').inputTokens, 100 + 200);
    assert.equal(byModel.get('gemini-3.8-flash-high').inputTokens, 300);
    const guarded = await parse({ callModels: true });
    assert.deepEqual(Object.fromEntries(guarded.buckets.map(b => [b.model, b.inputTokens])), {
      'Gemini 3.8 Flash (High)': 100, unknown: 200, 'gemini-3.8-flash-high': 300,
    });
    assert.deepEqual(guarded.sessions, result.sessions);
    assert.deepEqual(await parse({ callModels: true }), guarded);
    assert.deepEqual(await parse(), result);
    const previousCache = process.env.VIBE_USAGE_PARSER_CACHE;
    try {
      process.env.VIBE_USAGE_PARSER_CACHE = '0';
      assert.deepEqual(await parse({ callModels: true }), guarded);
    } finally {
      if (previousCache === undefined) delete process.env.VIBE_USAGE_PARSER_CACHE;
      else process.env.VIBE_USAGE_PARSER_CACHE = previousCache;
    }
    const writer = new DatabaseSync(join(conversationsDir, 'model-fallback.db'));
    try {
      writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
      writer.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(4, buildStep({
        source: 2, seconds: 1783508901, usage: Buffer.concat([vfield(2, 44095), sfield(11, 'RESP_WAL')]),
      }));
      const live = await parse({ callModels: true });
      assert.equal(live.buckets.find(b => b.model === 'unknown').inputTokens, 44295);
      assert.deepEqual(await parse({ callModels: true }), live);
    } finally { writer.close(); }
  } finally {
    if (previous === undefined) delete process.env.VIBE_USAGE_ANTIGRAVITY_DIRS;
    else process.env.VIBE_USAGE_ANTIGRAVITY_DIRS = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test('parse counts usage a newer store keeps only on the step', async (t) => {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    t.skip('node:sqlite is unavailable on this Node version');
    return;
  }

  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-antigravity-step-usage-'));
  const conversationsDir = join(root, 'conversations');
  mkdirSync(conversationsDir, { recursive: true });
  const db = new DatabaseSync(join(conversationsDir, 'step-usage.db'));
  try {
    db.exec(`
      CREATE TABLE gen_metadata (idx INTEGER, data BLOB);
      CREATE TABLE steps (idx INTEGER, metadata BLOB);
    `);
    const usage = Buffer.concat([
      vfield(1, 1318), vfield(2, 900), vfield(3, 120), vfield(4, 700),
      vfield(5, 300), vfield(9, 80), vfield(10, 40), sfield(11, 'RESP_STEP_ONLY'),
    ]);
    db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(1, buildStep({ source: 4, seconds: 1783508701 }));
    db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(2, buildStep({
      source: 2, seconds: 1783508703, usage, modelName: 'Gemini 3.8 Flash (High)',
    }));
  } finally {
    db.close();
  }

  const previous = process.env.VIBE_USAGE_ANTIGRAVITY_DIRS;
  process.env.VIBE_USAGE_ANTIGRAVITY_DIRS = conversationsDir;
  try {
    const result = await parse();
    // Generator rows carried nothing; the step did — and session timing keeps
    // advancing regardless, which is exactly the shape that used to report
    // zero tokens for a live Antigravity session.
    assert.equal(result.buckets.length, 1);
    assert.equal(result.buckets[0].model, 'Gemini 3.8 Flash (High)');
    assert.equal(result.buckets[0].inputTokens, 900);
    assert.equal(result.buckets[0].outputTokens, 40);
    assert.equal(result.buckets[0].reasoningOutputTokens, 80);
    assert.equal(result.buckets[0].cachedInputTokens, 300);
    assert.equal(result.buckets[0].cacheCreation5mTokens, 700);
    assert.equal(result.sessions.length, 1);
    assert.equal(result.sessions[0].userMessageCount, 1);
  } finally {
    if (previous === undefined) delete process.env.VIBE_USAGE_ANTIGRAVITY_DIRS;
    else process.env.VIBE_USAGE_ANTIGRAVITY_DIRS = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test('parse counts a call once when both tables carry it', async (t) => {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    t.skip('node:sqlite is unavailable on this Node version');
    return;
  }

  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-antigravity-dedup-'));
  const conversationsDir = join(root, 'conversations');
  mkdirSync(conversationsDir, { recursive: true });
  const db = new DatabaseSync(join(conversationsDir, 'both-tables.db'));
  try {
    db.exec(`
      CREATE TABLE gen_metadata (idx INTEGER, data BLOB);
      CREATE TABLE steps (idx INTEGER, metadata BLOB);
    `);
    // Same call, same response id, in both carriers (and a retry copy inside
    // the generator row) — dropped copies must not add a second time.
    const shared = Buffer.concat([vfield(2, 900), vfield(3, 120), vfield(5, 300), sfield(11, 'RESP_SHARED')]);
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
      1,
      buildBlob({ input: 900, totalOutput: 120, cache: 300, responseId: 'RESP_SHARED', seconds: 1783508703, displayName: 'Gemini 3.8 Flash', retries: [shared] }),
    );
    db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(1, buildStep({ source: 4, seconds: 1783508701 }));
    db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(2, buildStep({ source: 2, seconds: 1783508703, usage: shared }));
  } finally {
    db.close();
  }

  const previous = process.env.VIBE_USAGE_ANTIGRAVITY_DIRS;
  process.env.VIBE_USAGE_ANTIGRAVITY_DIRS = conversationsDir;
  try {
    const result = await parse();
    assert.equal(result.buckets.length, 1);
    assert.equal(result.buckets[0].inputTokens, 900);
    assert.equal(result.buckets[0].outputTokens + result.buckets[0].reasoningOutputTokens, 120);
    assert.equal(result.buckets[0].cachedInputTokens, 300);
    // CLI-side totalTokens excludes cache *reads* by design (the server sums
    // the six columns for display); it must not have counted the call twice.
    assert.equal(result.buckets[0].totalTokens, 900 + 120);
  } finally {
    if (previous === undefined) delete process.env.VIBE_USAGE_ANTIGRAVITY_DIRS;
    else process.env.VIBE_USAGE_ANTIGRAVITY_DIRS = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test('offline DB reader loads usage, workspace, and session events', async (t) => {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    t.skip('node:sqlite is unavailable on this Node version');
    return;
  }

  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-antigravity-test-'));
  const conversationsDir = join(root, 'conversations');
  mkdirSync(conversationsDir, { recursive: true });
  const cascadeId = 'cascade-1';
  const db = new DatabaseSync(join(conversationsDir, `${cascadeId}.db`));
  try {
    db.exec(`
      CREATE TABLE gen_metadata (idx INTEGER, data BLOB);
      CREATE TABLE trajectory_metadata_blob (data BLOB);
      CREATE TABLE steps (idx INTEGER, metadata BLOB);
    `);
    const usageBlob = buildBlob({
      input: 1000, totalOutput: 50, cache: 400, thinking: 25,
      responseId: 'RESP_DB', seconds: 1783484000,
      responseModel: 'gemini-default', displayName: 'Gemini 3.5 Flash (Medium)',
    });
    const workspaceBlob = lfield(1, sfield(1, 'file:///Users/example/project-one'));
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(1, usageBlob);
    db.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES (?)').run(workspaceBlob);
    db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(1, buildStep({ source: 4, seconds: 1783484001 }));
    db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(2, buildStep({ source: 2, seconds: 1783484003 }));
  } finally {
    db.close();
  }

  try {
    assert.deepEqual(listDbCascades(conversationsDir), [cascadeId]);
    const records = readDbUsageRecords(conversationsDir, cascadeId);
    assert.equal(records.length, 1);
    assert.equal(records[0].displayName, 'Gemini 3.5 Flash (Medium)');
    assert.equal(records[0].thinkingOutputTokens, 25);
    assert.equal(readDbWorkspaceUri(conversationsDir, cascadeId), 'file:///Users/example/project-one');
    assert.deepEqual(readDbStepRows(conversationsDir, cascadeId).events.map((event) => event.role), ['user', 'assistant']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Gemini 3.7 CLI usage without blob createdAt is timestamped from steps.idx', async (t) => {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    t.skip('node:sqlite is unavailable on this Node version');
    return;
  }

  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-antigravity-3.7-'));
  const conversationsDir = join(root, 'conversations');
  mkdirSync(conversationsDir, { recursive: true });
  const cascadeId = 'cascade-37';
  const db = new DatabaseSync(join(conversationsDir, `${cascadeId}.db`));
  try {
    db.exec(`
      CREATE TABLE gen_metadata (idx INTEGER, data BLOB);
      CREATE TABLE steps (idx INTEGER, metadata BLOB);
    `);
    const usageBlob = buildBlob({
      input: 5000, totalOutput: 80, cache: 40000, thinking: 12,
      responseId: 'RESP_37_JOIN',
      responseModel: 'gemini-3.7-flash-safety-le',
    });
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(12, usageBlob);
    // source=5 is skipped for session timing but still carries createdAt.
    db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(12, buildStep({ source: 5, seconds: 1787350732 }));
  } finally {
    db.close();
  }

  try {
    const records = readDbUsageRecords(conversationsDir, cascadeId);
    assert.equal(records.length, 1);
    assert.equal(records[0].idx, 12);
    assert.equal(records[0].timestamp, null);
    assert.equal(records[0].responseModel, 'gemini-3.7-flash-safety-le');

    const stepTs = readDbStepRows(conversationsDir, cascadeId).timestamps;
    assert.equal(stepTs.get(12).getTime(), 1787350732 * 1000);
    assert.equal(parseStepTimestamp(buildStep({ source: 5, seconds: 1787350732 })).getTime(), 1787350732 * 1000);

    const ts = resolveUsageTimestamp(records[0], stepTs);
    assert.equal(ts.getTime(), 1787350732 * 1000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const store of ['antigravity-cli', 'antigravity-ide']) {
test(`parse merges an explicit ${store} home`, async (t) => {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    t.skip('node:sqlite is unavailable on this Node version');
    return;
  }

  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-antigravity-extra-root-'));
  const emptyDefault = join(root, 'default-conversations');
  const extraHome = join(root, 'isolated-home');
  const conversationsDir = join(extraHome, '.gemini', store, 'conversations');
  mkdirSync(emptyDefault, { recursive: true });
  mkdirSync(conversationsDir, { recursive: true });
  const db = new DatabaseSync(join(conversationsDir, 'isolated-cascade.db'));
  try {
    db.exec(`
      CREATE TABLE gen_metadata (idx INTEGER, data BLOB);
      CREATE TABLE steps (idx INTEGER, metadata BLOB);
    `);
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(1, buildBlob({
      input: 123, totalOutput: 45, cache: 10, thinking: 5,
      responseId: 'ISOLATED_RESPONSE', seconds: 1783484000,
      responseModel: 'gemini-default', displayName: 'Gemini Isolated',
    }));
    db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(1, buildStep({ source: 4, seconds: 1783484000 }));
    db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(2, buildStep({ source: 2, seconds: 1783484002 }));
  } finally {
    db.close();
  }

  const previous = process.env.VIBE_USAGE_ANTIGRAVITY_DIRS;
  process.env.VIBE_USAGE_ANTIGRAVITY_DIRS = emptyDefault;
  try {
    const result = await parse({ extraRoots: [extraHome] });
    assert.equal(result.sessions.length, 1);
    assert.equal(result.buckets.reduce((sum, bucket) => sum + bucket.inputTokens, 0), 123);
    assert.equal(result.buckets.reduce((sum, bucket) => sum + bucket.outputTokens, 0), 40);
    assert.equal(result.buckets.reduce((sum, bucket) => sum + bucket.cachedInputTokens, 0), 10);
    assert.equal(result.buckets.reduce((sum, bucket) => sum + bucket.reasoningOutputTokens, 0), 5);
  } finally {
    if (previous === undefined) delete process.env.VIBE_USAGE_ANTIGRAVITY_DIRS;
    else process.env.VIBE_USAGE_ANTIGRAVITY_DIRS = previous;
    rmSync(root, { recursive: true, force: true });
  }
});
}

test('Antigravity detection and extra roots recognize a standalone IDE store', () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-antigravity-ide-roots-'));
  const ideDir = join(root, '.gemini', 'antigravity-ide', 'conversations');
  mkdirSync(ideDir, { recursive: true });
  try {
    assert.ok(antigravityConversationDirs(root).includes(ideDir));
    assert.ok(findAntigravityDataDirs([root], root).includes(dirname(ideDir)));
    assert.equal(validateExtraRoot('antigravity', root).ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('config add-root accepts all three T3 directory levels and rejects the provider container', t => {
  const home = mkdtempSync(join(tmpdir(), 'vibe-agy-config-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const provider = join(home, '.t3', 'userdata', 'providers', 'antigravity');
  const profile = join(provider, 'a1b2');
  const app = join(profile, 'custom-acp');
  const conversations = join(app, 'conversations');
  mkdirSync(conversations, { recursive: true });
  // Config validation only needs the directory layout and a cascade filename.
  writeFileSync(join(conversations, 'session.db'), '');
  const config = (...args) => childProcess.spawnSync(process.execPath,
    ['bin/vibe-usage.js', 'config', ...args], {
      encoding: 'utf8', env: { HOME: home, USERPROFILE: home, VIBE_USAGE_CONFIG_DIR: home },
    });
  for (const path of [profile, app, conversations]) {
    const result = config('add-root', 'antigravity', path);
    assert.equal(result.status, 0, result.stderr);
  }
  assert.deepEqual(JSON.parse(config('roots').stdout).antigravity, [profile, app, conversations]);
  const invalid = config('add-root', 'antigravity', provider);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /--gemini-dir/);
  assert.match(invalid.stderr, /--app-data-dir/);
  assert.match(invalid.stderr, /conversations/);
  assert.equal(validateExtraRoot('antigravity', home).ok, false);
  fs.unlinkSync(join(conversations, 'session.db'));
  assert.equal(validateExtraRoot('antigravity', conversations).ok, false);
});

test('T3 discovers only offline cascades and preserves history from the symlink workaround', async t => {
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); }
  catch { return t.skip('node:sqlite unavailable'); }
  const home = mkdtempSync(join(tmpdir(), 'vibe-agy-t3-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const legacy = antigravityConversationDirs(home)[0];
  const provider = join(home, '.t3', 'userdata', 'providers', 'antigravity');
  const profile = join(provider, 'a1b2');
  const app = join(profile, 'antigravity-acp');
  const conversations = join(app, 'conversations');
  mkdirSync(conversations, { recursive: true });
  mkdirSync(dirname(legacy), { recursive: true });
  fs.symlinkSync(conversations, legacy, 'junction');
  function cascade(dir, id, displayName, input) {
    mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(join(dir, id + '.db'));
    try {
      db.exec('CREATE TABLE gen_metadata(idx INTEGER, data BLOB); CREATE TABLE steps(idx INTEGER, metadata BLOB)');
      // No response ID: reading the same file twice would double its tokens.
      db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(buildBlob({
        input, totalOutput: 10, seconds: 1783484000, displayName,
      }));
      const step = db.prepare('INSERT INTO steps VALUES (?, ?)');
      step.run(1, buildStep({ source: 4, seconds: 1783484000 }));
      step.run(2, buildStep({ source: 2, seconds: 1783484002 }));
    } finally { db.close(); }
  }
  const hydrogen = 'Gemini 4 Hydrogen (Orchestrator)';
  cascade(conversations, 'shared', hydrogen, 123);
  // The fixture override reproduces the old release's discovery and cache key.
  const previous = process.env.VIBE_USAGE_ANTIGRAVITY_DIRS;
  t.after(() => {
    if (previous === undefined) delete process.env.VIBE_USAGE_ANTIGRAVITY_DIRS;
    else process.env.VIBE_USAGE_ANTIGRAVITY_DIRS = previous;
  });
  process.env.VIBE_USAGE_ANTIGRAVITY_DIRS = legacy;
  const baseline = await parse({ home });
  assert.equal(baseline.sessions.length, 1);
  assert.equal(baseline.buckets[0].inputTokens, 123);
  const extraRoots = [profile, app, conversations];
  process.env.VIBE_USAGE_ANTIGRAVITY_DIRS = join(home, 'empty-default');
  for (const root of extraRoots) {
    assert.deepEqual(await parse({ home, extraRoots: [root] }), baseline);
  }
  assert.deepEqual((await parse({ home })).buckets, []);
  delete process.env.VIBE_USAGE_ANTIGRAVITY_DIRS;
  assert.deepEqual(await parse({ home }), baseline);
  assert.deepEqual(await parse({ home, extraRoots }), baseline);
  fs.unlinkSync(legacy);
  assert.deepEqual(await parse({ home }), baseline);
  assert.ok(findAntigravityDataDirs([], home).includes(app));
  // The quota read's "used since" check sees the T3 store too, without the symlink.
  assert.equal(antigravityActivity(home).files, 1);

  const second = join(provider, 'c3d4', 'custom-app', 'conversations');
  cascade(second, 'new-session', 'Orchestrator (Neon)', 45);
  cascade(join(profile, 'other-acp', 'conversations'), 'third-session', 'Orchestrator (Argon)', 67);
  fs.copyFileSync(join(conversations, 'shared.db'), join(second, 'shared.db'));
  // Neither a sibling provider nor a deeper directory belongs to this scan.
  cascade(join(dirname(provider), 'other', 'p', 'app', 'conversations'), 'other', 'unrelated', 500);
  cascade(join(profile, 'nested', 'app', 'conversations'), 'deep', 'unrelated', 500);
  writeFileSync(join(second, 'legacy-only.pb'), 'opaque fixture');
  mockServers(t, []);
  const result = await parse({ home, extraRoots });
  assert.deepEqual(result.warnings, undefined);
  assert.equal(result.sessions.length, 3);
  assert.deepEqual(Object.fromEntries(result.buckets.map(b => [b.model, b.inputTokens])), {
    [hydrogen]: 123, 'Orchestrator (Neon)': 45, 'Orchestrator (Argon)': 67,
  });
  assert.deepEqual(await parse({ home }), result);
});

test('a bad auto-discovered T3 cascade leaves official and readable T3 usage available', async t => {
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); }
  catch { return t.skip('node:sqlite unavailable'); }
  const home = mkdtempSync(join(tmpdir(), 'vibe-agy-t3-read-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const official = antigravityConversationDirs(home)[0];
  const t3 = join(home, '.t3', 'userdata', 'providers', 'antigravity', 'p', 'app', 'conversations');
  for (const [dir, input] of [[official, 100], [t3, 25]]) {
    mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(join(dir, `session-${input}.db`));
    try {
      db.exec('CREATE TABLE steps(idx INTEGER, metadata BLOB)');
      if (dir === official) db.exec('CREATE TABLE gen_metadata(idx INTEGER, data BLOB)');
      const usage = vfield(2, input);
      db.prepare('INSERT INTO steps VALUES (1, ?)').run(buildStep({
        source: 2, seconds: 1783508703, modelName: 'test-model', usage,
      }));
    } finally { db.close(); }
  }
  const empty = join(t3, 'empty.db');
  const corrupt = join(t3, 'corrupt.db');
  writeFileSync(empty, '');
  writeFileSync(corrupt, 'not a sqlite database');
  const result = await parse({ home });
  assert.ok(!result.skipped);
  assert.deepEqual(result.buckets.map(b => b.inputTokens), [125]);
  // The corrupt file is reported; a zero-byte shell stays silent, as in the official stores.
  assert.equal(result.warnings.length, 1);
  assert.ok(result.warnings[0].includes(corrupt));
  assert.doesNotMatch(result.warnings.join('\n'), /额外根目录/);
  assert.deepEqual(await parse({ home }), result);
  fs.unlinkSync(empty);
  fs.unlinkSync(corrupt);
  // Explicitly adding the same T3 path must check its schema even after a warm loose read.
  const configured = await parse({ home, extraRoots: [t3] });
  assert.equal(configured.skipped, true);
  assert.deepEqual(configured.buckets, []);
  assert.match(configured.warnings[0], /额外根目录读取失败/);
});

test('an unreadable T3 conversations directory leaves its siblings discoverable', async t => {
  const home = mkdtempSync(join(tmpdir(), 'vibe-agy-t3-discovery-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const profile = join(home, '.t3', 'userdata', 'providers', 'antigravity', 'p');
  const invalid = join(profile, 'a', 'conversations');
  mkdirSync(dirname(invalid), { recursive: true });
  writeFileSync(invalid, 'not a directory');
  const sibling = join(profile, 'b');
  mkdirSync(join(sibling, 'conversations'), { recursive: true });
  writeFileSync(join(sibling, 'conversations', 'empty.db'), '');
  assert.ok(findAntigravityDataDirs([], home).includes(sibling));
  const result = await parse({ home });
  assert.ok(!result.skipped);
  assert.ok(result.warnings.some(w => w.includes(invalid)));
  assert.doesNotMatch(result.warnings.join('\n'), /额外根目录/);
});

function legacyFixture(t, stores) {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-antigravity-legacy-'));
  const dirs = antigravityConversationDirs(root);
  for (const dir of dirs) mkdirSync(dir, { recursive: true });
  for (const [storeIndex, ids] of stores) {
    for (const id of ids) writeFileSync(join(dirs[storeIndex], `${id}.pb`), 'opaque fixture');
  }
  const previous = process.env.VIBE_USAGE_ANTIGRAVITY_DIRS;
  process.env.VIBE_USAGE_ANTIGRAVITY_DIRS = dirs.join(delimiter);
  t.after(() => {
    if (previous === undefined) delete process.env.VIBE_USAGE_ANTIGRAVITY_DIRS;
    else process.env.VIBE_USAGE_ANTIGRAVITY_DIRS = previous;
    rmSync(root, { recursive: true, force: true });
  });
}

function mockServers(t, servers) {
  const processMock = t.mock.method(childProcess, 'execSync', command => {
    if (command.includes('ps aux')) {
      return servers.map(({ pid, token }) => `user ${pid} 0 0 /Applications/Antigravity IDE.app/language_server --csrf_token ${token}`).join('\n');
    }
    if (command.includes('Get-CimInstance') || command.includes('wmic process')) {
      return servers.map(({ pid, token }) => `---\nProcessId=${pid}\nCommandLine=Antigravity IDE/language_server --csrf_token ${token}`).join('\n');
    }
    if (command.includes('netstat')) {
      return servers.map(({ pid, port }) => `TCP 127.0.0.1:${port} 0.0.0.0:0 LISTENING ${pid}`).join('\n');
    }
    throw new Error(`Unexpected subprocess: ${command}`);
  });
  const lsofMock = t.mock.method(childProcess, 'execFileSync', (_command, args) => {
    const pid = args.at(-1);
    const server = servers.find(server => String(server.pid) === pid);
    return server ? `language_server ${pid} user TCP 127.0.0.1:${server.port} (LISTEN)` : '';
  });
  syncBuiltinESMExports();
  t.after(() => {
    processMock.mock.restore();
    lsofMock.mock.restore();
    syncBuiltinESMExports();
  });
  return lsofMock;
}

function legacyTrajectory(id, input = 100) {
  return {
    trajectory: {
      generatorMetadata: [{ chatModel: {
        responseModel: 'gemini-3-pro-high',
        chatStartMetadata: { createdAt: '2026-09-07T06:30:02Z' },
        retryInfos: [{ usage: { responseId: `response-${id}`, inputTokens: input, outputTokens: 5 } }],
      } }],
      steps: [
        { metadata: { source: 'CORTEX_STEP_SOURCE_USER_EXPLICIT', createdAt: '2026-09-07T06:30:00Z' } },
        { metadata: { source: 'CORTEX_STEP_SOURCE_MODEL', createdAt: '2026-09-07T06:30:02Z' } },
      ],
    },
  };
}

test('legacy IDE conversations are read from the owning server when the App is also running', async (t) => {
  legacyFixture(t, [[0, ['app-chat', 'copied-chat']], [2, ['ide-chat', 'copied-chat']]]);
  const servers = [
    { pid: 123, port: 40123, token: 'aaa' },
    { pid: 456, port: 40456, token: 'bbb' },
  ];
  mockServers(t, servers);
  const successful = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(url.hostname, '127.0.0.1');
    const server = servers.find(server => String(server.port) === url.port);
    assert.equal(options.headers['X-Codeium-Csrf-Token'], server.token);
    if (url.pathname.endsWith('/GetWorkspaceInfos')) return Response.json({});
    const { cascadeId } = JSON.parse(options.body);
    if (server.pid === 123 && cascadeId === 'ide-chat') return new Response('', { status: 404 });
    successful.push(cascadeId);
    return Response.json(legacyTrajectory(cascadeId));
  });

  const result = await parse();
  assert.deepEqual(successful.sort(), ['app-chat', 'copied-chat', 'ide-chat']);
  assert.equal(result.skipped, undefined);
  assert.equal(result.buckets.reduce((sum, b) => sum + b.inputTokens, 0), 300);
  assert.equal(result.sessions.length, 3);
  assert.equal(result.sessions.reduce((sum, session) => sum + session.messageCount, 0), 6);
});

test('a closed IDE soft-skips unreadable legacy history with a diagnostic', async (t) => {
  legacyFixture(t, [[2, ['ide-chat']]]);
  mockServers(t, []);
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('No server should be queried'); });
  const result = await parse();
  assert.equal(result.skipped, true);
  assert.deepEqual(result.buckets, []);
  assert.match(result.warnings[0], /1 个旧格式会话.*Antigravity IDE\/App/);
});

for (const installed of [true, false]) {
  const binary = installed ? '/usr/sbin/lsof' : 'lsof';
  test(`macOS discovers legacy sessions with ${binary}`, { skip: process.platform !== 'darwin' }, async t => {
    legacyFixture(t, [[2, ['ide-chat']]]);
    const exists = fs.existsSync;
    const existsMock = t.mock.method(fs, 'existsSync', path => path === '/usr/sbin/lsof' ? installed : exists(path));
    t.after(() => {
      existsMock.mock.restore();
      syncBuiltinESMExports();
    });
    const lsof = mockServers(t, [
      { pid: '123,456', token: 'bbb' }, // lsof -p accepts lists; the parser accepts one PID.
      { pid: 123, port: 40123, token: 'aaa' },
    ]);
    t.mock.method(globalThis, 'fetch', async url => Response.json(
      url.pathname.endsWith('/GetWorkspaceInfos') ? {} : legacyTrajectory('ide-chat'),
    ));
    const result = await parse();
    assert.equal(result.buckets[0]?.inputTokens, 100);
    assert.equal(result.skipped, undefined);
    assert.deepEqual(lsof.mock.calls.map(call => call.arguments.slice(0, 2)), [
      [binary, ['-iTCP', '-sTCP:LISTEN', '-nP', '-a', '-p', '123']],
    ]);
  });
}

test('missing lsof reports why legacy sessions are pending', { skip: process.platform === 'win32' }, async t => {
  legacyFixture(t, [[2, ['one', 'two']]]);
  const lsof = mockServers(t, [{ pid: 123, token: 'aaa' }]);
  lsof.mock.mockImplementation(() => {
    throw Object.assign(new Error('spawnSync ENOENT'), { code: 'ENOENT' });
  });
  const result = await parse();
  assert.equal(result.skipped, true);
  assert.deepEqual(result.warnings, ['antigravity: 找不到系统命令 lsof，旧格式会话未能读取。']);
});

test('partial legacy reads retain available usage and protect the source from pruning', async (t) => {
  legacyFixture(t, [[2, ['available', 'unavailable']]]);
  mockServers(t, [{ pid: 123, port: 40123, token: 'aaa' }]);
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.pathname.endsWith('/GetWorkspaceInfos')) return Response.json({});
    const { cascadeId } = JSON.parse(options.body);
    if (cascadeId === 'unavailable') throw new Error('RPC connection failed');
    return Response.json(legacyTrajectory(cascadeId));
  });
  const result = await parse();
  assert.equal(result.skipped, true);
  assert.equal(result.buckets[0].inputTokens, 100);
  assert.equal(result.sessions.length, 1);
  assert.match(result.warnings[0], /1 个旧格式会话/);
});

test('Windows discovery keeps both App and IDE servers in CIM and legacy WMIC output', () => {
  const app = 'Antigravity/language_server.exe --csrf_token aaa';
  const ide = 'Antigravity IDE/language_server.exe --csrf_token bbb';
  for (const output of [
    `---\nProcessId=123\nCommandLine=${app}\n---\nProcessId=456\nCommandLine=${ide}`,
    `CommandLine=${app}\nProcessId=123\nCommandLine=${ide}\nProcessId=456`,
  ]) {
    assert.deepEqual(parseWinProcessList(output), [{ pid: '123', csrfToken: 'aaa' }, { pid: '456', csrfToken: 'bbb' }]);
  }
});

test('missing configured Antigravity home skips the source to protect upload state', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-antigravity-missing-'));
  const emptyDefault = join(root, 'default-conversations');
  mkdirSync(emptyDefault, { recursive: true });
  const previous = process.env.VIBE_USAGE_ANTIGRAVITY_DIRS;
  process.env.VIBE_USAGE_ANTIGRAVITY_DIRS = emptyDefault;
  try {
    const result = await parse({ extraRoots: [join(root, 'missing')] });
    assert.equal(result.skipped, true);
    assert.deepEqual(result.buckets, []);
    assert.match(result.warnings[0], /额外根目录不可用/);
  } finally {
    if (previous === undefined) delete process.env.VIBE_USAGE_ANTIGRAVITY_DIRS;
    else process.env.VIBE_USAGE_ANTIGRAVITY_DIRS = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test('database failure inside a configured Antigravity home skips the source', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-antigravity-invalid-'));
  const emptyDefault = join(root, 'default-conversations');
  const extraHome = join(root, 'isolated-home');
  const conversationsDir = join(extraHome, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(emptyDefault, { recursive: true });
  mkdirSync(conversationsDir, { recursive: true });
  writeFileSync(join(conversationsDir, 'broken.db'), 'not a sqlite database');

  const previous = process.env.VIBE_USAGE_ANTIGRAVITY_DIRS;
  process.env.VIBE_USAGE_ANTIGRAVITY_DIRS = emptyDefault;
  try {
    const result = await parse({ extraRoots: [extraHome] });
    assert.equal(result.skipped, true);
    assert.deepEqual(result.buckets, []);
    assert.match(result.warnings[0], /额外根目录读取失败/);
  } finally {
    if (previous === undefined) delete process.env.VIBE_USAGE_ANTIGRAVITY_DIRS;
    else process.env.VIBE_USAGE_ANTIGRAVITY_DIRS = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Orca isolated agy sessions are discovered for usage and detection', async t => {
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); }
  catch { return t.skip('node:sqlite unavailable'); }
  const home = mkdtempSync(join(tmpdir(), 'vibe-agy-orca-'));
  // CI sets XDG_CONFIG_HOME; discovery must see the fixture's own Orca root,
  // not the runner's, and the platform default differs on macOS/Windows.
  const envKeys = ['VIBE_USAGE_ANTIGRAVITY_DIRS', 'XDG_CONFIG_HOME', 'ORCA_CONFIG_DIR', 'APPDATA'];
  const previous = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  for (const key of envKeys) delete process.env[key];
  t.after(() => {
    for (const key of envKeys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    rmSync(home, { recursive: true, force: true });
  });

  const sessions = join(orcaConfigDir(home, {}, process.platform), 'agy-sessions');
  const conversations = join(sessions, 'session-hash', 'conversations');
  mkdirSync(conversations, { recursive: true });
  const db = new DatabaseSync(join(conversations, 'cascade.db'));
  try {
    db.exec('CREATE TABLE gen_metadata(idx INTEGER, data BLOB); CREATE TABLE steps(idx INTEGER, metadata BLOB)');
    db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(buildBlob({
      input: 777, totalOutput: 20, seconds: 1783484000, displayName: 'Orca (Neon)',
    }));
    db.prepare('INSERT INTO steps VALUES (?, ?)').run(1, buildStep({ source: 4, seconds: 1783484000 }));
  } finally { db.close(); }

  const result = await parse({ home });
  assert.equal(result.skipped, undefined);
  assert.deepEqual(Object.fromEntries(result.buckets.map(b => [b.model, b.inputTokens])), {
    'Orca (Neon)': 777,
  });
  assert.ok(findAntigravityDataDirs([], home).includes(dirname(conversations)));
  // Quota activity deliberately does not include Orca stores yet: that changes
  // when account-bearing requests are sent to Google, so it is reviewed
  // separately from usage discovery (issue #252, PR #255 review).
  assert.equal(antigravityActivity(home).files, 0);

  // A half-written Orca store is warning-only: it cannot blank the good one.
  mkdirSync(join(sessions, 'broken-hash', 'conversations'), { recursive: true });
  writeFileSync(join(sessions, 'broken-hash', 'conversations', 'broken.db'), 'not sqlite');
  const still = await parse({ home });
  assert.equal(still.skipped, undefined);
  assert.equal(still.buckets[0].inputTokens, 777);
  assert.ok(still.warnings?.some(w => /broken\.db/.test(w)));
});

// A reporter's machine copied 19 GB of unchanged conversations every half hour
// (#325): each store was copied to be read, and a background service on 0.15.22
// and the desktop app on 0.15.25 kept replacing each other's cache entries.
test('unchanged conversations are read once per release, in place, also with two releases taking turns', async t => {
  let sqlite;
  try { sqlite = createRequire(import.meta.url)('node:sqlite'); }
  catch { return t.skip('node:sqlite unavailable'); }
  const { DatabaseSync } = sqlite;
  const root = mkdtempSync(join(tmpdir(), 'vibe-agy-rounds-'));
  const dir = join(root, 'conversations');
  mkdirSync(dir);
  const keys = ['VIBE_USAGE_ANTIGRAVITY_DIRS', 'VIBE_USAGE_CACHE_DIR', 'VIBE_USAGE_PARSER_CACHE_VERSION'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => {
    sqlite.DatabaseSync = DatabaseSync;
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    rmSync(root, { recursive: true, force: true });
  });
  process.env.VIBE_USAGE_ANTIGRAVITY_DIRS = dir;
  process.env.VIBE_USAGE_CACHE_DIR = join(root, 'cache');
  for (let i = 0; i < 3; i += 1) {
    const db = new DatabaseSync(join(dir, `c${i}.db`));
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE steps(idx INTEGER, metadata BLOB); CREATE TABLE gen_metadata(idx INTEGER, data BLOB)');
    db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(buildBlob({
      input: 100, totalOutput: 10, responseId: `R${i}`, seconds: 1783484000, displayName: 'fixture-model',
    }));
    db.close();
  }
  const files = readdirSync(dir).sort();
  assert.deepEqual(files, ['c0.db', 'c1.db', 'c2.db'], 'closed WAL stores');

  let opened = 0;
  sqlite.DatabaseSync = class extends DatabaseSync {
    constructor(...args) {
      if (/c\d\.db/.test(String(args[0]))) opened += 1;
      super(...args);
    }
  };
  const copies = countCopies(t);
  const sync = async (version) => {
    process.env.VIBE_USAGE_PARSER_CACHE_VERSION = version;
    opened = 0;
    const result = await parse();
    assert.equal(result.buckets[0].inputTokens, 300);
    return { result, opened };
  };
  const first = await sync('1.0.0');
  assert.equal(first.opened > 0, true);
  assert.deepEqual(await sync('1.0.0'), { result: first.result, opened: 0 }, 'second round of one release');
  assert.equal((await sync('1.0.1')).opened > 0, true, 'a new release reads everything once');
  for (const version of ['1.0.0', '1.0.1', '1.0.0', '1.0.1']) {
    assert.deepEqual(await sync(version), { result: first.result, opened: 0 }, `${version}, taking turns`);
  }
  assert.deepEqual(copies.stop(), { count: 0, bytes: 0 });
  assert.deepEqual(readdirSync(dir).sort(), files);
});

test('a locked cascade keeps its usage after unlocking and reusing the cache', async t => {
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); }
  catch { return t.skip('node:sqlite unavailable'); }
  const root = mkdtempSync(join(tmpdir(), 'vibe-agy-lock-'));
  const previous = { ...process.env };
  process.env.VIBE_USAGE_ANTIGRAVITY_DIRS = root;
  process.env.VIBE_USAGE_CACHE_DIR = join(root, 'cache');
  const db = new DatabaseSync(join(root, 'cascade.db'));
  try {
    db.exec('CREATE TABLE steps(idx INTEGER, metadata BLOB); CREATE TABLE gen_metadata(idx INTEGER, data BLOB)');
    db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(buildBlob({
      input: 100, totalOutput: 10, seconds: 1783484000, displayName: 'fixture-model',
    }));
    db.exec('BEGIN EXCLUSIVE');
    assert.equal((await parse()).buckets[0]?.inputTokens, 100);
    db.exec('ROLLBACK');
    assert.equal((await parse()).buckets[0]?.inputTokens, 100);
  } finally {
    db.close();
    for (const key of ['VIBE_USAGE_ANTIGRAVITY_DIRS', 'VIBE_USAGE_CACHE_DIR']) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    rmSync(root, { recursive: true, force: true });
  }
});
