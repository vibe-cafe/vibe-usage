// Background-service units that start the daemon fine but are not in a form
// `daemon install` writes: hand-edited, or written by another tool. None of
// them may count as broken (#238): a sync keeps waiting for such a service
// instead of choosing the Magpie / Codex Ultrafast cut itself.
import { generateLaunchdPlist, generateSystemdUnit } from '../../src/daemon-service.js';

const xml = value => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * `{ launchd: { <name>: text }, systemd: { <name>: text } }`. Every path is
 * expected to exist except `goneScript`; `spacedScript` lives in a directory
 * whose name has a space.
 */
export function handEditedUnits({ node, script, npx, spacedScript, goneScript }) {
  const plist = argv => generateLaunchdPlist(node, script, undefined, {}).replace(
    /(<key>ProgramArguments<\/key>\s*<array>)[\s\S]*?(<\/array>)/,
    (_, open, close) => `${open}\n${argv.map(arg => `        <string>${xml(arg)}</string>\n`).join('')}    ${close}`,
  );
  const unit = execStart => generateSystemdUnit(node, script, undefined, {}).replace(/^ExecStart=.*$/m, () => `ExecStart=${execStart}`);
  return {
    launchd: {
      'runtime flag': plist([node, '--use-env-proxy', script, 'daemon']),
      'npx pinned to a version': plist([npx, '--yes', '@vibe-cafe/vibe-usage@0.15.0', 'daemon']),
      'npx without a version': plist([npx, '--yes', '@vibe-cafe/vibe-usage', 'daemon']),
      'env launcher, script gone': plist(['/usr/bin/env', 'node', goneScript, 'daemon']),
      'shell wrapper': plist(['/bin/sh', '-c', `${node} ${script} daemon`]),
    },
    systemd: {
      'quoted paths': unit(`"${node}" "${spacedScript}" daemon`),
      'ignore-failure prefix': unit(`-${node} ${script} daemon`),
      'runtime flag': unit(`${node} --use-env-proxy ${script} daemon`),
      'npx pinned to a version': unit(`${npx} --yes @vibe-cafe/vibe-usage@0.15.0 daemon`),
      'env launcher, script gone': unit(`/usr/bin/env node ${goneScript} daemon`),
      'shell wrapper': unit(`/bin/sh -c '${node} ${script} daemon'`),
    },
  };
}
