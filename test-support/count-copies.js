import fs, { statSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

/**
 * Count the files copied with copyFileSync() and their bytes until `stop()`
 * (or the end of test `t`): how a SQLite store would reach the temp directory.
 */
export function countCopies(t) {
  const real = fs.copyFileSync;
  const seen = { count: 0, bytes: 0 };
  const restore = () => {
    fs.copyFileSync = real;
    syncBuiltinESMExports();
  };
  fs.copyFileSync = (from, ...rest) => {
    seen.count += 1;
    seen.bytes += statSync(from).size;
    return real(from, ...rest);
  };
  syncBuiltinESMExports();
  t?.after(restore);
  return {
    stop() {
      restore();
      return { ...seen };
    },
  };
}
