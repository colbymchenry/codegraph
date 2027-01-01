/**
 * CodeGraph Interactive Installer
 *
 * Multi-target: writes MCP server config + instructions for the
 * agents the user picks (Claude Code, Cursor, Codex CLI, opencode,
 * Hermes Agent, Gemini CLI, Antigravity IDE, Kiro, GitHub Copilot in
 * VS Code / the Copilot CLI / JetBrains IDEs, IBM Bob, Factory Droid,
 * Windsurf, Qwen Code, DeepSeek Harness, Grok Build, Kimi Code, the
 * Qoder CLI, Pi, and Maki).
 * Defaults to the Claude-only behavior for backwards compatibility
 * when no targets are explicitly chosen and nothing else is detected.
 *
 * Uses @clack/prompts for the interactive UI; `runInstallerWithOptions`
 * is the non-interactive entry point used by the `--target` /
 * `--print-config` CLI flags.
 */

import { execSync } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import {
  ALL_TARGETS,
  detectAll,
  getTarget,
  resolveTargetFlag,
} from './targets/registry';
import type { AgentTarget, Location, TargetId, WriteResult } from './targets/types';
import { AmbiguousConfigPathError, ConfigNotEditableError } from './targets/in-place-config';
// Import the lightweight submodules directly (not the ../sync barrel, which
// re-exports FileWatcher and would transitively pull in ../extraction — the
// installer must stay importable even when native modules can't load).
import { watchDisabledReason } from '../sync/watch-policy';
import { isGitRepo, isSyncHookInstalled, installGitSyncHook } from '../sync/git-hooks';
import { getCodeGraphDir, unsafeIndexRootReason } from '../directory';
import { getTelemetry, TELEMETRY_DOCS } from '../telemetry';
import { maybeOfferBetaSignup } from './beta-signup';

// Backwards-compat: keep these named exports — downstream code may
// import them. The shim in `config-writer.ts` continues to re-export
// them too.
export {
  writeMcpConfig,
  writePermissions,
  hasMcpConfig,
  hasPermissions,
} from './config-writer';
export type { InstallLocation } from './config-writer';

// Dynamic import helper — tsc compiles import() to require() in CJS mode,
// which fails for ESM-only packages. This bypasses the transformation.
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const importESM = new Function('specifier', 'return import(specifier)') as
  (specifier: string) => Promise<typeof import('@clack/prompts')>;


function getVersion(): string {
  try {
    const packageJsonPath = path.join(__dirname, '..', '..', 'package.json');
    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));
    return packageJson.version;
  } catch {
    return '0.0.0';
  }
}

export interface RunInstallerOptions {
  /** Comma-separated target list, or `auto` / `all` / `none`. */
  target?: string;
  /** Skip the location prompt; use this value directly. */
  location?: Location;
  /** Skip the auto-allow prompt; use this value directly. */
  autoAllow?: boolean;
  /**
   * Skip every confirm and use defaults: location=global,
   * autoAllow=true, target=auto. For scripting / CI.
   */
  yes?: boolean;
}

export interface InstallOutcome {
  /** Display names of the chosen agents whose setup could not be completed. */
  notInstalled: string[];
}

/**
 * Interactive entry point — preserves the historical UX (`codegraph
 * install` with no args goes through the prompts), but now starts
 * the targets multi-select pre-populated with detected agents.
 */
export async function runInstaller(): Promise<InstallOutcome> {
  return runInstallerWithOptions({});
}

export async function runInstallerWithOptions(opts: RunInstallerOptions): Promise<InstallOutcome> {
  const clack = await importESM('@clack/prompts');

  clack.intro(`CodeGraph v${getVersion()}`);

  // --yes implies all defaults; explicit flags still win.
  const useDefaults = opts.yes === true;

  // Step 1: which agent targets? Asked FIRST so the user knows what
  // they're committing to before we touch npm or disk. Detection
  // probes the user-provided location if known, else 'global' as the
  // most common default — labels are a hint, not load-bearing.
  const detectionLocation: Location = opts.location ?? 'global';
  const targets = await resolveTargets(clack, opts, detectionLocation, useDefaults);
  if (targets.length === 0) {
    clack.outro('No agent targets selected — nothing to do.');
    return { notInstalled: [] };
  }

  // Step 2: install the codegraph npm package on PATH (always offered;
  // matches existing behavior). Skipped when --yes (assume present).
  if (!useDefaults) {
    const shouldInstallGlobally = await clack.confirm({
      message: 'Install the codegraph CLI on your PATH? (Required so agents can launch the MCP server)',
      initialValue: true,
    });
    if (clack.isCancel(shouldInstallGlobally)) {
      clack.cancel('Installation cancelled.');
      process.exit(0);
    }
    if (shouldInstallGlobally) {
      const s = clack.spinner();
      s.start('Installing codegraph CLI...');
      try {
        // Generous bound (slow networks / cold npm cache) — but bounded, so a
        // wedged npm can't hang the interactive installer forever (#1139).
        execSync('npm install -g @colbymchenry/codegraph', { stdio: 'pipe', windowsHide: true, timeout: 120_000 });
        s.stop('Installed codegraph CLI on PATH');
      } catch {
        s.stop('Could not install (permission denied)');
        clack.log.warn('Try: sudo npm install -g @colbymchenry/codegraph');
      }
    } else {
      clack.log.info('Skipped CLI install — agents will not be able to launch the MCP server without it');
    }
  }

  // Step 3: where the per-agent config files should land.
  let location: Location;
  if (opts.location) {
    location = opts.location;
  } else if (useDefaults) {
    location = 'global';
  } else {
    // If every selected target is global-only (e.g. the Copilot CLI), skip the
    // prompt and force user-wide — project-local would just produce
    // skip warnings.
    const allGlobalOnly = targets.every((t) => !t.supportsLocation('local'));
    if (allGlobalOnly) {
      location = 'global';
      clack.log.info('Writing user-wide configs (selected agents have no project-local config).');
    } else {
      const sel = await clack.select({
        message: 'Apply agent configs to all your projects, or just this one?',
        options: [
          { value: 'global' as const, label: 'All projects', hint: '~/.claude, ~/.cursor, etc.' },
          { value: 'local'  as const, label: 'Just this project', hint: './.claude, ./.cursor, etc.' },
        ],
        initialValue: 'global' as const,
      });
      if (clack.isCancel(sel)) {
        clack.cancel('Installation cancelled.');
        process.exit(0);
      }
      location = sel;
    }
  }

  // Step 4: auto-allow permissions (only meaningful for Claude Code and
  // Qwen Code; skipped silently by other targets).
  const autoAllowAgents = targets.filter((t) => t.id === 'claude' || t.id === 'qwen').map((t) => t.displayName);
  let autoAllow: boolean;
  if (opts.autoAllow !== undefined) {
    autoAllow = opts.autoAllow;
  } else if (useDefaults) {
    autoAllow = true;
  } else if (autoAllowAgents.length > 0) {
    const ans = await clack.confirm({
      message: `Auto-allow CodeGraph commands? (Skips permission prompts in ${autoAllowAgents.join(' and ')})`,
      initialValue: true,
    });
    if (clack.isCancel(ans)) {
      clack.cancel('Installation cancelled.');
      process.exit(0);
    }
    autoAllow = ans;
  } else {
    autoAllow = false;
  }

  // Step 4½: anonymous usage telemetry — a visible default-on toggle, asked
  // exactly once. Skipped when an env var (DO_NOT_TRACK / CODEGRAPH_TELEMETRY)
  // already decides, or when a previous run stored a choice — re-runs and
  // upgrades never re-ask.
  if (!useDefaults && getTelemetry().getStatus().decidedBy === 'default' && !getTelemetry().hasStoredChoice()) {
    const share = await clack.confirm({
      message: 'Share anonymous usage stats? (No code, paths, or names — see TELEMETRY.md)',
      initialValue: true,
    });
    if (clack.isCancel(share)) {
      // Don't kill the install over the telemetry question — leave it
      // undecided (the documented default + first-run notice applies later).
      clack.log.info('Skipped — manage anytime with `codegraph telemetry on|off`.');
    } else {
      getTelemetry().setEnabled(share, 'installer');
      clack.log.info(
        share
          ? `Thanks! Exactly what is collected: ${TELEMETRY_DOCS}`
          : 'Telemetry disabled — nothing will be collected or sent.',
      );
    }
  }

  // Step 4¾: front-load prompt hook. A UserPromptSubmit hook that runs
  // `codegraph prompt-hook` — it injects codegraph_explore context on
  // structural ("how / where / trace / impact") prompts so the agent reliably
  // reaches for the graph instead of grepping. Opt-in, default-yes. Offered
  // only when a chosen target has such a hook (Claude Code, Codex CLI: #3335);
  // other targets ignore the option. `undefined` (none of them / not asked)
  // leaves any existing hook untouched.
  let promptHook: boolean | undefined;
  const hookQuestion = promptHookQuestion(targets);
  if (hookQuestion !== null) {
    if (useDefaults) {
      promptHook = true; // --yes → on
    } else {
      const ans = await clack.confirm({
        message: hookQuestion,
        initialValue: true,
      });
      if (clack.isCancel(ans)) {
        clack.cancel('Installation cancelled.');
        process.exit(0);
      }
      promptHook = ans; // false → opt out; install() strips any prior hook
    }
  }

  // Step 5: per-target install loop.
  const installedIds: TargetId[] = [];
  const installed: string[] = [];
  const notInstalled: string[] = [];
  const partiallyInstalled: string[] = [];
  const cleanupIncomplete: string[] = [];
  const leftAlone: string[] = [];

  function logInstalledFile(name: string, file: WriteResult['files'][number]): void {
    const verb = file.action === 'unchanged'
      ? 'Unchanged'
      : file.action === 'created' ? 'Created'
        : file.action === 'removed' ? 'Removed'
          : 'Updated';
    clack.log.success(`${name}: ${verb} ${tildify(file.path)}`);
  }

  let sawCreated = false;
  let sawUpdated = false;
  for (const target of targets) {
    if (!target.supportsLocation(location)) {
      clack.log.warn(
        `${target.displayName}: skipped — does not support --location=${location}.`,
      );
      continue;
    }
    let result: WriteResult;
    try {
      result = target.install(location, {
        autoAllow,
        promptHook,
        reportCompletedChanges(files) {
          for (const file of files) logInstalledFile(target.displayName, file);
        },
      });
    } catch (err) {
      // One agent's config that can't be edited must not cost the others their
      // install. Any other failure still ends the run.
      if (!(err instanceof ConfigNotEditableError)) throw err;
      if (err.changedFiles?.length) {
        for (const file of err.changedFiles) logInstalledFile(target.displayName, file);
        clack.log.warn(`${target.displayName}: partially set up — ${err.message}`);
        partiallyInstalled.push(target.displayName);
      } else if (err.legacyCleanupIncomplete) {
        clack.log.warn(`${target.displayName}: already configured (legacy cleanup incomplete) — ${err.message}`);
        cleanupIncomplete.push(target.displayName);
      } else {
        clack.log.warn(`${target.displayName}: not installed — ${err.message}`);
        leftAlone.push(target.displayName);
      }
      notInstalled.push(target.displayName);
      continue;
    }
    installedIds.push(target.id);
    installed.push(target.displayName);
    for (const file of result.files) {
      if (file.action === 'created') sawCreated = true;
      if (file.action === 'updated') sawUpdated = true;
      logInstalledFile(target.displayName, file);
    }
    for (const note of result.notes ?? []) {
      clack.log.info(`${target.displayName}: ${note}`);
    }
  }

  // Telemetry: which agents were configured, where, fresh-vs-upgrade (derived
  // from the file actions above). Target IDs and the location enum only.
  if (installedIds.length > 0) {
    getTelemetry().recordLifecycle('install', {
      targets: installedIds,
      scope: location,
      kind: sawCreated ? 'fresh' : sawUpdated ? 'upgrade' : 'reinstall',
    });
  }

  // Step 5½: CodeGraph Pro beta opt-in — the same waitlist as the
  // getcodegraph.com homepage form, offered once per machine at the end of a
  // successful install (and after `codegraph upgrade` — the shared gate in
  // maybeOfferBetaSignup means whichever asks first is the ONLY ask ever).
  // Strictly opt-in (user answers yes AND types an email), never shown under
  // --yes, and any yes/no answer is stored so nothing re-asks. Cancel or a
  // failed submit stores nothing, so a later install/upgrade may offer again.
  if (!useDefaults && installedIds.length > 0) {
    await maybeOfferBetaSignup({ source: 'cli-install' });
  }

  // Step 6: install wires up agents only — it deliberately does NOT index.
  // Building the per-project graph is the user's explicit `codegraph init`
  // (or `index`), so they choose what gets indexed and when, and we never
  // index a surprise directory (e.g. a shell sitting in $HOME). Same next step
  // regardless of global/local scope.
  clack.note(
    (location === 'local'
      ? 'codegraph init        # build this project’s graph (one time; auto-syncs after)'
      : 'cd <your-project>\ncodegraph init        # build a project’s graph (one time; auto-syncs after)') +
      '\n# (codegraph install --init does both steps in one command)',
    'Next: index a project',
  );

  // Deliver buffered telemetry while we're already in a long interactive
  // command — bounded (~1.5s worst case), invisible after a multi-second install.
  await getTelemetry().flushNow();

  if (notInstalled.length > 0) {
    const summary: string[] = [];
    if (installed.length > 0) {
      summary.push(`Installed for ${installed.join(', ')}. Restart ${installed.length > 1 ? 'them' : 'it'} to use CodeGraph.`);
    } else if (partiallyInstalled.length === 0 && cleanupIncomplete.length === 0) {
      summary.push('No agent was set up.');
    }
    if (partiallyInstalled.length > 0) summary.push(`Partially set up: ${partiallyInstalled.join(', ')}.`);
    if (cleanupIncomplete.length > 0) summary.push(`Already configured (legacy cleanup incomplete): ${cleanupIncomplete.join(', ')}.`);
    if (leftAlone.length > 0) summary.push(`Left alone: ${leftAlone.join(', ')}.`);
    clack.outro(summary.join(' '));
    return { notInstalled };
  }

  const finalNote = targets.length > 0
    ? `Done! Restart your agent${targets.length > 1 ? 's' : ''} to use CodeGraph.`
    : 'Done!';
  clack.outro(finalNote);
  return { notInstalled };
}

export interface RunUninstallerOptions {
  /**
   * Comma-separated target list, or `auto` / `all` / `none`. Defaults
   * to `all` — uninstall sweeps every known agent and reports which
   * ones it actually touched, so the user doesn't have to know where
   * they configured it.
   */
  target?: string;
  /** Skip the location prompt; use this value directly. */
  location?: Location;
  /** Non-interactive: location=global, target=all, no prompts. */
  yes?: boolean;
  /** Remove agent configs only — leave the CLI binary installed. */
  keepCli?: boolean;
  /**
   * `__filename` of the CLI entry (dist/bin/codegraph.js) — install-method
   * detection is keyed off the running binary's real location.
   */
  cliFilename?: string;
}

export type UninstallStatus = 'removed' | 'not-configured' | 'unsupported';

/**
 * Per-target outcome of an uninstall sweep. `removed` means we deleted
 * at least one thing; `not-configured` means the agent had no codegraph
 * config at this location (nothing to do); `unsupported` means the
 * agent has no config concept for this location (e.g. the Copilot CLI
 * is global-only, so a `local` uninstall skips it).
 */
export interface UninstallReport {
  id: TargetId;
  displayName: string;
  status: UninstallStatus;
  /** Absolute paths we actually edited/removed (action === 'removed'). */
  removedPaths: string[];
  /** Notes about config or instructions left in place (rare for uninstall). */
  notes: string[];
}

/**
 * Pure uninstall sweep — no prompts, no I/O beyond the targets' own
 * file edits. Exposed (and unit-tested) separately from the clack UI in
 * `runUninstaller` so the aggregation logic can be asserted directly.
 *
 * Each target's `uninstall()` is already safe to call when nothing was
 * installed (it returns `not-found` actions), so this is safe to run
 * across every target unconditionally. On fatal errors, report completed
 * removals and warnings before rethrowing the original failure.
 */
export function uninstallTargets(
  targets: readonly AgentTarget[],
  location: Location,
  reportBeforeFailure?: (displayName: string, removedPaths: string[], notes: string[]) => void,
): UninstallReport[] {
  const reports: UninstallReport[] = [];
  const reportsBeforeFailure: Pick<UninstallReport, 'displayName' | 'removedPaths' | 'notes'>[] = [];
  for (const target of targets) {
    if (!target.supportsLocation(location)) {
      const only: Location = location === 'local' ? 'global' : 'local';
      reports.push({
        id: target.id,
        displayName: target.displayName,
        status: 'unsupported',
        removedPaths: [],
        notes: [`no ${location} config — this agent is ${only}-only`],
      });
      continue;
    }
    let result: WriteResult;
    let progress: WriteResult | undefined;
    try {
      result = target.uninstall(location, {
        reportUninstallProgress(completed) {
          progress = completed;
        },
      });
    } catch (error) {
      const partialResult: WriteResult = progress ?? {
        files: error instanceof ConfigNotEditableError ? error.changedFiles ?? [] : [],
      };
      if (!(error instanceof AmbiguousConfigPathError)) {
        if (reportBeforeFailure) {
          for (const report of reportsBeforeFailure) {
            reportBeforeFailure(report.displayName, report.removedPaths, report.notes);
          }
          const { removedPaths, notes } = uninstallDetails(partialResult);
          reportBeforeFailure(target.displayName, removedPaths, notes);
        }
        throw error;
      }
      result = { files: partialResult.files, notes: [...(partialResult.notes ?? []), error.message] };
      progress = undefined;
    }
    const { removedPaths, notes } = uninstallDetails(result);
    const report: UninstallReport = {
      id: target.id,
      displayName: target.displayName,
      status: removedPaths.length > 0 ? 'removed' : 'not-configured',
      removedPaths,
      notes,
    };
    reports.push(report);
    if (reportBeforeFailure) {
      reportsBeforeFailure.push(progress
        ? { displayName: target.displayName, ...uninstallDetails(progress) }
        : report);
    }
  }
  return reports;
}

function uninstallDetails(result: WriteResult): Pick<UninstallReport, 'removedPaths' | 'notes'> {
  const removedPaths: string[] = [];
  const notes = [...(result.notes ?? [])];
  for (const file of result.files) {
    if (file.action === 'removed') removedPaths.push(file.path);
    if (file.action === 'remove-failed') {
      notes.push(`Could not remove CodeGraph instructions from ${file.path}. Remove the CodeGraph section there or check permissions and retry \`codegraph uninstall\`.`);
    }
    if (file.action === 'config-remove-failed') {
      notes.push(`Could not remove CodeGraph from ${file.path}. Remove the CodeGraph entry there or check its directory permissions and retry \`codegraph uninstall\`.`);
    }
  }
  return { removedPaths, notes };
}

export type RefreshStatus = 'refreshed' | 'unchanged' | 'not-configured' | 'unsupported' | 'failed';

/**
 * Per-target outcome of a refresh sweep. `refreshed` means at least one
 * filesystem entry was created, updated, or removed; `unchanged` means the target was
 * already current (every write reported byte-identical). A `failed` report
 * explains why detection or installation threw and includes any completed
 * changes reported by the target. The other two statuses mirror `UninstallStatus`.
 */
export interface RefreshReport {
  id: TargetId;
  displayName: string;
  location: Location;
  status: RefreshStatus;
  /** Absolute paths created, updated, or removed by the refresh. */
  changedPaths: string[];
  /** Why the refresh of this target failed (status `failed` only). */
  error?: string;
}

/**
 * The front-load question, naming the chosen agents it applies to, or null
 * when none of them has a prompt hook and there is nothing to ask.
 */
export function promptHookQuestion(targets: readonly AgentTarget[]): string | null {
  const names = targets.filter((t) => t.supportsPromptHook).map((t) => t.displayName);
  if (names.length === 0) return null;
  const where = names.length === 1 ? `${names[0]} only` : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `Front-load CodeGraph on “how / where / trace” prompts? Auto-injects structural context so answers need fewer steps (adds a moment to those prompts; ${where}).`;
}

function changedFilePaths(files: WriteResult['files']): string[] {
  return files
    .filter((file) => file.action === 'created' || file.action === 'updated' || file.action === 'removed')
    .map((file) => file.path);
}

/**
 * Pure refresh sweep — re-runs `install()` for every target that is
 * ALREADY configured at `location`, so the surfaces a previous version
 * wrote (the marker-fenced instructions section, the MCP server entry,
 * the legacy-hook cleanups) match the binary that will serve them.
 * Without this, those files keep the wording — and the tool names — of
 * whatever version first wrote them, no matter how many upgrades later.
 *
 * Strictly a refresh, never a first install:
 *   - targets that aren't `alreadyConfigured` are skipped untouched;
 *   - permissions are not written (`autoAllow: false`) and the prompt
 *     hook is left as-is (`promptHook: undefined`), so choices the user
 *     made at install time — or by hand since — are preserved;
 *   - a `local` sweep from a folder that holds no project — the home
 *     folder, a folder above it, a filesystem root: the folders `init`
 *     refuses — finds nothing configured there (see below).
 *
 * Every write underneath is the targets' own idempotent upsert, so a
 * re-run on an already-current machine reports `unchanged` everywhere.
 * Exposed (and unit-tested) separately from the CLI wiring, same as
 * `uninstallTargets`.
 */
export function refreshTargets(
  targets: readonly AgentTarget[],
  location: Location,
): RefreshReport[] {
  // A local install belongs to the project the command runs in. `codegraph
  // upgrade` sweeps both locations from wherever the terminal is, and a new
  // terminal opens in the home folder, where an agent's project file and its
  // user-wide one are the same file (`./.cursor/mcp.json` is
  // `~/.cursor/mcp.json`). Detection there takes the global install for a
  // local one, and re-installing it as local rewrites the user's own setup:
  // Cursor's server gets pinned to the home folder, and `~/AGENTS.md`,
  // `~/GEMINI.md` and `~/QWEN.md` appear (#3234). No project, no local install.
  const noProjectHere = location === 'local' && unsafeIndexRootReason(process.cwd()) !== null;
  return targets.map((target) => {
    const base = { id: target.id, displayName: target.displayName, location };
    if (!target.supportsLocation(location)) {
      return { ...base, status: 'unsupported' as const, changedPaths: [] };
    }
    let result: WriteResult;
    const completedChanges: WriteResult['files'] = [];
    try {
      if (noProjectHere || !target.detect(location).alreadyConfigured) {
        return { ...base, status: 'not-configured' as const, changedPaths: [] };
      }
      result = target.install(location, {
        autoAllow: false,
        promptHook: undefined,
        reportCompletedChanges(files) {
          completedChanges.push(...files);
        },
      });
    } catch (err) {
      // An agent's file that can't be read or written must not stop the
      // rest of the sweep `codegraph upgrade` runs.
      if (err instanceof ConfigNotEditableError && err.changedFiles) {
        completedChanges.push(...err.changedFiles);
      }
      const error = err instanceof Error ? err.message : String(err);
      return { ...base, status: 'failed' as const, changedPaths: changedFilePaths(completedChanges), error };
    }
    const changedPaths = changedFilePaths(result.files);
    return {
      ...base,
      status: changedPaths.length > 0 ? ('refreshed' as const) : ('unchanged' as const),
      changedPaths,
    };
  });
}

/**
 * Interactive uninstaller — the inverse of `runInstallerWithOptions`.
 * Asks global-vs-local first (unless `--location`/`--yes` is given),
 * then sweeps every agent target (or the `--target` subset) and prints
 * one block per agent so the user sees exactly which providers it hit.
 *
 * Removes only what install wrote (MCP server entry, instructions
 * block, permissions) — never the `.codegraph/` index, which `codegraph
 * uninit` owns.
 */
export async function runUninstaller(opts: RunUninstallerOptions): Promise<void> {
  const clack = await importESM('@clack/prompts');

  clack.intro(`CodeGraph v${getVersion()} — uninstall`);

  const useDefaults = opts.yes === true;

  // Step 1: which location — asked FIRST, the one decision the user
  // must make. Global sweeps ~/.claude, ~/.codex, etc.; local sweeps
  // the configs in this project directory.
  let location: Location;
  if (opts.location) {
    location = opts.location;
  } else if (useDefaults) {
    location = 'global';
  } else {
    const sel = await clack.select({
      message: 'Remove CodeGraph from all your projects, or just this one?',
      options: [
        { value: 'global' as const, label: 'All projects (global)', hint: '~/.claude, ~/.cursor, ~/.codex, ~/.config/opencode, ~/.hermes, ~/.gemini, ~/.kiro, ~/.copilot, ~/.config/github-copilot, ~/.bob, ~/.factory, ~/.codeium/windsurf, ~/.qwen, ~/.dsh, ~/.grok, ~/.kimi-code, ~/.qoder, ~/.pi, Maki config' },
        { value: 'local'  as const, label: 'Just this project (local)', hint: './.claude, ./.cursor, ./.vscode, ./opencode.jsonc, ./.gemini, ./.kiro, ./.bob, ./.factory, ./.qwen, ./.grok, ./.kimi-code, ./.qoder, ./.pi, ./.maki' },
      ],
      initialValue: 'global' as const,
    });
    if (clack.isCancel(sel)) {
      clack.cancel('Uninstall cancelled.');
      process.exit(0);
    }
    location = sel;
  }

  // Step 2: which agents. Default is every agent, so the user doesn't
  // have to remember where they installed it — unconfigured agents are
  // reported as "nothing to remove" and left untouched. An explicit
  // --target subsets this.
  let targets: AgentTarget[];
  if (opts.target !== undefined) {
    targets = resolveTargetFlag(opts.target, location);
  } else {
    targets = [...ALL_TARGETS];
  }
  if (targets.length === 0) {
    clack.outro('No agent targets selected — nothing to do.');
    return;
  }

  // Step 3: sweep + per-agent feedback.
  function logUninstallDetails(displayName: string, removedPaths: Iterable<string>, notes: readonly string[]): void {
    for (const file of removedPaths) {
      clack.log.success(`${displayName}: removed ${tildify(file)}`);
    }
    for (const note of notes) clack.log.warn(`${displayName}: ${note}`);
  }

  const reports = uninstallTargets(targets, location, (displayName, removedPaths, notes) => {
    logUninstallDetails(displayName, new Set(removedPaths), notes);
  });
  const removed = reports.filter((r) => r.status === 'removed');

  for (const r of reports) {
    if (r.status === 'unsupported') {
      clack.log.info(`${r.displayName}: skipped — ${r.notes[0] ?? 'unsupported location'}`);
      continue;
    }
    if (r.status === 'not-configured') {
      clack.log.info(r.notes.length > 0 ? `${r.displayName}: nothing removed` : `${r.displayName}: not configured — nothing to remove`);
    }
    logUninstallDetails(r.displayName, r.removedPaths, r.notes);
  }

  // Step 4: for local uninstall, the index dir is separate — point at
  // `uninit` so the user knows it's still there (and how to remove it).
  const indexDir = location === 'local' ? getCodeGraphDir(process.cwd()) : null;
  if (indexDir && fs.existsSync(indexDir)) {
    clack.log.info(`The ${path.basename(indexDir)}/ index for this project is still here. Run \`codegraph uninit\` to delete it.`);
  }

  // Step 4b: the CLI binary itself (global uninstall only — a project-scoped
  // uninstall must not touch the machine-wide install). Before this step,
  // `codegraph uninstall` removed agent configs but left every installed
  // binary — bundle AND npm global — so `codegraph` still resolved afterward
  // (the #1071 shadow, uninstall edition). Plan every install present on the
  // machine, confirm, then remove them all. Skippable with --keep-cli.
  let cliRemoved = false;
  if (location === 'global' && opts.keepCli !== true && opts.cliFilename) {
    const { planBinaryRemoval, executeBinaryRemoval, defaultProbes } =
      await import('../upgrade/remove-binary');
    const plan = planBinaryRemoval(defaultProbes(opts.cliFilename));

    if (plan.sourceRoot) {
      clack.log.info(`Running from a source checkout (${tildify(plan.sourceRoot)}) — leaving it untouched.`);
    }
    if (plan.summary.length > 0) {
      let removeBinaries = useDefaults;
      if (!useDefaults) {
        const sel = await clack.confirm({
          message: `Also remove the CodeGraph CLI from this machine?\n${plan.summary.map((s) => `     - ${s}`).join('\n')}`,
          initialValue: true,
        });
        if (clack.isCancel(sel)) {
          clack.cancel('Uninstall cancelled.');
          process.exit(0);
        }
        removeBinaries = sel;
      }
      if (removeBinaries) {
        const result = executeBinaryRemoval(plan);
        for (const p of result.removed) clack.log.success(`Removed ${tildify(p)}`);
        if (result.npm === 'removed') {
          clack.log.success('Removed the npm global package (npm uninstall -g).');
        } else if (result.npm === 'failed') {
          clack.log.warn('npm uninstall failed — run `npm uninstall -g @colbymchenry/codegraph` yourself (EACCES usually means it needs sudo).');
        }
        for (const p of result.leftovers) {
          clack.log.warn(`Could not remove ${tildify(p)} — delete it manually${process.platform === 'win32' ? ' after this window closes' : ''}.`);
        }
        cliRemoved = result.removed.length > 0 || result.npm === 'removed';
        if (cliRemoved && process.platform === 'win32') {
          clack.log.info('If your PATH still lists a codegraph bin directory, remove that entry from your user PATH.');
        }
      } else {
        clack.log.info('Kept the CLI. Remove it later with `codegraph uninstall` or `npm uninstall -g @colbymchenry/codegraph`.');
      }
    }
  }

  // Telemetry churn signal (agent IDs only) — flush now, since after an
  // uninstall there is usually no "next run" to deliver it.
  if (removed.length > 0) {
    getTelemetry().recordLifecycle('uninstall', { targets: removed.map((r) => r.id) });
    await getTelemetry().flushNow();
  }

  // Step 5: summary.
  clack.outro(uninstallSummary(reports, location, cliRemoved));
}

/**
 * The closing line of an uninstall. An agent with a note still has a
 * CodeGraph entry in its config or instructions. The note explains how to
 * remove the leftover entry, so the agent doesn't count as fully removed.
 */
export function uninstallSummary(
  reports: readonly UninstallReport[],
  location: Location,
  cliRemoved: boolean,
): string {
  const cliNote = cliRemoved ? ' The CLI is removed too — this was its last run.' : '';
  const names = (list: readonly UninstallReport[]) => list.map((r) => r.displayName).join(', ');
  const done = reports.filter((r) => r.status === 'removed' && r.notes.length === 0);
  const left = reports.filter((r) => r.status !== 'unsupported' && r.notes.length > 0);

  const said: string[] = [];
  if (done.length > 0) {
    const [s, them] = done.length > 1 ? ['s', 'them'] : ['', 'it'];
    said.push(`Removed CodeGraph from ${done.length} agent${s}: ${names(done)}. Restart ${them} to apply.`);
  }
  if (left.length > 0) said.push(`CodeGraph is still in the config of ${names(left)}, see above.`);
  if (said.length > 0) return said.join(' ') + cliNote;
  if (cliRemoved) return `No ${location} agent had CodeGraph configured.${cliNote}`;
  return `CodeGraph was not configured in any ${location} agent — nothing to remove.`;
}

/**
 * Replace home-directory prefix in a path with `~/` for cleaner log
 * lines. Pure cosmetic.
 */
function tildify(p: string): string {
  const home = require('os').homedir();
  if (p.startsWith(home + path.sep)) return '~' + p.substring(home.length);
  return p;
}

async function resolveTargets(
  clack: typeof import('@clack/prompts'),
  opts: RunInstallerOptions,
  location: Location,
  useDefaults: boolean,
): Promise<AgentTarget[]> {
  // Explicit --target flag wins.
  if (opts.target !== undefined) {
    return resolveTargetFlag(opts.target, location);
  }

  // --yes implies auto-detect.
  if (useDefaults) {
    return resolveTargetFlag('auto', location);
  }

  // Interactive multi-select.
  const detected = detectAll(location);
  const initialValues = detected
    .filter(({ detection }) => detection.installed)
    .map(({ target }) => target.id);
  // If nothing detected, default to Claude alone (matches the
  // historical default and the smallest-surprise outcome).
  const initial = initialValues.length > 0 ? initialValues : ['claude'];

  const choice = await clack.multiselect<string>({
    message: 'Which agents should CodeGraph configure?',
    options: ALL_TARGETS.map((t) => {
      const det = detected.find(({ target }) => target.id === t.id)!.detection;
      const flag = det.installed ? '(detected)' : '(not found)';
      const globalOnly = !t.supportsLocation('local') ? ' — global only' : '';
      return {
        value: t.id,
        label: `${t.displayName} ${flag}${globalOnly}`,
      };
    }),
    initialValues: initial,
    required: false,
  });

  if (clack.isCancel(choice)) {
    clack.cancel('Installation cancelled.');
    process.exit(0);
  }

  return choice
    .map((id) => getTarget(id))
    .filter((t): t is AgentTarget => t !== undefined);
}


/**
 * When the live file watcher will be disabled for this project (e.g. WSL2
 * /mnt drives, or CODEGRAPH_NO_WATCH), the index would silently go stale.
 * Explain that, and offer to keep it fresh automatically via git hooks
 * (commit / pull / checkout) instead of manual `codegraph sync`.
 *
 * No-op on environments where the watcher runs normally, so it's safe to
 * call unconditionally after init.
 */
export async function offerWatchFallback(
  clack: typeof import('@clack/prompts'),
  projectPath: string,
  opts: { yes?: boolean } = {},
): Promise<void> {
  const reason = watchDisabledReason(projectPath);
  if (!reason) return; // Watcher runs normally — nothing to set up.

  clack.log.warn(`Live file watching is disabled here — ${reason}.`);
  clack.log.info('Until you re-sync, the CodeGraph index stays frozen — it will not pick up edits on its own.');

  // No git repo → the commit-hook path doesn't apply; point at manual sync.
  if (!isGitRepo(projectPath)) {
    clack.log.info('Run `codegraph sync` after changing files to refresh the index.');
    return;
  }

  // Already wired up on a previous run — confirm and move on without nagging.
  if (isSyncHookInstalled(projectPath)) {
    clack.log.info('Git sync hooks are already installed — the index refreshes after commit / pull / checkout.');
    return;
  }

  let choice: 'hook' | 'manual';
  if (opts.yes) {
    choice = 'hook';
  } else {
    const sel = await clack.select({
      message: 'How should CodeGraph keep its index fresh?',
      options: [
        { value: 'hook' as const, label: 'Sync on git commit / pull / checkout', hint: 'installs git hooks (recommended)' },
        { value: 'manual' as const, label: 'I\'ll run `codegraph sync` myself', hint: 'fully manual' },
      ],
      initialValue: 'hook' as const,
    });
    if (clack.isCancel(sel)) {
      clack.log.info('Skipped — run `codegraph sync` after changes to refresh the index.');
      return;
    }
    choice = sel;
  }

  if (choice === 'manual') {
    clack.log.info('Run `codegraph sync` after changing files to refresh the index.');
    return;
  }

  const result = installGitSyncHook(projectPath);
  if (result.installed.length > 0) {
    clack.log.success(
      `Installed git ${result.installed.join(', ')} hook${result.installed.length > 1 ? 's' : ''} — ` +
      'the index refreshes in the background after each.',
    );
    clack.log.info('Run `codegraph sync` anytime to refresh immediately.');
  } else {
    clack.log.warn(
      `Could not install git hooks${result.skipped ? ` (${result.skipped})` : ''}. ` +
      'Run `codegraph sync` after changes instead.',
    );
  }
  if (result.unsupported && result.unsupported.length > 0) {
    clack.log.warn(
      `Left your ${result.unsupported.join(', ')} hook${result.unsupported.length > 1 ? 's' : ''} unchanged — ` +
      `${result.unsupported.length > 1 ? 'they are' : 'it is'} not a shell script. ` +
      `Add \`codegraph sync ${projectPath}\` to ${result.unsupported.length > 1 ? 'them' : 'it'} to refresh the index there too.`,
    );
  }
}
