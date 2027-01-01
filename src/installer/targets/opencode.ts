/**
 * opencode target.
 *
 *   - MCP server entry to `~/.config/opencode/opencode.jsonc` (global,
 *     XDG-style on EVERY platform, Windows included — see below) or
 *     `./opencode.jsonc` (local). Falls back to `opencode.json` when a
 *     `.json` file already exists; defaults new installs to `.jsonc`
 *     because that's what opencode itself creates on first run.
 *
 *     opencode resolves its config dir with the `xdg-basedir` package
 *     (sst/opencode `packages/core/src/global.ts`): `XDG_CONFIG_HOME`
 *     if set, else `~/.config` — unconditionally, on all platforms. It
 *     never reads `%APPDATA%`; that layout belonged to the discontinued
 *     Go fork. We previously wrote there on Windows, so opencode never
 *     saw the entry (#535) — install/uninstall now also sweep a stale
 *     codegraph entry out of the legacy `%APPDATA%/opencode` location.
 *   - Instructions to `~/.config/opencode/AGENTS.md` (global) or
 *     `./AGENTS.md` (local). opencode reads AGENTS.md for agent
 *     instructions — same convention Codex CLI uses.
 *   - No permissions concept.
 *
 * Config shape uses OpenCode 2's native wrapper (also read by 1.18+):
 *   {
 *     "$schema": "https://opencode.ai/config.json",
 *     "mcp": {
 *       "servers": {
 *         "codegraph": {
 *           "type": "local",
 *           "command": [...],
 *           "disabled": false,
 *           "codemode": false
 *         }
 *       }
 *     }
 *   }
 *
 * OpenCode 2 puts servers under `mcp.servers` (not `mcp.<name>`), uses
 * `disabled` instead of `enabled`, and defaults tools through Code Mode —
 * `codemode: false` keeps `codegraph_explore` on the provider's native
 * tool list (#1698). Pre-#1698 installs wrote the v1 `mcp.codegraph` +
 * `enabled` shape; re-install migrates, uninstall removes either.
 *
 * Reads + writes go through `jsonc-parser` so any `//` and `/* *\/`
 * comments the user has added to their `.jsonc` survive idempotent
 * re-runs.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { parse as parseJsonc } from 'jsonc-parser';
import {
  AgentTarget,
  DetectionResult,
  FileTrackingOptions,
  InstallOptions,
  Location,
  WriteResult,
} from './types';
import {
  atomicWriteFileSync,
  ConfigNotEditableError,
  writeWithFileTracking,
  isJsonObject,
  jsonDeepEqual,
  removeMarkedSection,
  sameConfigDestination,
  upsertInstructionsEntry,
} from './shared';
import { assertEditable, assertUniquePath, assertUniqueServerSettings, containsServerPath, fillServerDefaults, hasRemoteTransport, hasSyntaxError, leftInPlaceNotes, removeEmptyObject, removeInPlace, setInPlace } from './in-place-config';
import {
  CODEGRAPH_SECTION_END,
  CODEGRAPH_SECTION_START,
  OPENCODE_INSTRUCTIONS_BLOCK,
} from '../instructions-template';

function globalConfigDir(): string {
  // XDG_CONFIG_HOME if set, else ~/.config — on every platform, matching
  // opencode's own `xdg-basedir` resolution (no Windows special case; #535).
  const xdg = process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME.trim().length > 0
    ? process.env.XDG_CONFIG_HOME
    : path.join(os.homedir(), '.config');
  return path.join(xdg, 'opencode');
}

/**
 * Pre-#535 installs wrote the global entry to `%APPDATA%/opencode` — a dir
 * today's opencode never reads. Returns that legacy dir when it could hold
 * stale state (APPDATA set and resolving somewhere other than the real config
 * dir). Gated on the env var rather than `process.platform` so the cleanup
 * logic runs under the cross-platform test suite; on POSIX, APPDATA is unset
 * in real life and this is a no-op.
 */
function legacyWindowsConfigDir(): string | null {
  const appData = process.env.APPDATA;
  if (!appData || !appData.trim()) return null;
  const legacy = path.join(appData, 'opencode');
  return path.resolve(legacy) === path.resolve(globalConfigDir()) ? null : legacy;
}

function configBaseDir(loc: Location): string {
  return loc === 'global' ? globalConfigDir() : process.cwd();
}

// Pick existing .jsonc, then .json, default to .jsonc for new files.
// opencode auto-creates .jsonc on first run, so that's the dominant
// real-world case and the sensible default for greenfield installs.
function configPath(loc: Location): string {
  const dir = configBaseDir(loc);
  const jsonc = path.join(dir, 'opencode.jsonc');
  const json = path.join(dir, 'opencode.json');
  if (fs.existsSync(jsonc)) return jsonc;
  if (fs.existsSync(json)) return json;
  return jsonc;
}

function instructionsPath(loc: Location): string {
  return path.join(configBaseDir(loc), 'AGENTS.md');
}

function readConfigText(file: string): string {
  if (!fs.existsSync(file)) return '';
  return fs.readFileSync(file, 'utf-8');
}

function parseConfig(text: string): Record<string, any> {
  if (!text.trim()) return {};
  const errors: any[] = [];
  const result = parseJsonc(text, errors, { allowTrailingComma: true });
  if (result == null || typeof result !== 'object' || Array.isArray(result)) {
    return {};
  }
  return result as Record<string, any>;
}

function getOpencodeServerEntry(): {
  type: string;
  command: string[];
  disabled: boolean;
  codemode: boolean;
} {
  return {
    type: 'local',
    command: ['codegraph', 'serve', '--mcp'],
    disabled: false,
    // Keep codegraph_explore on the native tool list — OpenCode 2's
    // default Code Mode would otherwise hide the one-tool server (#1698).
    codemode: false,
  };
}

/** True when either the OpenCode 2 native entry or a pre-#1698 v1 entry is present. */
function hasCodegraphEntry(config: Record<string, any>): boolean {
  return !!(config.mcp?.servers?.codegraph || config.mcp?.codegraph);
}

const SERVER_PATH = ['mcp', 'servers', 'codegraph'];
const LEGACY_SERVER_PATH = ['mcp', 'codegraph'];

class OpencodeTarget implements AgentTarget {
  readonly id = 'opencode' as const;
  readonly displayName = 'opencode';
  readonly docsUrl = 'https://opencode.ai/docs/config';

  supportsLocation(_loc: Location): boolean {
    return true;
  }

  detect(loc: Location): DetectionResult {
    const file = configPath(loc);
    const text = readConfigText(file);
    const config = parseConfig(text);
    const alreadyConfigured = hasCodegraphEntry(config) ||
      containsServerPath(text, SERVER_PATH) || containsServerPath(text, LEGACY_SERVER_PATH);
    // Global: the XDG dir is what current opencode creates on first run; the
    // legacy %APPDATA% dir still counts as "opencode present" so a re-install
    // can sweep the stale pre-#535 entry out of it.
    const legacy = legacyWindowsConfigDir();
    const installed = loc === 'global'
      ? fs.existsSync(globalConfigDir()) || (!!legacy && fs.existsSync(legacy))
      : fs.existsSync(file);
    return { installed, alreadyConfigured, configPath: file };
  }

  install(loc: Location, opts: InstallOptions): WriteResult {
    return writeWithFileTracking(opts, (files) => {
      const active = configPath(loc);
      const agents = instructionsPath(loc);
      const legacy = loc === 'global' ? legacyWindowsConfigDir() : null;
      preflightLegacyWindowsState(legacy, active, false);
      files.push(writeMcpEntry(active));

      // AGENTS.md gets the short marker-fenced CodeGraph block (#704):
      // subagents and non-MCP harnesses read AGENTS.md but never the MCP
      // initialize instructions. Upsert self-heals a stale pre-#529 block, and
      // the plain block an earlier install wrote. OpenCode's block names the
      // tool as OpenCode lists it, `codegraph_codegraph_explore` (#1267).
      files.push(upsertInstructionsEntry(agents, OPENCODE_INSTRUCTIONS_BLOCK));

      // Self-heal a pre-#535 install that wrote to %APPDATA%/opencode —
      // opencode never reads it, so anything of ours there is stale.
      const beforeCleanup = files.length;
      try {
        cleanupLegacyWindowsState(legacy, active, agents, false, files);
      } catch (err) {
        if (err instanceof ConfigNotEditableError) err.legacyCleanupIncomplete = true;
        // The failure report describes completed file changes. Removing an
        // MCP entry rewrites the legacy JSON or JSONC file in place.
        for (const file of files.slice(beforeCleanup)) {
          if (file.action === 'removed' && /\.jsonc?$/.test(file.path)) file.action = 'updated';
        }
        throw err;
      }
    });
  }

  uninstall(loc: Location, opts: FileTrackingOptions = {}): WriteResult {
    return writeWithFileTracking(opts, (files, notes) => {
      const file = configPath(loc);
      const agents = instructionsPath(loc);
      const legacy = loc === 'global' ? legacyWindowsConfigDir() : null;
      preflightLegacyWindowsState(legacy, file, true);
      notes.push(...leftInPlaceNotes(file, readConfigText(file), 'mcp'));
      files.push(removeMcpEntryAt(file));
      files.push(removeInstructionsEntry(loc));
      cleanupLegacyWindowsState(legacy, file, agents, true, files);
      return notes;
    });
  }

  printConfig(loc: Location): string {
    const target = configPath(loc);
    const snippet = JSON.stringify({
      $schema: 'https://opencode.ai/config.json',
      mcp: { servers: { codegraph: getOpencodeServerEntry() } },
    }, null, 2);
    return `# Add to ${target}\n\n${snippet}\n`;
  }

  describePaths(loc: Location): string[] {
    return [configPath(loc), instructionsPath(loc)];
  }
}

function writeMcpEntry(file: string): WriteResult['files'][number] {
  const existed = fs.existsSync(file);
  let text = readConfigText(file);

  // Seed a minimal opencode config when the file is brand-new so
  // the result is a complete, schema-tagged file (not just a bare
  // `{ "mcp": {...} }`).
  if (!text.trim()) {
    text = '{\n  "$schema": "https://opencode.ai/config.json"\n}\n';
  }

  const config = parseConfig(text);
  const current = config.mcp?.servers?.codegraph;
  const legacy: unknown = config.mcp?.codegraph;
  const defaults: Record<string, unknown> = getOpencodeServerEntry();

  if (hasSyntaxError(text) && jsonDeepEqual(current, defaults) && legacy === undefined) {
    return { path: file, action: 'unchanged' };
  }

  assertEditable(file, text, SERVER_PATH);
  assertUniquePath(file, text, LEGACY_SERVER_PATH);
  const original = text;
  let remoteFields: Record<string, unknown> | undefined;

  if (legacy !== undefined) {
    if (!isJsonObject(legacy)) {
      throw new ConfigNotEditableError(file, 'has an old CodeGraph server that is not an object');
    }
    assertUniqueServerSettings(file, text, LEGACY_SERVER_PATH);
    assertUniqueServerSettings(file, text, SERVER_PATH);
    const remote = hasRemoteTransport(legacy);
    const native = isJsonObject(current) ? current : undefined;
    const nativeRemote = native !== undefined && hasRemoteTransport(native);
    const transportSpecified = native && (nativeRemote || Object.hasOwn(native, 'type') || Object.hasOwn(native, 'command'));
    if ((remote && (legacy.type === 'local' || Object.hasOwn(legacy, 'command'))) ||
        (native && nativeRemote && (native.type === 'local' || Object.hasOwn(native, 'command'))) ||
        (transportSpecified && nativeRemote !== remote)) {
      throw new ConfigNotEditableError(file, 'has incompatible transports in its old and current CodeGraph servers');
    }
    // Translate the old switch and carry over custom settings before removing the old key.
    const { enabled, ...migrated } = legacy;
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      throw new ConfigNotEditableError(file, 'has a non-boolean "enabled" setting in its old CodeGraph server');
    }
    if (typeof enabled === 'boolean') {
      if (Object.hasOwn(migrated, 'disabled') && migrated.disabled !== !enabled) {
        throw new ConfigNotEditableError(file, 'sets conflicting "enabled" and "disabled" values for the old CodeGraph server');
      }
      migrated.disabled = !enabled;
    }
    if (remote && migrated.type === undefined) migrated.type = 'remote';
    for (const [key, value] of Object.entries(migrated)) {
      if (native) {
        const present = Object.hasOwn(native, key);
        if (present && !jsonDeepEqual(native[key], value)) {
          if (!remote && jsonDeepEqual(defaults[key], value) && key !== 'disabled' && key !== 'codemode') continue;
          throw new ConfigNotEditableError(file, `sets conflicting "${key}" values in its old and current CodeGraph servers`);
        }
      }
      Object.defineProperty(defaults, key, { value, enumerable: true, writable: true, configurable: true });
    }
    if (remote) {
      // Carry only the old remote settings into an existing entry. A new
      // remote entry gets the native switches without any local launch fields.
      remoteFields = native && Object.keys(native).length > 0 ? migrated : {
        disabled: defaults.disabled, codemode: defaults.codemode, ...migrated,
      };
    }
  }

  if (legacy === undefined && isJsonObject(current) && hasRemoteTransport(current)) {
    return { path: file, action: 'unchanged' };
  }

  // Add $schema if the user's existing file is missing it.
  if (!Object.hasOwn(config, '$schema')) {
    text = setInPlace(text, ['$schema'], 'https://opencode.ai/config.json');
  }

  // Migrate pre-#1698 `mcp.codegraph` (+ enabled) off the file so OpenCode 2
  // keeps only the native entry where `codemode` survives normalization.
  if (remoteFields && isJsonObject(current)) {
    for (const [key, value] of Object.entries(remoteFields)) {
      if (!Object.hasOwn(current, key)) text = setInPlace(text, [...SERVER_PATH, key], value);
    }
  } else {
    text = fillServerDefaults(file, text, SERVER_PATH, current, remoteFields ?? defaults);
  }
  if (legacy !== undefined) text = removeInPlace(text, LEGACY_SERVER_PATH);

  if (text === original && existed) return { path: file, action: 'unchanged' };
  atomicWriteFileSync(file, text);

  return { path: file, action: existed ? 'updated' : 'created' };
}

/**
 * Surgically drop our CodeGraph entry from one config file — either the
 * OpenCode 2 native `mcp.servers.codegraph` or a pre-#1698 `mcp.codegraph`.
 * Leaves sibling servers, comments, and formatting untouched; drops emptied
 * `mcp.servers` / `mcp` wrappers too. Shared by uninstall and the
 * legacy-%APPDATA% sweep.
 */
function removeMcpEntryAt(file: string): WriteResult['files'][number] {
  if (!fs.existsSync(file)) return { path: file, action: 'not-found' };
  const text = readConfigText(file);
  const config = parseConfig(text);
  if (hasSyntaxError(text)) return { path: file, action: hasCodegraphEntry(config) ? 'kept' : 'not-found' };
  assertUniquePath(file, text, SERVER_PATH, true);
  assertUniquePath(file, text, LEGACY_SERVER_PATH, true);
  const withoutServer = removeInPlace(removeInPlace(text, SERVER_PATH), LEGACY_SERVER_PATH);
  if (withoutServer === text) return { path: file, action: 'not-found' };
  const updated = removeEmptyObject(removeEmptyObject(withoutServer, ['mcp', 'servers']), ['mcp']);

  atomicWriteFileSync(file, updated);
  return { path: file, action: 'removed' };
}

const HISTORICAL_APPDATA_ENTRY = {
  type: 'local', command: ['codegraph', 'serve', '--mcp'], enabled: true,
};

function legacyWindowsFiles(dir: string | null): string[] {
  return dir ? ['opencode.jsonc', 'opencode.json'].map((name) => path.join(dir, name)) : [];
}

function assertLegacyWindowsConfig(file: string, removing: boolean): void {
  const text = readConfigText(file);
  assertUniquePath(file, text, SERVER_PATH, removing);
  assertUniquePath(file, text, LEGACY_SERVER_PATH, removing);
  assertUniqueServerSettings(file, text, SERVER_PATH, removing);
  assertUniqueServerSettings(file, text, LEGACY_SERVER_PATH, removing);
  if (removing) return;

  const config = parseConfig(text);
  const legacy: unknown = config.mcp?.codegraph;
  const native: unknown = config.mcp?.servers?.codegraph;
  if (legacy === undefined && native === undefined &&
      leftInPlaceNotes(file, text, 'mcp').length === 0) return;
  if (hasSyntaxError(text) || native !== undefined || !jsonDeepEqual(legacy, HISTORICAL_APPDATA_ENTRY)) {
    throw new ConfigNotEditableError(
      `${file} may contain custom CodeGraph settings. Move the entry to your active OpenCode config or remove it from the old file before retrying the install.`,
    );
  }
}

function preflightLegacyWindowsState(dir: string | null, active: string, removing: boolean): void {
  for (const file of legacyWindowsFiles(dir)) {
    if (!sameConfigDestination(active, file)) assertLegacyWindowsConfig(file, removing);
  }
}

/** Remove historical defaults or explicitly uninstalled entries, skipping aliases of the active files. */
function cleanupLegacyWindowsState(
  dir: string | null,
  active: string,
  activeAgents: string,
  removing: boolean,
  files: WriteResult['files'],
): void {
  if (!dir) return;
  for (const file of legacyWindowsFiles(dir)) {
    if (sameConfigDestination(active, file)) continue;
    assertLegacyWindowsConfig(file, removing);
    const result = removeMcpEntryAt(file);
    if (result.action === 'removed') files.push(result);
  }
  const agents = path.join(dir, 'AGENTS.md');
  if (!sameConfigDestination(activeAgents, agents)) {
    const action = removeMarkedSection(agents, CODEGRAPH_SECTION_START, CODEGRAPH_SECTION_END);
    if (action === 'remove-failed' && !removing) {
      throw new ConfigNotEditableError(
        `Could not remove CodeGraph instructions from ${agents}. Remove the CodeGraph section there or check permissions and retry \`codegraph install\`.`,
      );
    }
    if (action === 'removed' || action === 'remove-failed') files.push({ path: agents, action });
  }
}

/**
 * Strip the marker-delimited CodeGraph block from AGENTS.md if a prior
 * install wrote one. Used by both install (self-heal on upgrade) and
 * uninstall — see issue #529.
 */
function removeInstructionsEntry(loc: Location): WriteResult['files'][number] {
  const file = instructionsPath(loc);
  const action = removeMarkedSection(file, CODEGRAPH_SECTION_START, CODEGRAPH_SECTION_END);
  return { path: file, action };
}

export const opencodeTarget: AgentTarget = new OpencodeTarget();
