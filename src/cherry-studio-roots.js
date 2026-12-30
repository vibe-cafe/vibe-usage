import { existsSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';
import { homedir } from 'node:os';
import { readJsonSafe } from './parsers/fs-utils.js';

/**
 * Every data directory Cherry Studio may have used, the default one first
 * (checked against v2.2.12). The default is Electron's `userData` of the app
 * named `CherryStudio`. A directory chosen in its settings is recorded in
 * `~/.cherrystudio/boot-config.json` under `app.user_data_path`, an object of
 * executable path → directory (`src/main/core/preboot/userDataLocation.ts`),
 * so one computer can have several. Cherry Studio only accepts absolute paths
 * there, and leaves the previous directory in place when it moves.
 */
export function cherryStudioDataDirs(bootConfig, env = process.env, platform = process.platform, home = homedir()) {
  const path = platform === 'win32' ? win32 : posix;
  let appData;
  if (platform === 'darwin') appData = path.join(home, 'Library', 'Application Support');
  else if (platform === 'win32') appData = env.APPDATA?.trim() || path.join(home, 'AppData', 'Roaming');
  else appData = env.XDG_CONFIG_HOME?.trim() || path.join(home, '.config');

  const configured = Object.values(bootConfig?.['app.user_data_path'] ?? {})
    .filter(dir => typeof dir === 'string' && path.isAbsolute(dir));
  return [...new Set([path.join(appData, 'CherryStudio'), ...configured])];
}

/** `Data/cherrystudio.sqlite` of every data directory. Cherry Studio 1.x has no such file. */
export function getCherryStudioDbPaths() {
  const bootConfig = readJsonSafe(join(homedir(), '.cherrystudio', 'boot-config.json'));
  return cherryStudioDataDirs(bootConfig).map(dir => join(dir, 'Data', 'cherrystudio.sqlite'));
}

export function findCherryStudioDbs() {
  return getCherryStudioDbPaths().filter(existsSync);
}
