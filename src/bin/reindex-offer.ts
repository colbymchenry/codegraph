/**
 * `codegraph status`'s offer to rebuild an out-of-date index.
 *
 * A full index is recommended when the index was built by an older extraction
 * engine, or when the project's frameworks changed since the last full index.
 * Either way the user is told why, and in an interactive terminal asked once
 * whether to rebuild now; a yes runs the same rebuild `codegraph index` runs.
 * Nothing rebuilds without that yes, and a run nobody can answer (piped,
 * scripted, `--json`, `--strict`) never asks: it prints the hints it always
 * printed, so scripts that read status see what they saw before.
 */

/** One reason a full index is recommended: what is out of date, and the hint that says how to fix it. */
export interface ReindexReason {
  warning: string;
  hint: string;
}

export interface ReindexOfferDeps {
  /** Whether anyone is there to answer: see {@link canAskInTerminal}. */
  interactive: boolean;
  /** Files in the index, to say what a rebuild re-reads. */
  fileCount: number;
  /** Ask a yes/no question; resolves false on no and on cancel (Ctrl+C, Escape). */
  confirm: (message: string) => Promise<boolean>;
  /** Run the full rebuild, with its own progress display and result lines. */
  rebuild: () => Promise<void>;
  warn: (line: string) => void;
  info: (line: string) => void;
  /** A blank line between groups, as status prints them. */
  gap: () => void;
}

export type ReindexOfferOutcome = 'none' | 'not-asked' | 'declined' | 'rebuilt';

/**
 * Whether `codegraph status` may stop and ask: both ends must be a terminal,
 * and the output must not be one a script reads (`--json`) or a gate
 * (`--strict`, which answers with its exit code and must never wait).
 */
export function canAskInTerminal(
  options: { json?: boolean; strict?: boolean },
  io: { stdinIsTTY?: boolean; stdoutIsTTY?: boolean } = { stdinIsTTY: process.stdin.isTTY, stdoutIsTTY: process.stdout.isTTY },
): boolean {
  return !options.json && !options.strict && io.stdinIsTTY === true && io.stdoutIsTTY === true;
}

/** The question: what a rebuild does and what it costs, in the style of status's other offers. */
export function reindexQuestion(fileCount: number): string {
  const files = fileCount === 1 ? '1 file' : `all ${fileCount.toLocaleString('en-US')} files`;
  return `Rebuild the index now? Re-reads ${files}.`;
}

/**
 * Say why a full index is recommended, then offer it once for every reason.
 * Not interactive, or answered no: each warning with its hint, as status has
 * always printed them. Answered yes: the warnings, then the rebuild.
 */
export async function offerReindex(reasons: ReindexReason[], deps: ReindexOfferDeps): Promise<ReindexOfferOutcome> {
  if (reasons.length === 0) return 'none';

  if (!deps.interactive) {
    for (const reason of reasons) {
      deps.warn(reason.warning);
      deps.info(reason.hint);
      deps.gap();
    }
    return 'not-asked';
  }

  for (const reason of reasons) deps.warn(reason.warning);
  const yes = await deps.confirm(reindexQuestion(deps.fileCount));
  if (!yes) {
    for (const reason of reasons) deps.info(reason.hint);
    deps.gap();
    return 'declined';
  }
  await deps.rebuild();
  return 'rebuilt';
}
