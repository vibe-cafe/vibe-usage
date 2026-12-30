import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function withEnv(values, run) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  return Promise.resolve(run()).finally(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

const T0 = Date.parse('2026-11-20T10:00:00.000Z');
const at = seconds => new Date(T0 + seconds * 1000).toISOString();

async function parseSession(lines) {
  const home = mkdtempSync(join(tmpdir(), 'vibe-usage-gemini-cli-'));
  try {
    const chats = join(home, '.gemini', 'tmp', 'project-hash', 'chats');
    mkdirSync(chats, { recursive: true });
    writeFileSync(join(chats, 'session-2026-11-20T10-00-abc.jsonl'),
      lines.map(line => JSON.stringify(line)).join('\n') + '\n');
    return await withEnv({ HOME: home, USERPROFILE: home }, async () => {
      const { parse } = await import(`../src/parsers/gemini-cli.js?home=${encodeURIComponent(home)}`);
      return parse();
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const metadata = {
  sessionId: 'abc', projectHash: 'project-hash', startTime: at(0), directories: ['/work/project'],
};

test('Gemini CLI JSONL counts each repeated message id once, with its latest tokens', async () => {
  // An update keeps the id and the timestamp of the message it rewrites.
  const reply = { id: 'm2', type: 'gemini', timestamp: at(10), model: 'gemini-3-pro', content: 'working' };
  const tokens = { input: 1000, output: 100, cached: 400 };
  const result = await parseSession([
    metadata,
    { id: 'm1', type: 'user', timestamp: at(0), content: 'hello' },
    { $set: { lastUpdated: at(0) } },
    reply,
    { $set: { lastUpdated: at(10) } },
    { ...reply, tokens },
    { ...reply, tokens, toolCalls: [{ id: 't1', status: 'executing' }] },
    { $set: { lastUpdated: at(12) } },
    { ...reply, tokens, toolCalls: [{ id: 't1', status: 'success' }] },
  ]);

  assert.equal(result.buckets.length, 1);
  assert.equal(result.buckets[0].inputTokens, 600);
  assert.equal(result.buckets[0].cachedInputTokens, 400);
  assert.equal(result.buckets[0].outputTokens, 100);
  assert.equal(result.buckets[0].totalTokens, 700);
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].messageCount, 2);
  assert.equal(result.sessions[0].userMessageCount, 1);
});

test('Gemini CLI JSONL still counts rewound turns and ignores $set message snapshots', async () => {
  const context = { id: 'env', type: 'user', timestamp: at(0), content: [{ text: '<session_context>' }] };
  const prompt = { id: 'm1', type: 'user', timestamp: at(60), content: 'rewound prompt' };
  const reply = { id: 'm2', type: 'gemini', timestamp: at(70), model: 'gemini-3-pro', tokens: { input: 600, output: 30 } };
  const nextPrompt = { id: 'm3', type: 'user', timestamp: at(80), content: 'replacement prompt' };
  const nextReply = { id: 'm4', type: 'gemini', timestamp: at(90), model: 'gemini-3-pro', tokens: { input: 500, output: 25 } };
  const result = await parseSession([
    metadata,
    // Written at startup, before the first prompt.
    { $set: { messages: [context], lastUpdated: at(0) } },
    prompt,
    reply,
    { $rewindTo: 'm1' },
    nextPrompt,
    nextReply,
    // Written when the history changes: known messages plus a synthetic one.
    { $set: {
      messages: [context, nextPrompt, nextReply, { id: 'm5', type: 'gemini', timestamp: at(100), content: 'summary' }],
      lastUpdated: at(100),
    } },
  ]);

  assert.equal(result.buckets.length, 1);
  assert.equal(result.buckets[0].inputTokens, 1100);
  assert.equal(result.buckets[0].outputTokens, 55);
  assert.equal(result.buckets[0].totalTokens, 1155);
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].messageCount, 4);
  assert.equal(result.sessions[0].userMessageCount, 2);
  assert.equal(result.sessions[0].firstMessageAt, at(60));
});
