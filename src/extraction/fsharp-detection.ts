/**
 * Whether a `.fs` file is F#: GLSL fragment shaders (`shader.fs` beside
 * `shader.vs`) and Forth have the extension too.
 */

import * as fs from 'fs';
import * as path from 'path';
import { logDebug } from '../errors';
import type { Language } from '../types';
import { detectLanguage } from './grammars';
import { hasDirective, hasFsharpCode, hasSemicolonsOrBlockComments } from './fsharp-lexer';

/** How much of a file's head is read: an F# file's declarations come first. */
const HEAD_BYTES = 32 * 1024;

/**
 * Lines neither GLSL nor Forth has. A `namespace` or `module` declaration, one
 * of which every F# file of a project but the last must open with (FS0222);
 * an `open` of a namespace; a `let` binding; a type definition (Forth's `type`
 * prints a string, and no name and `=` follow it); an attribute; a script's
 * directive.
 */
const FSHARP_LINE = new RegExp(
  String.raw`^[ \t\uFEFF]*(?:` +
    String.raw`(?:namespace|module)(?:[ \t]+(?:rec|private|internal|public))*[ \t]+[A-Za-z_\x60][\w.\x60']*[ \t]*(?:=[ \t]*)?(?:\/\/.*)?\r?$` +
    String.raw`|open[ \t]+(?:type[ \t]+)?[A-Z][\w.\x60]*[ \t]*(?:\/\/.*)?\r?$` +
    String.raw`|let(?:[ \t]+(?:rec|inline|mutable|private|internal|public))*[ \t]+[\w'\x60(][^=\n]*=` +
    String.raw`|type[ \t]+(?:(?:private|internal|public)[ \t]+)?[A-Za-z_\x60][\w'\x60]*(?:[ \t]*<[^>\n]*>)?(?:[ \t]*\([^)\n]*\))?[ \t]*(?:=|with\b)` +
    String.raw`|\[<[A-Za-z][\w.]*(?:\(|>\]|[ \t]*;|[ \t]*>)` +
    String.raw`|#(?:r|load|nowarn|light|I)[ \t]+"` +
  ')',
  'm'
);

/** The preprocessor directives of GLSL that F# does not have; both have `#if`, `#else`, `#endif` and `#line`. */
const GLSL_DIRECTIVES: ReadonlySet<string> = new Set(['version', 'extension', 'define', 'undef', 'ifdef', 'ifndef', 'pragma', 'include']);

/**
 * What only Forth writes: a `\\ ` comment at the start of a line (F# starts no
 * line with a backslash); a definition closed by `; immediate`; a stack comment
 * (`( n -- f )`); loading another Forth file (`require ./lib.fs`); a base switch
 * alone on its line (`hex`); and two numbers before a word (`20 1 oprrnnn rlwimi.`),
 * where F# would need a comma or a semicolon between them.
 */
const FORTH_LINE = new RegExp(
  String.raw`^[ \t\uFEFF]*(?:` +
    String.raw`\\(?:[ \t]|$)` +
    String.raw`|(?:require|include|needs)[ \t]+\S+\.fs[ \t]*$` +
    String.raw`|(?:hex|decimal|octal)[ \t]*$` +
    String.raw`|[-$]?\d\w*[ \t]+[-$]?\d\w*[ \t]+[A-Za-z~]` +
  String.raw`)|[ \t];[ \t]+immediate\b|\([ \t](?:[^()\n]*[ \t])?--(?:[ \t][^()\n]*)?\)`,
  'm'
);

/**
 * Whether the head of a `.fs` file is F#. An F# line decides for it, unless a
 * GLSL directive stands in what F# reads as code: then the line is in a comment
 * of a shader, and not the directive in a string or a comment of F#. Else
 * GLSL's statements, which end in `;`, or a Forth line decide against it; else
 * it is F#: the last file of a program may hold nothing but expressions, like
 * the `Program.fs` of `dotnet new console -lang F#` (`printfn "Hello from F#"`).
 * A file with no code in it is not: there is nothing to index.
 */
export function looksLikeFsharp(head: string): boolean {
  if (hasDirective(head, GLSL_DIRECTIVES)) return false;
  return FSHARP_LINE.test(head) || (hasFsharpCode(head) && !hasSemicolonsOrBlockComments(head) && !FORTH_LINE.test(head));
}

/** Decodes a head that may end mid-character: the cut character becomes U+FFFD, which no rule reads. */
const UTF8 = new TextDecoder('utf-8');

/**
 * Whether `bytes`, read from `filePath`, show that a `.fs` file is not F#.
 * Decided from the file's own bytes alone, so a full index and a sync of the
 * one edited file agree. A codegraph.json mapping for `.fs` turns the check
 * off: which language such a file is written in is the project's to say.
 */
export function isNotFsharp(filePath: string, bytes: Uint8Array, overrides?: Record<string, Language>): boolean {
  if (!filePath.toLowerCase().endsWith('.fs') || overrides?.['.fs'] || looksLikeFsharp(UTF8.decode(bytes.subarray(0, HEAD_BYTES)))) return false;
  logDebug('Skipping .fs file that is not F# (a GLSL shader or Forth)', { filePath });
  return true;
}

/** Whether one of `files`, paths within `rootDir`, is F# by its head where its extension says it is. */
export function holdsFsharp(files: readonly string[], rootDir: string, overrides?: Record<string, Language>): boolean {
  const head = Buffer.allocUnsafe(HEAD_BYTES);
  return files.some((file) => {
    if (detectLanguage(file, undefined, overrides) !== 'fsharp') return false;
    let fd: number | undefined;
    try {
      fd = fs.openSync(path.join(rootDir, file), 'r');
      return !isNotFsharp(file, head.subarray(0, fs.readSync(fd, head, 0, HEAD_BYTES, 0)), overrides);
    } catch {
      // A file that can't be read isn't parsed either.
      return false;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  });
}
