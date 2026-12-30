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

test('Gemini CLI adds thoughts to the output instead of taking them out of it', async () => {
  // The API reports them apart: total = input + output + thoughts + tool.
  const result = await parseSession([
    metadata,
    { id: 'm1', type: 'user', timestamp: at(0), content: [{ text: 'hello' }] },
    { id: 'm2', type: 'gemini', timestamp: at(300), model: 'gemini-3-pro', content: 'hi',
      tokens: { input: 1000, output: 200, cached: 400, thoughts: 1800, tool: 0, total: 3000 } },
    { id: 'm3', type: 'user', timestamp: at(400), content: [{ text: 'more' }] },
    { id: 'm4', type: 'gemini', timestamp: at(410), model: 'gemini-3-pro', content: 'sure',
      tokens: { input: 500, output: 300, cached: 0, thoughts: 100, tool: 0, total: 900 } },
  ]);

  assert.equal(result.buckets.length, 1);
  assert.equal(result.buckets[0].inputTokens, 1100);
  assert.equal(result.buckets[0].cachedInputTokens, 400);
  assert.equal(result.buckets[0].outputTokens, 500);
  assert.equal(result.buckets[0].reasoningOutputTokens, 1900);
  assert.equal(result.buckets[0].totalTokens, 3500);
  // 200 + 1800 tokens cap the first reply at 30 + 100 s; the second took 10 s.
  assert.equal(result.sessions[0].activeSeconds, 130 + 10);
});

test('Gemini CLI reads raw usageMetadata with the same split', async () => {
  const result = await parseSession([
    metadata,
    { id: 'm1', type: 'user', timestamp: at(0), content: 'hello' },
    { id: 'm2', type: 'gemini', timestamp: at(10), model: 'gemini-3-pro', usageMetadata: {
      promptTokenCount: 1000, candidatesTokenCount: 200, cachedContentTokenCount: 400,
      thoughtsTokenCount: 1800, totalTokenCount: 3000,
    } },
  ]);

  assert.equal(result.buckets.length, 1);
  assert.equal(result.buckets[0].inputTokens, 600);
  assert.equal(result.buckets[0].cachedInputTokens, 400);
  assert.equal(result.buckets[0].outputTokens, 200);
  assert.equal(result.buckets[0].reasoningOutputTokens, 1800);
  assert.equal(result.buckets[0].totalTokens, 2600);
});

test('Gemini CLI startup context is not a prompt and does not start the session', async () => {
  const environment = '<session_context>\nThis is the Gemini CLI. We are setting up the context for our chat.\n</session_context>';
  const hook = '<hook_context>from a SessionStart hook</hook_context>';
  const prompt = { id: 'm1', type: 'user', timestamp: at(600), content: [{ text: 'hello' }] };
  const reply = { id: 'm2', type: 'gemini', timestamp: at(610), model: 'gemini-3-pro', content: 'hi',
    tokens: { input: 1000, output: 100 } };
  const session = async lines => (await parseSession([metadata, ...lines])).sessions;

  // v0.64+: lines of their own, written when the CLI starts.
  const [interactive] = await session([
    { id: 'env', type: 'user', timestamp: at(0), content: [{ text: environment }] },
    { id: 'hook', type: 'user', timestamp: at(1), content: [{ text: hook }] },
    prompt, reply,
  ]);
  assert.equal(interactive.userMessageCount, 1);
  assert.equal(interactive.messageCount, 2);
  assert.equal(interactive.firstMessageAt, at(600));
  assert.equal(interactive.activeSeconds, 10);

  // The same line with string content, and a CLI closed before any prompt.
  assert.deepEqual(await session([{ id: 'env', type: 'user', timestamp: at(0), content: environment }]), []);

  // `gemini -p` puts the hook output in front of the prompt, in one text; a
  // BeforeAgent hook adds a part behind it. Both are prompts.
  const [headless] = await session([
    { ...prompt, content: [{ text: `${hook}\n\nhello` }, { text: '<hook_context>from a BeforeAgent hook</hook_context>' }] },
    reply,
  ]);
  assert.equal(headless.userMessageCount, 1);
  const [parts] = await session([{ ...prompt, content: [{ text: hook }, { text: 'hello' }] }, reply]);
  assert.equal(parts.userMessageCount, 1);
});

test('Gemini CLI tool results start the next reply but are not prompts', async () => {
  // v0.44+: the results go back to the model as a `user` line of their own.
  const toolResult = (id, seconds, ...extra) => ({ id, type: 'user', timestamp: at(seconds), content: [
    { functionResponse: { id: `call-${id}`, name: 'run_shell_command', response: { output: 'ok' } } }, ...extra,
  ] });
  const reply = (id, seconds) => ({ id, type: 'gemini', timestamp: at(seconds), model: 'gemini-3-pro', content: '',
    tokens: { input: 1000, output: 1000 } });
  const result = await parseSession([
    metadata,
    { id: 'm1', type: 'user', timestamp: at(0), content: [{ text: 'run the tests' }] },
    reply('m2', 10),
    toolResult('m3', 70),
    reply('m4', 75),
    // An image read by a tool follows its response as a part of the same line.
    toolResult('m5', 135, { inlineData: { mimeType: 'image/png', data: '' } }),
    reply('m6', 140),
  ]);

  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].userMessageCount, 1);
  assert.equal(result.sessions[0].messageCount, 4);
  assert.equal(result.sessions[0].userPromptHours.reduce((sum, count) => sum + count, 0), 1);
  // 10 + 5 + 5 s: the two minutes the tools ran are in no reply.
  assert.equal(result.sessions[0].activeSeconds, 20);
});
