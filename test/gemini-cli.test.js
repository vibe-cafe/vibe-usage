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
  const result = await parseSession([
    metadata,
    { id: 'm1', type: 'user', timestamp: at(0), content: 'hello' },
    { id: 'm2', type: 'gemini', timestamp: at(10), model: 'gemini-3-pro', content: 'working' },
    { id: 'm2', type: 'gemini', timestamp: at(11), model: 'gemini-3-pro', tokens: { input: 1000, output: 100 } },
    { id: 'm2', type: 'gemini', timestamp: at(12), model: 'gemini-3-pro', tokens: { input: 1000, output: 100 }, toolCalls: [{ id: 't1', status: 'running' }] },
    { id: 'm2', type: 'gemini', timestamp: at(13), model: 'gemini-3-pro', tokens: { input: 1000, output: 100 }, toolCalls: [{ id: 't1', status: 'success' }] },
  ]);

  assert.equal(result.buckets.length, 1);
  assert.equal(result.buckets[0].inputTokens, 1000);
  assert.equal(result.buckets[0].outputTokens, 100);
  assert.equal(result.buckets[0].totalTokens, 1100);
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].messageCount, 2);
  assert.equal(result.sessions[0].userMessageCount, 1);
});

test('Gemini CLI JSONL still counts rewound turns and follows legacy $set message checkpoints', async () => {
  const result = await parseSession([
    metadata,
    { $set: { messages: [
      { id: 'm1', type: 'user', timestamp: at(0), content: 'hello' },
      { id: 'm2', type: 'gemini', timestamp: at(10), model: 'gemini-3-pro', tokens: { input: 400, output: 20 } },
    ] } },
    { id: 'm3', type: 'user', timestamp: at(20), content: 'rewound prompt' },
    { id: 'm4', type: 'gemini', timestamp: at(30), model: 'gemini-3-pro', tokens: { input: 600, output: 30 } },
    { $rewindTo: 'm3' },
    { id: 'm5', type: 'user', timestamp: at(40), content: 'replacement prompt' },
    { id: 'm6', type: 'gemini', timestamp: at(50), model: 'gemini-3-pro', tokens: { input: 500, output: 25 } },
  ]);

  assert.equal(result.buckets.length, 1);
  assert.equal(result.buckets[0].inputTokens, 1500);
  assert.equal(result.buckets[0].outputTokens, 75);
  assert.equal(result.buckets[0].totalTokens, 1575);
});
