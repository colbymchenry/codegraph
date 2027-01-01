/**
 * Helpers shared across `AgentTarget` implementations.
 *
 * Lifted from the original `config-writer.ts` so each target can
 * compose them without inheritance. Kept deliberately small — the
 * targets are different enough (JSON vs TOML vs Markdown, varying
 * idempotency markers) that a base class would force the awkward
 * shape onto everyone.
 */

import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { FileTrackingOptions, WriteResult } from './types';
import {
  CODEGRAPH_INSTRUCTIONS_BLOCK,
  CODEGRAPH_SECTION_START,
  CODEGRAPH_SECTION_END,
  OPENCODE_INSTRUCTIONS_BLOCK,
} from '../instructions-template';

/**
 * The MCP-server config block codegraph injects. Same shape across
 * all JSON-shaped agent configs (Claude, Cursor, opencode), only the
 * surrounding wrapper differs. Codex (TOML) builds its own block.
 */
export function getMcpServerConfig(): { type: string; command: string; args: string[] } {
  return {
    type: 'stdio',
    command: 'codegraph',
    args: ['serve', '--mcp'],
  };
}

/**
 * The same server as a bare `{ command, args }`, for agents whose documented
 * stdio entry has no `type` key.
 */
export function getStdioServerConfig(): { command: string; args: string[] } {
  const { command, args } = getMcpServerConfig();
  return { command, args };
}

/**
 * The folder an agent's `*_HOME`-style variable names, or `fallback` when it
 * is unset or blank. A leading `~` is the user's home and a relative path is
 * taken from the working directory, so the installer writes where the agent
 * reads. Installing to the fallback while the agent reads the override is a
 * silent no-op: the files are written, and nothing ever looks at them (#1627).
 */
export function configDirFromEnv(name: string, fallback: string): string {
  const value = process.env[name]?.trim();
  if (!value) return fallback;
  const inHome = value === '~' || value.startsWith('~/') || value.startsWith('~\\');
  return path.resolve(inHome ? path.join(os.homedir(), value.slice(1)) : value);
}

/**
 * Permissions list for Claude `settings.json`. Other targets that
 * have a permissions concept can compose this list directly.
 *
 * One server-scoped wildcard rather than a per-tool list. By default only
 * `codegraph_explore` is even LISTED to the agent (see DEFAULT_MCP_TOOLS in
 * mcp/tools.ts), so in practice explore is the only tool this auto-approves —
 * but the wildcard means that if a user re-enables another tool via
 * CODEGRAPH_MCP_TOOLS, it's already pre-approved (no permission prompt, no
 * hand-editing settings.json), and future tools are covered too. Claude only
 * honors globs after a literal `mcp__<server>__` prefix, so this exact string
 * is the way to allow-all for one server; a bare `mcp__codegraph` or `*` is
 * ignored. The allowlist gates PROMPTING, not visibility, so a superset here
 * never makes a hidden tool appear.
 */
export function getCodeGraphPermissions(): string[] {
  return ['mcp__codegraph__*'];
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Read a JSON object, returning `{}` for a missing file, invalid JSON
 * or any other JSON value.
 *
 * Read-only, and deliberately silent: every target's `detect()` reads
 * its agent's config on every `codegraph install`, and most of those
 * agents codegraph was never installed into. A warning about a file we
 * are not going to touch is noise, and a `<path>.backup` beside it is a
 * bug — `install --refresh` promises unconfigured agents are "skipped
 * untouched", and an empty `~/.gemini/config/mcp_config.json` was
 * getting backed up by the detection pass alone (issue #1870).
 *
 * Preserving a config we can't use is `writeJsonFile`'s job — it runs
 * only where one is actually about to be overwritten.
 */
export function readJsonFile(filePath: string): Record<string, any> {
  if (!fs.existsSync(filePath)) {
    return {};
  }
  try {
    return parseJsonObject(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return {};
  }
}

interface JsonFileSnapshot {
  bytes: Buffer | undefined;
  data: Record<string, any>;
}

/** Keep the original bytes when the caller needs to detect a competing edit. */
export function readJsonFileSnapshotForWrite(filePath: string): JsonFileSnapshot {
  const bytes = readFileForWrite(filePath, () => fs.readFileSync(filePath));
  return { bytes, data: bytes === undefined ? {} : parseJsonObject(bytes.toString('utf-8')) };
}

function readFileForWrite<T>(filePath: string, read: () => T): T | undefined {
  try {
    return read();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      try {
        // Follow links: a dangling target may be created, but a file that
        // has appeared since the failed read must not be replaced.
        if (!fs.statSync(filePath, { throwIfNoEntry: false })) return undefined;
      } catch (statError) {
        err = statError;
      }
    }
    const reason = err instanceof Error ? err.message : String(err);
    throw new ConfigNotEditableError(
      `${path.resolve(filePath)} could not be read (${reason}), so it was left as it is.`,
    );
  }
}

function parseJsonObject(text: string): Record<string, any> {
  try {
    const config = JSON.parse(text);
    return isJsonObject(config) ? config : {};
  } catch {
    return {};
  }
}

/**
 * Every spelling of the front-load prompt-hook command an installer has
 * written: the launcher on PATH is `codegraph.cmd` on Windows, and a config
 * file can carry the other platform's form across a sync.
 */
export const PROMPT_HOOK_FORMS = ['codegraph prompt-hook', 'codegraph.cmd prompt-hook'];

/**
 * Whether a hook command runs `codegraph prompt-hook`. Matched by substring so
 * an `npx @colbymchenry/codegraph prompt-hook` form is recognized too.
 */
export function isPromptHookCommand(command: unknown): boolean {
  return typeof command === 'string' && PROMPT_HOOK_FORMS.some((f) => command.includes(f));
}

/**
 * Write a file atomically: exclusively create a temporary sibling, then rename.
 *
 * Prevents corruption if the process crashes mid-write. The temporary
 * file is cleaned up on write or rename failure.
 *
 * A symbolic link is written through, never replaced (#2721). Renaming
 * onto the link's own path swapped the link for a regular copy, so a
 * `~/.codex/AGENTS.md -> ~/dotfiles/AGENTS.md` kept in a dotfiles repo
 * stopped reaching the shared file. The write lands on the file at the end
 * of the link instead, and the link itself, relative or absolute, is left
 * as it was. A link to a file that doesn't exist yet gets that file
 * created, but only in a folder that already exists, as writing through it
 * in a shell would: no folder is ever created where a link points. When the
 * linked file can't be written, the error names the link and nothing
 * changes.
 */
export function atomicWriteFileSync(filePath: string, content: string, beforeRename?: (target: string) => void): void {
  if (!isSymbolicLink(filePath)) {
    writeThenRename(filePath, content, true, beforeRename);
    return;
  }
  let target = filePath;
  try {
    target = linkTarget(filePath);
    writeThenRename(target, content, false, beforeRename);
  } catch (err) {
    if (err instanceof ConfigNotEditableError) throw err;
    throw linkWriteError(filePath, target, err);
  }
}

function writeThenRename(
  filePath: string,
  content: string,
  createFolder: boolean,
  beforeRename?: (target: string) => void,
): void {
  const name = path.basename(filePath);
  if (!name || !filePath.endsWith(name)) {
    throw Object.assign(new Error(`Expected a config file path: ${filePath}`), { code: 'EISDIR' });
  }
  const dir = path.dirname(filePath);
  if (createFolder && !fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  // Keep the original parent spelling, including Windows drive-relative paths.
  const prefix = filePath.slice(0, -name.length);
  // Start with a different character so the temp can never have the destination's name.
  const marker = name.startsWith('.') ? '_' : '.';
  for (let attempt = 1; ; attempt++) {
    const tmpPath = prefix + marker + randomBytes(6).toString('base64url');
    let fd: number;
    try {
      fd = fs.openSync(tmpPath, 'wx');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST' && attempt < 5) continue;
      throw err;
    }
    try {
      try {
        fs.writeFileSync(fd, content);
      } finally {
        fs.closeSync(fd);
      }
      beforeRename?.(filePath);
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      throw err;
    }
    return;
  }
}

/** True when `p` itself is a symbolic link (on Windows, also a junction). */
function isSymbolicLink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * The file a symbolic link ends at, through any chain of links. It may not
 * exist yet: each hop of a dangling chain is resolved from the real folder
 * that holds the link, as the OS resolves it, not by joining names.
 */
function linkTarget(link: string): string {
  try {
    return fs.realpathSync(link);
  } catch {
    let current = link;
    for (let hop = 0; hop < 40 && isSymbolicLink(current); hop++) {
      current = path.resolve(fs.realpathSync(path.dirname(current)), fs.readlinkSync(current));
    }
    if (isSymbolicLink(current)) {
      throw Object.assign(new Error('too many levels of symbolic links'), { code: 'ELOOP' });
    }
    return current;
  }
}

/** Whether two config names resolve to the same destination, even through dangling links. */
export function sameConfigDestination(first: string, second: string): boolean {
  const resolve = (file: string) => {
    const target = linkTarget(path.resolve(file));
    try { return path.join(fs.realpathSync(path.dirname(target)), path.basename(target)); }
    catch { return target; }
  };
  try {
    // On a case-insensitive volume realpath can preserve different spellings
    // of the same destination. A dangling link has no identity to compare yet.
    const a = fs.statSync(first, { bigint: true, throwIfNoEntry: false });
    const b = fs.statSync(second, { bigint: true, throwIfNoEntry: false });
    if (a && b && a.ino !== 0n && a.dev === b.dev && a.ino === b.ino) return true;
    return resolve(first) === resolve(second);
  } catch { return false; }
}

function linkWriteError(link: string, target: string, cause: unknown): Error {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  const why = code === 'ENOENT' ? 'its folder does not exist'
    : code === 'EACCES' || code === 'EROFS' ? 'it is read-only'
    : code === 'EPERM' || code === 'EBUSY' ? 'it is read-only or in use'
    : cause instanceof Error ? cause.message : String(cause);
  const message = target === link
    ? `${link} is a symbolic link that can't be followed (${why}).`
    : `${link} is a symbolic link to ${target}, which can't be written (${why}).`;
  return Object.assign(
    new Error(`${message} CodeGraph writes through links and never replaces one with a copy: fix the link or make its file writable, then run this again.`, { cause }),
    { code },
  );
}

/**
 * Delete a file that codegraph's change left with nothing of the user's in
 * it. A symbolic link is kept instead and `emptied` is written through it:
 * the link is the user's, usually into a shared dotfiles folder, and
 * deleting it would leave codegraph's entry behind in the shared file
 * (#2721). Returns false if unlinking the file failed.
 */
export function removeFileUnlessLinked(filePath: string, emptied: string): boolean {
  return removeFileOrEmptyLink(filePath, emptied) === 'removed';
}

/** The file action for deleting a config whose only remaining entry belonged to CodeGraph. */
export function removeEmptyConfigFile(filePath: string, emptied: string): WriteResult['files'][number] {
  const action = removeFileOrEmptyLink(filePath, emptied);
  return { path: filePath, action: action === 'remove-failed' ? 'config-remove-failed' : action };
}

function removeFileOrEmptyLink(filePath: string, emptied: string): 'removed' | 'not-found' | 'remove-failed' {
  if (isSymbolicLink(filePath)) {
    atomicWriteFileSync(filePath, emptied);
    return 'removed';
  }
  try {
    fs.unlinkSync(filePath);
    return 'removed';
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' ? 'not-found' : 'remove-failed';
  }
}

/** A config file can't be edited safely. */
export class ConfigNotEditableError extends Error {
  /** Files changed before the operation reached the config it could not edit. */
  changedFiles?: WriteResult['files'];
  /** The active setup completed before cleanup of obsolete files failed. */
  legacyCleanupIncomplete?: boolean;

  constructor(fileOrMessage: string, problem?: string) {
    super(problem === undefined ? fileOrMessage :
      `${fileOrMessage} ${problem}. CodeGraph can't add or update its server there safely, ` +
      'so the file was not changed: fix it, or move it aside, then run `codegraph install` again.',
    );
    this.name = 'ConfigNotEditableError';
  }
}

/**
 * Track file changes as they complete, so a later failure can report them.
 * Append each result and any uninstall warnings before attempting the next edit.
 */
export function writeWithFileTracking(
  opts: FileTrackingOptions,
  write: (files: WriteResult['files'], uninstallNotes: string[]) => string[] | void,
): WriteResult {
  const files: WriteResult['files'] = [];
  const uninstallNotes: string[] = [];
  try {
    const notes = write(files, uninstallNotes) ?? (uninstallNotes.length > 0 ? uninstallNotes : undefined);
    return notes === undefined ? { files } : { files, notes };
  } catch (err) {
    if (opts.reportUninstallProgress) {
      opts.reportUninstallProgress({ files, notes: uninstallNotes });
      throw err;
    }
    const changedFiles = files.filter(({ action }) =>
      action === 'created' || action === 'updated' || action === 'removed',
    );
    if (changedFiles.length > 0) {
      if (err instanceof ConfigNotEditableError) {
        err.changedFiles = changedFiles;
      } else {
        opts.reportCompletedChanges?.(changedFiles);
      }
    }
    throw err;
  }
}

/**
 * Back up invalid JSON or a non-object root before replacing it.
 * Leave missing files and JSON objects alone.
 */
export function backupUnparseableJson(filePath: string, bytes?: Buffer): void {
  if (bytes === undefined && !fs.existsSync(filePath)) return;
  try {
    const text = bytes?.toString('utf-8') ?? fs.readFileSync(filePath, 'utf-8');
    if (isJsonObject(JSON.parse(text))) return;
    console.warn(`  Warning: ${path.basename(filePath)} is not a JSON object.`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`  Warning: Could not parse ${path.basename(filePath)}: ${msg}`);
  }
  backupJsonFile(filePath);
}

export function backupJsonFile(filePath: string): void {
  let reason = 'all 1000 backup names are taken';
  for (let i = 0; i < 1000; i++) {
    const dest = i === 0 ? filePath + '.backup' : `${filePath}.backup.${i}`;
    try {
      // Even a dangling link owns its name. Claim a free name exclusively
      // in case another writer gets there between the check and the copy.
      if (fs.lstatSync(dest, { throwIfNoEntry: false })) continue;
      fs.copyFileSync(filePath, dest, fs.constants.COPYFILE_EXCL);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
      reason = err instanceof Error ? err.message : String(err);
      break;
    }
    console.warn('  A backup will be created before overwriting.');
    if (i > 0) {
      console.warn(`  An earlier backup was kept: this one is ${path.basename(dest)}.`);
    }
    return;
  }
  throw new ConfigNotEditableError(
    `${path.resolve(filePath)} could not be backed up (${reason}), so it was left as it is.`,
  );
}

/** Return the server map, backing up the file before replacing a malformed value. */
export function mcpServersForWrite(config: Record<string, unknown>, filePath: string): Record<string, unknown> {
  const servers = config.mcpServers;
  if (isJsonObject(servers)) return servers;
  if (servers != null) {
    console.warn(`  Warning: "mcpServers" in ${path.basename(filePath)} is not a JSON object.`);
    backupJsonFile(filePath);
  }
  const empty = {};
  config.mcpServers = empty;
  return empty;
}

/**
 * Atomic JSON write. Trailing newline matches the convention every
 * existing target had — preserves diff-friendly file shape.
 *
 * The single point where a target replaces a JSON config, so it is also
 * where an unparseable one gets preserved (issue #1870) — reading a
 * config no longer has that side effect.
 */
export function writeJsonFile(filePath: string, data: Record<string, any>, snapshot?: JsonFileSnapshot): void {
  if (snapshot === undefined || snapshot.bytes !== undefined) backupUnparseableJson(filePath, snapshot?.bytes);
  const beforeRename = snapshot && ((target: string) => {
    const current = readFileForWrite(target, () => fs.readFileSync(target));
    const original = snapshot.bytes;
    const unchanged = original === undefined ? current === undefined : current !== undefined && original.equals(current);
    if (!unchanged) {
      throw new ConfigNotEditableError(`${path.resolve(filePath)} changed during installation, so it was left as it is. Run the install again to apply the changes.`);
    }
  });
  atomicWriteFileSync(filePath, JSON.stringify(data, null, 2) + '\n', beforeRename);
}

/**
 * Compare two JSON values for deep equality, ignoring key order.
 *
 * Used for idempotency: when the on-disk config already exactly
 * matches what we'd write, return action=`unchanged` instead of
 * re-writing (and emitting a confusing "Updated" log line).
 */
export function jsonDeepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return a === b;
  if (typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((v, i) => jsonDeepEqual(v, b[i]));
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const ak = Object.keys(ao).sort();
  const bk = Object.keys(bo).sort();
  if (ak.length !== bk.length) return false;
  if (!ak.every((k, i) => k === bk[i])) return false;
  return ak.every((k) => jsonDeepEqual(ao[k], bo[k]));
}

/** A text file as lines, without their line breaks, and the line break it uses. */
export interface TextLines {
  lines: string[];
  eol: '\n' | '\r\n';
}

export function splitText(content: string): TextLines {
  const first = /\r\n|\r|\n/.exec(content);
  const lines = content.length === 0 ? [] : content.split(/\r\n|\r|\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return { lines, eol: first?.[0] === '\r\n' ? '\r\n' : '\n' };
}

/** The lines joined with the file's own line break, ending with one; no trailing blank lines. */
export function joinText(text: TextLines): string {
  const lines = [...text.lines];
  while (lines.length > 0 && (lines[lines.length - 1] ?? '').trim() === '') lines.pop();
  return lines.length === 0 ? '' : lines.join(text.eol) + text.eol;
}

/** One marker-delimited block: `start` is the start marker's offset, `end` is just past the end marker. */
interface MarkedSection {
  start: number;
  end: number;
}

/**
 * True when the marker at `at` is alone on its line: only spaces or tabs
 * around it (plus a file-leading BOM, or the `\r` of a CRLF). Every block
 * codegraph has ever written puts its markers on lines of their own, so a
 * marker the user quotes inside a sentence is their text, not a block edge.
 */
function markerOnOwnLine(content: string, at: number, length: number): boolean {
  for (let i = at - 1; i >= 0 && content[i] !== '\n'; i--) {
    if (content[i] !== ' ' && content[i] !== '\t' && content[i] !== '\uFEFF') return false;
  }
  for (let i = at + length; i < content.length && content[i] !== '\n'; i++) {
    if (content[i] !== ' ' && content[i] !== '\t' && content[i] !== '\r') return false;
  }
  return true;
}

/**
 * Every well-formed marker block in `content`, in file order. Each end
 * marker closes the nearest start marker before it, so a block never
 * contains another start marker. A start marker left without its end (half
 * of a block deleted by hand) and an end marker without its start are plain
 * text — neither can stretch a block over the user's own content.
 *
 * Issue #2506: the first start marker was paired with the first end marker
 * anywhere in the file, so one stray start marker above the real block made
 * an upgrade's refresh replace everything between them — the whole file,
 * when the stray marker was its first line.
 */
function findMarkedSections(content: string, startMarker: string, endMarker: string): MarkedSection[] {
  const marks: Array<{ at: number; isStart: boolean }> = [];
  for (const [marker, isStart] of [[startMarker, true], [endMarker, false]] as const) {
    for (let at = content.indexOf(marker); at !== -1; at = content.indexOf(marker, at + marker.length)) {
      if (markerOnOwnLine(content, at, marker.length)) marks.push({ at, isStart });
    }
  }
  marks.sort((a, b) => a.at - b.at);

  const sections: MarkedSection[] = [];
  let open = -1;
  for (const mark of marks) {
    if (mark.isStart) {
      open = mark.at;
    } else if (open !== -1) {
      sections.push({ start: open, end: mark.at + endMarker.length });
      open = -1;
    }
  }
  return sections;
}

/** The line break `text` uses (its first one); `\n` when it has none. */
function lineBreakOf(text: string): '\n' | '\r\n' {
  const nl = text.indexOf('\n');
  return nl > 0 && text[nl - 1] === '\r' ? '\r\n' : '\n';
}

function withLineBreaks(text: string, eol: string): string {
  return text.replace(/\r?\n/g, eol);
}

/** True when `text` holds nothing but whitespace (and a BOM). */
function isBlank(text: string): boolean {
  return text.replace(/^\uFEFF/, '').trim() === '';
}

/**
 * `content` without the given blocks. Only the whitespace touching a removed
 * block changes: the text on either side is rejoined with one blank line, or
 * with nothing at the start or end of the file.
 */
function dropMarkedSections(content: string, sections: readonly MarkedSection[], eol: string): string {
  let out = content.slice(0, sections[0]!.start);
  for (let i = 0; i < sections.length; i++) {
    const nextStart = i + 1 < sections.length ? sections[i + 1]!.start : content.length;
    const left = out.replace(/[ \t\r\n]+$/, '');
    const right = content.slice(sections[i]!.end, nextStart).replace(/^[ \t\r\n]+/, '');
    if (right === '') out = isBlank(left) ? left : left + eol;
    else if (isBlank(left)) out = left + right;
    else out = left + eol + eol + right;
  }
  return out;
}

/**
 * Replace or append a marker-delimited section in a markdown-ish file.
 *
 * Used for the `<!-- CODEGRAPH_START --> ... <!-- CODEGRAPH_END -->` block
 * every target writes into its instructions file. Only the bytes between the
 * first block's markers change: everything outside them — the user's text,
 * their line endings, a missing final newline, a BOM, a stray marker — is
 * kept byte-for-byte. The block is written with the line breaks it already
 * had, so a CRLF file stays CRLF. Further blocks (duplicates) are removed,
 * keeping the text around them. With no block yet, the section is appended
 * after the existing bytes, which are left exactly as they were.
 *
 * Returns `created` when the file didn't exist; `updated` when a block was
 * found and rewritten; `appended` when none was found and the section was
 * added at the end; `unchanged` when the file already holds exactly one
 * block matching `body`.
 */
export function replaceOrAppendMarkedSection(
  filePath: string,
  body: string,
  startMarker: string,
  endMarker: string,
): 'created' | 'updated' | 'appended' | 'unchanged' {
  if (!fs.existsSync(filePath)) {
    atomicWriteFileSync(filePath, body + '\n');
    return 'created';
  }

  const content = fs.readFileSync(filePath, 'utf-8');
  const sections = findMarkedSections(content, startMarker, endMarker);

  if (sections.length > 0) {
    const [first, ...duplicates] = sections;
    const block = withLineBreaks(body, lineBreakOf(content.slice(first!.start, first!.end)));
    let next = content.slice(0, first!.start) + block + content.slice(first!.end);
    if (duplicates.length > 0) {
      const shift = block.length - (first!.end - first!.start);
      next = dropMarkedSections(
        next,
        duplicates.map((s) => ({ start: s.start + shift, end: s.end + shift })),
        lineBreakOf(content),
      );
    }
    if (next === content) {
      return 'unchanged';
    }
    atomicWriteFileSync(filePath, next);
    return 'updated';
  }

  // No block yet — append one, separated by a blank line. Nothing already in
  // the file is trimmed or rewritten; only line breaks are added, in the
  // file's own style.
  const eol = lineBreakOf(content);
  const block = withLineBreaks(body, eol);
  if (isBlank(content)) {
    atomicWriteFileSync(filePath, (content.startsWith('\uFEFF') ? '\uFEFF' : '') + block + eol);
    return 'appended';
  }
  const sep = /\n[ \t]*\r?\n[ \t\r]*$/.test(content) ? '' : /\n[ \t\r]*$/.test(content) ? eol : eol + eol;
  atomicWriteFileSync(filePath, content + sep + block + eol);
  return 'appended';
}

/**
 * Upsert the CodeGraph instructions block into an agent instructions
 * file (CLAUDE.md / AGENTS.md / GEMINI.md). The one write shared by
 * every target — `install`, and the `install --refresh` that
 * `codegraph upgrade` runs: self-heals a stale pre-#529 long block
 * (markers match → replaced by the current short one), appends after
 * existing user content otherwise, never changes a byte outside the
 * block (#2506), and reports `unchanged` on byte-equal re-runs so
 * install stays idempotent. See `instructions-template.ts` for why this
 * block exists (#704: subagents + non-MCP harnesses never see the MCP
 * initialize instructions). OpenCode passes its own `block` (#1267).
 */
export function upsertInstructionsEntry(
  file: string,
  block: string = CODEGRAPH_INSTRUCTIONS_BLOCK,
): { path: string; action: 'created' | 'updated' | 'unchanged' } {
  const action = replaceOrAppendMarkedSection(
    file,
    blockToWrite(file, block),
    CODEGRAPH_SECTION_START,
    CODEGRAPH_SECTION_END,
  );
  return { path: file, action: action === 'appended' ? 'updated' : action };
}

/**
 * `block`, unless it is the plain block and `file` already holds OpenCode's
 * (#1267). Agents share instructions files — the project's AGENTS.md is read by
 * Codex, Droid, Kimi, Pi and OpenCode, and dotfiles often link several agents'
 * files to one — and OpenCode's block names the tool both ways, so it serves
 * every agent reading the file. Keeping it settles a shared file on one block
 * whatever order the agents install in; otherwise each install would rewrite
 * the other agent's block.
 */
function blockToWrite(file: string, block: string): string {
  if (block !== CODEGRAPH_INSTRUCTIONS_BLOCK) return block;
  let content: string;
  try {
    content = fs.readFileSync(file, 'utf-8');
  } catch {
    return block;
  }
  const first = findMarkedSections(content, CODEGRAPH_SECTION_START, CODEGRAPH_SECTION_END)[0];
  if (!first) return block;
  const existing = withLineBreaks(content.slice(first.start, first.end), '\n');
  return existing === OPENCODE_INSTRUCTIONS_BLOCK ? OPENCODE_INSTRUCTIONS_BLOCK : block;
}

/** Inverse of `upsertInstructionsEntry`: strip the CodeGraph block from `file`, if it has one. */
export function removeInstructionsEntry(file: string): { path: string; action: ReturnType<typeof removeMarkedSection> } {
  return { path: file, action: removeMarkedSection(file, CODEGRAPH_SECTION_START, CODEGRAPH_SECTION_END) };
}

/**
 * `content` with every well-formed marker block removed, or `null` when it
 * has none. A stray start or end marker is left alone (see
 * `findMarkedSections`), and only the whitespace touching a removed block
 * changes. Shared by `removeMarkedSection` and the Cursor rules-file cleanup.
 */
export function stripMarkedSections(content: string, startMarker: string, endMarker: string): string | null {
  const sections = findMarkedSections(content, startMarker, endMarker);
  return sections.length === 0 ? null : dropMarkedSections(content, sections, lineBreakOf(content));
}

/**
 * Inverse of `replaceOrAppendMarkedSection`. Strips the marker
 * block from `filePath` if present. If the file becomes empty after
 * removal, deletes the file entirely (matches the existing Claude
 * uninstall behavior) — unless it is a symbolic link, which is kept
 * and emptied through.
 *
 * Returns `removed` when content was stripped, `not-found` when the
 * markers weren't present or the file disappeared before unlink, `kept` when
 * the file was initially missing or unreadable, and `remove-failed` for
 * other unlink errors.
 */
export function removeMarkedSection(
  filePath: string,
  startMarker: string,
  endMarker: string,
): 'removed' | 'not-found' | 'kept' | 'remove-failed' {
  if (!fs.existsSync(filePath)) return 'kept';

  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf-8');
  } catch {
    return 'kept';
  }

  const rest = stripMarkedSections(content, startMarker, endMarker);
  if (rest === null) return 'not-found';

  if (isBlank(rest)) {
    return removeFileOrEmptyLink(filePath, rest);
  }
  atomicWriteFileSync(filePath, rest);
  return 'removed';
}
