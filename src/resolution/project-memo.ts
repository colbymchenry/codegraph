/**
 * What is read of a project once, and kept until the project changes. A
 * resolver outlives any one sync, so all of it is forgotten together, by
 * `clearProjectMemos`.
 *
 * What is asked for while it is itself being read tells less than it will:
 * what is read from such an answer is given, and not kept.
 */
import type { Node } from '../types';
import type { ResolutionContext } from './types';

/** What tells one subject from another. */
type Key = string | object;

/** What one memo holds of one project. */
interface Answers<Answer> {
  kept: Map<Key, Answer>;
  /** What is being read, by its key: how many others were when it was begun. */
  begun: Map<Key, number>;
}

const MEMOS = new WeakMap<ResolutionContext, Map<object, Answers<unknown>>>();

/** How many answers are being read, each for the one before it. */
let depth = 0;
/** Of the unfinished answers that what is being read now was given, how many were being read when the first was begun; Infinity where it was given none. */
let firstUnfinished = Infinity;

/** Say that what was asked for is still being read, by something else than a memo. */
export function meetUnfinished(): void {
  firstUnfinished = -1;
}

/** What `read` gives, which is all there will be of it, whatever it met: what is read from it is kept. */
export function settled<T>(read: () => T): T {
  const before = firstUnfinished;
  try {
    return read();
  } finally {
    firstUnfinished = before;
  }
}

/**
 * `read`, done once in a project for each subject, which `keyOf` tells from
 * the others. `meanwhile` answers what is asked for while it is being read;
 * without one, a subject is never read through itself.
 */
export function oncePer<Subject, Answer>(
  keyOf: (subject: Subject, context: ResolutionContext) => Key,
  read: (subject: Subject, context: ResolutionContext) => Answer,
  meanwhile?: (subject: Subject, context: ResolutionContext) => Answer,
): (subject: Subject, context: ResolutionContext) => Answer {
  const memo = {};
  return (subject, context) => {
    let ofProject = MEMOS.get(context);
    if (!ofProject) MEMOS.set(context, (ofProject = new Map()));
    let answers = ofProject.get(memo) as Answers<Answer> | undefined;
    if (!answers) ofProject.set(memo, (answers = { kept: new Map(), begun: new Map() }));
    const { kept, begun } = answers;
    const key = keyOf(subject, context);
    if (kept.has(key)) return kept.get(key)!;
    const begunAt = begun.get(key);
    if (begunAt !== undefined && meanwhile) {
      firstUnfinished = Math.min(firstUnfinished, begunAt);
      return meanwhile(subject, context);
    }
    const before = firstUnfinished;
    firstUnfinished = Infinity;
    begun.set(key, depth);
    depth++;
    try {
      const answer = read(subject, context);
      // Given nothing unfinished but itself, it is as whole as it gets.
      if (firstUnfinished >= depth - 1) {
        kept.set(key, answer);
        firstUnfinished = Infinity;
      }
      return answer;
    } finally {
      depth--;
      begun.delete(key);
      firstUnfinished = Math.min(firstUnfinished, before);
    }
  };
}

/** `oncePer` for each declaration. */
export function oncePerNode<Answer>(
  read: (node: Node, context: ResolutionContext) => Answer,
  meanwhile?: (node: Node, context: ResolutionContext) => Answer,
): (node: Node, context: ResolutionContext) => Answer {
  return oncePer((node: Node) => node.id, read, meanwhile);
}

/** `oncePer` for each name of something, or path of a file. */
export function oncePerName<Answer>(read: (name: string, context: ResolutionContext) => Answer): (name: string, context: ResolutionContext) => Answer {
  return oncePer((name: string) => name, read);
}

/** `read`, done once in a project. */
export function oncePerProject<Answer>(read: (context: ResolutionContext) => Answer): (context: ResolutionContext) => Answer {
  const once = oncePer(() => '', (_: null, context) => read(context));
  return (context) => once(null, context);
}

/** Forget all that was read of the project. */
export function clearProjectMemos(context: ResolutionContext): void {
  MEMOS.delete(context);
}
