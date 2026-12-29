/**
 * Claude Code target. Writes:
 *
 *   - MCP server entry to `~/.claude.json` (global = user scope, loads
 *     in every project) or `./.mcp.json` (local = project scope, the
 *     file Claude Code actually reads for a single project). See the
 *     scope table at https://code.claude.com/docs/en/mcp.
 *   - Permissions to `~/.claude/settings.json` (global) or
 *     `./.claude/settings.json` (local), gated on `autoAllow`.
 *   - Instructions to `~/.claude/CLAUDE.md` (global) or
 *     `./.claude/CLAUDE.md` (local).
 *
 * A non-blank `CLAUDE_CONFIG_DIR` moves all three global files into
 * that profile directory, including `.claude.json` (#1627).
 *
 * Earlier versions wrote the local MCP entry to `./.claude.json` — a
 * file Claude Code never reads — so the server silently never loaded
 * until the user manually renamed it to `.mcp.json` (issue #207). We
 * now write `./.mcp.json` and migrate any stale `./.claude.json` entry
 * out of the way on install and uninstall.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  AgentTarget,
  DetectionResult,
  FileTrackingOptions,
  InstallOptions,
  Location,
  WriteResult,
} from './types';
import {
  backupJsonFile,
  ConfigNotEditableError,
  getCodeGraphPermissions,
  getMcpServerConfig,
  isJsonObject,
  isPromptHookCommand,
  PROMPT_HOOK_FORMS,
  readJsonFile,
  readJsonFileSnapshotForWrite,
  removeMarkedSection,
  sameConfigDestination,
  writeJsonFile,
  writeWithFileTracking,
  upsertInstructionsEntry,
} from './shared';
import { hasCodegraphServer, preflightStrictServerRemoval, removeStrictCodegraphServer, upsertStrictCodegraphServer } from './json-config';
import {
  CODEGRAPH_SECTION_END,
  CODEGRAPH_SECTION_START,
} from '../instructions-template';

/**
 * The shared stdio entry plus `alwaysLoad: true`, Claude Code's exemption from
 * tool-search deferral (https://code.claude.com/docs/en/mcp#exempt-a-server-from-deferral).
 * `codegraph_explore` carries the same flag in its `_meta`, which covers an
 * entry written before this key; the entry-level key additionally makes
 * Claude Code wait for this server's tools at startup, so they are in the
 * first prompt rather than listed after the server connects in the background.
 */
function getClaudeMcpServerConfig() {
  return { ...getMcpServerConfig(), alwaysLoad: true };
}

/**
 * Root of the global Claude Code profile. Settings and instructions follow
 * CLAUDE_CONFIG_DIR; local installs stay anchored to the project (#1627).
 */
function globalConfigDir(): string {
  const override = process.env.CLAUDE_CONFIG_DIR;
  return override && override.trim().length > 0
    ? path.resolve(override)
    : path.join(os.homedir(), '.claude');
}
function configDir(loc: Location): string {
  return loc === 'global'
    ? globalConfigDir()
    : path.join(process.cwd(), '.claude');
}
function mcpJsonPath(loc: Location): string {
  // global → $CLAUDE_CONFIG_DIR/.claude.json for a custom profile, else
  // ~/.claude.json (beside ~/.claude, not inside it). User scope: every project.
  // local  → ./.mcp.json (project scope: the ONLY project-level MCP
  // file Claude Code reads — NOT ./.claude.json, which it ignores).
  if (loc !== 'global') return path.join(process.cwd(), '.mcp.json');
  const override = process.env.CLAUDE_CONFIG_DIR;
  return override && override.trim().length > 0
    ? path.join(path.resolve(override), '.claude.json')
    : path.join(os.homedir(), '.claude.json');
}
/**
 * Where pre-#207 installers wrote the local MCP entry. Claude Code
 * never reads a project-level `./.claude.json`, so we migrate the
 * codegraph entry out of it on install and strip it on uninstall.
 * Only the project-local path is legacy — global `~/.claude.json` is
 * the correct user-scope location and is left untouched.
 */
function legacyLocalMcpPath(): string {
  return path.join(process.cwd(), '.claude.json');
}
function settingsJsonPath(loc: Location): string {
  return path.join(configDir(loc), 'settings.json');
}
function instructionsPath(loc: Location): string {
  return path.join(configDir(loc), 'CLAUDE.md');
}

class ClaudeCodeTarget implements AgentTarget {
  readonly id = 'claude' as const;
  readonly displayName = 'Claude Code';
  readonly docsUrl = 'https://docs.claude.com/en/docs/claude-code';
  readonly supportsPromptHook = true;

  supportsLocation(_loc: Location): boolean {
    return true;
  }

  detect(loc: Location): DetectionResult {
    const mcpPath = mcpJsonPath(loc);
    const alreadyConfigured = hasCodegraphServer(mcpPath, true);
    // For "installed" we infer from the existence of either the dir
    // (global) or the project marker file (local). Cheap and avoids
    // shelling out to `claude --version`.
    const installed = loc === 'global'
      ? fs.existsSync(configDir(loc)) || fs.existsSync(mcpPath)
      : fs.existsSync(mcpPath) || fs.existsSync(configDir(loc));
    return { installed, alreadyConfigured, configPath: mcpPath };
  }

  install(loc: Location, opts: InstallOptions): WriteResult {
    const files: WriteResult['files'] = [];

    // 1. MCP server entry
    files.push(writeMcpEntry(loc, loc === 'local' ? legacyLocalMcpPath() : undefined));

    try {
      // 1b. Migrate away any stale ./.claude.json left by a pre-#207
      // local install, so the project isn't left with two competing
      // (one dead) MCP configs.
      if (loc === 'local') {
        const migrated = cleanupLegacyLocalMcp();
        if (migrated?.action === 'removed') files.push(migrated);
      }

      // 2. Permissions and hooks share a settings file and are written together.
      files.push(...installSettings(loc, opts));

      // 3. CLAUDE.md instructions — the short marker-fenced CodeGraph
      // block (#704). The MCP initialize instructions reach only the main
      // agent; CLAUDE.md is what Task-tool subagents (and non-MCP
      // harnesses) actually see, so the block carries the codegraph
      // pointers there. Upsert self-heals a stale pre-#529 long block.
      files.push(upsertInstructionsEntry(instructionsPath(loc)));
    } catch (err) {
      const changedFiles = files.filter(({ action }) =>
        action === 'created' || action === 'updated' || action === 'removed',
      );
      if (changedFiles.length > 0) {
        if (err instanceof ConfigNotEditableError) {
          err.changedFiles = changedFiles;
        } else {
          // Settings reports individual permissions and hook actions for one atomic write.
          const settings = settingsJsonPath(loc);
          const settingsChanges = changedFiles.filter((file) => file.path === settings);
          const legacy = loc === 'local' ? legacyLocalMcpPath() : undefined;
          const completed = changedFiles.filter((file) => file.path !== settings).map((file) => {
            // Migration can remove a server entry while preserving the legacy file.
            if (file.path === legacy && file.action === 'removed' && fs.existsSync(file.path)) {
              return { path: file.path, action: 'updated' as const };
            }
            return file;
          });
          if (settingsChanges.length > 0) {
            const created = settingsChanges.some((file) => file.action === 'created');
            completed.push({ path: settings, action: created ? 'created' : 'updated' });
          }
          opts.reportCompletedChanges?.(completed);
        }
      }
      throw err;
    }

    return { files };
  }

  uninstall(loc: Location, opts: FileTrackingOptions = {}): WriteResult {
    return writeWithFileTracking(opts, (files) => {
      // 1. MCP server entry
      const mcpPath = mcpJsonPath(loc);
      const sweepLegacy = loc === 'local' && !sameConfigDestination(mcpPath, legacyLocalMcpPath());
      if (sweepLegacy) preflightStrictServerRemoval(legacyLocalMcpPath());
      files.push(removeStrictCodegraphServer(mcpPath));

      // 1b. Also strip the codegraph entry from a legacy ./.claude.json
      // so uninstall fully reverses a pre-#207 local install.
      // Recheck after replacement. Two names for the same file can now
      // point at different files, with the old server still in the second.
      if (loc === 'local') {
        const migrated = cleanupLegacyLocalMcp();
        if (migrated) files.push(migrated);
      }

      // 2. Permissions
      const settingsPath = settingsJsonPath(loc);
      const settings = readJsonFile(settingsPath);
      if (Array.isArray(settings.permissions?.allow)) {
        const before = settings.permissions.allow.length;
        settings.permissions.allow = settings.permissions.allow.filter(
          (p: string) => !p.startsWith('mcp__codegraph__'),
        );
        if (settings.permissions.allow.length !== before) {
          if (settings.permissions.allow.length === 0) {
            delete settings.permissions.allow;
          }
          if (Object.keys(settings.permissions).length === 0) {
            delete settings.permissions;
          }
          writeJsonFile(settingsPath, settings);
          files.push({ path: settingsPath, action: 'removed' });
        } else {
          files.push({ path: settingsPath, action: 'not-found' });
        }
      } else {
        files.push({ path: settingsPath, action: 'not-found' });
      }

      // 2b. Strip any stale auto-sync hooks a pre-0.8 install left in
      // settings.json. The hook-cleanup step was lost when the installer
      // moved to the per-target architecture; restoring it here means
      // uninstall — and the npm `preuninstall` hook that drives it — fully
      // reverses a legacy install.
      const hookCleanup = cleanupLegacyHooks(loc);
      if (hookCleanup.action === 'removed') files.push(hookCleanup);

      // 2c. Remove the front-load prompt hook this installer may have written.
      const promptHookCleanup = removePromptHookEntry(loc);
      if (promptHookCleanup.action === 'removed') files.push(promptHookCleanup);

      // 3. Instructions — strip the legacy CodeGraph block if present.
      files.push(removeInstructionsEntry(loc));
    });
  }

  printConfig(loc: Location): string {
    const target = mcpJsonPath(loc);
    const snippet = JSON.stringify({ mcpServers: { codegraph: getClaudeMcpServerConfig() } }, null, 2);
    return `# Add to ${target}\n\n${snippet}\n`;
  }

  describePaths(loc: Location): string[] {
    return [mcpJsonPath(loc), settingsJsonPath(loc), instructionsPath(loc)];
  }
}

/**
 * Per-file write helpers, exported so the legacy `config-writer.ts`
 * shim can call only the named operation (writeMcpConfig writes ONLY
 * the MCP entry, etc.) instead of `claudeTarget.install()` which
 * writes all three files. Without this split the shims silently
 * cause side effects callers don't expect.
 */
export function writeMcpEntry(loc: Location, legacyFile?: string): WriteResult['files'][number] {
  const file = mcpJsonPath(loc);
  return upsertStrictCodegraphServer(file, getClaudeMcpServerConfig(), undefined, legacyFile);
}

/**
 * Strip the codegraph entry from a legacy project-local
 * `./.claude.json` (written by pre-#207 installers, which Claude Code
 * never read). Surgical: only our `codegraph` key is removed; sibling
 * MCP servers and any unrelated keys are preserved, and the file is
 * deleted only when removal leaves it completely empty. Returns the
 * file action for reporting, or `null` when there's nothing to migrate.
 */
function cleanupLegacyLocalMcp(): WriteResult['files'][number] | null {
  const legacy = legacyLocalMcpPath();
  if (sameConfigDestination(mcpJsonPath('local'), legacy)) return null;
  const result = removeStrictCodegraphServer(legacy, true);
  return result.action === 'not-found' ? null : result;
}

/**
 * True when a Claude Code hook `command` is one of the auto-sync hooks
 * a pre-0.8 install wrote. Those installers added
 * `PostToolUse(Edit|Write) → codegraph mark-dirty` and
 * `Stop → codegraph sync-if-dirty` (local builds used the
 * `npx @colbymchenry/codegraph …` form, which still contains the
 * `codegraph <subcommand>` substring). Both subcommands were later
 * removed from the CLI, so the Stop hook fails every turn with
 * "unknown command 'sync-if-dirty'". Matching on the codegraph-scoped
 * subcommand keeps unrelated user hooks (e.g. GitKraken's
 * `gk ai hook run`) untouched.
 */
function isLegacyCodegraphHookCommand(command: unknown): boolean {
  if (typeof command !== 'string') return false;
  return (
    command.includes('codegraph mark-dirty') ||
    command.includes('codegraph sync-if-dirty')
  );
}

/**
 * The front-load prompt-hook command the installer writes into Claude's
 * `UserPromptSubmit` (see writePromptHookEntry). On Windows the launcher on
 * PATH is `codegraph.cmd`, and Claude Code executes hooks through Git Bash,
 * which — unlike cmd.exe — applies no PATHEXT: a bare `codegraph` is
 * "command not found", exit 127 (#1466). Write the extension there; the
 * `.cmd` spelling also resolves fine under cmd.exe and PowerShell.
 */
const PROMPT_HOOK_COMMAND = process.platform === 'win32'
  ? 'codegraph.cmd prompt-hook'
  : 'codegraph prompt-hook';

/**
 * Remove matching commands from Claude settings.
 *
 * Surgical at the individual-command level, so a sibling hook sharing
 * a matcher group or event with ours survives. We prune a
 * matcher group only once its `hooks` array is empty, an event only
 * once it has no groups left, and `hooks` itself only once every event is
 * gone. Callers only write when a command was removed.
 */
function pruneHookCommands(
  settings: Record<string, any>,
  match: (command: unknown) => boolean,
): boolean {
  const hooks = settings.hooks;
  if (!isJsonObject(hooks)) return false;

  // Pass 1: drop matching command(s) from inside every matcher group.
  let removedAny = false;
  for (const event of Object.keys(hooks)) {
    const groups = hooks[event];
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (!group || !Array.isArray(group.hooks)) continue;
      const before = group.hooks.length;
      group.hooks = group.hooks.filter((h: any) => !match(h?.command));
      if (group.hooks.length !== before) removedAny = true;
    }
  }

  if (!removedAny) return false;

  // Pass 2: prune empty matcher groups, then events with no groups left,
  // then an empty top-level `hooks`. Guarded by `removedAny` so we never
  // restructure a settings.json that had no matching hooks. Sibling hooks
  // (a different command in the group, or a different event) survive.
  for (const event of Object.keys(hooks)) {
    const groups = hooks[event];
    if (!Array.isArray(groups)) continue;
    const kept = groups.filter(
      (g: any) => !(g && Array.isArray(g.hooks) && g.hooks.length === 0),
    );
    if (kept.length === 0) delete hooks[event];
    else hooks[event] = kept;
  }
  if (Object.keys(hooks).length === 0) delete settings.hooks;
  return true;
}

function removeHookCommandsMatching(
  loc: Location,
  match: (command: unknown) => boolean,
): WriteResult['files'][number] {
  const file = settingsJsonPath(loc);
  if (!fs.existsSync(file)) return { path: file, action: 'not-found' };
  const settings = readJsonFile(file);
  if (!pruneHookCommands(settings, match)) return { path: file, action: 'unchanged' };
  writeJsonFile(file, settings);
  return { path: file, action: 'removed' };
}

/**
 * Remove stale codegraph auto-sync hooks (`mark-dirty` / `sync-if-dirty`) that a
 * pre-0.8 install wrote. Exported for direct unit-testing; reused by both
 * `install` (an upgrade self-heals) and `uninstall`.
 */
export function cleanupLegacyHooks(loc: Location): WriteResult['files'][number] {
  return removeHookCommandsMatching(loc, isLegacyCodegraphHookCommand);
}

/**
 * Remove the front-load `UserPromptSubmit` hook this installer writes (see
 * writePromptHookEntry). Used by `uninstall`, and by `install` when the user
 * opts out, so the choice round-trips.
 */
export function removePromptHookEntry(loc: Location): WriteResult['files'][number] {
  return removeHookCommandsMatching(loc, isPromptHookCommand);
}

function malformedSettingsField(
  settings: Record<string, unknown>,
  objectKey: string,
  arrayKey: string,
): string | undefined {
  const section = settings[objectKey];
  if (section === undefined) return undefined;
  if (!isJsonObject(section)) return objectKey;
  const entries = section[arrayKey];
  return entries !== undefined && !Array.isArray(entries) ? `${objectKey}.${arrayKey}` : undefined;
}

function backupMalformedSettings(file: string, settings: Record<string, unknown>, options: InstallOptions): void {
  const malformed = [
    options.autoAllow ? malformedSettingsField(settings, 'permissions', 'allow') : undefined,
    options.promptHook === true ? malformedSettingsField(settings, 'hooks', 'UserPromptSubmit') : undefined,
  ].filter((field) => field !== undefined);
  if (malformed.length === 0) return;
  console.warn(`  Warning: Malformed Claude Code settings in ${path.basename(file)} (${malformed.join(', ')}).`);
  backupJsonFile(file);
}

function installSettings(loc: Location, opts: InstallOptions): WriteResult['files'] {
  const file = settingsJsonPath(loc);
  const adding = opts.autoAllow || opts.promptHook === true;

  // Back up the original before editing and keep all changes on this snapshot.
  let snapshot;
  try {
    snapshot = readJsonFileSnapshotForWrite(file);
  } catch (err) {
    if (adding || !(err instanceof ConfigNotEditableError)) throw err;
    return [];
  }
  const settings = snapshot.data;
  const existed = snapshot.bytes !== undefined;
  if (adding) backupMalformedSettings(file, settings, opts);

  const actions: WriteResult['files'][number]['action'][] = [];
  if (opts.autoAllow) {
    const changed = addPermissions(settings);
    actions.push(!existed ? 'created' : changed ? 'updated' : 'unchanged');
  }
  if (pruneHookCommands(settings, isLegacyCodegraphHookCommand)) actions.push('removed');
  if (opts.promptHook === true) {
    const changed = addPromptHook(settings);
    const action = existed || opts.autoAllow ? 'updated' : 'created';
    actions.push(changed ? action : 'unchanged');
  } else if (opts.promptHook === false && pruneHookCommands(settings, isPromptHookCommand)) {
    actions.push('removed');
  }

  if (actions.some((action) => action !== 'unchanged')) writeJsonFile(file, settings, snapshot);
  return actions.map((action) => ({ path: file, action }));
}

export function writePermissionsEntry(loc: Location): WriteResult['files'][number] {
  const file = settingsJsonPath(loc);
  const snapshot = readJsonFileSnapshotForWrite(file);
  const settings = snapshot.data;
  backupMalformedSettings(file, settings, { autoAllow: true });
  const created = snapshot.bytes === undefined;
  if (!addPermissions(settings) && !created) return { path: file, action: 'unchanged' };
  writeJsonFile(file, settings, snapshot);
  return { path: file, action: created ? 'created' : 'updated' };
}

function addPermissions(settings: Record<string, any>): boolean {
  if (!isJsonObject(settings.permissions)) settings.permissions = {};
  if (!Array.isArray(settings.permissions.allow)) settings.permissions.allow = [];

  const before = settings.permissions.allow.length;
  for (const perm of getCodeGraphPermissions()) {
    if (!settings.permissions.allow.includes(perm)) {
      settings.permissions.allow.push(perm);
    }
  }
  return settings.permissions.allow.length !== before;
}

/**
 * Write the front-load `UserPromptSubmit` hook into Claude `settings.json` —
 * a `command` hook that runs `codegraph prompt-hook`, which injects
 * codegraph_explore context for structural prompts so the agent reliably uses
 * the graph. Idempotent: if our command is already wired under UserPromptSubmit
 * the file is left byte-for-byte untouched and reported `unchanged`. Sibling
 * hooks (the user's own, or other events) are preserved. Opt-in — the installer
 * only calls this when the user accepts the prompt (default-yes).
 */
export function writePromptHookEntry(loc: Location): WriteResult['files'][number] {
  const file = settingsJsonPath(loc);
  const snapshot = readJsonFileSnapshotForWrite(file);
  const settings = snapshot.data;
  backupMalformedSettings(file, settings, { autoAllow: false, promptHook: true });
  const created = snapshot.bytes === undefined;
  if (!addPromptHook(settings)) return { path: file, action: 'unchanged' };
  writeJsonFile(file, settings, snapshot);
  return { path: file, action: created ? 'created' : 'updated' };
}

function addPromptHook(settings: Record<string, any>): boolean {
  if (!isJsonObject(settings.hooks)) {
    settings.hooks = {};
  }
  if (!Array.isArray(settings.hooks.UserPromptSubmit)) settings.hooks.UserPromptSubmit = [];

  // Self-heal (#1466): a pre-fix install on Windows wrote the bare
  // `codegraph prompt-hook`, which Git Bash resolves to nothing; a
  // settings.json carried across platforms can hold the other spelling too.
  // Rewrite an installer-written command to this platform's form in place.
  // Only the exact installer spellings migrate — an `npx …` or hand-edited
  // variant is the user's own and stays untouched.
  let migrated = false;
  for (const group of settings.hooks.UserPromptSubmit) {
    if (!group || !Array.isArray(group.hooks)) continue;
    for (const h of group.hooks) {
      if (h && PROMPT_HOOK_FORMS.includes(h.command) && h.command !== PROMPT_HOOK_COMMAND) {
        h.command = PROMPT_HOOK_COMMAND;
        migrated = true;
      }
    }
  }

  const already = settings.hooks.UserPromptSubmit.some(
    (g: any) => g && Array.isArray(g.hooks) && g.hooks.some((h: any) => isPromptHookCommand(h?.command)),
  );
  if (already) return migrated;

  settings.hooks.UserPromptSubmit.push({
    hooks: [{ type: 'command', command: PROMPT_HOOK_COMMAND }],
  });
  return true;
}

/**
 * Strip the marker-delimited CodeGraph block from CLAUDE.md if a prior
 * install wrote one. Codegraph no longer maintains an instructions file
 * (issue #529) — the MCP server's `initialize` instructions are the
 * single source of truth — so both install (self-heal on upgrade) and
 * uninstall call this. `removeMarkedSection` returns `not-found`/`kept`
 * when there's nothing to strip; the install caller drops those from
 * the report so a fresh install stays quiet.
 */
export function removeInstructionsEntry(loc: Location): WriteResult['files'][number] {
  const file = instructionsPath(loc);
  const action = removeMarkedSection(file, CODEGRAPH_SECTION_START, CODEGRAPH_SECTION_END);
  return { path: file, action };
}

export const claudeTarget: AgentTarget = new ClaudeCodeTarget();
