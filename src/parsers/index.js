import { parse as parseCherryStudio } from './cherry-studio.js';
import { parse as parseClaudeCode } from './claude-code.js';
import { parse as parseCline } from './cline.js';
import { parse as parseCodeartsAgent } from './codearts-agent.js';
import { parse as parseCodex } from './codex.js';
import { parse as parseCopilotCli } from './copilot-cli.js';
import { parse as parseCraftAgent } from './craft-agent.js';
import { parse as parseCursor } from './cursor.js';
import { parse as parseDimAgent } from './dimagent.js';
import { parse as parseRooCode } from './roo-code.js';
import { parse as parseGeminiCli } from './gemini-cli.js';
import { parse as parseGrok } from './grok.js';
import { parse as parseOpencode } from './opencode.js';
import { parse as parseOpenclaw } from './openclaw.js';
import { parse as parseOmp } from './omp.js';
import { parse as parseQwenCode } from './qwen-code.js';
import { parse as parseQwenpaw } from './qwenpaw.js';
import { parse as parseKimiCode } from './kimi-code.js';
import { parse as parseKiki } from './kiki.js';
import { parse as parseKilo } from './kilo.js';
import { parse as parseAmp } from './amp.js';
import { parse as parseAlma } from './alma.js';
import { parse as parseDroid } from './droid.js';
import { parse as parseDsh } from './dsh.js';
import { parse as parseAntigravity } from './antigravity.js';
import { parse as parseHermes } from './hermes.js';
import { parse as parseKiro } from './kiro.js';
import { parse as parseMcode } from './mcode.js';
import { parse as parseMimocode } from './mimocode.js';
import { parse as parsePiCodingAgent } from './pi-coding-agent.js';
import { parse as parseCola } from './cola.js';
import { parse as parseZcode } from './zcode.js';
import { parse as parseTraeCli } from './trae-cli.js';
import { parse as parseWorkbuddy } from './workbuddy.js';
import { parseQoder, parseQoderCn } from './qoder.js';
import { parse as parseDevin } from './devin.js';
import { parse as parseCodebuddy } from './codebuddy.js';

export const parsers = {
  'claude-code': parseClaudeCode,
  'codearts-agent': parseCodeartsAgent,
  'codex': parseCodex,
  'cola': parseCola,
  'grok': parseGrok,
  'copilot-cli': parseCopilotCli,
  'craft-agent': parseCraftAgent,
  'cursor': parseCursor,
  'dimagent': parseDimAgent,
  'gemini-cli': parseGeminiCli,
  'opencode': parseOpencode,
  'openclaw': parseOpenclaw,
  'omp': parseOmp,
  'pi-coding-agent': parsePiCodingAgent,
  'qoder': parseQoder,
  'qoder-cn': parseQoderCn,
  'qwen-code': parseQwenCode,
  'qwenpaw': parseQwenpaw,
  'kiki': parseKiki,
  'kilo': parseKilo,
  'kimi-code': parseKimiCode,
  'amp': parseAmp,
  'alma': parseAlma,
  'cherry-studio': parseCherryStudio,
  'droid': parseDroid,
  'dsh': parseDsh,
  'antigravity': parseAntigravity,
  'trae-cli': parseTraeCli,
  'hermes': parseHermes,
  'kiro': parseKiro,
  'mcode': parseMcode,
  'mimocode': parseMimocode,
  'cline': parseCline,
  'roo-code': parseRooCode,
  'workbuddy': parseWorkbuddy,
  'zcode': parseZcode,
  'devin': parseDevin,
  'codebuddy': parseCodebuddy,
};

export { roundToHalfHour, aggregateToBuckets, extractSessions } from './aggregate.js';
