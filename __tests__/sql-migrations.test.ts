/**
 * SQL read by its statements (src/extraction/sql-statements.ts), and the
 * names in it linked in the order migrations are applied in
 * (src/resolution/frameworks/sql.ts).
 *
 * A PostgreSQL project keeps its schema as a folder of numbered migrations,
 * most of which change a table that an earlier one made. These tests pin that
 * a later column, index, trigger or policy is part of its table, that what a
 * function's body reads and writes is the function's, that a statement the
 * reader does not know costs that statement alone, and that a name two
 * databases or two schemas share links to the one that is meant, or to none.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';
import { extractFromSource } from '../src/extraction';
import type { Node } from '../src/types';

/** What one file defines, as `kind qualified.name`, and what each thing in it names. */
function read(source: string, filePath = 'schema.sql') {
  const { nodes, unresolvedReferences } = extractFromSource(filePath, source);
  const names = (owner: string, kind: string): string[] => {
    const from = nodes.find((n) => (owner === 'file' ? n.kind === 'file' : n.qualifiedName === owner));
    return unresolvedReferences.filter((r) => r.fromNodeId === from?.id && r.referenceKind === kind).map((r) => r.referenceName);
  };
  return {
    defined: nodes.filter((n) => n.kind !== 'file').map((n) => `${n.kind} ${n.qualifiedName}`),
    tables: (owner = 'file') => names(owner, 'references'),
    calls: (owner = 'file') => names(owner, 'calls'),
    node: (qualifiedName: string) => nodes.find((n) => n.qualifiedName === qualifiedName)!,
  };
}

describe('what an SQL file defines', () => {
  it('reads what changes a table as part of that table', () => {
    const sql = read(`
      ALTER TABLE users ADD COLUMN email text NOT NULL, ADD COLUMN IF NOT EXISTS age int;
      ALTER TABLE users RENAME COLUMN nick TO handle;
      CREATE UNIQUE INDEX CONCURRENTLY users_email ON users (lower(email));
      CREATE POLICY own_row ON users FOR SELECT USING (id IN (SELECT user_id FROM sessions));
      ALTER TABLE orders ADD CONSTRAINT orders_user FOREIGN KEY (user_id) REFERENCES users (id);
      ALTER TABLE orders ADD FOREIGN KEY (shop_id) REFERENCES shops (id);
    `);
    expect(sql.defined).toEqual([
      'field users::email', 'field users::age', 'field users::handle',
      'property users::users_email', 'property users::own_row',
      'property orders::orders_user', 'property orders::orders_shop_id_fkey',
    ]);
    expect(sql.tables('users::email')).toEqual(['users']);
    expect(sql.calls('users::users_email')).toEqual(['lower']);
    expect(sql.tables('users::own_row')).toEqual(['users', 'sessions']);
    expect(sql.tables('orders::orders_user')).toEqual(['orders', 'users']);
    expect(sql.node('users::email').signature).toBe('ALTER TABLE users ADD COLUMN email text NOT NULL');
  });

  it('gives a renamed or moved table a symbol of its new name', () => {
    const sql = read('ALTER TABLE people RENAME TO users; ALTER TABLE users SET SCHEMA auth;');
    expect(sql.defined).toEqual(['struct users', 'struct auth.users']);
    expect(sql.tables('users')).toEqual(['people']);
  });

  it('links a trigger to its table and its function', () => {
    const sql = read('CREATE TRIGGER touch BEFORE UPDATE OF name ON app.users FOR EACH ROW WHEN (old.name <> new.name) EXECUTE FUNCTION app.set_time();');
    expect(sql.defined).toEqual(['property app.users::touch']);
    expect(sql.tables('app.users::touch')).toEqual(['app.users']);
    expect(sql.calls('app.users::touch')).toEqual(['app.set_time']);
  });

  it('reads the tables and functions of a PL/pgSQL body', () => {
    const sql = read(`
      CREATE OR REPLACE FUNCTION close_order(target bigint) RETURNS SETOF orders
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $body$
      DECLARE
        line order_lines%ROWTYPE;
        amount numeric := price_of(target);
      BEGIN
        FOR line IN SELECT * FROM order_lines WHERE order_id = target LOOP
          PERFORM ship(line.id);
          IF EXISTS (SELECT 1 FROM returns WHERE line_id = line.id) THEN
            DELETE FROM returns WHERE line_id = line.id;
          ELSE
            INSERT INTO history (line_id) VALUES (line.id);
          END IF;
        END LOOP;
        -- FROM commented_out
        RAISE NOTICE 'from nowhere (%)', amount;
        EXECUTE format('SELECT * FROM %I', 'dynamic');
        RETURN QUERY UPDATE orders SET closed = true WHERE id = target RETURNING *;
      END
      $body$;`);
    expect(sql.defined).toEqual(['function close_order']);
    expect(new Set(sql.tables('close_order'))).toEqual(new Set(['orders', 'order_lines', 'returns', 'history']));
    expect(new Set(sql.calls('close_order'))).toEqual(new Set(['price_of', 'ship', 'format']));
  });

  it('reads a body in quotes, a procedure, and the routine of SQL itself', () => {
    const sql = read(`
      CREATE FUNCTION a() RETURNS int LANGUAGE sql AS 'SELECT count(*) FROM users WHERE name = ''from x''';
      CREATE PROCEDURE b() LANGUAGE sql BEGIN ATOMIC DELETE FROM logs; DELETE FROM jobs; END;
      CREATE TABLE after (id int);`);
    expect(sql.defined).toEqual(['function a', 'function b', 'struct after']);
    expect(sql.tables('a')).toEqual(['users']);
    expect(sql.tables('b')).toEqual(['logs', 'jobs']);
  });

  it('loses only the statement it cannot read', () => {
    const sql = read(`
      CREATE TABLE one (id int);
      CREATE FUNCTION broken() RETURNS void LANGUAGE plpgsql AS $$ BEGIN )) IF ((( SELECT FROM WHERE; END $$;
      CREATE FUNCTION other() RETURNS void LANGUAGE plpython3u AS $$ plpy.execute("select 1 from nothing") $$;
      FROBNICATE THE (TABLE) WITH 'x';
      CREATE TABLE two (id int REFERENCES one);`);
    expect(sql.defined).toEqual(['struct one', 'function broken', 'function other', 'struct two']);
    expect(sql.tables('other')).toEqual([]);
    expect(sql.tables('two')).toEqual(['one']);
  });

  it('does not take for a table what only stands where one can', () => {
    const sql = read(`
      WITH recent AS (SELECT * FROM orders), users AS (SELECT * FROM users)
        INSERT INTO totals SELECT extract(year FROM day) FROM recent JOIN users USING (id);
      CREATE TEMP TABLE scratch AS SELECT * FROM source;
      SELECT 1 FROM scratch, generate_series(1, 3) AS n(i), pg_catalog.pg_class WHERE a IS DISTINCT FROM b;
      COPY totals (id) FROM stdin;
1\tselect from not_a_table;
\\.
      SELECT * FROM last;`);
    expect(sql.defined).toEqual([]);
    expect(sql.tables()).toEqual(['orders', 'users', 'totals', 'source', 'totals', 'last']);
    expect(sql.calls()).toEqual(['extract', 'generate_series']);
  });

  it('knows what psql, MySQL, SQLite and SQL Server write differently', () => {
    const psql = read('\\connect app\nSELECT id FROM users \\gset\n:EXPLAIN SELECT * FROM orders;\nCREATE TABLE @extschema@.jobs (id int);');
    expect(psql.defined).toEqual(['struct jobs']);
    expect(psql.tables()).toEqual(['users', 'orders']);
    const mysql = read("DELIMITER //\nCREATE PROCEDURE tidy()\nBEGIN\n  # it's done\n  DELETE FROM logs;\nEND //\nDELIMITER ;\nCREATE TABLE `after` (id int);");
    expect(mysql.defined).toEqual(['function tidy', 'struct after']);
    expect(mysql.tables('tidy')).toEqual(['logs']);
    const sqlite = read('INSERT OR IGNORE INTO users (id) VALUES (1); REPLACE INTO orders (id) SELECT replace(id, 1) FROM logs;');
    expect(sqlite.tables()).toEqual(['users', 'orders', 'logs']);
    expect(sqlite.calls()).toEqual(['replace']);
    const server = read('CREATE TABLE one (id int)\nGO\nCREATE TABLE two (id int REFERENCES one)\nGO\n');
    expect(server.defined).toEqual(['struct one', 'struct two']);
  });

  it('lets what undoes a migration define nothing', () => {
    const goose = read(`-- +goose Up\nCREATE TABLE a (id int);\n-- +goose Down\nDROP TABLE a;\nCREATE TABLE old_a (id int);`);
    expect(goose.defined).toEqual(['struct a']);
    const down = read('ALTER TABLE users ADD COLUMN legacy text;', 'migrations/0002_drop_legacy.down.sql');
    expect(down.defined).toEqual([]);
    expect(down.tables()).toEqual(['users']);
  });
});

describe('names in a folder of migrations', () => {
  let dir: string;
  let cg: CodeGraph | null = null;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sql-migrations-')); });
  afterEach(() => { cg?.close(); cg = null; fs.rmSync(dir, { recursive: true, force: true }); });

  function write(files: Record<string, string>): void {
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
  }
  async function index(files: Record<string, string>): Promise<void> {
    write(files);
    cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();
  }
  const all = (): Node[] => (['struct', 'function', 'field', 'property'] as const).flatMap((kind) => cg!.getNodesByKind(kind));
  const find = (qualifiedName: string, file: string): Node => all().find((n) => n.qualifiedName === qualifiedName && n.filePath.endsWith(file))!;
  /** The files that hold what `node` names, one a link. */
  const linked = (node: Node, kind = 'references'): string[] =>
    cg!.getOutgoingEdges(node.id).filter((e) => e.kind === kind).map((e) => cg!.getNode(e.target)!.filePath);
  /** What `node` names, as `file qualified.name confidence`. */
  const surely = (node: Node, kind = 'references'): string[] =>
    cg!.getOutgoingEdges(node.id).filter((e) => e.kind === kind).map((e) => {
      const target = cg!.getNode(e.target)!;
      return `${target.filePath} ${target.qualifiedName} ${e.metadata?.confidence}`;
    });
  const parts = (table: Node): string[] =>
    cg!.getOutgoingEdges(table.id).filter((e) => e.kind === 'contains').map((e) => cg!.getNode(e.target)!.name).sort();

  it('puts a later column, index and trigger in the table they change, whatever case it is written in', async () => {
    await index({
      'migrations/0001_users.sql': 'CREATE TABLE Users (id bigint PRIMARY KEY);',
      'migrations/0002_email.sql': 'ALTER TABLE users ADD COLUMN email text;\nCREATE INDEX users_email ON USERS (email);',
      'migrations/0010_touch.sql': 'CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN new; END $$;\nCREATE TRIGGER on_touch BEFORE UPDATE ON "Users" FOR EACH ROW EXECUTE PROCEDURE touch();',
    });
    expect(parts(find('Users', '0001_users.sql'))).toEqual(['email', 'on_touch', 'users_email']);
    expect(linked(find('Users::on_touch', '0010_touch.sql'), 'calls')).toEqual(['migrations/0010_touch.sql']);
  });

  it('links a name to the last CREATE before it, and a function to its last one', async () => {
    await index({
      'db/2_make.sql': 'CREATE TABLE jobs (id int);\nCREATE FUNCTION next_job() RETURNS int LANGUAGE sql AS $$ SELECT min(id) FROM jobs $$;',
      'db/3_index.sql': 'CREATE INDEX jobs_id ON jobs (id);',
      'db/9_again.sql': 'DROP TABLE jobs;\nCREATE TABLE IF NOT EXISTS jobs (id bigint, name text);\nCREATE OR REPLACE FUNCTION next_job() RETURNS int LANGUAGE sql AS $$ SELECT max(id) FROM jobs $$;',
      'db/10_name.sql': 'CREATE INDEX jobs_name ON jobs (name);\nCREATE VIEW waiting AS SELECT next_job();\nCREATE TABLE IF NOT EXISTS jobs (id int);',
      'db/11_late.sql': 'CREATE INDEX jobs_late ON jobs (name);',
    });
    expect(linked(find('jobs::jobs_id', '3_index.sql'))).toEqual(['db/2_make.sql']);
    expect(linked(find('jobs::jobs_name', '10_name.sql'))).toEqual(['db/9_again.sql']);
    // `IF NOT EXISTS` with the table there makes nothing.
    expect(linked(find('jobs::jobs_late', '11_late.sql'))).toEqual(['db/9_again.sql']);
    expect(linked(find('waiting', '10_name.sql'), 'calls')).toEqual(['db/9_again.sql']);
    // A body looks its tables up when it runs.
    expect(linked(find('next_job', '2_make.sql'))).toEqual(['db/9_again.sql']);
  });

  it('tells schemas apart', async () => {
    await index({
      'migrations/1.sql': 'CREATE TABLE auth.users (id int);\nCREATE TABLE users (id int);\nCREATE TABLE auth.keys (id int);',
      'migrations/2.sql': 'CREATE VIEW a AS SELECT 1 FROM auth.users;\nCREATE VIEW b AS SELECT 1 FROM users;\nCREATE VIEW c AS SELECT 1 FROM public.users;\nCREATE VIEW d AS SELECT 1 FROM billing.users;',
    });
    const target = (view: string) => cg!.getOutgoingEdges(find(view, '2.sql').id).filter((e) => e.kind === 'references').map((e) => cg!.getNode(e.target)!.qualifiedName);
    expect(target('a')).toEqual(['auth.users']);
    expect(target('b')).toEqual(['users']);
    expect(target('c')).toEqual(['users']);
    expect(target('d')).toEqual([]);
  });

  it('takes `public` for the schema nobody wrote, and no schema for another when several have the name', async () => {
    await index({
      'migrations/1.sql': 'CREATE TABLE public.users (id int);\nCREATE TABLE auth.users (id int);\nCREATE TABLE auth.keys (id int);\nCREATE TABLE app.keys (id int);',
      'migrations/2.sql': 'CREATE VIEW a AS SELECT 1 FROM users;\nCREATE VIEW b AS SELECT 1 FROM public.users;\nCREATE VIEW c AS SELECT 1 FROM keys;',
    });
    expect(surely(find('a', '2.sql'))).toEqual(['migrations/1.sql public.users 0.95']);
    expect(surely(find('b', '2.sql'))).toEqual(['migrations/1.sql public.users 0.95']);
    expect(surely(find('c', '2.sql'))).toEqual([]);
  });

  it('keeps two databases apart, and guesses between none', async () => {
    await index({
      'shop/migrations/1_users.sql': 'CREATE TABLE users (id int);',
      'shop/migrations/2_index.sql': 'CREATE INDEX shop_users ON users (id);',
      'blog/migrations/1_users.sql': 'CREATE TABLE users (id int);',
      'blog/migrations/2_index.sql': 'CREATE INDEX blog_users ON users (id);',
      'shop/queries/all.sql': 'CREATE VIEW everyone AS SELECT * FROM users;',
      'reports/all.sql': 'CREATE VIEW anyone AS SELECT * FROM users;',
    });
    expect(surely(find('users::shop_users', '2_index.sql'))).toEqual(['shop/migrations/1_users.sql users 0.95']);
    expect(linked(find('users::blog_users', '2_index.sql'))).toEqual(['blog/migrations/1_users.sql']);
    expect(linked(find('everyone', 'all.sql'))).toEqual(['shop/migrations/1_users.sql']);
    expect(linked(find('anyone', 'all.sql'))).toEqual([]);
  });

  it('leaves the functions of PostgreSQL to PostgreSQL', async () => {
    await index({
      'migrations/1.sql': 'CREATE FUNCTION fake.now() RETURNS timestamptz LANGUAGE sql AS $$ SELECT clock() $$;\nCREATE FUNCTION fake.clock() RETURNS timestamptz LANGUAGE sql AS $$ SELECT null $$;\nCREATE FUNCTION lower(x point) RETURNS text LANGUAGE sql AS $$ SELECT null $$;',
      'migrations/2.sql': 'CREATE VIEW a AS SELECT now();\nCREATE VIEW b AS SELECT fake.now();\nCREATE VIEW c AS SELECT clock();\nCREATE VIEW d AS SELECT lower(x);',
    });
    expect(surely(find('a', '2.sql'), 'calls')).toEqual([]);
    expect(surely(find('b', '2.sql'), 'calls')).toEqual(['migrations/1.sql fake.now 0.95']);
    expect(surely(find('c', '2.sql'), 'calls')).toEqual(['migrations/1.sql fake.clock 0.7']);
    expect(surely(find('d', '2.sql'), 'calls')).toEqual(['migrations/1.sql lower 0.95']);
  });

  it('says how sure it is: of its own folder most, of a schema nobody wrote least', async () => {
    await index({
      'migrations/1.sql': 'CREATE TABLE users (id int);\nCREATE TABLE auth.keys (id int);',
      'migrations/2.sql': 'CREATE VIEW a AS SELECT 1 FROM users;\nCREATE VIEW b AS SELECT 1 FROM auth.keys;\nCREATE VIEW c AS SELECT 1 FROM keys;',
      'queries/all.sql': 'CREATE VIEW d AS SELECT 1 FROM users;\nCREATE VIEW e AS SELECT 1 FROM keys;',
    });
    expect(surely(find('a', '2.sql'))).toEqual(['migrations/1.sql users 0.95']);
    expect(surely(find('b', '2.sql'))).toEqual(['migrations/1.sql auth.keys 0.95']);
    expect(surely(find('c', '2.sql'))).toEqual(['migrations/1.sql auth.keys 0.7']);
    expect(surely(find('d', 'all.sql'))).toEqual(['migrations/1.sql users 0.8']);
    expect(surely(find('e', 'all.sql'))).toEqual(['migrations/1.sql auth.keys 0.7']);
  });

  it('looks outside a folder in the nearest one, and in migrations before a dump or a fixture', async () => {
    await index({
      'app/migrations/1_users.sql': 'CREATE TABLE users (id int);',
      'app/fixtures/dump.sql': 'CREATE TABLE users (id int);',
      'app/queries/all.sql': 'CREATE VIEW near AS SELECT 1 FROM users;',
      'migrations/1_users.sql': 'CREATE TABLE users (id int);',
      'two/a/schema.sql': 'CREATE TABLE things (id int);',
      'two/b/schema.sql': 'CREATE TABLE things (id int);',
      'two/c/query.sql': 'CREATE VIEW torn AS SELECT 1 FROM things;',
    });
    expect(linked(find('near', 'all.sql'))).toEqual(['app/migrations/1_users.sql']);
    expect(linked(find('torn', 'query.sql'))).toEqual([]);
  });

  it('never takes a table that a folder of migrations lacks from another project', async () => {
    await index({
      'services/shop/migrations/1.sql': 'CREATE VIEW late AS SELECT 1 FROM orders;\nCREATE VIEW seeded AS SELECT 1 FROM countries;',
      'services/shop/seed/countries.sql': 'CREATE TABLE countries (id int);',
      'services/blog/migrations/1.sql': 'CREATE TABLE orders (id int);',
    });
    expect(linked(find('late', '1.sql'))).toEqual([]);
    expect(linked(find('seeded', '1.sql'))).toEqual(['services/shop/seed/countries.sql']);
  });

  it('reads what undoes a migration after the migration', async () => {
    await index({
      'migrations/0001_make.up.sql': 'CREATE TABLE users (id int);',
      'migrations/0002_again.up.sql': 'DROP TABLE users;\nCREATE TABLE users (id bigint);',
      'migrations/0002_again.down.sql': 'DELETE FROM users;',
      'other/2024-01-01_make/up.sql': 'CREATE TABLE jobs (id int);',
      'other/2024-01-02_again/up.sql': 'DROP TABLE jobs;\nCREATE TABLE jobs (id bigint);',
      'other/2024-01-02_again/down.sql': 'DELETE FROM jobs;',
      'other/2024-01-03_last/up.sql': 'DROP TABLE jobs;\nCREATE TABLE jobs (id text);',
      'other/2024-01-04_index/up.sql': 'CREATE INDEX jobs_id ON jobs (id);',
      // Not a migration: it reads the database that all of them made, though its path sorts first.
      'a/all.sql': 'CREATE VIEW everyone AS SELECT 1 FROM users;',
    });
    const file = (path: string): Node => cg!.getNodesByKind('file').find((n) => n.filePath === path)!;
    expect(linked(file('migrations/0002_again.down.sql'))).toEqual(['migrations/0002_again.up.sql']);
    expect(linked(file('other/2024-01-02_again/down.sql'))).toEqual(['other/2024-01-02_again/up.sql']);
    expect(linked(find('jobs::jobs_id', 'up.sql'))).toEqual(['other/2024-01-03_last/up.sql']);
    expect(linked(find('everyone', 'all.sql'))).toEqual(['migrations/0002_again.up.sql']);
  });

  it('calls the function that is in force when it runs, not the one of its day', async () => {
    await index({
      'migrations/1.sql': 'CREATE TABLE jobs (id int);\nCREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN new; END $$;',
      'migrations/2.sql': 'CREATE TRIGGER on_touch BEFORE UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION touch();\nCREATE FUNCTION depth(n int) RETURNS int LANGUAGE sql AS $$ SELECT depth(n - 1) $$;\nCREATE TABLE tree (id int, parent int REFERENCES tree);',
      'migrations/3.sql': 'CREATE OR REPLACE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN new.at = now(); RETURN new; END $$;',
    });
    expect(linked(find('jobs::on_touch', '2.sql'), 'calls')).toEqual(['migrations/3.sql']);
    // One that calls itself has that link; a table that refers to itself needs none.
    expect(linked(find('depth', '2.sql'), 'calls')).toEqual(['migrations/2.sql']);
    expect(linked(find('tree', '2.sql'))).toEqual([]);
  });

  it('leaves the links between code alone when a table has the name of a class', async () => {
    const code = {
      'src/users.ts': 'export class users { load() { return 1; } }\n',
      'src/main.ts': "import { users } from './users';\nexport function main() { return new users().load(); }\n",
    };
    const links = (): string[] => {
      const main = cg!.getNodesByKind('function').find((n) => n.name === 'main' && n.language === 'typescript')!;
      return cg!.getOutgoingEdges(main.id).map((e) => `${e.kind} ${cg!.getNode(e.target)!.qualifiedName} ${JSON.stringify(e.metadata)}`).sort();
    };
    await index(code);
    const alone = links();
    expect(alone.length).toBeGreaterThan(0);
    cg!.close();
    fs.rmSync(path.join(dir, '.codegraph'), { recursive: true, force: true });
    await index({ ...code, 'db/schema.sql': 'CREATE TABLE users (id int);\nALTER TABLE users ADD COLUMN load int;\nCREATE FUNCTION main() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;' });
    expect(links()).toEqual(alone);
  });

  it('follows a migration that is added later, and one that is taken away', async () => {
    await index({
      'migrations/1.sql': 'CREATE TABLE users (id int);',
      'migrations/3.sql': 'CREATE INDEX users_id ON users (id);',
    });
    expect(linked(find('users::users_id', '3.sql'))).toEqual(['migrations/1.sql']);
    write({ 'migrations/2.sql': 'DROP TABLE users;\nCREATE TABLE users (id bigint);' });
    await cg!.sync();
    expect(linked(find('users::users_id', '3.sql'))).toEqual(['migrations/2.sql']);
    expect(parts(find('users', '2.sql'))).toEqual(['users_id']);
    expect(parts(find('users', '1.sql'))).toEqual([]);
    fs.rmSync(path.join(dir, 'migrations/2.sql'));
    await cg!.sync();
    expect(linked(find('users::users_id', '3.sql'))).toEqual(['migrations/1.sql']);
    expect(parts(find('users', '1.sql'))).toEqual(['users_id']);
  });

  // A name a file already defined gains or loses a definition there: the sync
  // has to look at the names of files it did not read again.
  for (const [change, first, then, before, after] of [
    ['a table of no schema beside one of another',
      { 'db/1.sql': 'CREATE TABLE auth.users (id int);', 'db/5.sql': 'CREATE VIEW v AS SELECT 1 FROM users;' },
      { 'db/1.sql': 'CREATE TABLE auth.users (id int);\nCREATE TABLE users (id int);' },
      ['db/1.sql auth.users 0.7'], ['db/1.sql users 0.95']],
    ['a table that moves to another schema',
      { 'db/1.sql': 'CREATE TABLE auth.users (id int);', 'db/5.sql': 'CREATE VIEW v AS SELECT 1 FROM auth.users;' },
      { 'db/1.sql': 'CREATE TABLE app.users (id int);' },
      ['db/1.sql auth.users 0.95'], []],
    ['a drop that makes a later IF NOT EXISTS count',
      { 'db/1.sql': 'CREATE TABLE users (id int);', 'db/2.sql': 'CREATE TABLE IF NOT EXISTS users (id int);', 'db/5.sql': 'CREATE VIEW v AS SELECT 1 FROM users;' },
      { 'db/2.sql': 'DROP TABLE users;\nCREATE TABLE IF NOT EXISTS users (id int);' },
      ['db/1.sql users 0.95'], ['db/2.sql users 0.95']],
    ['a table written in other letters',
      { 'db/1.sql': 'CREATE TABLE users (id int);', 'db/5.sql': 'CREATE VIEW v AS SELECT 1 FROM users;' },
      { 'db/2.sql': 'DROP TABLE users;\nCREATE TABLE Users (id int);' },
      ['db/1.sql users 0.95'], ['db/2.sql Users 0.95']],
    ['a table that was missing, written in other letters',
      { 'db/1.sql': 'CREATE TABLE jobs (id int);', 'db/5.sql': 'CREATE VIEW v AS SELECT 1 FROM USERS;' },
      { 'db/2.sql': 'CREATE TABLE Users (id int);' },
      [], ['db/2.sql Users 0.95']],
  ] as Array<[string, Record<string, string>, Record<string, string>, string[], string[]]>) {
    it(`syncs to what a fresh index says: ${change}`, async () => {
      await index(first);
      expect(surely(find('v', '5.sql'))).toEqual(before);
      write(then);
      await cg!.sync();
      expect(surely(find('v', '5.sql'))).toEqual(after);
      cg!.close();
      fs.rmSync(path.join(dir, '.codegraph'), { recursive: true, force: true });
      await index({});
      expect(surely(find('v', '5.sql'))).toEqual(after);
    });
  }
});
