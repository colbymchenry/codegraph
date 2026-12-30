import * as fs from 'fs';
import * as path from 'path';
import { MAX_SOURCE_FILE_SIZE_BYTES, readSourceText } from '../file-limits';
import { isMissingPathError } from '../utils';

// Read only regular project inputs. A config or external block cannot opt a
// project into reading an arbitrary local path through a symlink.
function withMpxInput<T>(root: string, name: string, use: (file: string) => T): T | undefined {
  const file = path.resolve(root, name);
  if (!file.startsWith(root + path.sep)) return;
  try {
    if (fs.realpathSync.native(file) !== file) return;
    const stats = fs.statSync(file);
    if (!stats.isFile() || stats.size > MAX_SOURCE_FILE_SIZE_BYTES) return;
    return use(file);
  } catch (e) {
    if (!isMissingPathError(e)) throw e;
    return;
  }
}

export function hasMpxInput(root: string, name: string): boolean {
  return withMpxInput(root, name, () => true) ?? false;
}

export function readMpxInput(root: string, name: string): string | undefined {
  return withMpxInput(root, name, readSourceText) ?? undefined;
}
