/**
 * Opting a project in to an index outside it (`codegraph init --external`).
 * Finding that index again is `getCodeGraphDir`'s job.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  canonicalProjectRoot,
  choosesWindowsSharedDir,
  classifyFolder,
  folderProblemMessage,
  foreignFolderReason,
  makeRecordedFolder,
  holdsDatabase,
  indexRecordRoot,
  locateDataDir,
  recordWinsOver,
  unreadableRecordRefusal,
} from './directory';
import {
  defaultIndexParent,
  indexKey,
  indexRecordFile,
  indexRecordsDir,
  INDEX_MARKER_FILENAME,
  makeIndexFolder,
  readIndexRecord,
  writeIndexRecord,
} from './index-records';
import { escapesRoot } from './utils';

/** The name of the network or virtual file system `dir` is on, or null. */
export type FileSystemProbe = (dir: string) => string | null;

/** `statfs` types of the Linux file systems whose SQLite locking or WAL can't be relied on, or that are slow. */
const REMOTE_FS_TYPES = new Map<number, string>([
  [0x6969, 'NFS'],
  [0x517b, 'SMB'],
  [0xfe534d42, 'SMB'],
  [0xff534d42, 'CIFS'],
  [0x65735546, 'FUSE'],
  [0x01021997, '9p'],
]);

export const probeFileSystem: FileSystemProbe = (dir) => {
  try {
    // realpath.native turns a mapped drive into its UNC path.
    if (process.platform === 'win32') {
      return /^\\\\(?![?.]\\[A-Za-z]:)/.test(fs.realpathSync.native(dir)) ? 'a network share' : null;
    }
    if (process.platform !== 'linux') return null;
    // The type is a signed word on 32-bit builds.
    return REMOTE_FS_TYPES.get(fs.statfsSync(dir).type >>> 0) ?? null;
  } catch {
    return null;
  }
};

export interface OptInOptions {
  /** `--index-dir`: the folder to put the index folder in. */
  indexDir?: string;
  recordsDir?: string;
  defaultParent?: string;
  probe?: FileSystemProbe;
}

export interface OptInResult {
  folder: string;
  warnings: string[];
}

/** `p` with the links in its existing part resolved. */
function resolveExisting(p: string): string {
  const parent = path.dirname(p);
  if (parent === p || fs.existsSync(p)) return canonicalProjectRoot(p);
  return path.join(resolveExisting(parent), path.basename(p));
}

/**
 * The folder `--external` (no `indexDir`) or `--index-dir` means for this
 * project, and the root its record is kept under. Throws when the parent can't
 * be used.
 */
export function externalIndexPlace(
  projectRoot: string,
  options: Pick<OptInOptions, 'indexDir' | 'defaultParent'> = {}
): { root: string; folder: string } {
  const { indexDir } = options;
  if (indexDir !== undefined && !indexDir.trim()) {
    throw new Error('--index-dir needs a folder path, and it is empty.');
  }
  const parent = indexDir === undefined
    ? options.defaultParent ?? defaultIndexParent()
    : path.resolve(indexDir.replace(/^~(?=$|[\\/])/, () => os.homedir()));

  // Inside the project it would be indexed and watched as part of the project.
  const within = path.relative(canonicalProjectRoot(projectRoot), resolveExisting(parent));
  if (!escapesRoot(within)) {
    throw new Error(`${parent} is inside the project. Choose a folder outside it.`);
  }
  if (fs.existsSync(parent) && !fs.statSync(parent).isDirectory()) {
    throw new Error(`${parent} is a file, not a folder.`);
  }

  const root = indexRecordRoot(projectRoot);
  const name = path.basename(canonicalProjectRoot(projectRoot)) || 'project';
  return { root, folder: path.join(parent, `${name}-${indexKey(root)}`) };
}

/**
 * Is `folder`, built from the project's name, the place on record? The parent is
 * what `--index-dir` names: a relinked project keeps its old folder name, and
 * another casing on a WSL drive gives a new one.
 */
export function isRecordedPlace(recorded: string, folder: string): boolean {
  return indexRecordRoot(path.dirname(recorded)) === indexRecordRoot(path.dirname(folder));
}

/** The option of `init` and `move` that means `folder`, expanded so it can be pasted. */
export function placeOption(indexDir: string | undefined, folder: string): string {
  return indexDir === undefined ? '--external' : `--index-dir "${path.dirname(folder)}"`;
}

/** How to get a project registered with its index in `recorded` to the place `option` names. */
export function otherPlaceAdvice(projectRoot: string, recorded: string, option: string): string {
  const project = path.resolve(projectRoot);
  const state = classifyFolder(recorded, projectRoot);
  if (state.kind === 'file' || state.kind === 'unreachable') {
    return `${folderProblemMessage(projectRoot, state)} Then run this command again.`;
  }
  if (state.kind === 'missing') {
    const record = indexRecordFile(indexRecordRoot(projectRoot));
    return `${recorded} is missing (its drive may not be mounted). Mount it, or delete ${record} to drop the registration.`;
  }
  const inside = locateDataDir(projectRoot);
  if (!state.database && (inside.external || !holdsDatabase(inside.dir))) {
    return `Run "codegraph uninit" in ${project} to drop that registration, then run this command again.`;
  }
  if (state.database && state.kind === 'foreign') {
    return `${foreignFolderReason(recorded, projectRoot)} Then run this command again.`;
  }
  // With it set, `move` is refused and `uninit` acts on the folder it names too.
  const unset = choosesWindowsSharedDir(projectRoot) ? 'Unset CODEGRAPH_DIR first. ' : '';
  return (
    unset +
    `To move it, run "codegraph move --internal", then "codegraph move ${option}", in ${project}. ` +
    'Or run "codegraph uninit" there to remove the project\'s index.'
  );
}

/** What to say about an index folder on a file system SQLite is unsure on. */
export function fileSystemWarnings(folder: string, probe: FileSystemProbe = probeFileSystem): string[] {
  const fileSystem = probe(folder);
  return fileSystem
    ? [`${folder} is on ${fileSystem}. SQLite can be slow or fail to lock there; a folder on a local disk is safer.`]
    : [];
}

/**
 * Register an external index folder for the project and create it. Repeating it
 * for the same place recreates a missing folder. Throws, having created
 * nothing, when the place can't be used.
 */
export function optInExternalIndex(projectRoot: string, options: OptInOptions = {}): OptInResult {
  const { recordsDir = indexRecordsDir(), probe = probeFileSystem } = options;
  // A record applies only while its project is there.
  if (!fs.statSync(projectRoot, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`${projectRoot} is not a folder.`);
  }
  const { root, folder } = externalIndexPlace(projectRoot, options);
  const refuseOtherPlace = (first: string): void => {
    if (!isRecordedPlace(first, folder)) {
      throw new Error(
        `This project is already registered with its index in ${first}. It was not changed. ` +
          otherPlaceAdvice(projectRoot, first, placeOption(options.indexDir, folder))
      );
    }
  };

  const warnings: string[] = [];
  const existing = readIndexRecord(root, recordsDir);
  if (existing && !existing.record) {
    throw new Error(unreadableRecordRefusal(projectRoot, existing, 'Nothing was changed.'));
  }
  let registered: string;
  if (existing) {
    registered = existing.record.folder;
    refuseOtherPlace(registered);
    makeRecordedFolder(projectRoot, registered);
  } else {
    const inside = locateDataDir(projectRoot);
    if (!inside.external && holdsDatabase(inside.dir) && !recordWinsOver(projectRoot, path.basename(inside.dir))) {
      throw new Error(
        `${inside.dir} holds a codegraph.db, which would be used instead of an external index. ` +
          'Delete it, or run "codegraph init" without --external to build the index there.'
      );
    }
    const fresh = !fs.existsSync(folder);
    registered = writeIndexRecord({ root, folder }, () => makeIndexFolder(folder, root), recordsDir).folder;
    // Lost to another process that chose another place: take our folder back.
    if (fresh && canonicalProjectRoot(registered) !== canonicalProjectRoot(folder)) {
      fs.rmSync(path.join(folder, INDEX_MARKER_FILENAME), { force: true });
      try { fs.rmdirSync(folder); } catch { /* not empty */ }
    }
    refuseOtherPlace(registered);
  }

  warnings.push(...fileSystemWarnings(registered, probe));
  return { folder: registered, warnings };
}
