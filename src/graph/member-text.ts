/**
 * A class's own text, without its members'. `codegraph diff` compares each
 * member as a symbol of its own, so a class whose text included them would be
 * "edited" by every edit inside it, and two branches editing different methods
 * would look like a conflict.
 */

export interface TextRange {
  /** Lines count from 1, columns from 0, as the index stores them. */
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

/** A line that belongs to the member below it: a comment, an annotation, a decorator. */
const LEADING_LINE = /^\s*(?:\/\/|\/\*|\*|#|--|@)/;

/** What `owner` holds besides `members`, one trimmed line per non-empty line. */
export function textOutsideMembers(lines: readonly string[], owner: TextRange, members: readonly TextRange[]): string {
  const first = owner.startLine - 1;
  const own = lines.slice(first, owner.endLine);
  // Blanked rather than removed, so one member's cut doesn't move the next.
  const blank = (row: number, from: number, to: number): void => {
    const line = own[row];
    if (line !== undefined) own[row] = line.slice(0, from).padEnd(Math.min(to, line.length)) + line.slice(to);
  };
  for (const m of members) {
    // A member written elsewhere (a Go method, a C++ definition) has nothing to cut here.
    if (m.startLine < owner.startLine || m.endLine > owner.endLine) continue;
    const top = m.startLine - 1 - first;
    const bottom = m.endLine - 1 - first;
    for (let row = top; row <= bottom; row += 1) {
      blank(row, row === top ? m.startColumn : 0, row === bottom ? m.endColumn : Infinity);
    }
    for (let row = top - 1; row > 0 && LEADING_LINE.test(own[row]!); row -= 1) blank(row, 0, Infinity);
  }
  return own
    .map((line) => line.trim())
    // The separator between two members says nothing on its own.
    .filter((line) => !/^[,;\s]*$/.test(line))
    .join('\n');
}
