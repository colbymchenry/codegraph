/**
 * Reads SQL by its tokens: the tables, views, functions and triggers a text
 * defines, what each later statement changes, and the tables and functions
 * every statement and function body names.
 *
 * Beside the grammar (languages/sql.ts), not through it. Most of a PostgreSQL
 * migration is syntax the grammar has no rule for (`SECURITY DEFINER`,
 * `CREATE POLICY`, `ALTER TABLE … ENABLE …`), one such statement turns its
 * neighbours into errors too, and a function's body is one opaque string to
 * it. A token reader loses nothing but the statement it does not know: what
 * ends a statement is a `;` outside every quote and parenthesis.
 *
 * One pass over the tokens, with a stack of what each open parenthesis holds.
 * A name is read as a table only where a table can stand (after FROM, JOIN,
 * INSERT INTO …), and as a call only when `(` follows it.
 */

/** Something the text defines. `table` names what a part of a table belongs to. */
export interface SqlObject {
  kind: 'table' | 'view' | 'function' | 'column' | 'index' | 'trigger' | 'policy' | 'constraint';
  name: string;
  schema?: string;
  table?: string;
  /** Offsets of the statement, or of the part of an ALTER TABLE that adds this. */
  start: number;
  end: number;
  signature: string;
  /** `IF NOT EXISTS`, and nothing in the text before it dropped one: where one exists, this makes nothing. */
  ifMissing?: boolean;
}

/** A table, view or function named in `source` at offset `at`. */
export interface SqlReference {
  /** Index into `objects` of what names it, or -1 for the file itself. */
  from: number;
  /** As written, unquoted, with its schema: `users`, `auth.users`. */
  name: string;
  call: boolean;
  at: number;
}

export interface SqlReading {
  objects: SqlObject[];
  references: SqlReference[];
}

const WORD = 0, QUOTED = 1, TEXT = 2, BODY = 3, MARK = 4, NUMBER = 5;

interface Token {
  kind: number;
  start: number;
  end: number;
  /** A word in small letters; a mark itself; else ''. */
  text: string;
}

const set = (words: string): ReadonlySet<string> => new Set(words.split(' '));

/** Words that are never the name of a table or function where one is looked for. */
const RESERVED = set(
  'all analyze and any array as asc both by case cast check collate column constraint create cross current default ' +
  'delete desc distinct do else end except exists fetch for foreign from full group having if in inner insert intersect ' +
  'into is join key conflict lateral leading left like limit loop natural not null of offset on only or order outer over ' +
  'partition perform primary references return returning returns right row rows select set some table then to trailing ' +
  'trigger union unique update using values when where while window with within filter elsif elseif begin declare ' +
  'exception ilike similar between interval ordinality include execute operator raise query exclude strict');

/** What ends a list of tables at its own depth. */
const ENDS_TABLES = set('where group order having window limit offset fetch for returning set when into union intersect except');

/** PostgreSQL's own types, which a function's signature names and no table is. */
const BUILTIN_TYPES = set(
  'void trigger event_trigger record text varchar char character bpchar citext name int int2 int4 int8 integer smallint bigint ' +
  'serial bigserial numeric decimal real double float float4 float8 money boolean bool date time timetz timestamp ' +
  'timestamptz interval uuid json jsonb xml bytea bit varbit inet cidr macaddr point line lseg box path polygon circle ' +
  'tsvector tsquery oid regclass regproc regtype regrole anyelement anyarray anynonarray anyenum anyrange ' +
  'anycompatible anycompatiblearray internal cstring hstore ltree geometry geography vector refcursor setof table ' +
  'int4range int8range numrange tsrange tstzrange daterange');

/** PostgreSQL's most used functions. */
export const POSTGRES_FUNCTIONS: ReadonlySet<string> = new Set(
  ('count sum min max avg coalesce nullif greatest least now lower upper length trim round floor ceil abs concat concat_ws substring ' +
  'replace split_part position to_char to_timestamp to_json to_jsonb row_to_json json_agg jsonb_agg json_build_object jsonb_build_object ' +
  'jsonb_set array_agg string_agg array_length unnest generate_series extract date_trunc date_part row_number rank dense_rank lag lead ' +
  'exists any all array row cast nextval currval setval gen_random_uuid pg_advisory_lock pg_advisory_xact_lock make_interval').split(' '));

/** What `USING` names in an index or an exclusion constraint, whose parenthesis holds columns. */
const INDEX_METHOD = /^(?:btree|hash|gist|spgist|gin|brin|hnsw|ivfflat|bloom)$/;

/** Schemas whose names no file of the project defines: PostgreSQL's own, and a session's. */
const NOT_A_PROJECTS = /^(?:pg_catalog|pg_temp)$/i;

/** MySQL alone writes a name in backticks or sets a DELIMITER, escapes a quote with a backslash, and comments with `#`. */
const MYSQL = /^(?![ \t]*--).*\b(?:table|exists|into|from|update|join)[ \t]+`|^delimiter[ \t]+\S/im;

/** A migration tool's mark that what follows undoes the migration, or applies it again. */
const MIGRATION_MARK = /^--\s*(?:\+(?:goose|migrate)\s+(up|down)\b|migrate:(up|down)\b|(up|down)\s+migration\b)/i;

/** A file that holds only the undoing half of a migration. */
const DOWN_FILE = /(?:^|[/._-])down\.sql$/i;

/** Reads `source`, the SQL file at `filePath`. */
export function readSqlFile(source: string, filePath: string): SqlReading {
  const reader = new SqlReader(source, MYSQL.test(source));
  reader.readFile(DOWN_FILE.test(filePath));
  return reader;
}

/** What one open parenthesis, or the statement itself, holds. */
interface Level {
  /** The verb whose clauses are being read: FROM means a table only after one. */
  verb: '' | 'select' | 'update' | 'delete' | 'merge';
  /** Where in a list of tables: 0 outside, 1 a table comes next, 2 past it, 3 in a join's condition. */
  tables: 0 | 1 | 2 | 3;
  /** A statement may begin here. */
  starts: boolean;
  /** CASE expressions open at this depth, whose THEN and ELSE begin nothing. */
  cases: number;
  /** In a WITH list: 1 a name comes next, 2 past the name. */
  withList: 0 | 1 | 2;
  recursive: boolean;
  /** The name whose query is being read, given to `names` at its end. */
  pending: string | null;
  names: Names | null;
  /** Whether `names` is this level's own, not one it was opened in. */
  ownsNames: boolean;
}

/** Names that are no table here: a WITH query's, a temporary table's. */
interface Names { set: Set<string>; outer: Names | null }

class SqlReader implements SqlReading {
  readonly objects: SqlObject[] = [];
  private tokens: Token[] = [];
  /** Offsets where the file turns to undoing (true) or applying (false). */
  private readonly turns: Array<{ at: number; down: boolean }> = [];
  private down = false;
  private searchPath: string | undefined;
  /** The tables this file creates, by name, newest last. */
  private readonly tables = new Map<string, number>();
  /** The tables and views dropped so far. */
  private readonly dropped = new Set<string>();
  private temporary: Names = { set: new Set(), outer: null };
  /** The object what is read now belongs to, or -1. */
  private owner = -1;
  /** Whether a CREATE here defines something: not inside a function's body. */
  private defines = true;

  constructor(
    private readonly source: string,
    private readonly mysql: boolean,
    /** Where `source` begins in the file, for a body read on its own. */
    private readonly offset = 0,
    readonly references: SqlReference[] = [],
  ) {}

  readFile(down: boolean): void {
    this.tokens = this.lex(0, this.source.length, true);
    let turn = 0;
    this.down = down;
    for (let i = 0; i < this.tokens.length;) {
      while (turn < this.turns.length && this.turns[turn]!.at < this.tokens[i]!.start) this.down = this.turns[turn++]!.down;
      const end = this.statementEnd(i);
      this.owner = -1;
      this.statement(i, end);
      i = end + 1;
    }
  }

  // --- Tokens ---

  private lex(from: number, to: number, file: boolean): Token[] {
    const { source, mysql } = this;
    const tokens: Token[] = [];
    const word = /[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*/y;
    const tag = /\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/y;
    const number = /\d[\w.]*/y;
    const placeholder = /@[A-Za-z_]\w*@\./y;
    /** Tags with no second one after them. A file with this many is not SQL, and looking further for each would take the square of its length. */
    const unclosed = new Set<string>();
    const MANY_UNCLOSED = 64;
    let statement = 0;
    /** What MySQL's client ends a statement with instead of `;`, from a DELIMITER line on. */
    let delimiter = '';
    const push = (kind: number, start: number, end: number, text = ''): number => {
      tokens.push({ kind, start, end, text });
      return end;
    };
    /** The offset after the quote that closes the one at `open`. */
    const closed = (open: number, escapes: boolean): number => {
      const quote = source[open]!;
      for (let i = open + 1; i < to; i++) {
        if (source[i] === '\\' && escapes) i++;
        else if (source[i] === quote) {
          if (source[i + 1] !== quote) return i + 1;
          i++;
        }
      }
      return to;
    };
    const lineEnd = (at: number): number => {
      const end = source.indexOf('\n', at);
      return end < 0 || end > to ? to : end;
    };

    for (let i = from; i < to;) {
      const c = source[i]!;
      if (c === ' ' || c === '\n' || c === '\t' || c === '\r' || c === '\f' || c === '\u00a0' || c === '\ufeff') { i++; continue; }
      if ((c === '-' && source[i + 1] === '-') || (c === '#' && mysql)) {
        const end = lineEnd(i);
        if (file) {
          const mark = MIGRATION_MARK.exec(source.slice(i, Math.min(end, i + 60)));
          if (mark) this.turns.push({ at: i, down: (mark[1] ?? mark[2] ?? mark[3])!.toLowerCase() === 'down' });
        }
        i = end;
        continue;
      }
      if (c === '/' && source[i + 1] === '*') {
        let depth = 1;
        for (i += 2; i < to && depth > 0; i++) {
          if (source[i] === '*' && source[i + 1] === '/') { depth--; i++; }
          else if (source[i] === '/' && source[i + 1] === '*' && !mysql) { depth++; i++; }
        }
        continue;
      }
      if (delimiter && source.startsWith(delimiter, i)) { push(MARK, i, i + delimiter.length, ';'); i += delimiter.length; statement = tokens.length; continue; }
      if (c === "'") { i = push(TEXT, i, closed(i, mysql)); continue; }
      if (c === '"' || c === '`') { i = push(QUOTED, i, closed(i, false)); continue; }
      word.lastIndex = i;
      if (word.test(source)) {
        const end = Math.min(word.lastIndex, to);
        // E'…' alone reads a backslash as an escape.
        if (source[end] === "'" && end - i === 1 && (c === 'e' || c === 'E')) { i = push(TEXT, i, closed(end, true)); continue; }
        const text = source.slice(i, end).toLowerCase();
        if (file && mysql && text === 'delimiter' && tokens.length === statement) {
          const line = lineEnd(end), set = source.slice(end, line).trim();
          delimiter = set === ';' ? '' : set;
          i = line;
          continue;
        }
        // SQL Server's client ends a batch with a line `GO`.
        if (file && text === 'go' && /(?:^|\n)[ \t]*$/.test(source.slice(Math.max(0, i - 40), i)) && /^[ \t\r]*(?:\n|$)/.test(source.slice(end, end + 40))) {
          i = push(MARK, i, end, ';');
          statement = tokens.length;
          continue;
        }
        i = push(WORD, i, end, text);
        continue;
      }
      if (c === '@' && file) {
        // `@extschema@.name`, in the scripts of a PostgreSQL extension: the schema it is installed in.
        placeholder.lastIndex = i;
        if (placeholder.test(source)) { i = Math.min(placeholder.lastIndex, to); continue; }
      }
      if (c === '$') {
        tag.lastIndex = i;
        const open = tag.test(source) ? source.slice(i, tag.lastIndex) : '';
        if (open && !unclosed.has(open) && unclosed.size < MANY_UNCLOSED) {
          const close = source.indexOf(open, i + open.length);
          if (close >= 0 && close + open.length <= to) { i = push(BODY, i, close + open.length, open); continue; }
          unclosed.add(open);
        }
      }
      if (c >= '0' && c <= '9') {
        number.lastIndex = i;
        number.test(source);
        i = push(NUMBER, i, Math.min(number.lastIndex, to));
        continue;
      }
      if (c === '\\' && file) {
        // A psql command (`\connect app`) is a line of its own, and `\gset` after a query ends it.
        const between = tokens.length === statement;
        if (between || /^\\(?:g|crosstab)/.test(source.slice(i, i + 9))) {
          const end = lineEnd(i);
          if (!between) push(MARK, i, end, ';');
          statement = tokens.length;
          i = end;
          continue;
        }
      }
      // `:EXPLAIN SELECT …`, a psql variable before the statement.
      if (c === ':' && file && tokens.length === statement) {
        word.lastIndex = i + 1;
        if (word.test(source)) { i = Math.min(word.lastIndex, to); continue; }
      }
      const two = c === ':' && (source[i + 1] === ':' || source[i + 1] === '=');
      i = push(MARK, i, i + (two ? 2 : 1), two ? source.slice(i, i + 2) : c);
      if (c === ';') {
        // `COPY t FROM stdin;` is followed by its rows, up to a line `\.`.
        if (file && tokens[statement]!.text === 'copy' && tokens[tokens.length - 2]!.text !== 'stdout' &&
            tokens.slice(statement, statement + 400).some((t) => t.text === 'stdin')) {
          const end = source.indexOf('\n\\.', i - 1);
          i = end < 0 ? to : end + 3;
        }
        statement = tokens.length;
      }
    }
    return tokens;
  }

  private word(i: number): string {
    const token = this.tokens[i];
    return token?.kind === WORD ? token.text : '';
  }

  private mark(i: number, text: string): boolean {
    const token = this.tokens[i];
    return token?.kind === MARK && token.text === text;
  }

  /** Whether the words from `i` on are `words`. */
  private words(i: number, ...words: string[]): boolean {
    return words.every((w, n) => this.word(i + n) === w);
  }

  /** The index after the parenthesis that closes the one at `i`, or `end`. */
  private past(i: number, end: number): number {
    for (let depth = 0; i < end; i++) {
      if (this.mark(i, '(')) depth++;
      else if (this.mark(i, ')') && --depth === 0) return i + 1;
    }
    return end;
  }

  /** The index of the `;` that ends the statement at `i`, or of the last token's successor. */
  private statementEnd(i: number, to = this.tokens.length): number {
    // `BEGIN … END` holds statements of its own in a routine written without quotes.
    const routine = this.word(i) === 'create' && this.createdKind(i).routine;
    let depth = 0, blocks = 0;
    for (; i < to; i++) {
      const { kind, text } = this.tokens[i]!;
      if (kind === MARK) {
        if (text === '(') depth++;
        else if (text === ')') depth = Math.max(0, depth - 1);
        else if (text === ';' && depth === 0 && blocks === 0) return i;
      } else if (routine && kind === WORD) {
        if (text === 'begin' || (text === 'case' && blocks > 0 && this.word(i - 1) !== 'end')) blocks++;
        else if (text === 'end' && blocks > 0 && !/^(?:if|loop|while|repeat|for)$/.test(this.word(i + 1))) blocks--;
      }
    }
    return to;
  }

  // --- Names ---

  /** The name at `i`: its parts unquoted, and the index after it. Null for none. */
  private name(i: number): { parts: string[]; at: number; next: number } | null {
    const first = this.tokens[i];
    if (!first || (first.kind !== WORD && first.kind !== QUOTED)) return null;
    const parts: string[] = [];
    for (;; i += 2) {
      const { kind, start, end } = this.tokens[i]!;
      parts.push(kind === QUOTED ? this.source.slice(start + 1, end - 1) : this.source.slice(start, end));
      const after = this.tokens[i + 2];
      if (!this.mark(i + 1, '.') || !after || (after.kind !== WORD && after.kind !== QUOTED)) break;
    }
    return parts[parts.length - 1] ? { parts, at: first.start, next: i + 1 } : null;
  }

  private refer(parts: string[], at: number, call: boolean, from = this.owner): void {
    if (parts.length > 1 && NOT_A_PROJECTS.test(parts[parts.length - 2]!)) return;
    this.references.push({ from, name: parts.slice(-2).join('.'), call, at: at + this.offset });
  }

  private define(kind: SqlObject['kind'], parts: string[], start: number, end: number, signature: string, table?: string[]): number {
    const named = table ?? parts;
    if (!this.defines || this.down || (named.length > 1 && NOT_A_PROJECTS.test(named[named.length - 2]!))) return this.owner;
    const object: SqlObject = {
      kind, name: parts[parts.length - 1]!, start, end, signature,
      schema: named.length > 1 ? named[named.length - 2] : this.searchPath,
      table: table?.[table.length - 1],
    };
    if (kind === 'table') this.tables.set(tableKey(parts), this.objects.length);
    return this.objects.push(object) - 1;
  }

  /** The source between two tokens on one line, cut to a signature's length. */
  private heading(first: number, last: number): string {
    const { start } = this.tokens[first]!;
    const text = this.source.slice(start, Math.min(this.tokens[Math.max(first, last - 1)]!.end, start + 600));
    const line = text.replace(/--.*$/gm, ' ').replace(/\s+/g, ' ').trim();
    return line.length > 200 ? `${line.slice(0, 199)}…` : line;
  }

  // --- Statements ---

  private statement(i: number, end: number): void {
    if (i >= end) return;
    switch (this.word(i)) {
      case 'create': return this.create(i, end);
      case 'alter': return this.alter(i, end);
      case 'drop': return this.drop(i, end);
      case 'do': {
        const body = this.tokens.slice(i, end).find((t) => t.kind === BODY);
        if (body) this.body(body, this.defines);
        return;
      }
      case 'set': {
        const local = this.word(i + 1) === 'local' || this.word(i + 1) === 'session' ? 1 : 0;
        if (this.owner >= 0 || this.word(i + 1 + local) !== 'search_path') return;
        const first = this.name(i + 3 + local)?.parts[0];
        this.searchPath = first && !/^(?:\$user|public|pg_catalog|default)$/i.test(first) ? first : undefined;
        return;
      }
      case 'comment': case 'grant': case 'revoke': case 'security': case 'show': case 'reset': case 'use': return;
      case 'vacuum': case 'analyze': case 'cluster':
        for (i++; /^(?:full|freeze|verbose|analyze)$/.test(this.word(i)) || this.mark(i, '(');) i = this.mark(i, '(') ? this.past(i, end) : i + 1;
        return this.nameList(i, end);
      default: this.query(i, end);
    }
  }

  /** What a CREATE makes, the index after the words that say so, and whether it has a body of statements. */
  private createdKind(i: number): { kind: string; next: number; temporary: boolean; routine: boolean } {
    let temporary = false;
    for (i++; ; i++) {
      const word = this.word(i);
      if (word === 'temp' || word === 'temporary') temporary = true;
      else if (word === 'definer') {
        // MySQL: DEFINER = `user`@`host`
        while (this.tokens[i + 1] && !/^(?:sql|function|procedure|trigger|view)$/.test(this.word(i + 1))) i++;
      } else if (word === 'sql' && this.word(i + 1) === 'security') i += 2;
      else if (!/^(?:or|replace|global|local|unlogged|foreign|recursive|unique|constraint|materialized|algorithm|undefined|merge)$/.test(word)) {
        return { kind: word, next: i + 1, temporary, routine: word === 'function' || word === 'procedure' || word === 'trigger' };
      }
    }
  }

  private pastIfExists(i: number): number {
    if (this.word(i) !== 'if') return i;
    return this.word(i + 1) === 'not' ? i + 3 : i + 2;
  }

  private create(i: number, end: number): void {
    const { kind, next, temporary } = this.createdKind(i);
    const stop = this.tokens[end - 1]!.end;
    const { start } = this.tokens[i]!;
    const outer = this.owner;
    switch (kind) {
      case 'table': case 'view': {
        const at = this.pastIfExists(next);
        const name = this.name(at);
        if (!name) return;
        if (temporary) this.temporary.set.add(tableKey(name.parts));
        else {
          this.owner = this.define(kind, name.parts, start, stop, this.heading(i, name.next));
          if (at > next && this.owner !== outer && !this.dropped.has(tableKey(name.parts))) this.objects[this.owner]!.ifMissing = true;
        }
        if (kind === 'table') this.tableBody(name.next, end);
        else this.query(this.findWord('as', name.next, end), end);
        break;
      }
      case 'function': case 'procedure': {
        const name = this.name(this.pastIfExists(next));
        if (name) this.routine(i, name, end);
        break;
      }
      case 'trigger': {
        const name = this.name(this.pastIfExists(next));
        if (name) this.trigger(i, name, end);
        break;
      }
      case 'index': {
        let at = this.pastIfExists(this.word(next) === 'concurrently' ? next + 1 : next);
        const name = this.word(at) === 'on' ? null : this.name(at);
        at = name ? name.next : at;
        if (this.word(at) !== 'on') return;
        const table = this.name(this.word(at + 1) === 'only' ? at + 2 : at + 1);
        if (!table) return;
        if (name) this.owner = this.define('index', name.parts.slice(-1), start, stop, this.heading(i, end), table.parts);
        this.refer(table.parts, table.at, false);
        this.query(this.word(table.next) === 'using' ? table.next + 2 : table.next, end);
        break;
      }
      case 'policy': {
        const name = this.name(next);
        const table = name && this.word(name.next) === 'on' ? this.name(name.next + 1) : null;
        if (!name || !table) return;
        this.owner = this.define('policy', name.parts, start, stop, this.heading(i, end), table.parts);
        this.refer(table.parts, table.at, false);
        // What follows is `USING (…)` and `WITH CHECK (…)`, each read from its parenthesis.
        for (let at = table.next; at < end; at++) if (this.mark(at, '(')) { this.query(at, this.past(at, end)); at = this.past(at, end) - 1; }
        break;
      }
      case 'rule': {
        const to = this.findWord('to', next, end);
        const table = this.name(to + 1);
        if (!table) return;
        this.refer(table.parts, table.at, false);
        this.query(table.next, end);
        break;
      }
    }
    this.owner = outer;
  }

  /** The first `word` outside parentheses from `i` on, or `end`. */
  private findWord(word: string, i: number, end: number): number {
    for (let depth = 0; i < end; i++) {
      if (this.mark(i, '(')) depth++;
      else if (this.mark(i, ')')) depth--;
      else if (depth === 0 && this.word(i) === word) return i;
    }
    return end;
  }

  /** The stretches between commas outside parentheses, from `i` to `end`. */
  private *listed(i: number, end: number): Generator<[number, number]> {
    let from = i, depth = 0;
    for (; i < end; i++) {
      if (this.mark(i, '(')) depth++;
      else if (this.mark(i, ')')) depth--;
      else if (depth === 0 && this.mark(i, ',')) { yield [from, i]; from = i + 1; }
    }
    if (from < end) yield [from, end];
  }

  /** What follows CREATE TABLE's name: columns, `PARTITION OF`, `INHERITS`, `AS` a query. */
  private tableBody(i: number, end: number): void {
    if (this.words(i, 'partition', 'of')) {
      const parent = this.name(i + 2);
      if (parent) this.refer(parent.parts, parent.at, false);
      return;
    }
    if (this.mark(i, '(')) {
      const close = this.past(i, end);
      for (const [from, to] of this.listed(i + 1, close - 1)) this.tableElement(from, to);
      i = close;
    }
    const parents = this.findWord('inherits', i, end);
    if (parents < end) this.nameList(parents + 2, end);
    this.query(this.findWord('as', i, end), end);
  }

  /** One column or constraint of a CREATE TABLE or an ALTER TABLE … ADD. */
  private tableElement(i: number, end: number): void {
    const first = this.word(i);
    if (first === 'like') {
      const other = this.name(i + 1);
      if (other) this.refer(other.parts, other.at, false);
      return;
    }
    if (/^(?:key|index|fulltext|spatial)$/.test(first) || this.words(i, 'unique', 'key')) return;
    if (!/^(?:constraint|primary|unique|foreign|check|exclude)$/.test(first)) {
      // A column: its name, then its type, whose `(10, 2)` is no call.
      const type = this.name(i + 1);
      if (!type) return;
      i = /^(?:varying|precision)$/.test(this.word(type.next)) ? type.next + 1 : type.next;
      if (this.mark(i, '(')) i = this.past(i, end);
    }
    this.query(i, end);
  }

  private nameList(i: number, end: number): void {
    for (;;) {
      const name = this.name(this.word(i) === 'only' ? i + 1 : i);
      if (!name || i >= end) return;
      this.refer(name.parts, name.at, false);
      i = name.next;
      if (this.mark(i, '*')) i++;
      if (!this.mark(i, ',')) return;
      i++;
    }
  }

  private routine(i: number, name: { parts: string[]; next: number }, end: number): void {
    const args = this.mark(name.next, '(') ? this.past(name.next, end) : name.next;
    let language = '', body = -1, returns = -1, code = -1;
    for (let at = args; at < end; at++) {
      const { kind, text } = this.tokens[at]!;
      if (kind === WORD && text === 'language') language = this.name(at + 1)?.parts[0] ?? this.textAt(at + 1);
      else if (kind === WORD && text === 'returns' && returns < 0) returns = at + 1;
      else if ((kind === BODY || kind === TEXT) && body < 0 && this.word(at - 1) === 'as') body = at;
      else if (kind === WORD && (text === 'begin' || (text === 'return' && this.word(at - 1) !== 'as')) && body < 0) { code = at; break; }
      else if (text === '(') at = this.past(at, end) - 1;
    }
    const shown = body >= 0 ? body - 1 : code >= 0 ? code : end;
    this.owner = this.define('function', name.parts, this.tokens[i]!.start, this.tokens[end - 1]!.end, this.heading(i, shown));

    // A table's row as an argument or as what comes back.
    for (const [from, to] of this.listed(name.next + 1, args - 1)) this.argumentType(from, to);
    if (returns >= 0 && this.word(returns) !== 'table') this.rowType(this.word(returns) === 'setof' ? returns + 1 : returns);

    if (code >= 0) this.statements(code, end);
    else if (body >= 0 && /^(?:sql|plpgsql|)$/i.test(language)) this.body(this.tokens[body]!, false);
  }

  private textAt(i: number): string {
    const token = this.tokens[i];
    return token?.kind === TEXT ? this.source.slice(token.start + 1, token.end - 1) : '';
  }

  private argumentType(i: number, end: number): void {
    if (/^(?:in|out|inout|variadic)$/.test(this.word(i))) i++;
    const first = this.name(i);
    if (!first) return;
    const second = first.next < end && !/^(?:default|varying|precision|with|without)$/.test(this.word(first.next)) ? first.next : i;
    this.rowType(second);
    this.query(Math.min(this.findWord('default', i, end), end), end);
  }

  private rowType(i: number): void {
    const type = this.name(i);
    if (type && !(type.parts.length === 1 && BUILTIN_TYPES.has(type.parts[0]!.toLowerCase()))) this.refer(type.parts, type.at, false);
  }

  /**
   * A `$$ … $$` or quoted body, or a DO block's: statements of their own, that
   * nothing in can reach out of. Only a DO block's CREATE defines something.
   */
  private body(token: Token, defines: boolean): void {
    const open = token.kind === BODY ? token.text.length : 1;
    const from = token.start + open, to = token.end - open;
    const text = token.kind === TEXT ? this.source.slice(from, to) : '';
    if (text.includes("''")) {
      // A quoted body doubles its own quotes: read a copy as long, with each one single.
      const inner = new SqlReader(text.replace(/''/g, " '"), this.mysql, this.offset + from, this.references);
      inner.owner = this.owner;
      inner.defines = false;
      inner.tokens = inner.lex(0, text.length, false);
      inner.statements(0, inner.tokens.length);
      return;
    }
    const outer = { tokens: this.tokens, defines: this.defines, temporary: this.temporary };
    this.tokens = this.lex(from, to, false);
    this.defines = defines;
    this.temporary = { set: new Set(), outer: outer.temporary };
    this.statements(0, this.tokens.length);
    Object.assign(this, outer);
  }

  private statements(i: number, end: number): void {
    const owner = this.owner;
    while (i < end) {
      const stop = this.statementEnd(i, end);
      // A block's own words stand before its first statement.
      while (i < stop && /^(?:begin|atomic|declare|then|else|loop|exception)$/.test(this.word(i))) i++;
      this.statement(i, stop);
      this.owner = owner;
      i = stop + 1;
    }
  }

  private trigger(i: number, name: { parts: string[]; next: number }, end: number): void {
    const on = this.findWord('on', name.next, end);
    const table = this.name(on + 1);
    if (!table) return;
    this.owner = this.define('trigger', name.parts.slice(-1), this.tokens[i]!.start, this.tokens[end - 1]!.end, this.heading(i, end), table.parts);
    this.refer(table.parts, table.at, false);
    for (let at = table.next; at < end; at++) {
      const word = this.word(at);
      if (word === 'from') {
        const other = this.name(at + 1);
        if (other) this.refer(other.parts, other.at, false);
      } else if (word === 'when' && this.mark(at + 1, '(')) {
        this.query(at + 1, this.past(at + 1, end));
        at = this.past(at + 1, end) - 1;
      } else if (word === 'execute') {
        const called = this.name(at + 2);
        if (called) this.refer(called.parts, called.at, true);
        return;
      } else if (word === 'begin' || word === 'row') {
        if (word === 'begin' || !/^(?:when|execute|follows|precedes|)$/.test(this.word(at + 1))) return this.statements(at + (word === 'row' ? 1 : 0), end);
      }
    }
  }

  private alter(i: number, end: number): void {
    let at = i + 1;
    if (/^(?:materialized|foreign)$/.test(this.word(at))) at++;
    const kind = this.word(at);
    if (kind !== 'table' && kind !== 'view' && kind !== 'function' && kind !== 'procedure' && kind !== 'policy') return;
    at = this.pastIfExists(at + 1);
    if (this.word(at) === 'only') at++;
    const name = this.name(at);
    if (!name) return;
    if (kind === 'policy') {
      const table = this.word(name.next) === 'on' ? this.name(name.next + 1) : null;
      if (table) { this.refer(table.parts, table.at, false); this.query(table.next, end); }
      return;
    }
    at = this.mark(name.next, '*') ? name.next + 1 : name.next;
    if (kind === 'function' || kind === 'procedure') {
      if (this.mark(at, '(')) at = this.past(at, end);
      if (this.words(at, 'rename', 'to')) this.renamed('function', i, name, at + 2, end);
      return;
    }
    if (this.words(at, 'rename', 'to')) return this.renamed(kind, i, name, at + 2, end);
    if (this.words(at, 'set', 'schema')) return this.renamed(kind, i, name, at + 2, end, true);
    const outer = this.owner;
    let owned = false;
    for (const [from, to] of this.listed(at, end)) {
      const added = this.added(i, name, from, to);
      if (added !== null) this.owner = added;
      // A foreign key given to a table of this file is the table's own.
      if (added !== null && added !== outer && this.objects[added]!.table !== undefined) {
        this.refer(name.parts, name.at, false);
        owned = true;
      }
      if (this.word(from) === 'add') this.tableElement(this.addedAt(from), to);
      else if (this.words(from, 'attach', 'partition') || this.words(from, 'detach', 'partition')) this.nameList(from + 2, to);
      else if (this.word(from) === 'inherit') this.nameList(from + 1, to);
      else if (this.word(from) === 'alter') {
        // The new type's length is no call; what it is computed from may hold one.
        const type = this.findWord('type', from, to);
        this.query(type < to ? this.findWord('using', type, to) + 1 : from + 1, to);
      }
      this.owner = outer;
    }
    if (!owned) this.refer(name.parts, name.at, false);
  }

  /** The index of what an ALTER TABLE's `ADD …` at `i` adds. */
  private addedAt(i: number): number {
    return this.pastIfExists(this.word(i + 1) === 'column' ? i + 2 : i + 1);
  }

  /**
   * The object a part of an ALTER TABLE makes: a column it adds or renames, or
   * a foreign key. The table itself for a foreign key on a table this file
   * creates, as one written inside it would be. Null for any other part.
   */
  private added(i: number, table: { parts: string[]; next: number }, from: number, to: number): number | null {
    const start = this.tokens[from]!.start, end = this.tokens[to - 1]!.end;
    const signature = `${this.heading(i, table.next)} ${this.heading(from, to)}`;
    if (this.word(from) === 'rename') {
      const old = this.word(from + 1) === 'column' ? from + 2 : from + 1;
      if (this.word(from + 1) === 'constraint' || this.word(old + 1) !== 'to') return null;
      const name = this.name(old + 2);
      return name && this.define('column', name.parts, start, end, signature, table.parts);
    }
    if (this.word(from) !== 'add') return null;
    const at = this.addedAt(from);
    if (/^(?:primary|unique|check|exclude|index|key|fulltext|spatial|partition|generated|period)$/.test(this.word(at))) return null;
    if (this.word(at) !== 'constraint' && this.word(at) !== 'foreign') {
      const name = this.name(at);
      return name && this.define('column', name.parts.slice(-1), start, end, signature, table.parts);
    }
    const key = this.findWord('foreign', at, to);
    if (key >= to) return null;
    const here = this.defines && !this.down ? this.tables.get(tableKey(table.parts)) : undefined;
    if (here !== undefined) return here;
    // PostgreSQL's own name for one that is given none.
    const name = this.word(at) === 'constraint' ? this.name(at + 1)?.parts : [`${table.parts[table.parts.length - 1]}_${this.name(key + 3)?.parts[0] ?? ''}_fkey`];
    return name ? this.define('constraint', name, start, end, signature, table.parts) : null;
  }

  /** A table, view or function under its new name, or in its new schema: what it was is what it reads. */
  private renamed(kind: 'table' | 'view' | 'function', i: number, old: { parts: string[]; at: number }, at: number, end: number, schema = false): void {
    const name = this.name(at);
    if (!name) return;
    const outer = this.owner;
    const parts = schema ? [...name.parts, ...old.parts.slice(-1)] : [...old.parts.slice(0, -1), ...name.parts];
    this.owner = this.define(kind, parts, this.tokens[i]!.start, this.tokens[end - 1]!.end, this.heading(i, end));
    this.refer(old.parts, old.at, kind === 'function');
    this.owner = outer;
  }

  private drop(i: number, end: number): void {
    let at = this.word(i + 1) === 'materialized' || this.word(i + 1) === 'foreign' ? i + 2 : i + 1;
    const kind = this.word(at);
    at = this.pastIfExists(at + 1);
    if (kind === 'table' || kind === 'view') {
      const from = this.references.length;
      this.nameList(at, end);
      for (const { name } of this.references.slice(from)) this.dropped.add(name.toLowerCase());
      return;
    }
    if (kind !== 'trigger' && kind !== 'policy' && kind !== 'rule') return;
    const name = this.name(at);
    if (name && this.word(name.next) === 'on') this.nameList(name.next + 1, end);
  }

  // --- Queries ---

  /** Every table and function the tokens from `i` to `end` name. */
  private query(i: number, end: number): void {
    let level: Level = this.level(null, true);
    const levels: Level[] = [];
    while (i < end) {
      const token = this.tokens[i]!;
      if (token.kind === MARK) {
        if (token.text === '(') {
          const inner = this.level(level.names, true);
          // `FROM (a JOIN b …)`, and `ROWS FROM (f(), g())`.
          if (level.tables === 1 && !/^(?:select|with|values|insert|update|delete)$/.test(this.word(i + 1))) inner.tables = 1;
          if (level.tables === 1) level.tables = 2;
          levels.push(level);
          level = inner;
        } else if (token.text === ')') {
          if (levels.length > 0) level = levels.pop()!;
          if (level.pending !== null) { this.hide(level, level.pending); level.pending = null; }
        } else if (token.text === ',') {
          if (level.tables >= 2) level.tables = 1;
          if (level.withList === 2) level.withList = 1;
        } else if (token.text === ':=') {
          // A PL/pgSQL assignment is a SELECT without the word.
          level.verb = 'select';
          level.tables = 0;
        }
        i++;
        continue;
      }
      if (token.kind !== WORD && token.kind !== QUOTED) { level.starts = false; i++; continue; }
      if (level.withList === 1) {
        if (token.text === 'recursive' && token.kind === WORD) { level.recursive = true; i++; continue; }
        const name = this.name(i);
        if (!name) { level.withList = 0; continue; }
        const key = tableKey(name.parts);
        // Only WITH RECURSIVE sees itself: `WITH users AS (SELECT … FROM users)` reads the table.
        if (level.recursive) this.hide(level, key);
        else level.pending = key;
        level.withList = 2;
        i = name.next;
        // The names of its columns come before AS.
        if (this.mark(i, '(')) i = this.past(i, end);
        while (/^(?:as|not|materialized)$/.test(this.word(i))) i++;
        continue;
      }
      i = this.step(i, token, level);
    }
  }

  private level(names: Names | null, starts: boolean): Level {
    return { verb: '', tables: 0, starts, cases: 0, withList: 0, recursive: false, pending: null, names, ownsNames: false };
  }

  private hide(level: Level, key: string): void {
    if (level.ownsNames) { level.names!.set.add(key); return; }
    level.names = { set: new Set([key]), outer: level.names };
    level.ownsNames = true;
  }

  private hidden(names: Names | null, key: string): boolean {
    for (; names; names = names.outer) if (names.set.has(key)) return true;
    return false;
  }

  /** Reads the word at `i` in `level`, and returns the index to go on from. */
  private step(i: number, token: Token, level: Level): number {
    // A WITH list ends at the statement its queries are for.
    const starts = level.starts || level.withList === 2;
    const word = token.kind === WORD ? token.text : '';
    level.starts = false;
    level.withList = 0;

    switch (word) {
      case 'select': case 'perform': case 'return': case 'if': case 'elsif': case 'while': case 'until':
        level.verb = 'select';
        level.tables = 0;
        return i + 1;
      case 'with':
        if ((starts || level.verb === '') && !this.mark(i + 1, '(') && !/^(?:check|no|data|time|ordinality|local|cascaded)$/.test(this.word(i + 1))) { level.withList = 1; level.recursive = false; }
        return i + 1;
      case 'from':
        // `a IS DISTINCT FROM b`, and `extract(year FROM t)`, whose parenthesis holds no verb.
        if (this.word(i - 1) === 'distinct' && /^(?:is|not)$/.test(this.word(i - 2))) return i + 1;
        if (level.verb !== '') level.tables = 1;
        return i + 1;
      case 'join':
        if (level.tables > 0) level.tables = 1;
        return i + 1;
      case 'on':
        if (level.tables === 2) level.tables = 3;
        return i + 1;
      case 'using':
        if (level.tables === 0 && (level.verb === 'delete' || level.verb === 'merge')) level.tables = 1;
        // A join's shared columns are no tables.
        else if (this.mark(i + 1, '(') && level.tables > 0) return this.past(i + 1, this.tokens.length);
        return i + 1;
      case 'references': {
        const name = this.name(i + 1);
        if (!name) return i + 1;
        this.refer(name.parts, name.at, false);
        return this.mark(name.next, '(') ? this.past(name.next, this.tokens.length) : name.next;
      }
      case 'case':
        // A CASE that begins a statement is PL/pgSQL's, and its branches hold statements.
        if (!starts) level.cases++;
        return i + 1;
      case 'end':
        if (level.cases > 0) level.cases--;
        return i + 1;
      case 'then': case 'else': case 'loop': case 'begin': case 'declare':
        if (level.cases > 0) return i + 1;
        level.verb = '';
        level.tables = 0;
        level.starts = true;
        return i + 1;
      case 'union': case 'intersect': case 'except':
        level.verb = '';
        level.tables = 0;
        level.starts = true;
        return i + 1;
      case 'explain': case 'analyze': case 'verbose': case 'in': case 'query': case 'as': case 'do': case 'instead': case 'also':
        if (level.tables > 0) return i + 1;
        level.starts = true;
        return i + 1;
      case 'create': case 'alter': case 'drop':
        if (starts && level.names === null) {
          // `IF … THEN CREATE TABLE …`: the rest of the statement is that one.
          const end = this.statementEnd(i);
          const owner = this.owner;
          this.statement(i, end);
          this.owner = owner;
          return end;
        }
        return i + 1;
      case 'insert': case 'merge': case 'replace': {
        // SQLite's `INSERT OR IGNORE INTO`, and MySQL's `INSERT IGNORE INTO` and `REPLACE INTO`.
        const into = word === 'insert' ? [1, 2, 3].find((n) => this.word(i + n) === 'into') : this.word(i + 1) === 'into' ? 1 : undefined;
        if (!starts || into === undefined) {
          if (word === 'replace') break;
          return i + 1;
        }
        level.verb = word === 'merge' ? 'merge' : '';
        return this.target(i + into + 1, level, true);
      }
      case 'update':
        if (!starts || this.word(i + 1) === 'set') return i + 1;
        level.verb = 'update';
        return this.target(i + 1, level);
      case 'delete':
        if (!starts || this.word(i + 1) !== 'from') return i + 1;
        level.verb = 'delete';
        return this.target(i + 2, level);
      case 'truncate': case 'lock':
        if (!starts) break;
        this.nameList(this.word(i + 1) === 'table' ? i + 2 : i + 1, this.tokens.length);
        return i + 1;
      case 'copy':
        return starts && !this.mark(i + 1, '(') ? this.target(i + 1, level, true) : i + 1;
      case 'refresh': {
        if (!starts || !this.words(i + 1, 'materialized', 'view')) break;
        return this.target(this.word(i + 3) === 'concurrently' ? i + 4 : i + 3, level);
      }
    }
    if (ENDS_TABLES.has(word)) { level.tables = 0; return i + 1; }
    if (level.tables === 1 && /^(?:lateral|only|rows)$/.test(word)) return this.word(i + 1) === 'from' ? i + 2 : i + 1;
    // `left(name, 1)` and pgTAP's `is(a, b)` are functions; `LEFT JOIN` and `IS NULL` are not.
    if (RESERVED.has(word) && !(/^(?:left|right|is)$/.test(word) && this.mark(i + 1, '('))) return i + 1;

    const name = this.name(i);
    if (!name) return i + 1;
    if (this.mark(name.next, '%')) this.declaredType(name);
    else if (this.mark(name.next, '(')) {
      // Not a type's length (`x::varchar(20)`), nor an alias and its columns.
      const before = this.word(i - 1);
      const length = before === 'as' || /^(?:varchar|char|character|numeric|decimal|bit|timestamp)$/.test(word) || this.mark(i - 1, '::') || (before === 'using' && INDEX_METHOD.test(word));
      if (level.tables !== 2 && !length) this.refer(name.parts, name.at, true);
      else if (level.tables === 2) { level.tables = 2; return this.past(name.next, this.tokens.length); }
    } else if (level.tables === 1) this.table(name, level);
    if (level.tables === 1) level.tables = 2;
    return name.next;
  }

  /** The table a statement writes, at `i`. */
  private target(i: number, level: Level, columns = false): number {
    const name = this.name(this.word(i) === 'only' ? i + 1 : i);
    if (!name) return i;
    this.table(name, level);
    return columns && this.mark(name.next, '(') ? this.past(name.next, this.tokens.length) : name.next;
  }

  private table(name: { parts: string[]; at: number }, level: Level): void {
    const key = tableKey(name.parts);
    if (!this.hidden(level.names, key) && !this.hidden(this.temporary, key)) this.refer(name.parts, name.at, false);
  }

  /** `users%ROWTYPE` and `users.id%TYPE`, each of which names the table. */
  private declaredType(name: { parts: string[]; at: number; next: number }): void {
    const of = this.word(name.next + 1);
    if (of === 'rowtype') this.refer(name.parts, name.at, false);
    else if (of === 'type' && name.parts.length > 1) this.refer(name.parts.slice(0, -1), name.at, false);
  }
}

/** A name as SQL compares it: without regard to case, and to the schema only where one is written. */
function tableKey(parts: string[]): string {
  return parts.slice(-2).join('.').toLowerCase();
}
