/**
 * SQL read by its statements (src/extraction/sql-statements.ts).
 *
 * A PostgreSQL project keeps its schema as a folder of numbered migrations,
 * most of which change a table that an earlier one made. These tests pin that
 * a later column, index, trigger or policy is named after its table, that what
 * a function's body reads and writes is the function's, and that a statement
 * the reader does not know costs that statement alone.
 */
import { describe, it, expect } from 'vitest';
import { extractFromSource } from '../src/extraction';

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
