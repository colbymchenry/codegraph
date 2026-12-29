import * as fs from 'fs';
import * as path from 'path';
import { readSourceText } from '../file-limits';
import { isMissingPathError } from '../utils';

export const assetExtension = /\.(?:png|jpe?g|webp|svg|gif|avif|bmp|ico|woff2?|ttf|otf|eot)$/i;

// Read only regular project inputs. A config or external block cannot opt a
// project into reading an arbitrary local path through a symlink.
function withMpxInput<T>(root: string, name: string, use: (file: string) => T): T | undefined {
  const file = path.resolve(root, name);
  if (!file.startsWith(root + path.sep)) return;
  try {
    if (fs.realpathSync.native(file) !== file || !fs.statSync(file).isFile()) return;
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
