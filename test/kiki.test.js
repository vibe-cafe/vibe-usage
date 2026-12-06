import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'vibe-usage-kiki-'));
const kikiRoot = join(root, 'kiki');
const kimiRoot = join(root, 'kimi');
process.env.VIBE_USAGE_KIKI_DIR = kikiRoot;
process.env.VIBE_USAGE_KIMI_CODE_DIR = kimiRoot;
process.env.VIBE_USAGE_KIMI_DIR = join(root, 'legacy');
const { parse, normalizeKikiModel } = await import('../src/parsers/kiki.js');
const { parseCurrentKimiRoots } = await import('../src/parsers/kimi-code.js');
const { parsers } = await import('../src/parsers/index.js');
const { detectInstalledTools } = await import('../src/tools.js');
const { KIKI_SOURCE_ID, resolveKikiRoots, independentKikiRoots, inspectKikiHome } = await import('../src/kiki-roots.js');
const { classifyWarning } = await import('../src/warning-codes.js');
after(() => rmSync(root, { recursive: true, force: true }));

const start = Date.parse('2026-09-01T12:01:00Z');
function usage(model, offset, values = {}) {
  return { type: 'usage.record', time: start + offset, model, usageScope: 'turn',
    usage: { inputOther: 10, output: 2, inputCacheRead: 4, inputCacheCreation: 3, ...values } };
}
function wire(home, agent, records, { session = 'session_1', project = 'project', bucketSlug = 'wd_fallback_abcd' } = {}) {
  const sessionDir = join(home, 'sessions', bucketSlug, session);
  const dir = join(sessionDir, 'agents', agent);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'wire.jsonl'), records.map(JSON.stringify).join('\n') + '\n');
  writeFileSync(join(home, 'session_index.jsonl'), JSON.stringify({ sessionDir, workDir: join(root, project) }) + '\n');
}

test('Kiki roots honor isolation override, KIKI_HOME and platform paths', () => {
  assert.deepEqual(resolveKikiRoots({}, 'win32', 'C:\\Users\\fixture'), ['C:\\Users\\fixture\\.kiki']);
  assert.deepEqual(resolveKikiRoots({}, 'linux', '/home/fixture'), ['/home/fixture/.kiki']);
  assert.deepEqual(resolveKikiRoots({ KIKI_HOME: '/relocated' }), ['/relocated']);
  assert.deepEqual(resolveKikiRoots({ KIKI_HOME: '/ignored', VIBE_USAGE_KIKI_DIR: '/fixture' }), ['/fixture']);
  assert.deepEqual(independentKikiRoots([kikiRoot], [kikiRoot]), []);
});

test('only known prefixes are stripped, including nested routes, without guessing model aliases', () => {
  for (const [original, expected] of [
    ['axon/gpt-6.1-sol', 'gpt-6.1-sol'], ['kimi-code/k3-256k', 'k3-256k'],
    ['axon-message/gemini-3.8-flash', 'gemini-3.8-flash'],
    ['deepseek-v4-flash', 'deepseek-v4-flash'], ['Qwen/Qwen3.8-Flash', 'Qwen/Qwen3.8-Flash'],
    ['axon-message/Qwen/Qwen3.8-Flash', 'Qwen/Qwen3.8-Flash'],
    ['axon-chat/deepseek/deepseek-v4.1-flash', 'deepseek-v4.1-flash'],
    ['other/name', 'other/name'], ['axon/', 'axon/'],
  ]) assert.equal(normalizeKikiModel(original), expected);
  assert.equal(normalizeKikiModel('axon/model', []), 'axon/model');
});

test('Kiki reuses all delta scopes and folds agents into one session with exact counters', async () => {
  wire(kikiRoot, 'main', [
    { type: 'turn.prompt', origin: { kind: 'user' }, time: start, content: 'PRIVATE_CONTENT_SENTINEL' },
    { ...usage('axon/gpt-6.1-sol', 60000), content: 'PRIVATE_CONTENT_SENTINEL' },
    { ...usage('axon/gpt-6.1-sol', 120000), usageScope: 'session' },
    { ...usage('ignored', 0), time: 1e20 },
  ]);
  wire(kikiRoot, 'child', [usage('axon/gpt-6.1-sol', 180000)]);
  const result = await parse();
  assert.equal(result.buckets.length, 1);
  assert.equal(result.buckets[0].source, KIKI_SOURCE_ID);
  assert.equal(result.buckets[0].model, 'gpt-6.1-sol');
  assert.equal(result.buckets[0].project, 'project');
  assert.equal(result.buckets[0].inputTokens, 39);
  assert.equal(result.buckets[0].cachedInputTokens, 12);
  assert.equal(result.buckets[0].outputTokens, 6);
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].userMessageCount, 1);
  assert.ok(!JSON.stringify(result).includes('PRIVATE_CONTENT_SENTINEL'));
  assert.ok(detectInstalledTools().some(tool => tool.name === 'Kiki' && tool.id === 'kiki'));
  assert.equal(detectInstalledTools().filter(tool => tool.id === KIKI_SOURCE_ID).length, 1);
});

test('registry keeps identical Kiki and Kimi bucket coordinates under separate sources', async () => {
  wire(kimiRoot, 'main', [usage('gpt-6.1-sol', 60000)]);
  assert.equal(KIKI_SOURCE_ID, 'kiki');
  const kiki = await parsers.kiki();
  const kimi = await parsers['kimi-code']();
  assert.equal(kiki.buckets[0].source, 'kiki');
  assert.equal(kiki.buckets[0].inputTokens, 39);
  assert.equal(kiki.buckets[0].cachedInputTokens, 12);
  assert.equal(kiki.buckets[0].outputTokens, 6);
  assert.equal(kimi.buckets.length, 1);
  assert.equal(kimi.buckets[0].source, 'kimi-code');
  assert.equal(kimi.buckets[0].inputTokens, 13);
});

test('overlapping physical home is not counted as both Kimi and Kiki', async () => {
  const result = await parse({ excludeRoots: [kikiRoot] });
  assert.deepEqual(result, { buckets: [], sessions: [] });
});

test('shared reader accepts a future independent source without changing token semantics', () => {
  const result = parseCurrentKimiRoots([kikiRoot], { source: 'kiki' });
  assert.ok(result.buckets.every(bucket => bucket.source === 'kiki'));
  assert.ok(result.sessions.every(session => session.source === 'kiki'));
});

test('Opus counters are never repaired heuristically by the generic parser', async () => {
  wire(kikiRoot, 'opus', [usage('anthropic/claude-opus-5-5', 240000,
    { inputOther: 100000, inputCacheRead: 0, inputCacheCreation: 0 })]);
  const result = await parse();
  const opus = result.buckets.find(bucket => bucket.model === 'claude-opus-5-5');
  assert.equal(opus.inputTokens, 100000);
  assert.equal(opus.cachedInputTokens, 0);
});


test('copied wires merge unique deltas but preserve repeated calls within a file', () => {
  const original = join(root, 'original');
  const copy = join(root, 'copy');
  const prompt = { type: 'turn.prompt', origin: { kind: 'user' }, time: start };
  const record = usage('model', 1000);
  wire(original, 'main', [prompt, record, record]);
  wire(copy, 'main', [prompt, record, record, usage('model', 2000)]);
  wire(original, 'child', [record]);
  wire(copy, 'child', [record]);
  const result = parseCurrentKimiRoots([original, copy, original], { source: 'kiki', deduplicateCopies: true });
  assert.equal(result.buckets[0].inputTokens, 52); // 2 repeated + 1 unique main + 1 child
  assert.equal(result.buckets[0].cachedInputTokens, 16);
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].userMessageCount, 1);
  // The opt-in does not change existing Kimi copied-store behavior.
  assert.equal(parseCurrentKimiRoots([original, copy]).buckets[0].inputTokens, 91);
});

test('KIKI_HOME relocation is used by parser and tool detection', async () => {
  const relocated = join(root, 'relocated');
  wire(relocated, 'main', [usage('model', 1000)]);
  const saved = process.env.VIBE_USAGE_KIKI_DIR;
  const savedHome = process.env.KIKI_HOME;
  try {
    delete process.env.VIBE_USAGE_KIKI_DIR;
    process.env.KIKI_HOME = relocated;
    const result = await parsers.kiki();
    assert.equal(result.buckets[0].source, 'kiki');
    assert.equal(result.buckets[0].inputTokens, 13);
    assert.ok(detectInstalledTools().some(t => t.id === 'kiki' && t.name === 'Kiki'));
  } finally {
    process.env.VIBE_USAGE_KIKI_DIR = saved;
    if (savedHome === undefined) delete process.env.KIKI_HOME;
    else process.env.KIKI_HOME = savedHome;
  }
});

test('registry does not collect a Kimi home again when KIKI_HOME points at it', async () => {
  const saved = process.env.VIBE_USAGE_KIKI_DIR;
  try {
    process.env.VIBE_USAGE_KIKI_DIR = kimiRoot;
    assert.deepEqual(await parsers.kiki(), { buckets: [], sessions: [] });
    assert.equal((await parsers['kimi-code']()).buckets[0].inputTokens, 13);
  } finally { process.env.VIBE_USAGE_KIKI_DIR = saved; }
});

test('cached-only usage is retained without inventing input or a TTL', () => {
  const home = join(root, 'cached-only');
  wire(home, 'main', [usage('model', 1000, { inputOther: 0, inputCacheCreation: 0, output: 0, inputCacheRead: 9 })]);
  const result = parseCurrentKimiRoots([home], { source: 'kiki', deduplicateCopies: true });
  assert.equal(result.buckets[0].inputTokens, 0);
  assert.equal(result.buckets[0].outputTokens, 0);
  assert.equal(result.buckets[0].cachedInputTokens, 9);
  assert.equal(result.buckets[0].totalTokens, 0); // shared protocol excludes cache reads
  assert.equal(result.buckets[0].cacheCreation5mTokens, 0);
});

async function withKikiDir(dir, fn) {
  const saved = process.env.VIBE_USAGE_KIKI_DIR;
  process.env.VIBE_USAGE_KIKI_DIR = dir;
  try {
    return await fn();
  } finally {
    process.env.VIBE_USAGE_KIKI_DIR = saved;
  }
}

test('extra Kiki home merges additively with default root and preserves session_index projects', async () => {
  const primary = join(root, 'extra-primary');
  const extra = join(root, 'extra-secondary');
  wire(primary, 'main', [
    { type: 'turn.prompt', origin: { kind: 'user' }, time: start },
    usage('axon/gpt-6.1-sol', 1000, { inputOther: 10, inputCacheCreation: 0, output: 2, inputCacheRead: 0 }),
  ], { session: 'session_primary', project: 'alpha' });
  wire(extra, 'main', [
    { type: 'turn.prompt', origin: { kind: 'user' }, time: start + 5000 },
    usage('axon/gpt-6.1-sol', 6000, { inputOther: 25, inputCacheCreation: 0, output: 5, inputCacheRead: 3 }),
  ], { session: 'session_extra', project: 'beta' });

  const result = await withKikiDir(primary, () => parse({ extraRoots: [extra] }));
  assert.equal(result.skipped, undefined);
  assert.equal(result.buckets.length, 2);
  const byProject = new Map(result.buckets.map(b => [b.project, b]));
  assert.equal(byProject.get('alpha').inputTokens, 10);
  assert.equal(byProject.get('alpha').outputTokens, 2);
  assert.equal(byProject.get('beta').inputTokens, 25);
  assert.equal(byProject.get('beta').outputTokens, 5);
  assert.equal(byProject.get('beta').cachedInputTokens, 3);
  assert.equal(result.sessions.length, 2);
});

test('passing <home>/sessions directly without nested sessions/ is rejected and skipped', async () => {
  const primary = join(root, 'sessions-arg-primary');
  const extra = join(root, 'sessions-arg-extra');
  wire(extra, 'main', [
    { type: 'turn.prompt', origin: { kind: 'user' }, time: start },
    usage('axon/gpt-6.1-sol', 1000, { inputOther: 17, inputCacheCreation: 0, output: 4, inputCacheRead: 0 }),
  ], { session: 'session_direct', project: 'indexed-project', bucketSlug: 'wd_slug_only_1234' });

  const sessionsPath = join(extra, 'sessions');
  const inspected = inspectKikiHome(sessionsPath);
  assert.equal(inspected.ok, false);
  assert.equal(inspected.error, null);

  const result = await withKikiDir(primary, () => parse({ extraRoots: [sessionsPath] }));
  assert.equal(result.skipped, true);
  assert.deepEqual(result.buckets, []);
  assert.deepEqual(result.sessions, []);
  assert.equal(classifyWarning(result.warnings?.[0]), 'extra_root_unavailable');
});

test('a Kiki home named "sessions" works while inner sessions/ exists and skips when inner sessions/ disappears', async () => {
  const primary = join(root, 'named-sessions-primary');
  const namedSessionsHome = join(root, 'named-home-parent', 'sessions');
  const innerSessions = join(namedSessionsHome, 'sessions');
  const movedInner = join(root, 'named-home-parent', 'sessions-moved');
  wire(namedSessionsHome, 'main', [
    { type: 'turn.prompt', origin: { kind: 'user' }, time: start },
    usage('axon/gpt-6.1-sol', 1000, { inputOther: 19, inputCacheCreation: 0, output: 3, inputCacheRead: 0 }),
  ], { session: 'session_named', project: 'named-proj' });

  const present = await withKikiDir(primary, () => parse({ extraRoots: [namedSessionsHome] }));
  assert.equal(present.skipped, undefined);
  assert.equal(present.buckets.length, 1);
  assert.equal(present.buckets[0].project, 'named-proj');
  assert.equal(present.buckets[0].inputTokens, 19);

  renameSync(innerSessions, movedInner);
  try {
    const missing = await withKikiDir(primary, () => parse({ extraRoots: [namedSessionsHome] }));
    assert.equal(missing.skipped, true);
    assert.deepEqual(missing.buckets, []);
    assert.deepEqual(missing.sessions, []);
    assert.equal(classifyWarning(missing.warnings?.[0]), 'extra_root_unavailable');
  } finally {
    renameSync(movedInner, innerSessions);
  }
});

test('duplicate extra roots, symlink aliases, and linked sessions/ directories do not double-count', async () => {
  const primary = join(root, 'dedup-primary');
  const alias = join(root, 'dedup-alias');
  const linkedDefaultHome = join(root, 'dedup-linked-sessions-home');
  wire(primary, 'main', [
    { type: 'turn.prompt', origin: { kind: 'user' }, time: start },
    usage('axon/gpt-6.1-sol', 1000, { inputOther: 11, inputCacheCreation: 0, output: 3, inputCacheRead: 0 }),
  ], { session: 'session_dup', project: 'proj-one' });
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(primary, alias, linkType);
  mkdirSync(linkedDefaultHome, { recursive: true });
  symlinkSync(join(primary, 'sessions'), join(linkedDefaultHome, 'sessions'), linkType);

  const result = await withKikiDir(primary, () => parse({
    extraRoots: [primary, alias, linkedDefaultHome],
  }));
  assert.equal(result.skipped, undefined);
  assert.equal(result.buckets.length, 1);
  assert.equal(result.buckets[0].inputTokens, 11);
  assert.equal(result.buckets[0].outputTokens, 3);
  assert.equal(result.sessions.length, 1);
});

test('copied extra home deduplicates shared records while keeping default attribution and new deltas', async () => {
  const primary = join(root, 'copy-primary');
  const copied = join(root, 'copy-extra');
  const prompt = { type: 'turn.prompt', origin: { kind: 'user' }, time: start };
  const shared = usage('axon/gpt-6.1-sol', 1000, { inputOther: 20, inputCacheCreation: 0, output: 4, inputCacheRead: 0 });
  const fresh = usage('axon/gpt-6.1-sol', 2000, { inputOther: 7, inputCacheCreation: 0, output: 1, inputCacheRead: 0 });
  wire(primary, 'main', [prompt, shared], { session: 'session_shared', project: 'primary-proj' });
  wire(copied, 'main', [prompt, shared, fresh], { session: 'session_shared', project: 'copied-proj' });

  const result = await withKikiDir(primary, () => parse({ extraRoots: [copied] }));
  assert.equal(result.skipped, undefined);
  assert.equal(result.buckets.length, 1);
  assert.equal(result.buckets[0].project, 'primary-proj');
  assert.equal(result.buckets[0].inputTokens, 27);
  assert.equal(result.buckets[0].outputTokens, 5);
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].userMessageCount, 1);
});

test('extra Kiki root pointing at Kimi Code home or linking its sessions/ is excluded and not detected', async () => {
  const absentDefault = join(root, 'no-default-for-kimi-overlap');
  const linkedKimiHome = join(root, 'linked-kimi-sessions-home');
  mkdirSync(linkedKimiHome, { recursive: true });
  symlinkSync(
    join(kimiRoot, 'sessions'),
    join(linkedKimiHome, 'sessions'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );

  for (const extraRoot of [kimiRoot, linkedKimiHome]) {
    const result = await withKikiDir(absentDefault, () => parse({ extraRoots: [extraRoot] }));
    assert.deepEqual(result, { buckets: [], sessions: [] });
    const detected = await withKikiDir(absentDefault, () => detectInstalledTools({
      extraRoots: { kiki: [extraRoot] },
    }));
    assert.equal(detected.some(t => t.id === KIKI_SOURCE_ID), false);
  }
});

test('unreadable session_index.jsonl skips root instead of emitting fallback project buckets', async () => {
  const primary = join(root, 'bad-index-primary');
  const extra = join(root, 'bad-index-extra');
  const sessionDir = join(extra, 'sessions', 'wd_fallback_abcd', 'session_bad_idx');
  const agentDir = join(sessionDir, 'agents', 'main');
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, 'wire.jsonl'), `${JSON.stringify(usage('axon/gpt-6.1-sol', 1000))}\n`);
  // A directory at session_index.jsonl triggers a deterministic non-ENOENT read
  // error across POSIX and Windows.
  mkdirSync(join(extra, 'session_index.jsonl'), { recursive: true });

  const viaExtra = await withKikiDir(primary, () => parse({ extraRoots: [extra] }));
  assert.equal(viaExtra.skipped, true);
  assert.deepEqual(viaExtra.buckets, []);
  assert.deepEqual(viaExtra.sessions, []);
  assert.equal(viaExtra.warnings.length, 1);
  assert.equal(classifyWarning(viaExtra.warnings[0]), 'extra_root_read_failed');

  const viaSharedReader = parseCurrentKimiRoots([extra], { source: KIKI_SOURCE_ID, deduplicateCopies: true });
  assert.equal(viaSharedReader.skipped, true);
  assert.deepEqual(viaSharedReader.buckets, []);
  assert.deepEqual(viaSharedReader.sessions, []);
  assert.equal(viaSharedReader.warnings.length, 1);
  assert.equal(classifyWarning(viaSharedReader.warnings[0]), 'read_failed');
});

test('unreadable default root session_index.jsonl suppresses copied extra-root re-attribution', async () => {
  const primary = join(root, 'bad-default-index-primary');
  const backup = join(root, 'bad-default-index-backup');
  const prompt = { type: 'turn.prompt', origin: { kind: 'user' }, time: start };
  const record = usage('axon/gpt-6.1-sol', 1000, { inputOther: 12, inputCacheCreation: 0, output: 2, inputCacheRead: 0 });
  const primarySessionDir = join(primary, 'sessions', 'wd_fallback_abcd', 'session_reattrib');
  mkdirSync(join(primarySessionDir, 'agents', 'main'), { recursive: true });
  writeFileSync(join(primarySessionDir, 'agents', 'main', 'wire.jsonl'), [prompt, record].map(JSON.stringify).join('\n') + '\n');
  mkdirSync(join(primary, 'session_index.jsonl'), { recursive: true });
  wire(backup, 'main', [prompt, record], { session: 'session_reattrib', project: 'backup-proj' });

  const result = await withKikiDir(primary, () => parse({ extraRoots: [backup] }));
  assert.equal(result.skipped, true);
  assert.deepEqual(result.buckets, []);
  assert.deepEqual(result.sessions, []);
  assert.equal(result.warnings?.length, 1);
  assert.equal(classifyWarning(result.warnings[0]), 'read_failed');
});

test('independentKikiRoots compares home and sessions identities separately without dropping nested homes', async () => {
  const outerHome = join(root, 'nested-home-outer');
  const nestedHome = join(outerHome, 'sessions');
  wire(outerHome, 'main', [
    { type: 'turn.prompt', origin: { kind: 'user' }, time: start },
    usage('axon/gpt-6.1-sol', 1000, { inputOther: 14, inputCacheCreation: 0, output: 2, inputCacheRead: 0 }),
  ], { session: 'session_outer', project: 'outer-proj' });
  wire(nestedHome, 'main', [
    { type: 'turn.prompt', origin: { kind: 'user' }, time: start + 5000 },
    usage('axon/gpt-6.1-sol', 6000, { inputOther: 16, inputCacheCreation: 0, output: 3, inputCacheRead: 0 }),
  ], { session: 'session_nested', project: 'nested-proj' });

  assert.equal(independentKikiRoots([], [outerHome, nestedHome]).length, 2);
  const result = await withKikiDir(outerHome, () => parse({ extraRoots: [nestedHome] }));
  assert.equal(result.skipped, undefined);
  const byProject = new Map(result.buckets.map(b => [b.project, b]));
  assert.equal(byProject.get('outer-proj')?.inputTokens, 14);
  assert.equal(byProject.get('nested-proj')?.inputTokens, 16);
});

test('missing or invalid extra Kiki root skips sync with extra_root_unavailable warning', async () => {
  const primary = join(root, 'skip-primary');
  const emptyDir = join(root, 'not-a-kiki-home');
  const regularFile = join(root, 'sessions-file');
  mkdirSync(emptyDir, { recursive: true });
  writeFileSync(regularFile, 'not a dir\n');
  wire(primary, 'main', [usage('axon/gpt-6.1-sol', 1000)]);

  for (const invalid of [join(root, 'missing-kiki-home'), emptyDir, regularFile]) {
    const result = await withKikiDir(primary, () => parse({ extraRoots: [invalid] }));
    assert.equal(result.skipped, true);
    assert.deepEqual(result.buckets, []);
    assert.deepEqual(result.sessions, []);
    assert.equal(result.warnings.length, 1);
    assert.equal(classifyWarning(result.warnings[0]), 'extra_root_unavailable');
  }
});

test('unreadable extra Kiki root or session_index.jsonl skips sync with read failure warning', {
  skip: process.platform === 'win32'
    ? 'POSIX chmod fixture: Windows needs an ACL denial test'
    : process.getuid?.() === 0 && 'POSIX root bypasses chmod denial; run as an unprivileged user',
}, async () => {
  const primary = join(root, 'unreadable-primary');
  const lockedHome = join(root, 'locked-kiki-home');
  const lockedSessions = join(lockedHome, 'sessions');
  wire(primary, 'main', [usage('axon/gpt-6.1-sol', 1000)]);
  mkdirSync(lockedSessions, { recursive: true });

  chmodSync(lockedSessions, 0o000);
  try {
    const byHome = await withKikiDir(primary, () => parse({ extraRoots: [lockedHome] }));
    assert.equal(byHome.skipped, true);
    assert.deepEqual(byHome.buckets, []);
    assert.deepEqual(byHome.sessions, []);
    assert.equal(classifyWarning(byHome.warnings?.[0]), 'extra_root_read_failed');
  } finally {
    chmodSync(lockedSessions, 0o755);
  }

  const lockedIndexHome = join(root, 'locked-index-kiki-home');
  wire(lockedIndexHome, 'main', [usage('axon/gpt-6.1-sol', 1000)], { project: 'real-project' });
  const indexPath = join(lockedIndexHome, 'session_index.jsonl');
  chmodSync(indexPath, 0o000);
  try {
    const byExtra = await withKikiDir(primary, () => parse({ extraRoots: [lockedIndexHome] }));
    assert.equal(byExtra.skipped, true);
    assert.deepEqual(byExtra.buckets, []);
    assert.deepEqual(byExtra.sessions, []);
    assert.equal(classifyWarning(byExtra.warnings?.[0]), 'extra_root_read_failed');

    const byReader = parseCurrentKimiRoots([lockedIndexHome], { source: KIKI_SOURCE_ID, deduplicateCopies: true });
    assert.equal(byReader.skipped, true);
    assert.deepEqual(byReader.buckets, []);
    assert.deepEqual(byReader.sessions, []);
    assert.equal(classifyWarning(byReader.warnings?.[0]), 'read_failed');
  } finally {
    chmodSync(indexPath, 0o644);
  }
});

test('detectInstalledTools finds Kiki from extra roots when default root is absent and ignores missing extra roots', async () => {
  const absentDefault = join(root, 'absent-default-kiki');
  const extraHome = join(root, 'detect-extra-kiki');
  mkdirSync(join(extraHome, 'sessions'), { recursive: true });

  await withKikiDir(absentDefault, () => {
    assert.equal(detectInstalledTools().some(t => t.id === KIKI_SOURCE_ID), false);
    assert.equal(
      detectInstalledTools({ extraRoots: { kiki: [join(root, 'missing-kiki')] } })
        .some(t => t.id === KIKI_SOURCE_ID),
      false,
    );
    assert.equal(
      detectInstalledTools({ extraRoots: { kiki: [join(extraHome, 'sessions')] } })
        .some(t => t.id === KIKI_SOURCE_ID),
      false,
    );
    assert.equal(
      detectInstalledTools({ extraRoots: { kiki: [extraHome] } })
        .some(t => t.id === KIKI_SOURCE_ID && t.name === 'Kiki'),
      true,
    );
  });
});
