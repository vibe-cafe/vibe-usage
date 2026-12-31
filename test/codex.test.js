import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { parse } from '../src/parsers/codex.js';
import { CODEX_PARSER_ALGORITHM_VERSION, codexCacheDir, fileSignature } from '../src/parsers/codex-cache.js';
import { createMagpieContext } from '../src/parsers/magpie.js';

const previousCindyDirs = process.env.VIBE_USAGE_CINDY_DIRS;
process.env.VIBE_USAGE_CINDY_DIRS = join(tmpdir(), 'vibe-usage-cindy-disabled');
test.after(() => {
  if (previousCindyDirs === undefined) delete process.env.VIBE_USAGE_CINDY_DIRS;
  else process.env.VIBE_USAGE_CINDY_DIRS = previousCindyDirs;
});

function sessionMeta(timestamp, id, extra = {}) {
  const { metaTimestamp = timestamp, ...payloadExtra } = extra;
  return {
    timestamp,
    type: 'session_meta',
    payload: { id, cwd: '/Users/x/proj', timestamp: metaTimestamp, ...payloadExtra },
  };
}

function taskStarted(timestamp, startedAt, type = 'task_started') {
  return {
    timestamp,
    type: 'event_msg',
    payload: { type, ...(startedAt == null ? {} : { started_at: startedAt }) },
  };
}

function eventMsg(timestamp, type) {
  return { timestamp, type: 'event_msg', payload: { type } };
}

function usage(input, cached, output, reasoning) {
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
    total_tokens: input + output,
  };
}

function tokenCount(timestamp, last, cumulativeTotal) {
  return {
    timestamp,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        model: 'gpt-5.2',
        total_token_usage: { total_tokens: cumulativeTotal },
        last_token_usage: last,
        model_context_window: 258400,
      },
    },
  };
}

function tokenCountInfo(timestamp, info, rateLimits) {
  return {
    timestamp,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info,
      ...(rateLimits ? { rate_limits: rateLimits } : {}),
    },
  };
}

function threadSettingsApplied(timestamp, model, serviceTier) {
  return {
    timestamp,
    type: 'event_msg',
    payload: {
      type: 'thread_settings_applied',
      thread_settings: { model, service_tier: serviceTier },
    },
  };
}

/**
 * Give the n-th file of a fixture a modification time of its own. Fixture
 * files of the same size written in one clock tick differ only by file id, and
 * Windows ids can be above 2^53, where two neighbours read as the same number:
 * the parser then takes them for hard links of one rollout (#295). In the past,
 * because Windows stamps an append up to 16 ms behind `Date.now()`, and a file
 * that got older is read as a whole.
 */
function setOwnMtime(path, n) {
  const mtime = new Date(Date.now() - (n + 1) * 1000);
  utimesSync(path, mtime, mtime);
}

/** Write fixture rollouts under a temp CODEX_HOME and run the parser. */
async function parseFixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-codex-test-'));
  const dir = join(root, 'sessions', '2026', '07', '10');
  mkdirSync(dir, { recursive: true });
  for (const [i, [name, value]] of Object.entries(files).entries()) {
    const spec = Array.isArray(value) ? { records: value } : value;
    const targetDir = spec.archived
      ? join(root, 'archived_sessions')
      : dir;
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(
      join(targetDir, name),
      spec.records.map((r) => typeof r === 'string' ? r : JSON.stringify(r)).join('\n') + '\n'
    );
    setOwnMtime(join(targetDir, name), i);
  }
  const prevHome = process.env.CODEX_HOME;
  const prevCacheDir = process.env.VIBE_USAGE_CACHE_DIR;
  process.env.CODEX_HOME = root;
  process.env.VIBE_USAGE_CACHE_DIR = join(root, 'cache');
  try {
    return await parse();
  } finally {
    if (prevHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevHome;
    if (prevCacheDir === undefined) delete process.env.VIBE_USAGE_CACHE_DIR;
    else process.env.VIBE_USAGE_CACHE_DIR = prevCacheDir;
    rmSync(root, { recursive: true, force: true });
  }
}

function createPersistentFixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-codex-cache-test-'));
  const dir = join(root, 'sessions', '2026', '07', '10');
  mkdirSync(dir, { recursive: true });
  for (const [i, [name, records]] of Object.entries(files).entries()) {
    writeFileSync(join(dir, name), records.map(JSON.stringify).join('\n') + '\n');
    setOwnMtime(join(dir, name), i);
  }
  return { root, dir, cacheDir: join(root, 'cache') };
}

async function withCodexEnv(fixture, fn) {
  const prevHome = process.env.CODEX_HOME;
  const prevCacheDir = process.env.VIBE_USAGE_CACHE_DIR;
  const prevBudget = process.env.VIBE_USAGE_CODEX_WORK_BUDGET_MS;
  const prevCacheEnabled = process.env.VIBE_USAGE_CODEX_CACHE;
  process.env.CODEX_HOME = fixture.root;
  process.env.VIBE_USAGE_CACHE_DIR = fixture.cacheDir;
  try {
    return await fn();
  } finally {
    if (prevHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevHome;
    if (prevCacheDir === undefined) delete process.env.VIBE_USAGE_CACHE_DIR;
    else process.env.VIBE_USAGE_CACHE_DIR = prevCacheDir;
    if (prevBudget === undefined) delete process.env.VIBE_USAGE_CODEX_WORK_BUDGET_MS;
    else process.env.VIBE_USAGE_CODEX_WORK_BUDGET_MS = prevBudget;
    if (prevCacheEnabled === undefined) delete process.env.VIBE_USAGE_CODEX_CACHE;
    else process.env.VIBE_USAGE_CODEX_CACHE = prevCacheEnabled;
  }
}

async function parseMultipleHomes(primaryFiles, extraFiles, extraOverride) {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-codex-multi-home-'));
  const primary = join(root, 'primary');
  const extra = join(root, 'extra');
  const writeFiles = (home, files) => {
    const dir = join(home, 'sessions', '2026', '07', '10');
    mkdirSync(dir, { recursive: true });
    for (const [name, records] of Object.entries(files)) {
      writeFileSync(join(dir, name), records.map(JSON.stringify).join('\n') + '\n');
    }
  };
  writeFiles(primary, primaryFiles);
  writeFiles(extra, extraFiles);

  const previousHome = process.env.CODEX_HOME;
  const previousCache = process.env.VIBE_USAGE_CACHE_DIR;
  process.env.CODEX_HOME = primary;
  process.env.VIBE_USAGE_CACHE_DIR = join(root, 'cache');
  try {
    return await parse({ codexExtraHome: extraOverride ?? extra });
  } finally {
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
    if (previousCache === undefined) delete process.env.VIBE_USAGE_CACHE_DIR;
    else process.env.VIBE_USAGE_CACHE_DIR = previousCache;
    rmSync(root, { recursive: true, force: true });
  }
}

function sumBuckets(buckets) {
  return buckets.reduce(
    (acc, b) => ({
      input: acc.input + b.inputTokens,
      output: acc.output + b.outputTokens,
      cached: acc.cached + b.cachedInputTokens,
      reasoning: acc.reasoning + b.reasoningOutputTokens,
    }),
    { input: 0, output: 0, cached: 0, reasoning: 0 }
  );
}

function epochSeconds(iso) {
  return Math.floor(Date.parse(iso) / 1000);
}

test('sub-agent rollout skips inherited parent history before its own task_started', async () => {
  const t = '2026-07-10T08:00:55.000Z';
  const { buckets, sessions } = await parseFixture({
    'rollout-sub.jsonl': [
      sessionMeta(t, 'sub-1', {
        parent_thread_id: 'parent-1',
        thread_source: 'subagent',
        source: { subagent: { thread_spawn: { parent_thread_id: 'parent-1' } } },
      }),
      // Inherited parent history, re-stamped at spawn time. Already counted
      // from the parent's own rollout — must not count again here.
      eventMsg(t, 'user_message'),
      eventMsg(t, 'agent_message'),
      tokenCount(t, usage(100000, 90000, 5000, 1000), 1000000),
      tokenCount(t, usage(200000, 180000, 6000, 1500), 2000000),
      tokenCount(t, usage(300000, 270000, 7000, 2000), 3000000),
      // The sub-agent's own work starts here.
      taskStarted('2026-07-10T08:00:56.000Z'),
      tokenCount('2026-07-10T08:01:10.000Z', usage(1000, 800, 100, 20), 1100),
      tokenCount('2026-07-10T08:02:30.000Z', usage(2000, 1600, 200, 40), 3300),
    ],
  });

  assert.deepEqual(sumBuckets(buckets), {
    input: (1000 - 800) + (2000 - 1600),
    output: (100 - 20) + (200 - 40),
    cached: 800 + 1600,
    reasoning: 20 + 40,
  });

  // Session stats reflect only the sub-agent's own conversation:
  // session_meta + task_started + 2 token_counts.
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].messageCount, 4);
  assert.equal(sessions[0].userMessageCount, 1);
});

test('double-meta sub-agent keeps child identity and skips copied parent tasks and tokens', async () => {
  const parentStart = '2026-07-10T08:00:00.000Z';
  const spawn = '2026-07-10T08:10:10.800Z';
  const ownStart = '2026-07-10T08:10:13.000Z';
  const { buckets, sessions } = await parseFixture({
    'rollout-parent.jsonl': [
      sessionMeta(parentStart, 'parent-1', { cwd: '/Users/x/parent-project' }),
      taskStarted(parentStart, epochSeconds(parentStart)),
      tokenCount('2026-07-10T08:01:00.000Z', usage(100, 0, 10, 0), 110),
      tokenCount('2026-07-10T08:09:00.000Z', usage(200, 0, 20, 0), 330),
      // The parent starts another task in the same rounded second as the
      // child spawn, then continues producing usage after the spawn.
      taskStarted('2026-07-10T08:10:10.100Z', epochSeconds(spawn)),
      tokenCount('2026-07-10T08:11:00.000Z', usage(300, 0, 30, 0), 660),
    ],
    'rollout-child.jsonl': [
      sessionMeta(spawn, 'child-1', {
        cwd: '/Users/x/child-project',
        forked_from_id: 'parent-1',
        parent_thread_id: 'parent-1',
        thread_source: 'subagent',
        source: { subagent: { thread_spawn: { parent_thread_id: 'parent-1' } } },
      }),
      // Real Codex Desktop layout: the copied parent session_meta and parent
      // tasks are present before the child's own task_started.
      sessionMeta(spawn, 'parent-1', {
        cwd: '/Users/x/parent-project',
        metaTimestamp: parentStart,
        thread_source: 'user',
      }),
      taskStarted(spawn, epochSeconds(parentStart)),
      tokenCount(spawn, usage(100, 0, 10, 0), 110),
      tokenCount(spawn, usage(200, 0, 20, 0), 330),
      // Copied parent task happens to match the spawn second. The later match
      // is the child's actual boundary and must win.
      taskStarted(spawn, epochSeconds(spawn)),
      taskStarted(ownStart, epochSeconds(ownStart), 'turn_started'),
      tokenCount('2026-07-10T08:10:20.000Z', usage(5, 0, 3, 0), 338),
    ],
  });

  // Parent usage is counted once (including its post-spawn work); only the
  // child's own final token_count is added from the child rollout.
  assert.deepEqual(sumBuckets(buckets), { input: 605, output: 63, cached: 0, reasoning: 0 });
  assert.equal(sessions.length, 2);
  assert.deepEqual(sessions.map(s => s.project).sort(), ['child-project', 'parent-project']);
  const child = sessions.find(s => s.project === 'child-project');
  assert.equal(child.messageCount, 3); // child meta + own task_started + own token_count
  assert.equal(child.userMessageCount, 1);
});

test('ordinary fork skips parent raw tokens only up to fork time', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const tf = '2026-07-10T08:30:00.000Z';
  const malformed = eventMsg(null, 'token_count');
  const copiedMalformed = eventMsg(null, 'token_count');
  const { buckets } = await parseFixture({
    'rollout-parent.jsonl': [
      sessionMeta(t, 'parent-1'),
      tokenCount('2026-07-10T08:05:00.000Z', usage(10, 0, 1, 0), 11),
      malformed, // raw ordinal with no info still belongs to the replay prefix
      tokenCount('2026-07-10T08:20:00.000Z', usage(20, 0, 2, 0), 33),
      // Parent keeps running after the fork; this record was never copied.
      tokenCount('2026-07-10T08:40:00.000Z', usage(30, 0, 3, 0), 66),
    ],
    'rollout-fork.jsonl': [
      sessionMeta(tf, 'fork-1', { forked_from_id: 'parent-1' }),
      tokenCount(tf, usage(10, 0, 1, 0), 11),
      copiedMalformed,
      tokenCount(tf, usage(20, 0, 2, 0), 33),
      tokenCount('2026-07-10T08:31:00.000Z', usage(5, 0, 3, 0), 41),
    ],
  });

  assert.deepEqual(sumBuckets(buckets), { input: 65, output: 9, cached: 0, reasoning: 0 });
});

test('last-N-turn fork matches a replayed parent suffix without dropping child usage', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const tf = '2026-07-10T08:30:00.000Z';
  const { buckets } = await parseFixture({
    'rollout-parent.jsonl': [
      sessionMeta(t, 'parent-1'),
      tokenCount('2026-07-10T08:05:00.000Z', usage(10, 0, 1, 0), 11),
      tokenCount('2026-07-10T08:10:00.000Z', usage(20, 0, 2, 0), 33),
      tokenCount('2026-07-10T08:15:00.000Z', usage(30, 0, 3, 0), 66),
      tokenCount('2026-07-10T08:20:00.000Z', usage(40, 0, 4, 0), 110),
    ],
    'rollout-fork.jsonl': [
      sessionMeta(tf, 'fork-1', { forked_from_id: 'parent-1' }),
      // Current Codex can retain only the last N turns. These are a suffix of
      // the parent history, not the prefix assumed by the old count heuristic.
      tokenCount(tf, usage(30, 0, 3, 0), 66),
      tokenCount(tf, usage(40, 0, 4, 0), 110),
      tokenCount('2026-07-10T08:31:00.000Z', usage(5, 0, 5, 0), 120),
    ],
  });

  assert.deepEqual(sumBuckets(buckets), { input: 105, output: 15, cached: 0, reasoning: 0 });
});

test('last-N-turn sub-agent finds a delayed own task after the matched replay suffix', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const spawn = '2026-07-10T08:30:00.800Z';
  const ownStart = '2026-07-10T08:30:20.000Z';
  const { buckets, sessions } = await parseFixture({
    'rollout-parent.jsonl': [
      sessionMeta(t, 'parent-1'),
      taskStarted(t, epochSeconds(t)),
      tokenCount('2026-07-10T08:05:00.000Z', usage(10, 0, 1, 0), 11),
      taskStarted('2026-07-10T08:10:00.000Z', epochSeconds('2026-07-10T08:10:00.000Z')),
      tokenCount('2026-07-10T08:15:00.000Z', usage(20, 0, 2, 0), 33),
    ],
    'rollout-child.jsonl': [
      sessionMeta(spawn, 'child-1', {
        forked_from_id: 'parent-1',
        parent_thread_id: 'parent-1',
        thread_source: 'subagent',
      }),
      // A last-turn suffix has no copied parent session_meta.
      taskStarted(spawn, epochSeconds('2026-07-10T08:10:00.000Z')),
      tokenCount(spawn, usage(20, 0, 2, 0), 33),
      // Startup can exceed the old fixed five-second matching window.
      taskStarted(ownStart, epochSeconds(ownStart)),
      tokenCount('2026-07-10T08:30:25.000Z', usage(5, 0, 3, 0), 41),
    ],
  });

  assert.deepEqual(sumBuckets(buckets), { input: 35, output: 6, cached: 0, reasoning: 0 });
  assert.equal(sessions.length, 2);
  const child = sessions.find(session => session.firstMessageAt === spawn);
  assert.ok(child);
  assert.equal(child.messageCount, 3);
});

test('in-progress sub-agent replay does not count a partial parent snapshot', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const spawn = '2026-07-10T08:30:00.000Z';
  const parentRecords = [
    sessionMeta(t, 'parent-1'),
    tokenCount('2026-07-10T08:05:00.000Z', usage(10, 0, 1, 0), 11),
    tokenCount('2026-07-10T08:10:00.000Z', usage(20, 0, 2, 0), 33),
    tokenCount('2026-07-10T08:15:00.000Z', usage(30, 0, 3, 0), 66),
  ];
  const childMeta = sessionMeta(spawn, 'child-1', {
    parent_thread_id: 'parent-1',
    thread_source: 'subagent',
  });

  // Codex writes the copied parent block before the child's own task. A sync
  // can catch that append halfway through, when the child prefix is an exact
  // interior slice of the parent but has not reached the parent snapshot end.
  const partial = await parseFixture({
    'rollout-parent.jsonl': parentRecords,
    'rollout-child.jsonl': [childMeta, parentRecords[1], parentRecords[2]],
  });

  const complete = await parseFixture({
    'rollout-parent.jsonl': parentRecords,
    'rollout-child.jsonl': [
      childMeta,
      ...parentRecords.slice(1),
      taskStarted('2026-07-10T08:30:01.000Z', epochSeconds('2026-07-10T08:30:01.000Z')),
      tokenCount('2026-07-10T08:30:05.000Z', usage(5, 0, 5, 0), 76),
    ],
  });

  assert.deepEqual(sumBuckets(partial.buckets), { input: 60, output: 6, cached: 0, reasoning: 0 });
  assert.deepEqual(sumBuckets(complete.buckets), { input: 65, output: 11, cached: 0, reasoning: 0 });
});

test('copied task boundaries inside a partial sub-agent replay stay inherited', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const secondTurn = '2026-07-10T08:10:00.000Z';
  const spawn = '2026-07-10T08:30:00.000Z';
  const firstToken = tokenCount('2026-07-10T08:05:00.000Z', usage(10, 0, 1, 0), 11);
  const secondToken = tokenCount('2026-07-10T08:15:00.000Z', usage(20, 0, 2, 0), 33);
  const finalToken = tokenCount('2026-07-10T08:20:00.000Z', usage(30, 0, 3, 0), 66);
  const { buckets } = await parseFixture({
    'rollout-parent.jsonl': [
      sessionMeta(t, 'parent-1'),
      taskStarted(t, epochSeconds(t)),
      firstToken,
      taskStarted(secondTurn, epochSeconds(secondTurn)),
      secondToken,
      finalToken,
    ],
    'rollout-child.jsonl': [
      sessionMeta(spawn, 'child-1', {
        parent_thread_id: 'parent-1',
        thread_source: 'subagent',
      }),
      // Single-meta Last-N rollouts can copy parent task markers too. The
      // legacy first-task fallback must not expose the copied tokens that
      // follow this parent boundary while the replay is still incomplete.
      taskStarted(spawn, epochSeconds(t)),
      firstToken,
      taskStarted(spawn, epochSeconds(secondTurn)),
      secondToken,
    ],
  });

  assert.deepEqual(sumBuckets(buckets), { input: 60, output: 6, cached: 0, reasoning: 0 });
});

test('live rollout appends are deferred to the next stable parser snapshot', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-codex-live-test-'));
  const dir = join(root, 'sessions', '2026', '07', '10');
  mkdirSync(dir, { recursive: true });

  const t = '2026-07-10T08:00:00.000Z';
  const spawn = '2026-07-10T08:30:00.000Z';
  const parentTokens = [
    tokenCount('2026-07-10T08:05:00.000Z', usage(10, 0, 1, 0), 11),
    tokenCount('2026-07-10T08:10:00.000Z', usage(20, 0, 2, 0), 33),
    tokenCount('2026-07-10T08:15:00.000Z', usage(30, 0, 3, 0), 66),
  ];
  const parentPath = join(dir, 'rollout-parent.jsonl');
  const childPath = join(dir, 'rollout-child.jsonl');
  writeFileSync(
    parentPath,
    [sessionMeta(t, 'parent-1'), ...parentTokens].map(JSON.stringify).join('\n') + '\n'
  );
  writeFileSync(
    childPath,
    [
      sessionMeta(spawn, 'child-1', {
        parent_thread_id: 'parent-1',
        thread_source: 'subagent',
      }),
      parentTokens[0],
      parentTokens[1],
    ].map(JSON.stringify).join('\n') + '\n'
  );

  const prevHome = process.env.CODEX_HOME;
  const prevCacheDir = process.env.VIBE_USAGE_CACHE_DIR;
  process.env.CODEX_HOME = root;
  process.env.VIBE_USAGE_CACHE_DIR = join(root, 'cache');
  try {
    // parse() captures every rollout's byte size before its first asynchronous
    // read. Appending immediately afterward must not leak new records into its
    // second pass; they belong to the next sync's snapshot.
    const firstParse = parse();
    appendFileSync(
      childPath,
      [
        parentTokens[2],
        taskStarted('2026-07-10T08:30:01.000Z', epochSeconds('2026-07-10T08:30:01.000Z')),
        tokenCount('2026-07-10T08:30:05.000Z', usage(5, 0, 5, 0), 76),
      ].map(JSON.stringify).join('\n') + '\n'
    );

    const partial = await firstParse;
    const complete = await parse();
    assert.deepEqual(sumBuckets(partial.buckets), { input: 60, output: 6, cached: 0, reasoning: 0 });
    assert.deepEqual(sumBuckets(complete.buckets), { input: 65, output: 11, cached: 0, reasoning: 0 });
  } finally {
    if (prevHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevHome;
    if (prevCacheDir === undefined) delete process.env.VIBE_USAGE_CACHE_DIR;
    else process.env.VIBE_USAGE_CACHE_DIR = prevCacheDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('unmatched sub-agent usage without a task boundary is still counted', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const spawn = '2026-07-10T08:30:00.000Z';
  const { buckets } = await parseFixture({
    'rollout-parent.jsonl': [
      sessionMeta(t, 'parent-1'),
      tokenCount(t, usage(10, 0, 1, 0), 11),
    ],
    'rollout-child.jsonl': [
      sessionMeta(spawn, 'child-1', {
        parent_thread_id: 'parent-1',
        thread_source: 'subagent',
      }),
      tokenCount(spawn, usage(7, 0, 4, 0), 22),
    ],
  });

  // Partial-replay protection is exact: unrelated child payloads retain the
  // existing fail-open behavior even without a task_started marker.
  assert.deepEqual(sumBuckets(buckets), { input: 17, output: 5, cached: 0, reasoning: 0 });
});

test('unmatched fork payloads are counted instead of over-skipping by parent length', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const tf = '2026-07-10T08:30:00.000Z';
  const { buckets } = await parseFixture({
    'rollout-parent.jsonl': [
      sessionMeta(t, 'parent-1'),
      tokenCount(t, usage(10, 0, 1, 0), 11),
      tokenCount(t, usage(20, 0, 2, 0), 33),
    ],
    'rollout-fork.jsonl': [
      sessionMeta(tf, 'fork-1', { forked_from_id: 'parent-1' }),
      tokenCount(tf, usage(7, 0, 4, 0), 11),
    ],
  });

  assert.deepEqual(sumBuckets(buckets), { input: 37, output: 7, cached: 0, reasoning: 0 });
});

test('fork matching rejects an interior parent token that is not the snapshot suffix', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const tf = '2026-07-10T08:30:00.000Z';
  const repeated = tokenCount(tf, usage(10, 0, 1, 0), 11);
  const { buckets } = await parseFixture({
    'rollout-parent.jsonl': [
      sessionMeta(t, 'parent-1'),
      tokenCount(t, usage(10, 0, 1, 0), 11),
      tokenCount('2026-07-10T08:10:00.000Z', usage(20, 0, 2, 0), 33),
    ],
    'rollout-fork.jsonl': [
      sessionMeta(tf, 'fork-1', { forked_from_id: 'parent-1' }),
      repeated,
    ],
  });

  // A LastNTurns snapshot always reaches the parent's current end, so the
  // repeated first parent payload alone is not sufficient replay evidence.
  assert.deepEqual(sumBuckets(buckets), { input: 40, output: 4, cached: 0, reasoning: 0 });
});

test('replayed cumulative totals advance the fallback baseline', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const firstTotal = usage(100, 0, 10, 0);
  const nextTotal = usage(150, 0, 20, 0);
  const { buckets } = await parseFixture({
    'rollout-sub.jsonl': [
      sessionMeta(t, 'sub-1', { thread_source: 'subagent', parent_thread_id: 'missing-parent' }),
      // A malformed timestamp must not prevent this copied cumulative record
      // from advancing the fallback baseline.
      tokenCountInfo(null, {
        model: 'gpt-5.2',
        total_token_usage: firstTotal,
        last_token_usage: firstTotal,
      }),
      taskStarted('2026-07-10T08:00:01.000Z'),
      tokenCountInfo('2026-07-10T08:00:02.000Z', {
        model: 'gpt-5.2',
        total_token_usage: nextTotal,
      }),
    ],
  });

  assert.deepEqual(sumBuckets(buckets), { input: 50, output: 10, cached: 0, reasoning: 0 });
});

test('cumulative-only counter reset starts a fresh non-negative baseline', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const { buckets } = await parseFixture({
    'rollout-a.jsonl': [
      sessionMeta(t, 'a-1'),
      tokenCountInfo(t, {
        model: 'gpt-5.2',
        total_token_usage: usage(100, 0, 10, 0),
      }),
      tokenCountInfo('2026-07-10T08:05:00.000Z', {
        model: 'gpt-5.2',
        total_token_usage: usage(20, 0, 2, 0),
      }),
    ],
  });

  assert.deepEqual(sumBuckets(buckets), { input: 120, output: 12, cached: 0, reasoning: 0 });
});

test('cumulative-only fallback remains session-wide across model switches', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const { buckets } = await parseFixture({
    'rollout-a.jsonl': [
      sessionMeta(t, 'a-1'),
      tokenCountInfo(t, {
        model: 'gpt-5.2',
        total_token_usage: usage(100, 0, 10, 0),
      }),
      tokenCountInfo('2026-07-10T08:05:00.000Z', {
        model: 'gpt-5.3',
        total_token_usage: usage(150, 0, 20, 0),
      }),
    ],
  });

  assert.deepEqual(sumBuckets(buckets), { input: 150, output: 20, cached: 0, reasoning: 0 });
});

test('Codex service tier changes model key while account plan is ignored', async () => {
  const t = '2026-09-01T08:00:00.000Z';
  const { buckets } = await parseFixture({
    'rollout-subscription.jsonl': [
      sessionMeta(t, 'subscription-1'),
      threadSettingsApplied(t, 'gpt-5.6-sol', 'fast'),
      tokenCountInfo(t, {
        total_token_usage: usage(100, 0, 10, 0),
        last_token_usage: usage(100, 0, 10, 0),
      }, { plan_type: 'pro' }),
      threadSettingsApplied('2026-09-01T08:02:00.000Z', 'gpt-5.6-sol', null),
      tokenCountInfo('2026-09-01T08:03:00.000Z', {
        total_token_usage: usage(150, 0, 15, 0),
        last_token_usage: usage(50, 0, 5, 0),
      }),
    ],
    'rollout-api.jsonl': [
      sessionMeta(t, 'api-1'),
      threadSettingsApplied(t, 'gpt-5.6-sol', 'fast'),
      tokenCountInfo(t, {
        total_token_usage: usage(30, 0, 3, 0),
        last_token_usage: usage(30, 0, 3, 0),
      }),
    ],
  });

  const byModel = Object.fromEntries(buckets.map(bucket => [
    bucket.model,
    { input: bucket.inputTokens, output: bucket.outputTokens },
  ]));
  assert.deepEqual(byModel, {
    'gpt-5.6-sol-fast': { input: 130, output: 13 },
    'gpt-5.6-sol': { input: 50, output: 5 },
  });
});

test('pre-cutover Codex service tier keeps its legacy model key to prevent re-upload duplicates', async () => {
  const t = '2026-08-30T23:59:00.000Z';
  const { buckets } = await parseFixture({
    'rollout-legacy.jsonl': [
      sessionMeta(t, 'legacy-1'),
      threadSettingsApplied(t, 'gpt-5.6-sol', 'fast'),
      tokenCountInfo(t, {
        total_token_usage: usage(10, 0, 1, 0),
        last_token_usage: usage(10, 0, 1, 0),
      }, { plan_type: 'pro' }),
    ],
  });

  assert.equal(buckets.length, 1);
  assert.equal(buckets[0].model, 'gpt-5.6-sol');
});

test('same session in live and archived directories uses the more complete copy once', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const records = [
    sessionMeta(t, 'same-1'),
    taskStarted(t),
    tokenCount(t, usage(100, 0, 10, 0), 110),
  ];
  const { buckets, sessions } = await parseFixture({
    'rollout-live.jsonl': records.slice(0, 2),
    'rollout-archived.jsonl': { records, archived: true },
  });

  assert.deepEqual(sumBuckets(buckets), { input: 100, output: 10, cached: 0, reasoning: 0 });
  assert.equal(sessions.length, 1);
});

test('primary and extra Codex homes are parsed as one data set', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const result = await parseMultipleHomes(
    {
      'rollout-primary.jsonl': [
        sessionMeta(t, 'primary-1'),
        taskStarted(t),
        tokenCount(t, usage(10, 2, 3, 1), 13),
      ],
    },
    {
      'rollout-extra.jsonl': [
        sessionMeta(t, 'extra-1'),
        taskStarted(t),
        tokenCount(t, usage(20, 4, 6, 2), 26),
      ],
    }
  );

  assert.deepEqual(sumBuckets(result.buckets), {
    input: 24,
    output: 6,
    cached: 6,
    reasoning: 3,
  });
  assert.equal(result.sessions.length, 2);
});

test('same session across primary and extra homes uses the more complete copy once', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const short = [sessionMeta(t, 'same-cross-root'), taskStarted(t)];
  const complete = [
    ...short,
    tokenCount(t, usage(100, 0, 10, 0), 110),
  ];
  const result = await parseMultipleHomes(
    { 'rollout-primary.jsonl': short },
    { 'rollout-extra.jsonl': complete }
  );

  assert.deepEqual(sumBuckets(result.buckets), { input: 100, output: 10, cached: 0, reasoning: 0 });
  assert.equal(result.sessions.length, 1);
});

test('missing configured extra Codex home skips the source to protect upload state', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const result = await parseMultipleHomes(
    {
      'rollout-primary.jsonl': [
        sessionMeta(t, 'primary-1'),
        tokenCount(t, usage(10, 0, 1, 0), 11),
      ],
    },
    {},
    '/path/that/does/not/exist/vibe-usage-extra-codex'
  );

  assert.equal(result.skipped, true);
  assert.deepEqual(result.buckets, []);
  assert.deepEqual(result.sessions, []);
  assert.match(result.warnings[0], /额外 Codex Home/);
});

test('configured Codex container parses every discovered Multica task home', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-codex-container-parse-'));
  const primary = join(root, 'primary');
  const container = join(root, 'container');
  const firstHome = join(container, 'workspace-a', 'task-a', 'codex-home');
  const secondHome = join(container, 'workspace-b', 'task-b', 'codex-home');
  const timestamp = '2026-07-10T08:00:00.000Z';
  const writeRollout = (home, id, input) => {
    const dir = join(home, 'sessions', '2026', '07', '10');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${id}.jsonl`), [
      sessionMeta(timestamp, id),
      taskStarted(timestamp),
      tokenCount(timestamp, usage(input, 0, 1, 0), input + 1),
    ].map(JSON.stringify).join('\n') + '\n');
  };
  writeRollout(firstHome, 'isolated-a', 10);
  writeRollout(secondHome, 'isolated-b', 20);

  const previousHome = process.env.CODEX_HOME;
  const previousCache = process.env.VIBE_USAGE_CACHE_DIR;
  process.env.CODEX_HOME = primary;
  process.env.VIBE_USAGE_CACHE_DIR = join(root, 'cache');
  try {
    const result = await parse({ extraRoots: [container] });
    assert.equal(result.sessions.length, 2);
    assert.deepEqual(sumBuckets(result.buckets), {
      input: 30,
      output: 2,
      cached: 0,
      reasoning: 0,
    });
  } finally {
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
    if (previousCache === undefined) delete process.env.VIBE_USAGE_CACHE_DIR;
    else process.env.VIBE_USAGE_CACHE_DIR = previousCache;
    rmSync(root, { recursive: true, force: true });
  }
});

test('configured Codex container with no task homes skips the source', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-codex-empty-container-'));
  try {
    const result = await parse({ extraRoots: [root] });
    assert.equal(result.skipped, true);
    assert.deepEqual(result.buckets, []);
    assert.match(result.warnings[0], /额外根目录不可用/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('unreadable directory inside a configured Codex home skips the source', {
  skip: process.platform === 'win32' && 'POSIX chmod fixture: Windows requires a separate ACL denial test',
}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-usage-codex-unreadable-container-'));
  const primary = join(root, 'primary');
  const container = join(root, 'container');
  const home = join(container, 'workspace-a', 'task-a', 'codex-home');
  const sessionsDir = join(home, 'sessions');
  const blockedDir = join(sessionsDir, 'blocked');
  mkdirSync(blockedDir, { recursive: true });
  writeFileSync(join(sessionsDir, 'visible.jsonl'), '');

  const previousHome = process.env.CODEX_HOME;
  const previousCache = process.env.VIBE_USAGE_CACHE_DIR;
  process.env.CODEX_HOME = primary;
  process.env.VIBE_USAGE_CACHE_DIR = join(root, 'cache');
  chmodSync(blockedDir, 0o000);
  try {
    const result = await parse({ extraRoots: [container] });
    assert.equal(result.skipped, true);
    assert.deepEqual(result.buckets, []);
    assert.match(result.warnings[0], /额外根目录读取失败/);
  } finally {
    chmodSync(blockedDir, 0o700);
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
    if (previousCache === undefined) delete process.env.VIBE_USAGE_CACHE_DIR;
    else process.env.VIBE_USAGE_CACHE_DIR = previousCache;
    rmSync(root, { recursive: true, force: true });
  }
});

test('repeated same-id session metadata remains part of the logical session', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const later = '2026-07-10T09:00:00.000Z';
  const { sessions } = await parseFixture({
    'rollout-a.jsonl': [
      sessionMeta(t, 'same-1'),
      tokenCount(t, usage(100, 0, 10, 0), 110),
      sessionMeta(later, 'same-1'),
      tokenCount(later, usage(20, 0, 2, 0), 132),
    ],
  });

  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].messageCount, 4);
  assert.equal(sessions[0].userMessageCount, 2);
});

test('sub-agent rollout without a task boundary or parent evidence is counted in full', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const { buckets } = await parseFixture({
    'rollout-sub.jsonl': [
      sessionMeta(t, 'sub-1', { thread_source: 'subagent', parent_thread_id: 'parent-1' }),
      tokenCount(t, usage(1000, 0, 100, 0), 1100),
      tokenCount(t, usage(2000, 0, 200, 0), 3300),
    ],
  });

  assert.deepEqual(sumBuckets(buckets), { input: 3000, output: 300, cached: 0, reasoning: 0 });
});

test('duplicate token_count emissions (unchanged cumulative total) count once', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const { buckets } = await parseFixture({
    'rollout-a.jsonl': [
      sessionMeta(t, 'a-1'),
      taskStarted(t),
      tokenCount(t, usage(1000, 0, 100, 0), 1100),
      // Exact re-emission of the previous record — cumulative total is
      // unchanged, so it must contribute nothing.
      tokenCount(t, usage(1000, 0, 100, 0), 1100),
      tokenCount('2026-07-10T08:05:00.000Z', usage(2000, 0, 200, 0), 3300),
    ],
  });

  assert.deepEqual(sumBuckets(buckets), { input: 3000, output: 300, cached: 0, reasoning: 0 });
});

test('zero-usage bookkeeping events with an unchanged cumulative total contribute nothing', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const { buckets } = await parseFixture({
    'rollout-a.jsonl': [
      sessionMeta(t, 'a-1'),
      taskStarted(t),
      tokenCount(t, usage(1000, 0, 100, 0), 1100),
      // Compaction-style event: component fields all zero, only
      // last_token_usage.total_tokens set, cumulative unchanged.
      tokenCount(t, { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 13582 }, 1100),
    ],
  });

  assert.deepEqual(sumBuckets(buckets), { input: 1000, output: 100, cached: 0, reasoning: 0 });
});

test('forked session still skips exactly the source session\'s replayed token_counts', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const tf = '2026-07-10T08:30:00.000Z';
  const { buckets } = await parseFixture({
    'rollout-parent.jsonl': [
      sessionMeta(t, 'parent-1'),
      taskStarted(t),
      tokenCount(t, usage(10, 0, 1, 0), 11),
      tokenCount(t, usage(20, 0, 2, 0), 33),
    ],
    'rollout-fork.jsonl': [
      sessionMeta(tf, 'fork-1', { forked_from_id: 'parent-1' }),
      // Replayed copy of the parent's file (2 token_counts), then new work.
      taskStarted(tf),
      tokenCount(tf, usage(10, 0, 1, 0), 11),
      tokenCount(tf, usage(20, 0, 2, 0), 33),
      tokenCount(tf, usage(5, 0, 3, 0), 41),
    ],
  });

  // parent (10+20 in, 1+2 out) counted once + fork's own new turn (5 in, 3 out).
  assert.deepEqual(sumBuckets(buckets), { input: 35, output: 6, cached: 0, reasoning: 0 });
});

test('unchanged ordinary sessions reuse cached headers and results without reading rollouts', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const fixture = createPersistentFixture({
    'rollout-a.jsonl': [
      sessionMeta(t, 'cache-a'),
      tokenCount(t, usage(100, 20, 10, 2), 110),
    ],
  });
  try {
    await withCodexEnv(fixture, async () => {
      const cold = await parse();
      const warm = await parse();
      assert.deepEqual(warm.buckets, cold.buckets);
      assert.deepEqual(warm.sessions, cold.sessions);
      assert.equal(cold.cache.filesRead, 2); // short header discovery + one full parse
      assert.equal(warm.cache.filesRead, 0);
      assert.equal(warm.cache.headerHits, 1);
      assert.equal(warm.cache.resultHits, 1);
    });
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('an appended rollout invalidates only that file while unchanged files stay cached', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const fixture = createPersistentFixture({
    'rollout-a.jsonl': [sessionMeta(t, 'cache-a'), tokenCount(t, usage(10, 0, 1, 0), 11)],
    'rollout-b.jsonl': [sessionMeta(t, 'cache-b'), tokenCount(t, usage(20, 0, 2, 0), 22)],
  });
  try {
    await withCodexEnv(fixture, async () => {
      await parse();
      const warm = await parse();
      assert.equal(warm.cache.filesRead, 0);

      appendFileSync(
        join(fixture.dir, 'rollout-a.jsonl'),
        JSON.stringify(tokenCount('2026-07-10T08:05:00.000Z', usage(5, 0, 3, 0), 19)) + '\n'
      );
      const changed = await parse();
      assert.deepEqual(sumBuckets(changed.buckets), { input: 35, output: 6, cached: 0, reasoning: 0 });
      assert.equal(changed.cache.resultHits, 1);
      assert.equal(changed.cache.tailHits, 1);
      assert.equal(changed.cache.filesRead, 1); // only the appended tail
    });

  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('appended Codex usage retains model tier state from the tail cache', async () => {
  const t = '2026-09-01T08:00:00.000Z';
  const fixture = createPersistentFixture({
    'rollout-a.jsonl': [
      sessionMeta(t, 'tier-cache'),
      threadSettingsApplied(t, 'gpt-5.6-sol', 'fast'),
      tokenCountInfo(t, {
        total_token_usage: usage(10, 0, 1, 0),
        last_token_usage: usage(10, 0, 1, 0),
      }, { plan_type: 'plus' }),
    ],
  });
  try {
    await withCodexEnv(fixture, async () => {
      await parse();
      appendFileSync(
        join(fixture.dir, 'rollout-a.jsonl'),
        JSON.stringify(tokenCountInfo('2026-09-01T08:05:00.000Z', {
          total_token_usage: usage(15, 0, 3, 0),
          last_token_usage: usage(5, 0, 2, 0),
        })) + '\n'
      );

      const changed = await parse();
      assert.equal(changed.cache.tailHits, 1);
      assert.equal(changed.buckets.length, 1);
      assert.equal(changed.buckets[0].model, 'gpt-5.6-sol-fast');
      assert.deepEqual(sumBuckets(changed.buckets), { input: 15, output: 3, cached: 0, reasoning: 0 });
    });
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('an in-place rollout rewrite rejects the tail cache and rebuilds from raw logs', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const fixture = createPersistentFixture({
    'rollout-a.jsonl': [sessionMeta(t, 'old-session'), tokenCount(t, usage(10, 0, 1, 0), 11)],
  });
  try {
    await withCodexEnv(fixture, async () => {
      await parse();
      writeFileSync(
        join(fixture.dir, 'rollout-a.jsonl'),
        [
          sessionMeta(t, 'replacement-session'),
          tokenCount(t, usage(30, 0, 3, 0), 33),
          tokenCount('2026-07-10T08:05:00.000Z', usage(40, 0, 4, 0), 77),
        ].map(JSON.stringify).join('\n') + '\n'
      );

      const rebuilt = await parse();
      assert.deepEqual(sumBuckets(rebuilt.buckets), { input: 70, output: 7, cached: 0, reasoning: 0 });
      assert.equal(rebuilt.sessions.length, 1);
      assert.equal(rebuilt.cache.tailHits, 0);
      assert.equal(rebuilt.cache.filesRead, 2); // replacement header + full replacement file
    });
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('cache can be disabled without changing parser results', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const fixture = createPersistentFixture({
    'rollout-a.jsonl': [sessionMeta(t, 'no-cache'), tokenCount(t, usage(10, 2, 3, 1), 13)],
  });
  try {
    await withCodexEnv(fixture, async () => {
      const cached = await parse();
      process.env.VIBE_USAGE_CODEX_CACHE = '0';
      const uncached = await parse();
      assert.deepEqual(uncached.buckets, cached.buckets);
      assert.deepEqual(uncached.sessions, cached.sessions);
      assert.equal(uncached.cache.filesRead, 2);
      assert.equal(uncached.cache.resultHits, 0);
    });
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('a corrupt parser cache fails open and rebuilds from raw logs', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const fixture = createPersistentFixture({
    'rollout-a.jsonl': [sessionMeta(t, 'cache-a'), tokenCount(t, usage(10, 0, 1, 0), 11)],
  });
  try {
    await withCodexEnv(fixture, async () => {
      const expected = await parse();
      const dir = codexCacheDir(fixture.root);
      const [entry] = readdirSync(dir).filter(name => name.endsWith('.json') && !name.endsWith('.tail.json'));
      assert.ok(entry);
      writeFileSync(join(dir, entry), '{broken');
      writeFileSync(join(dir, 'manifest.v1'), '{broken');

      const rebuilt = await parse();
      assert.deepEqual(rebuilt.buckets, expected.buckets);
      assert.deepEqual(rebuilt.sessions, expected.sessions);
      assert.equal(rebuilt.cache.filesRead, 2);
    });
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('rolling audit re-reads one bounded warm file without changing results', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const fixture = createPersistentFixture({
    'rollout-a.jsonl': [sessionMeta(t, 'audit-a'), tokenCount(t, usage(10, 0, 1, 0), 11)],
    'rollout-b.jsonl': [sessionMeta(t, 'audit-b'), tokenCount(t, usage(20, 0, 2, 0), 22)],
  });
  const prevInterval = process.env.VIBE_USAGE_CODEX_AUDIT_INTERVAL_MS;
  try {
    await withCodexEnv(fixture, async () => {
      const expected = await parse();
      process.env.VIBE_USAGE_CODEX_AUDIT_INTERVAL_MS = '0';
      const audited = await parse();
      assert.deepEqual(audited.buckets, expected.buckets);
      assert.deepEqual(audited.sessions, expected.sessions);
      assert.equal(audited.cache.audited, 1);
      assert.equal(audited.cache.filesRead, 2); // short header + one ordinary full scan
      assert.equal(audited.cache.resultHits, 1);
    });
  } finally {
    if (prevInterval === undefined) delete process.env.VIBE_USAGE_CODEX_AUDIT_INTERVAL_MS;
    else process.env.VIBE_USAGE_CODEX_AUDIT_INTERVAL_MS = prevInterval;
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('a cold build checkpoints between files and resumes after its work budget', async () => {
  const t = '2026-07-10T08:00:00.000Z';
  const files = {};
  for (let i = 0; i < 60; i++) {
    files[`rollout-${i}.jsonl`] = [
      sessionMeta(t, `budget-${i}`),
      tokenCount(t, usage(i + 1, 0, 1, 0), i + 2),
    ];
  }
  const fixture = createPersistentFixture(files);
  try {
    await withCodexEnv(fixture, async () => {
      process.env.VIBE_USAGE_CODEX_WORK_BUDGET_MS = '1';
      const partial = await parse();
      assert.equal(partial.skipped, true);
      assert.ok(partial.indexing.completed > 0);

      delete process.env.VIBE_USAGE_CODEX_WORK_BUDGET_MS;
      const complete = await parse();
      assert.equal(complete.skipped, undefined);
      assert.equal(complete.sessions.length, 60);
      assert.ok(complete.cache.headerHits > 0);
    });
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('same-ID active continuation contributes usage even when its older segment is longer', async () => {
  const t = '2026-09-06T00:00:00.000Z';
  const header = [sessionMeta(t, 'segments'), { type: 'turn_context', timestamp: t, payload: { model: 'test-model' } }];
  const records = [tokenCount('2026-09-06T00:01:00.000Z', usage(10, 0, 0, 0), 10),
    tokenCount('2026-09-06T00:02:00.000Z', usage(10, 0, 0, 0), 20),
    tokenCount('2026-09-06T00:03:00.000Z', usage(10, 0, 0, 0), 30)];
  const result = await parseFixture({ 'a.jsonl': [...header, ...records.slice(0, 2)], 'b.jsonl': [...header, records[2]] });
  assert.equal(sumBuckets(result.buckets).input, 30);
  assert.equal(result.sessions.length, 1);
});

test('overlapping Codex segments preserve cumulative-only baselines, resets, and one logical session', async () => {
  const t = '2026-09-06T00:00:00.000Z';
  const header = [sessionMeta(t, 'segments'), { type: 'turn_context', timestamp: t, payload: { model: 'test-model' } }];
  const a = tokenCountInfo('2026-09-06T00:01:00.000Z', { total_token_usage: usage(10, 0, 0, 0) });
  const b = tokenCountInfo('2026-09-06T00:02:00.000Z', { total_token_usage: usage(20, 0, 0, 0) });
  const c = tokenCountInfo('2026-09-06T00:03:00.000Z', { total_token_usage: usage(30, 0, 0, 0) });
  const reset = tokenCountInfo('2026-09-06T00:04:00.000Z', { total_token_usage: usage(5, 0, 0, 0) });
  const next = tokenCountInfo('2026-09-06T00:05:00.000Z', { total_token_usage: usage(8, 0, 0, 0) });
  const result = await parseFixture({ 'a.jsonl': [...header, a, b], 'b.jsonl': [...header, b, c, reset, next],
    'copy.jsonl': { records: [...header, a, b], archived: true } });
  assert.equal(sumBuckets(result.buckets).input, 38);
  assert.equal(result.sessions.length, 1);
});

test('Codex segment model/tier contexts survive tied header timestamps and file-name reversal', async () => {
  const t = '2026-09-06T00:00:00.000Z';
  const make = (model, service_tier, minute, total) => [sessionMeta(t, 'segments'),
    { type: 'turn_context', timestamp: t, payload: { model, service_tier } },
    tokenCountInfo(`2026-09-06T00:0${minute}:00.000Z`, { last_token_usage: usage(10, 0, 0, 0), total_token_usage: usage(total, 0, 0, 0) })];
  const a = make('model-a', 'priority', 1, 10), b = make('model-b', 'flex', 2, 20);
  const first = await parseFixture({ 'a.jsonl': a, 'b.jsonl': b });
  const reversed = await parseFixture({ 'b.jsonl': a, 'a.jsonl': b });
  assert.deepEqual(first.buckets, reversed.buckets);
  assert.equal(first.buckets.find(b => b.model === 'model-a-priority')?.inputTokens, 10);
  assert.equal(first.buckets.find(b => b.model === 'model-b-flex')?.inputTokens, 10);
});

test('exact cross-file dedup retains single-file repetitions and distinct equal-sized calls', async () => {
  const t = '2026-09-06T00:00:00.000Z';
  const repeated = tokenCount(t, usage(10, 0, 0, 0), 0);
  const later = tokenCount('2026-09-06T00:01:00.000Z', usage(10, 0, 0, 0), 0);
  const result = await parseFixture({ 'a.jsonl': [sessionMeta(t, 'segments'), repeated, repeated],
    'b.jsonl': [sessionMeta(t, 'segments'), repeated, later] });
  assert.equal(sumBuckets(result.buckets).input, 30);
});

test('fork replay matches a parent spread over multiple continuation files', async () => {
  const t = '2026-09-06T00:00:00.000Z';
  const a = tokenCount('2026-09-06T00:01:00.000Z', usage(10, 0, 0, 0), 10);
  const b = tokenCount('2026-09-06T00:02:00.000Z', usage(10, 0, 0, 0), 20);
  const childTime = '2026-09-06T00:03:00.000Z';
  const child = [sessionMeta(childTime, 'child', { forked_from_id: 'parent' }),
    { ...a, timestamp: childTime }, { ...b, timestamp: childTime },
    tokenCount('2026-09-06T00:04:00.000Z', usage(5, 0, 0, 0), 25)];
  const result = await parseFixture({ 'a.jsonl': [sessionMeta(t, 'parent'), a],
    'b.jsonl': [sessionMeta(t, 'parent'), b], 'child.jsonl': child,
    'child-copy.jsonl': { records: child, archived: true } });
  assert.equal(sumBuckets(result.buckets).input, 25);
  assert.equal(result.sessions.length, 2);
});

test('Codex segment cache follows appends to either file, removal, and no-cache parity', async () => {
  const t = '2026-09-06T00:00:00.000Z';
  const fixture = createPersistentFixture({
    'a.jsonl': [sessionMeta(t, 'segments'), tokenCount(t, usage(10, 0, 0, 0), 10)],
    'b.jsonl': [sessionMeta(t, 'segments'), tokenCount('2026-09-06T00:01:00.000Z', usage(10, 0, 0, 0), 20)],
  });
  try { await withCodexEnv(fixture, async () => {
    const cold = await parse();
    assert.equal(sumBuckets(cold.buckets).input, 20);
    const warm = await parse();
    assert.deepEqual(warm.buckets, cold.buckets);
    assert.equal(warm.cache.filesRead, 0);
    for (const [name, minute, total] of [['b', 2, 30], ['a', 3, 40]]) {
      appendFileSync(join(fixture.dir, `${name}.jsonl`), JSON.stringify(tokenCount(`2026-09-06T00:0${minute}:00.000Z`, usage(10, 0, 0, 0), total)) + '\n');
      setOwnMtime(join(fixture.dir, `${name}.jsonl`), -minute);
      const changed = await parse(); assert.equal(sumBuckets(changed.buckets).input, total);
      assert.deepEqual((await parse()).buckets, changed.buckets);
    }
    const cached = await parse(); process.env.VIBE_USAGE_CODEX_CACHE = '0';
    const uncached = await parse(); assert.deepEqual(uncached.buckets, cached.buckets); assert.deepEqual(uncached.sessions, cached.sessions);
    delete process.env.VIBE_USAGE_CODEX_CACHE;
    rmSync(join(fixture.dir, 'b.jsonl'));
    assert.equal(sumBuckets((await parse()).buckets).input, 20);
  }); } finally { rmSync(fixture.root, { recursive: true, force: true }); }
});

test('conflicting same-ID copy order skips Codex instead of sending a partial result', async () => {
  const t = '2026-09-06T00:00:00.000Z';
  const a = tokenCount(t, usage(10, 0, 0, 0), 10), b = tokenCount(t, usage(10, 0, 0, 0), 20);
  const result = await parseFixture({ 'a.jsonl': [sessionMeta(t, 'segments'), a, b], 'b.jsonl': [sessionMeta(t, 'segments'), b, a] });
  assert.equal(result.skipped, true); assert.deepEqual(result.buckets, []); assert.ok(result.warnings.length);
});


test('a segmented session matches an unsplit transcript, including timing, without caching chat text', async () => {
  const t = '2026-09-06T00:00:00.000Z';
  const header = sessionMeta(t, 'segments');
  const a = tokenCount('2026-09-06T00:01:00.000Z', usage(10, 3, 4, 1), 14);
  const chat = { type: 'response_item', timestamp: '2026-09-06T00:02:00.000Z',
    payload: { role: 'assistant', content: [{ text: 'PRIVATE_SEGMENT_CHAT_SENTINEL' }] } };
  const b = tokenCount('2026-09-06T00:03:00.000Z', usage(20, 6, 8, 2), 42);
  const expected = await parseFixture({ 'whole.jsonl': [header, a, chat, b] });
  const fixture = createPersistentFixture({ 'a.jsonl': [header, a, chat], 'b.jsonl': [header, chat, b] });
  const prevInterval = process.env.VIBE_USAGE_CODEX_AUDIT_INTERVAL_MS;
  try {
    await withCodexEnv(fixture, async () => {
      const result = await parse();
      assert.deepEqual(result.buckets, expected.buckets);
      assert.deepEqual(result.sessions, expected.sessions);
      const dir = codexCacheDir(fixture.root);
      for (const name of readdirSync(dir)) {
        assert.ok(!readFileSync(join(dir, name), 'utf8').includes('PRIVATE_SEGMENT_CHAT_SENTINEL'));
      }
      process.env.VIBE_USAGE_CODEX_AUDIT_INTERVAL_MS = '0';
      const audited = await parse();
      assert.deepEqual(audited.buckets, expected.buckets);
      assert.deepEqual(audited.sessions, expected.sessions);
      assert.equal(audited.cache.audited, 1);
      assert.equal(audited.cache.filesRead, 2);
    });
  } finally {
    if (prevInterval === undefined) delete process.env.VIBE_USAGE_CODEX_AUDIT_INTERVAL_MS;
    else process.env.VIBE_USAGE_CODEX_AUDIT_INTERVAL_MS = prevInterval;
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('an unreadable continuation suppresses partial Codex uploads', {
  skip: process.platform === 'win32' ? 'POSIX chmod fixture: Windows requires a separate ACL denial test'
    : process.getuid?.() === 0 && 'POSIX root bypasses chmod denial; run as an unprivileged user',
}, async () => {
  const t = '2026-09-06T00:00:00.000Z';
  const fixture = createPersistentFixture({
    'a.jsonl': [sessionMeta(t, 'segments'), tokenCount(t, usage(10, 0, 0, 0), 10)],
    'b.jsonl': [sessionMeta(t, 'segments'), tokenCount('2026-09-06T00:01:00.000Z', usage(10, 0, 0, 0), 20)],
  });
  const blocked = join(fixture.dir, 'b.jsonl');
  try {
    await withCodexEnv(fixture, async () => {
      assert.equal(sumBuckets((await parse()).buckets).input, 20);
      process.env.VIBE_USAGE_CODEX_CACHE = '0';
      chmodSync(blocked, 0o000);
      const failed = await parse();
      assert.equal(failed.skipped, true);
      assert.deepEqual(failed.buckets, []);
      assert.deepEqual(failed.sessions, []);
      assert.ok(failed.warnings.length);
    });
  } finally {
      chmodSync(blocked, 0o600);
      rmSync(fixture.root, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------------------
// Durable usage records
// ---------------------------------------------------------------------------
// Codex writes the same request twice: once as a durable `token_usage_record`,
// and once as the UI-facing `event_msg` / `token_count`. The UI event is missing
// entirely when a call is interrupted before it is emitted, and after such a call
// its cumulative counter can lag the durable one — so the two forms are matched
// on per-request usage rather than on cumulative totals.

const recordInstant = (second) => new Date(Date.UTC(2026, 8, 20, 0, 0, second)).toISOString();

function durableRecord(second, threadTotal = usage(100, 20, 10, 2), requestUsage = usage(100, 20, 10, 2)) {
  return {
    timestamp: recordInstant(second),
    type: 'token_usage_record',
    payload: { usage: requestUsage, thread_token_usage: threadTotal },
  };
}

function uiTokenCount(second, threadTotal = usage(100, 20, 10, 2), requestUsage = usage(100, 20, 10, 2)) {
  return {
    timestamp: recordInstant(second),
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { last_token_usage: requestUsage, total_token_usage: threadTotal },
    },
  };
}

function turnContext(second = 0) {
  return { timestamp: recordInstant(second), type: 'turn_context', payload: { model: 'test-model' } };
}

const countedTokens = (buckets) => {
  const sum = sumBuckets(buckets);
  return sum.input + sum.output + sum.cached + sum.reasoning;
};

test('a durable usage record without a UI event is counted', async () => {
  const { buckets } = await parseFixture({
    'a.jsonl': [sessionMeta(recordInstant(0), 'session'), turnContext(), durableRecord(1)],
  });
  assert.equal(countedTokens(buckets), 110);
});

test('a durable record and its UI mirror are counted once when the cumulative totals diverge', async () => {
  const { buckets } = await parseFixture({
    'a.jsonl': [
      sessionMeta(recordInstant(0), 'session'),
      turnContext(),
      durableRecord(1),
      uiTokenCount(2, usage(90, 20, 10, 2)),
      durableRecord(3, usage(200, 40, 20, 4)),
      uiTokenCount(4, usage(180, 40, 20, 4)),
    ],
  });
  assert.equal(countedTokens(buckets), 220);
});

test('a missing UI mirror does not suppress the next real request', async () => {
  const { buckets } = await parseFixture({
    'a.jsonl': [
      sessionMeta(recordInstant(0), 'session'),
      turnContext(),
      durableRecord(1),
      durableRecord(3, usage(200, 40, 20, 4)),
      uiTokenCount(4),
    ],
  });
  assert.equal(countedTokens(buckets), 220);
});

test('a UI mirror arriving after the cache checkpoint is not double counted', async () => {
  const fixture = createPersistentFixture({
    'a.jsonl': [sessionMeta(recordInstant(0), 'session'), turnContext(), durableRecord(1)],
  });
  try {
    await withCodexEnv(fixture, async () => {
      const first = await parse();
      assert.equal(countedTokens(first.buckets), 110);

      appendFileSync(join(fixture.dir, 'a.jsonl'), JSON.stringify(uiTokenCount(2, usage(90, 20, 10, 2))) + '\n');
      const warm = await parse();
      assert.equal(countedTokens(warm.buckets), 110);

      process.env.VIBE_USAGE_CODEX_CACHE = '0';
      assert.deepEqual((await parse()).buckets, warm.buckets);
    });
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('a cumulative-only legacy fallback keeps its own mirror baseline', async () => {
  const cumulativeOnly = uiTokenCount(3, usage(190, 40, 20, 4));
  delete cumulativeOnly.payload.info.last_token_usage;
  const { buckets } = await parseFixture({
    'a.jsonl': [
      sessionMeta(recordInstant(0), 'session'),
      turnContext(),
      durableRecord(1),
      uiTokenCount(2, usage(90, 20, 10, 2)),
      cumulativeOnly,
    ],
  });
  assert.equal(countedTokens(buckets), 220);
});

test('same-session segments keep durable records and model context', async () => {
  const { buckets } = await parseFixture({
    'a.jsonl': [sessionMeta(recordInstant(0), 'session'), turnContext(), durableRecord(1)],
    'b.jsonl': [
      sessionMeta(recordInstant(0), 'session'),
      turnContext(),
      durableRecord(1),
      uiTokenCount(2, usage(90, 20, 10, 2)),
      durableRecord(3, usage(200, 40, 20, 4)),
    ],
  });
  assert.equal(countedTokens(buckets), 220);
  assert.equal(buckets[0].model, 'test-model');
});

test('fork replay of durable and legacy records is excluded', async () => {
  const { buckets } = await parseFixture({
    'a.jsonl': [sessionMeta(recordInstant(0), 'parent'), turnContext(), durableRecord(1), uiTokenCount(2)],
    'b.jsonl': [
      sessionMeta(recordInstant(3), 'child', { forked_from_id: 'parent' }),
      turnContext(),
      durableRecord(1),
      uiTokenCount(2),
      durableRecord(4, usage(200, 40, 20, 4)),
      uiTokenCount(5, usage(200, 40, 20, 4)),
    ],
  });
  assert.equal(countedTokens(buckets), 220);
});

test('an invalid durable record does not hide valid legacy usage', async () => {
  const { buckets } = await parseFixture({
    'a.jsonl': [
      sessionMeta(recordInstant(0), 'session'),
      turnContext(),
      durableRecord(1, usage(100, 20, 10, 2), usage(-1, 0, 0, 0)),
      uiTokenCount(2),
    ],
  });
  assert.equal(countedTokens(buckets), 110);
});

test('an equally sized legacy call in a new turn stays a distinct request', async () => {
  const { buckets } = await parseFixture({
    'a.jsonl': [
      sessionMeta(recordInstant(0), 'session'),
      turnContext(),
      durableRecord(1),
      turnContext(2),
      uiTokenCount(3, usage(200, 40, 20, 4)),
    ],
  });
  assert.equal(countedTokens(buckets), 220);
});

test('repeated durable records are counted once despite lagging UI counters', async () => {
  const { buckets } = await parseFixture({
    'a.jsonl': [
      sessionMeta(recordInstant(0), 'session'),
      turnContext(),
      durableRecord(1),
      uiTokenCount(2, usage(90, 20, 10, 2)),
      durableRecord(3),
      uiTokenCount(4, usage(90, 20, 10, 2)),
    ],
  });
  assert.equal(countedTokens(buckets), 110);
});

test('a malformed durable record cannot turn the next legacy request into a mirror', async () => {
  const { buckets } = await parseFixture({
    'a.jsonl': [
      sessionMeta(recordInstant(0), 'session'),
      turnContext(),
      durableRecord(1),
      durableRecord(2, usage(100, 20, 10, 2), usage(-1, 0, 0, 0)),
      uiTokenCount(3, usage(200, 40, 20, 4)),
    ],
  });
  assert.equal(countedTokens(buckets), 220);
});

test('the durable usage cache keeps numeric accounting fields only', async () => {
  const fixture = createPersistentFixture({
    'a.jsonl': [
      sessionMeta(recordInstant(0), 'session'),
      turnContext(),
      durableRecord(1, usage(100, 20, 10, 2), {
        ...usage(100, 20, 10, 2),
        private_text: 'SENSITIVE_TEST_CONTENT',
      }),
    ],
  });
  try {
    await withCodexEnv(fixture, async () => {
      await parse();
      for (const name of readdirSync(fixture.cacheDir, { recursive: true })) {
        const entry = join(fixture.cacheDir, name);
        if (statSync(entry).isFile()) {
          assert.ok(!readFileSync(entry, 'utf8').includes('SENSITIVE_TEST_CONTENT'));
        }
      }
    });
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

// Rebuild algorithm 5's cache layout from this version's entries: no raw
// Magpie fields in headers, results or append tails, no separate Ultrafast
// buckets, and the files one level up, in the per-home directory versions
// before 7 used. The replay indexes keep the fingerprints this version
// computed; the #170 test below derives algorithm 5's own from records
// without their response ids.
function downgradeCacheToAlgorithm5(cacheDir) {
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { visit(path); continue; }
      if (!entry.name.endsWith('.json') || basename(dir) !== `v${CODEX_PARSER_ALGORITHM_VERSION}`) continue;
      const data = JSON.parse(readFileSync(path, 'utf8'));
      data.algorithmVersion = 5;
      if (data.header) delete data.header.modelProvider;
      if (data.result) { delete data.result.magpieEntries; delete data.result.ultrafastBuckets; }
      if (data.tail) { delete data.tail.magpieEntries; delete data.tail.ultrafastBuckets; }
      writeFileSync(join(dirname(dir), entry.name), `${JSON.stringify(data)}\n`);
      rmSync(path);
    }
    // An algorithm-5 collector has no directory of this version, so no manifest either.
    if (basename(dir) === `v${CODEX_PARSER_ALGORITHM_VERSION}`) rmSync(join(dir, 'manifest.v1'), { force: true });
  };
  visit(cacheDir);
}

async function withMagpieLedger(fixture, { ledger, startAt }, fn) {
  const prevLedger = process.env.VIBE_USAGE_MAGPIE_TEST_FILE;
  const file = join(fixture.root, 'magpie', 'usage.jsonl');
  if (ledger) {
    mkdirSync(join(fixture.root, 'magpie'), { recursive: true });
    writeFileSync(file, '');
  }
  process.env.VIBE_USAGE_MAGPIE_TEST_FILE = file;
  try {
    const magpie = createMagpieContext({ startAt });
    magpie.discover();
    return await fn(magpie);
  } finally {
    if (prevLedger === undefined) delete process.env.VIBE_USAGE_MAGPIE_TEST_FILE;
    else process.env.VIBE_USAGE_MAGPIE_TEST_FILE = prevLedger;
  }
}

test('algorithm-5 caches are not used: every rollout is read again, with or without Magpie', async () => {
  // Algorithm 5 summaries held sessions without model time (algorithm 8) and
  // its headers and indexes were computed differently, so nothing of it is
  // taken -- also where Magpie was never active, which used to make its
  // summaries valid.
  const t = '2026-07-10T08:00:00.000Z';
  for (const magpieState of [{ ledger: false }, { ledger: true }, { ledger: false, startAt: 'none' }]) {
    const fixture = createPersistentFixture({
      'rollout-a.jsonl': [sessionMeta(t, 'legacy-a'), tokenCount(t, usage(100, 20, 10, 2), 110)],
      'rollout-b.jsonl': [sessionMeta(t, 'legacy-b'), tokenCount(t, usage(20, 0, 2, 0), 22)],
    });
    try {
      await withCodexEnv(fixture, async () => {
        const cold = await parse();
        downgradeCacheToAlgorithm5(fixture.cacheDir);
        await withMagpieLedger(fixture, magpieState, async (magpie) => {
          const rebuilt = await parse({ magpie });
          assert.deepEqual(rebuilt.buckets, cold.buckets);
          assert.equal(rebuilt.cache.resultHits, 0, JSON.stringify(magpieState));
          assert.equal(rebuilt.cache.headerHits, 0, JSON.stringify(magpieState));
          // Each rollout read twice: its header, then its usage.
          assert.equal(rebuilt.cache.filesRead, 4, JSON.stringify(magpieState));
        });
      });
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  }
});

// #170: a fork made after an upgrade counted the parent history it replays a
// second time when the parent's replay index came from algorithm 5, which
// fingerprinted durable usage records without their response id, while the
// fork was indexed by a newer version. Two ways led there on a machine where
// Magpie was never active:
//   - 0.14.9 to 0.15.10 took an algorithm-5 entry whole, index included. With
//     the real parsers on the rollouts below, 0.15.10 reads 600 tokens where
//     an uncached read gives 400.
//   - When a rollout of such a session changed, 0.15.10 rewrote its entry as
//     algorithm 7 and carried the algorithm-5 index over; 0.15.11 to 0.15.13
//     took header and index from algorithm-7 entries. With the real parsers
//     (the parent gaining one call under 0.15.10, then a second fork), 0.15.11
//     and 0.15.13 read 700 where an uncached read gives 500.
// 0.15.14 (algorithm 9) takes no older entry at all and reads 400 and 500.
// The older entries here rebuild algorithm 5's replay index (the same records
// indexed without their response ids) at each route's cache location,
// stamped with the rollouts' current stats.
test('a new fork of a session whose replay index came from algorithm 5 does not count the replayed history again (#170)', async () => {
  const at = (day, minute = 0) => new Date(Date.UTC(2026, 8, day, 8, minute)).toISOString();
  const call = usage(80, 0, 20, 0);
  const total = (calls) => usage(80 * calls, 0, 20 * calls, 0);
  const record = (timestamp, responseId, calls, ids) => ({
    timestamp,
    type: 'token_usage_record',
    payload: { usage: call, thread_token_usage: total(calls), ...(ids ? { response_id: responseId } : {}) },
  });
  const context = (timestamp) => ({ timestamp, type: 'turn_context', payload: { model: 'gpt-5.2' } });
  const parent = (ids) => [
    sessionMeta(at(1), 'parent-1'), context(at(1)), taskStarted(at(1)),
    record(at(1, 1), 'resp-p1', 1, ids), record(at(1, 2), 'resp-p2', 2, ids),
  ];
  const fork = (day, id, own, ids) => [
    sessionMeta(at(day), id, { forked_from_id: 'parent-1' }), sessionMeta(at(1), 'parent-1'),
    context(at(day)), taskStarted(at(day)),
    record(at(day), 'resp-p1', 1, ids), record(at(day), 'resp-p2', 2, ids),
    taskStarted(at(day)), record(at(day, 1), own, 3, ids),
  ];
  // Where the older entries live and which version they claim.
  const routes = {
    'algorithm 5, per-home directory': (fixture) => {
      downgradeCacheToAlgorithm5(fixture.cacheDir);
      return dirname(codexCacheDir(fixture.root));
    },
    'algorithm 7 carrying an algorithm-5 index, v7/': (fixture) => {
      const current = codexCacheDir(fixture.root);
      const older = join(dirname(current), 'v7');
      mkdirSync(older, { recursive: true });
      for (const name of readdirSync(current).filter(n => n.endsWith('.json'))) {
        const entry = JSON.parse(readFileSync(join(current, name), 'utf8'));
        entry.algorithmVersion = 7;
        writeFileSync(join(older, name), `${JSON.stringify(entry)}\n`);
      }
      rmSync(current, { recursive: true, force: true });
      return older;
    },
  };
  for (const [route, moveEntries] of Object.entries(routes)) {
    const fixture = createPersistentFixture({
      'rollout-parent.jsonl': parent(false),
      'rollout-fork-1.jsonl': fork(2, 'fork-1', 'resp-f1', false),
    });
    const write = (name, records) => writeFileSync(join(fixture.dir, name), records.map(JSON.stringify).join('\n') + '\n');
    try {
      await withCodexEnv(fixture, async () => {
        await parse();
        const olderDir = moveEntries(fixture);
        write('rollout-parent.jsonl', parent(true));
        write('rollout-fork-1.jsonl', fork(2, 'fork-1', 'resp-f1', true));
        let restamped = 0;
        for (const name of readdirSync(olderDir).filter(n => n.endsWith('.json'))) {
          const entry = JSON.parse(readFileSync(join(olderDir, name), 'utf8'));
          entry.signature = fileSignature(statSync(entry.filePath));
          writeFileSync(join(olderDir, name), `${JSON.stringify(entry)}\n`);
          restamped++;
        }
        assert.equal(restamped, 2, route);
        write('rollout-fork-2.jsonl', fork(3, 'fork-2', 'resp-f2', true));

        process.env.VIBE_USAGE_CODEX_CACHE = '0';
        const uncached = await parse();
        delete process.env.VIBE_USAGE_CODEX_CACHE;
        assert.equal(countedTokens(uncached.buckets), 400, route);
        await withMagpieLedger(fixture, { ledger: false }, async (magpie) => {
          const upgraded = await parse({ magpie });
          assert.deepEqual(upgraded.buckets, uncached.buckets, route);
          assert.deepEqual(upgraded.sessions, uncached.sessions, route);
          assert.equal(countedTokens(upgraded.buckets), 400, route);
        });
      });
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  }
});
