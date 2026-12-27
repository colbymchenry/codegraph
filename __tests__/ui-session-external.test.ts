/**
 * The viewer's graph session on a project with an external index, when an index
 * appears inside the project.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import { once } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { DatabaseConnection } from '../src/db';
import { optInExternalIndex } from '../src/external-index';
import { GraphSession } from '../src/ui-server/api/session';

const savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
let tmp: string;
let project: string;
let folder: string;
let builder: ChildProcess | null = null;
let session: GraphSession;

beforeEach(async () => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-uisession-')));
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  process.env.HOME = process.env.USERPROFILE = home;
  project = path.join(tmp, 'app');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'a.ts'), 'export function hello() { return 1; }\n');
  folder = optInExternalIndex(project, { indexDir: path.join(tmp, 'ix'), probe: () => null }).folder;
  (await CodeGraph.init(project, { index: true })).close();
  session = new GraphSession(project);
});

afterEach(async () => {
  session.close();
  if (builder) {
    builder.kill('SIGKILL');
    await once(builder, 'exit');
    builder = null;
  }
  for (const [name, value] of Object.entries(savedHome)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
});

describe('the viewer when an index appears inside its externally indexed project', () => {
  it('stays on the external one while the new one is being built, then switches', () => {
    const open = session.acquire();
    const external = open.getDataDir();
    expect(external).toBe(folder);

    const inside = path.join(project, '.codegraph');
    fs.mkdirSync(inside);
    builder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(path.join(inside, 'rebuild.pid'), JSON.stringify({ pid: builder.pid, mode: 'rebuild', startedAt: Date.now() }));
    fs.copyFileSync(path.join(folder, 'codegraph.db'), path.join(inside, 'codegraph.db'));

    expect(session.acquire()).toBe(open);
    expect(fs.existsSync(path.join(inside, 'codegraph.db-wal'))).toBe(false);

    fs.rmSync(path.join(inside, 'rebuild.pid'));
    expect(session.acquire().getDataDir()).toBe(inside);
  });

  /** As an unmounted drive would; the open handle is closed first for Windows. */
  function loseExternalFolder(): void {
    session.close();
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  }

  it('says an index is being built, not to run init, when the external folder disappears', () => {
    session.acquire();
    const inside = path.join(project, '.codegraph');
    fs.mkdirSync(inside);
    builder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(path.join(inside, 'rebuild.pid'), JSON.stringify({ pid: builder.pid, mode: 'rebuild', startedAt: Date.now() }));
    fs.copyFileSync(path.join(folder, 'codegraph.db'), path.join(inside, 'codegraph.db'));
    loseExternalFolder();

    for (let request = 0; request < 2; request++) {
      let error: unknown;
      try {
        session.acquire();
      } catch (err) {
        error = err;
      }
      expect(error).toMatchObject({ code: 'no-index', message: expect.stringContaining('being built') });
      const { message, hint } = error as { message: string; hint: string };
      expect(hint).toMatch(/reload/i);
      expect(`${message} ${hint}`).not.toContain('codegraph init');
    }
    expect(fs.existsSync(path.join(inside, 'codegraph.db-wal'))).toBe(false);

    fs.rmSync(path.join(inside, 'rebuild.pid'));
    expect(session.acquire().getDataDir()).toBe(inside);
  });

  it('reports why a new index cannot be read when the external folder disappears', () => {
    session.acquire();
    const inside = path.join(project, '.codegraph');
    fs.mkdirSync(inside);
    // Still a SQLite file by its header, with the schema page overwritten.
    const database = fs.readFileSync(path.join(folder, 'codegraph.db'));
    database.fill(0xff, 100, 4096);
    fs.writeFileSync(path.join(inside, 'codegraph.db'), database);
    loseExternalFolder();

    expect(() => session.acquire()).toThrow(
      expect.objectContaining({ code: 'index-unusable', message: expect.stringContaining('malformed') }),
    );
  });

  it('opens a new index nobody is building, though empty, when the external folder disappears', () => {
    session.acquire();
    const inside = path.join(project, '.codegraph');
    fs.mkdirSync(inside);
    DatabaseConnection.initialize(path.join(inside, 'codegraph.db')).close();
    loseExternalFolder();

    expect(session.acquire().getDataDir()).toBe(inside);
  });
});
