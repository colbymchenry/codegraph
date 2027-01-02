/**
 * Agent target abstraction for the installer.
 *
 * Each MCP-capable agent (Claude Code, Cursor, Codex CLI, opencode, ...)
 * implements this interface so the installer orchestrator can write the
 * right MCP-server config + instructions file + permissions for that
 * agent without baking client-specific paths into core code. Adding a
 * new agent = one new file in `targets/` + one entry in `registry.ts`.
 *
 * Closes the Claude-locked installer issue (upstream #137). The
 * runtime MCP server is already agent-agnostic; this brings the
 * installer to the same surface.
 */

export type Location = 'global' | 'local';

/**
 * Stable string id used in the `--target` CLI flag and the registry
 * lookup. New targets add a value here when they're added to the
 * registry. Keep these short and lowercase.
 */
export type TargetId = 'claude' | 'cursor' | 'codex' | 'opencode' | 'hermes' | 'gemini' | 'antigravity' | 'kiro' | 'copilot-vscode' | 'copilot-cli' | 'copilot-jetbrains' | 'bob' | 'droid' | 'windsurf' | 'qwen' | 'dsh' | 'grok' | 'kimi' | 'qoder' | 'pi' | 'atomcode';

/**
 * Result of `target.detect(location)`.
 *
 * `installed` is a best-effort heuristic that the agent's CLI / app /
 * config dir is present on this system — used to default the
 * multiselect prompt to "what's actually here." False positives are
 * acceptable (we still write); false negatives just mean the user
 * has to opt in manually.
 *
 * `alreadyConfigured` reports whether codegraph has already been
 * wired into this target at this location — drives the
 * "Updated"-vs-"Added" log line and lets `--check` exit 0/1.
 */
export interface DetectionResult {
  installed: boolean;
  alreadyConfigured: boolean;
  /** Path inspected; surfaced in diagnostic / dry-run output. */
  configPath?: string;
}

/**
 * What `target.install(location)` actually changed on disk. The
 * orchestrator renders one log line per file using `action`.
 *
 * `unchanged` means we touched the file but its contents were already
 * what we'd write — used for byte-identical idempotent re-runs.
 * `remove-failed` means a marked instructions block was found but its
 * file could not be unlinked. `config-remove-failed` means a config file
 * containing only CodeGraph's settings could not be unlinked.
 */
export interface WriteResult {
  files: Array<{
    path: string;
    action: 'created' | 'updated' | 'unchanged' | 'removed' | 'not-found' | 'kept' | 'remove-failed' | 'config-remove-failed';
  }>;
  /**
   * Optional one-line notes the orchestrator surfaces verbatim — e.g.
   * "Restart Cursor to apply." Keep these short; multi-line goes in
   * the README.
   */
  notes?: string[];
}

export interface FileTrackingOptions {
  /** Report files already changed when the operation stops on an unexpected error. */
  reportCompletedChanges?: (files: WriteResult['files']) => void;
  /** Report uninstall operations in execution order when a sweep may need to replay them on failure. */
  reportUninstallProgress?: (result: WriteResult) => void;
}

export interface InstallOptions extends Pick<FileTrackingOptions, 'reportCompletedChanges'> {
  /**
   * Whether to write the agent's permissions / auto-allow surface
   * (Claude `settings.json`, others where applicable). When the
   * target has no permissions concept this option is a no-op.
   */
  autoAllow: boolean;
  /**
   * Front-load prompt hook (`UserPromptSubmit`, in the agents that have it:
   * see `AgentTarget.supportsPromptHook`) that injects codegraph_explore
   * context for structural prompts. `true` installs it, `false` removes any
   * prior install (so opt-out round-trips), `undefined` leaves it untouched.
   * Targets without a prompt-hook concept ignore it.
   */
  promptHook?: boolean;
}

export interface AgentTarget {
  /** Stable id; matches the `TargetId` union. */
  readonly id: TargetId;
  /** Human-readable name shown in clack prompts and log lines. */
  readonly displayName: string;
  /** Optional URL for "where do I learn more about this agent." */
  readonly docsUrl?: string;
  /**
   * True when the agent runs a command on every prompt and adds what it
   * prints to the model's context, so `InstallOptions.promptHook` has
   * something to write. The installer asks its front-load question only
   * when one of the chosen targets says so.
   */
  readonly supportsPromptHook?: boolean;
  /**
   * Whether this target supports the given install location.
   *
   * Some agents (GitHub Copilot CLI, the Copilot JetBrains plugin)
   * have no project-local config concept — only a single per-user
   * config dir. Returning false for an unsupported (target, location)
   * pair lets the orchestrator skip cleanly with a clear message.
   */
  supportsLocation(loc: Location): boolean;
  /**
   * Read-only, and quiet. Every target is detected on every run —
   * including agents codegraph was never installed into — and
   * `install --refresh` skips the unconfigured ones on the strength of
   * this answer, so a target that writes or warns here touches a config
   * it has no business touching (issue #1870).
   */
  detect(loc: Location): DetectionResult;
  install(loc: Location, opts: InstallOptions): WriteResult;
  /**
   * Inverse of install. Removes only what install would have written;
   * preserves sibling MCP servers, sibling permissions, and unrelated
   * markdown sections. Must be safe to call when nothing was ever
   * installed (returns `not-found` actions).
   */
  uninstall(loc: Location, opts?: FileTrackingOptions): WriteResult;
  /**
   * Print the MCP-server snippet a user would paste manually for this
   * target. Used by `codegraph install --print-config <id>` and by
   * the README. Must NOT touch the filesystem.
   */
  printConfig(loc: Location): string;
  /** Filesystem paths this target would write to at this location. */
  describePaths(loc: Location): string[];
}
