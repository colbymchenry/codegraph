/**
 * OpenAI Codex CLI target.
 *
 *   - MCP server entry to `config.toml` as the dotted-key table
 *     `[mcp_servers.codegraph]`. TOML — not JSON — handled by the
 *     narrow serializer in `./toml.ts`.
 *   - Instructions to `AGENTS.md`.
 *   - The front-load prompt hook to `hooks.json`, when asked for (#3335).
 *
 * Both locations are supported (#1531):
 *   - global: `$CODEX_HOME/config.toml` + `$CODEX_HOME/AGENTS.md`
 *     (+ `$CODEX_HOME/hooks.json`), falling back to `~/.codex` when the
 *     env var is unset (#1627)
 *   - local:  `<cwd>/.codex/config.toml` + `<cwd>/AGENTS.md`
 *     (+ `<cwd>/.codex/hooks.json`)
 *
 * Codex has a first-class project config layer: `.codex/config.toml`
 * is layer 4 of the loader's stack, above the user config (layer 6),
 * merged recursively top-over-bottom
 * (`codex-rs/config/src/loader/README.md` in openai/codex). It landed
 * in openai/codex#8354 (2025-12-22), so the "Codex has no
 * project-local config" note this file used to carry was never
 * accurate. The project layer strips a denylist of settings that
 * repo contents shouldn't get to choose (base URLs, model providers,
 * `notify`, profiles, otel — `loader/mod.rs`), and `mcp_servers` is
 * NOT on it, so a project-scoped `[mcp_servers.codegraph]` is honored.
 *
 * Caveat surfaced as an install note: project layers are "loaded but
 * disabled when untrusted," so a local install only takes effect in a
 * project the user has marked trusted.
 *
 * No permissions concept.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  AgentTarget,
  DetectionResult,
  InstallOptions,
  Location,
  WriteResult,
} from './types';
import {
  getMcpServerConfig,
  installWithFileTracking,
  isPromptHookCommand,
  PROMPT_HOOK_FORMS,
  removeEmptyConfigFile,
  removeInstructionsEntry,
  upsertInstructionsEntry,
  writeJsonFile,
} from './shared';
import { buildTomlTable, deleteTomlTable, tomlDefinesTable, writeTomlTable } from './toml';

const TOML_HEADER = 'mcp_servers.codegraph';

function configDir(loc: Location): string {
  if (loc !== 'global') return path.join(process.cwd(), '.codex');
  // Codex resolves its user layer from `CODEX_HOME` and only falls back to
  // `~/.codex` (#1627). Installing to the fallback while Codex reads the
  // override is a silent no-op: the files are written, and Codex never looks
  // at them. Same resolution the copilot-cli target already does for
  // `COPILOT_HOME`. Only the user layer moves — the project layer below is
  // anchored to the project, not the profile.
  const override = process.env.CODEX_HOME;
  if (override && override.trim().length > 0) return override;
  return path.join(os.homedir(), '.codex');
}
function tomlConfigPath(loc: Location): string {
  return path.join(configDir(loc), 'config.toml');
}
/** Where Codex reads a layer's hooks from: `hooks.json`, beside its `config.toml`. */
function hooksJsonPath(loc: Location): string {
  return path.join(configDir(loc), 'hooks.json');
}
function instructionsPath(loc: Location): string {
  // Global AGENTS.md lives under ~/.codex/; project-local AGENTS.md
  // lives at the project root (NOT under .codex/) — that's the file
  // Codex reads for repo instructions, and it matches the local
  // layout the opencode and gemini targets already use.
  return loc === 'global'
    ? path.join(configDir('global'), 'AGENTS.md')
    : path.join(process.cwd(), 'AGENTS.md');
}

/**
 * Project layers are "loaded but disabled when untrusted" (openai/codex
 * `loader/mod.rs`), so a local install can be written correctly and
 * still do nothing. Say so rather than reporting silent success.
 */
function trustNote(): string {
  return `Codex applies ${configDir('local')} (its config.toml, and a hooks.json) only in a project marked trusted — otherwise the layer is loaded but disabled. Trust this project in Codex to activate it.`;
}

class CodexTarget implements AgentTarget {
  readonly id = 'codex' as const;
  readonly displayName = 'Codex CLI';
  readonly docsUrl = 'https://github.com/openai/codex';
  readonly supportsPromptHook = true;

  supportsLocation(_loc: Location): boolean {
    return true;
  }

  detect(loc: Location): DetectionResult {
    const tomlPath = tomlConfigPath(loc);
    let alreadyConfigured = false;
    if (fs.existsSync(tomlPath)) {
      try {
        const content = fs.readFileSync(tomlPath, 'utf-8');
        // However the table is written — an indented or quoted header,
        // dotted keys, an inline table (#2562).
        alreadyConfigured = tomlDefinesTable(content, TOML_HEADER);
      } catch { /* ignore */ }
    }
    // Global: ~/.codex/ existing means Codex has run here. Local: the
    // project only counts as "Codex-enabled" once it actually has a
    // .codex/ dir or config file of its own.
    const installed = fs.existsSync(configDir(loc)) || fs.existsSync(tomlPath);
    return { installed, alreadyConfigured, configPath: tomlPath };
  }

  install(loc: Location, opts: InstallOptions): WriteResult {
    return installWithFileTracking(opts, (files) => {
      const notes: string[] = [];

      const mcp = writeTomlTable(tomlConfigPath(loc), TOML_HEADER, buildCodegraphBlock());
      files.push(mcp.file);
      if (mcp.note) notes.push(mcp.note);

      // AGENTS.md gets the short marker-fenced CodeGraph block (#704):
      // subagents and non-MCP harnesses read AGENTS.md but never the MCP
      // initialize instructions. Upsert self-heals a stale pre-#529 block.
      files.push(upsertInstructionsEntry(instructionsPath(loc)));

      // The front-load prompt hook (#3335): `true` writes it, `false` takes out
      // one an earlier install wrote so that opting out round-trips, and
      // `undefined` (a refresh) leaves whatever is there.
      if (opts.promptHook === true) {
        const hook = writePromptHookEntry(loc);
        if (hook.file) files.push(hook.file);
        if (hook.note) notes.push(hook.note);
      } else if (opts.promptHook === false) {
        const removed = removePromptHookEntry(loc);
        if (removed.action === 'removed') files.push(removed);
        if (removed.action === 'config-remove-failed') {
          notes.push(`Could not remove the CodeGraph prompt hook from ${removed.path}. Check its directory permissions and run \`codegraph install\` again.`);
        }
      }

      if (loc === 'local') notes.push(trustNote());
      return notes.length > 0 ? notes : undefined;
    });
  }

  uninstall(loc: Location): WriteResult {
    const files: WriteResult['files'] = [];
    const notes: string[] = [];

    const mcp = deleteTomlTable(tomlConfigPath(loc), TOML_HEADER);
    files.push(mcp.file);
    if (mcp.note) notes.push(mcp.note);

    files.push(removeInstructionsEntry(instructionsPath(loc)));

    const hook = removePromptHookEntry(loc);
    if (hook.action === 'removed' || hook.action === 'config-remove-failed') files.push(hook);

    return notes.length > 0 ? { files, notes } : { files };
  }

  printConfig(loc: Location): string {
    const block = buildCodegraphBlock();
    const hook = JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [PROMPT_HOOK_ENTRY] }] } }, null, 2);
    return `# Add to ${tomlConfigPath(loc)}\n\n${block}\n`
      + `\n# Optional: CodeGraph context on structural prompts. Add to ${hooksJsonPath(loc)},\n`
      + `# then review the hook in Codex with /hooks.\n\n${hook}\n`;
  }

  describePaths(loc: Location): string[] {
    return [tomlConfigPath(loc), instructionsPath(loc), hooksJsonPath(loc)];
  }
}

/**
 * The front-load prompt hook, as written under `UserPromptSubmit` in a
 * layer's `hooks.json` (#3335). Codex pipes `{prompt, cwd, …}` to the command
 * and adds what it prints to the model's context, as Claude Code does
 * (`codex-rs/hooks/src/events/user_prompt_submit.rs` in openai/codex), so the
 * command is the same `codegraph prompt-hook`.
 *
 *   - `commandWindows`: Codex runs a hook through a shell, `%COMSPEC% /C`
 *     unless another is configured. cmd.exe and PowerShell find
 *     `codegraph.cmd` for a bare `codegraph`; Git Bash applies no PATHEXT and
 *     does not (#1466), so Windows gets the extension. Both spellings in one
 *     entry keep a `hooks.json` that is shared across systems one file.
 *   - `timeout`: seconds. Codex waits 600 by default and the prompt waits
 *     with it; the hook answers in a moment or not at all.
 *   - `additionalContextLimit`: past about 2,500 tokens, counted as bytes / 4,
 *     Codex moves a hook's output to a file and shows the model a preview.
 *     The hook caps itself at PROMPT_HOOK_INJECTION_MAX characters, which is
 *     under that for ASCII source and over it for source in a script that
 *     takes three bytes a character. 10,000 covers the cap in any script,
 *     and is Codex's own budget for a tool's output.
 *
 * WRITTEN ONCE, NEVER REWRITTEN. Codex runs a hook only after the user has
 * reviewed it in `/hooks`, and records that against a hash of the whole entry
 * (`hook_hash` in `codex-rs/hooks/src/engine/discovery.rs`). Changing a field
 * of an entry already on disk would switch the hook off, silently, until it
 * is reviewed again. So an entry that is there, in any spelling, is left
 * exactly as it is, and this constant changes only for a reason worth that.
 */
const PROMPT_HOOK_ENTRY = {
  type: 'command',
  command: 'codegraph prompt-hook',
  commandWindows: 'codegraph.cmd prompt-hook',
  timeout: 60,
  statusMessage: 'Checking CodeGraph',
  additionalContextLimit: 10_000,
};

const PROMPT_HOOK_DOCS = 'https://github.com/colbymchenry/codegraph#codex-prompt-hook';

function isPlainObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A hook handler that runs `codegraph prompt-hook`, on either system's command. */
function isPromptHookHandler(handler: unknown): boolean {
  return isPlainObject(handler)
    && (isPromptHookCommand(handler.command) || isPromptHookCommand(handler.commandWindows));
}

/**
 * The parsed `hooks.json`, `{}` for one that is absent or empty, and null for
 * one that is not to be edited: not JSON, or not the shape Codex reads. Codex
 * drops a file it cannot parse, hooks and all, so a file in a state we do not
 * understand is the user's to put right, not ours to rewrite.
 */
function readHooksFile(file: string): Record<string, any> | null {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf-8');
  } catch {
    return fs.existsSync(file) ? null : {};
  }
  if (text.trim() === '') return {};
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(json)) return null;
  if (json.hooks !== undefined && !isPlainObject(json.hooks)) return null;
  const groups = json.hooks?.UserPromptSubmit;
  if (groups !== undefined && !Array.isArray(groups)) return null;
  return json;
}

/**
 * Whether this layer's `config.toml` declares hooks itself, which Codex
 * allows as `[hooks]` tables, and whether ours is among them. Codex loads
 * both forms and warns at every start when one layer uses both, so a
 * `hooks.json` is not created beside hooks that are written in TOML.
 * `[hooks.state.*]` is not a declaration: it is where Codex keeps what the
 * user has reviewed. Read line by line and no more; anything this takes for
 * a declaration that is not one costs a note, never a write.
 */
function hooksDeclaredInToml(loc: Location): 'none' | 'ours' | 'others' {
  let content: string;
  try {
    content = fs.readFileSync(tomlConfigPath(loc), 'utf-8');
  } catch {
    return 'none';
  }
  const isState = (key: string): boolean => key === 'state' || key.startsWith('state.');
  let table = '';
  let declared = false;
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const header = /^\[\[?\s*([^\]]+?)\s*\]/.exec(line);
    if (header) {
      table = header[1]!.replace(/["'\s]/g, '');
      if (table.startsWith('hooks.') && !isState(table.slice('hooks.'.length))) declared = true;
      continue;
    }
    const key = /^([A-Za-z0-9_."'-]+)\s*=/.exec(line)?.[1]?.replace(/["']/g, '');
    if (key === undefined) continue;
    if (table === 'hooks' && !isState(key)) declared = true;
    if (table === '' && (key === 'hooks' || (key.startsWith('hooks.') && !isState(key.slice('hooks.'.length))))) declared = true;
  }
  if (!declared) return 'none';
  return PROMPT_HOOK_FORMS.some((form) => content.includes(form)) ? 'ours' : 'others';
}

/**
 * Write the front-load prompt hook into this layer's `hooks.json`. The
 * user's own hooks, on this event and every other, are kept, and so is an
 * entry of ours that is already there: see PROMPT_HOOK_ENTRY for why it is
 * never touched again. A file is reported only when it was written or
 * already held the hook; everything else comes back as a note.
 */
export function writePromptHookEntry(loc: Location): { file?: WriteResult['files'][number]; note?: string } {
  const file = hooksJsonPath(loc);
  const exists = fs.existsSync(file);
  if (!exists) {
    const inToml = hooksDeclaredInToml(loc);
    if (inToml === 'ours') return {};
    if (inToml === 'others') {
      return {
        note: `The prompt hook was not added: ${tomlConfigPath(loc)} declares this layer's hooks, and Codex warns when a hooks.json sits beside them. To add it there by hand, see ${PROMPT_HOOK_DOCS}`,
      };
    }
  }
  const json = readHooksFile(file);
  if (json === null) {
    return {
      note: `The prompt hook was not added: ${file} is not a hooks file CodeGraph can read, so it was left as it is.`,
    };
  }
  const groups: unknown[] = json.hooks?.UserPromptSubmit ?? [];
  if (groups.some((group) => isPlainObject(group) && Array.isArray(group.hooks) && group.hooks.some(isPromptHookHandler))) {
    return { file: { path: file, action: 'unchanged' } };
  }
  json.hooks = { ...json.hooks, UserPromptSubmit: [...groups, { hooks: [{ ...PROMPT_HOOK_ENTRY }] }] };
  writeJsonFile(file, json);
  return {
    file: { path: file, action: exists ? 'updated' : 'created' },
    note: 'Codex runs a new hook only once you have reviewed it. Open Codex, type /hooks and trust the CodeGraph prompt hook; until then Codex skips it.',
  };
}

/**
 * Take the front-load prompt hook out of this layer's `hooks.json`: every
 * handler that runs `codegraph prompt-hook`, and nothing else. A group, the
 * event and the file go only when removing ours left them empty, and a file
 * with no CodeGraph hook in it is not rewritten at all.
 */
export function removePromptHookEntry(loc: Location): WriteResult['files'][number] {
  const file = hooksJsonPath(loc);
  if (!fs.existsSync(file)) return { path: file, action: 'not-found' };
  const json = readHooksFile(file);
  const groups: unknown = json?.hooks?.UserPromptSubmit;
  if (json === null || !Array.isArray(groups)) return { path: file, action: 'unchanged' };

  let removed = false;
  const kept: unknown[] = [];
  for (const group of groups) {
    if (!isPlainObject(group) || !Array.isArray(group.hooks)) {
      kept.push(group);
      continue;
    }
    const others = group.hooks.filter((handler) => !isPromptHookHandler(handler));
    if (others.length === group.hooks.length) {
      kept.push(group);
      continue;
    }
    removed = true;
    if (others.length > 0) kept.push({ ...group, hooks: others });
  }
  if (!removed) return { path: file, action: 'unchanged' };

  if (kept.length > 0) json.hooks.UserPromptSubmit = kept;
  else delete json.hooks.UserPromptSubmit;
  if (Object.keys(json.hooks).length === 0) delete json.hooks;
  if (Object.keys(json).length === 0) return removeEmptyConfigFile(file, '{}\n');
  writeJsonFile(file, json);
  return { path: file, action: 'removed' };
}

function buildCodegraphBlock(): string {
  const mcp = getMcpServerConfig();
  return buildTomlTable(TOML_HEADER, {
    command: mcp.command,
    args: mcp.args,
  });
}

export const codexTarget: AgentTarget = new CodexTarget();
