import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const bin = fileURLToPath(new URL('../bin/vibe-usage.js', import.meta.url));
const notice = /Trae IDE\s.*暂不支持：.*目前只统计 Trae CLI/g;

function machine(t) {
  const home = mkdtempSync(join(tmpdir(), 'vibe-usage-trae-ide-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const config = join(home, 'config');
  mkdirSync(config);
  // No key, and a closed local port: `doctor` probes neither our server nor npm.
  const nowhere = 'http://127.0.0.1:9';
  writeFileSync(join(config, 'config.json'), JSON.stringify({ apiUrl: nowhere }));
  const appData = {
    darwin: join(home, 'Library', 'Application Support'),
    win32: join(home, 'AppData', 'Roaming'),
  }[process.platform] ?? join(home, '.config');
  const env = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'),
    VIBE_USAGE_DEV: '0', VIBE_USAGE_SYSTEM_PROXY: '0', npm_config_registry: nowhere,
    VIBE_USAGE_CONFIG_DIR: config, VIBE_USAGE_STATE_DIR: join(home, 'state'),
  };
  const run = async (...args) => (await exec(process.execPath, [bin, ...args], { env })).stdout;
  const times = async (...args) => ((await run(...args)).match(notice) ?? []).length;
  return { home, appData, run, times };
}

const documented = process.platform === 'darwin' || process.platform === 'win32';

for (const app of ['Trae', 'Trae CN']) {
  test(`status and doctor say once that ${app} is not supported (#280)`, async t => {
    const { appData, run, times } = machine(t);
    mkdirSync(join(appData, app, 'ModularData'), { recursive: true });
    assert.equal(await times('status'), documented ? 1 : 0);
    assert.equal(await times('doctor'), documented ? 1 : 0);
    assert.doesNotMatch(await run('doctor', '--json'), /Trae IDE|暂不支持/);
    assert.doesNotMatch(await run('source', 'discover', '--json'), /Trae IDE|暂不支持/);
  });
}

test('no Trae IDE notice without its AI data folder', async t => {
  const { appData, times } = machine(t);
  assert.equal(await times('status'), 0);
  // An editor folder alone, e.g. one that only holds another tool's MCP entry.
  mkdirSync(join(appData, 'Trae CN', 'User'), { recursive: true });
  assert.equal(await times('status'), 0);
  assert.equal(await times('doctor'), 0);
});

test('the Trae IDE notice also shows next to Trae CLI data, whose own line stays', async t => {
  const { home, appData, run, times } = machine(t);
  mkdirSync(join(appData, 'Trae CN', 'ModularData'), { recursive: true });
  mkdirSync(join(home, '.trae', 'cli', 'sessions'), { recursive: true });
  assert.match(await run('status'), /^ {4}Trae CLI {2}· /m);
  assert.match(await run('doctor'), /^ {2}Trae CLI +已检测/m);
  assert.equal(await times('status'), documented ? 1 : 0);
  assert.equal(await times('doctor'), documented ? 1 : 0);
});
