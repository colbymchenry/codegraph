import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

describe('Python imported same-named classes', () => {
  let dir: string;
  let graph: CodeGraph | undefined;

  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-py-3670-')); });
  afterEach(() => {
    graph?.close();
    graph = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function write(file: string, contents: string) {
    const destination = path.join(dir, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, contents);
  }

  function targets(callerName: string) {
    const caller = graph!.getNodesByName(callerName).find((n) => n.filePath.replace(/\\/g, '/') === 'app/use.py');
    expect(caller).toBeDefined();
    return graph!.getOutgoingEdges(caller!.id).filter((e) => e.kind === 'calls')
      .map((e) => graph!.getNode(e.target))
      .filter((n) => n?.name === 'fetch')
      .map((n) => n!.filePath.replace(/\\/g, '/'));
  }

  it('links constructed and annotated receivers to the class the import names', async () => {
    for (const [file, contents] of Object.entries({
      'alpha/client.py': 'class Client:\n    def fetch(self):\n        return "alpha"\n',
      'beta/client.py': 'class Client:\n    def fetch(self):\n        return "beta"\n',
      'app/use.py': 'import beta.client\nfrom beta.client import Client\n\ndef local():\n    c = Client()\n    c.fetch()\n\ndef annotated(c: Client):\n    c.fetch()\n\ndef qualified():\n    c = beta.client.Client()\n    c.fetch()\n',
    })) {
      write(file, contents);
    }
    graph = await CodeGraph.init(dir, { index: true });
    for (const name of ['local', 'annotated', 'qualified']) {
      expect(targets(name), name).toEqual(['beta/client.py']);
    }
  });

  it('tracks the imported class when its method is removed and restored', async () => {
    write('alpha/client.py', 'class Client:\n    def fetch(self):\n        return "alpha"\n');
    write('beta/client.py', 'class Client:\n    def fetch(self):\n        return "beta"\n');
    write('app/use.py', 'from beta.client import Client\n\ndef local():\n    c = Client()\n    c.fetch()\n');
    graph = await CodeGraph.init(dir, { index: true });
    expect(targets('local')).toEqual(['beta/client.py']);
    write('beta/client.py', 'class Client:\n    pass\n');
    await graph.sync();
    expect(targets('local')).toEqual([]);
    write('beta/client.py', 'class Client:\n    def fetch(self):\n        return "new beta"\n');
    await graph.sync();
    expect(targets('local')).toEqual(['beta/client.py']);
  });

  it('does not bind a missing constructor method to a subclass or namesake', async () => {
    write('alpha/client.py', 'class Client:\n    def fetch(self):\n        return "alpha"\n');
    write('beta/client.py', 'class Client:\n    pass\n');
    write('gamma/client.py', 'from beta.client import Client\n\nclass Custom(Client):\n    def fetch(self):\n        return "gamma"\n');
    write('app/use.py', 'from beta.client import Client\n\ndef local():\n    c = Client()\n    c.fetch()\n');
    graph = await CodeGraph.init(dir, { index: true });
    expect(targets('local')).toEqual([]);
  });

  it('does not assume an annotated parameter is a particular subclass', async () => {
    write('alpha/client.py', 'class Client:\n    def fetch(self):\n        return "alpha"\n');
    write('beta/client.py', 'class Client:\n    pass\n');
    write('gamma/client.py', 'from beta.client import Client\n\nclass Custom(Client):\n    def fetch(self):\n        return "gamma"\n');
    write('app/use.py', 'from beta.client import Client\n\ndef annotated(c: Client):\n    c.fetch()\n');
    graph = await CodeGraph.init(dir, { index: true });
    expect(targets('annotated')).toEqual([]);
  });

  it('uses a same-named imported subclass override', async () => {
    write('alpha/client.py', 'class Client:\n    def fetch(self):\n        return "alpha"\n');
    write('beta/client.py', 'import alpha.client\n\nclass Client(alpha.client.Client):\n    def fetch(self):\n        return "beta"\n');
    write('app/use.py', 'from beta.client import Client\n\ndef local():\n    c = Client()\n    c.fetch()\n');
    graph = await CodeGraph.init(dir, { index: true });
    expect(targets('local')).toEqual(['beta/client.py']);
  });

  it('resolves an imported class alias without selecting a namesake', async () => {
    write('alpha/client.py', 'class Client:\n    def fetch(self):\n        return "alpha"\n');
    write('beta/client.py', 'class Client:\n    def fetch(self):\n        return "beta"\n');
    write('app/use.py', 'from beta.client import Client as Chosen\n\ndef local():\n    c = Chosen()\n    c.fetch()\n');
    graph = await CodeGraph.init(dir, { index: true });
    expect(targets('local')).toEqual(['beta/client.py']);
  });

  it('preserves the correct edge when a competing class is added by sync', async () => {
    write('beta/client.py', 'class Client:\n    def fetch(self):\n        return "beta"\n');
    write('app/use.py', 'from beta.client import Client\n\ndef local():\n    c = Client()\n    c.fetch()\n');
    graph = await CodeGraph.init(dir, { index: true });
    expect(targets('local')).toEqual(['beta/client.py']);
    write('alpha/client.py', 'class Client:\n    def fetch(self):\n        return "alpha"\n');
    await graph.sync();
    expect(targets('local')).toEqual(['beta/client.py']);
  });

  it('does not prefer an import after its name is rebound at module scope', async () => {
    write('alpha/client.py', 'class Client:\n    def fetch(self):\n        return "alpha"\n');
    write('beta/client.py', 'class Client:\n    def fetch(self):\n        return "beta"\n');
    write('app/use.py', 'import alpha.client\nfrom beta.client import Client\nClient = alpha.client.Client\n\ndef local():\n    c = Client()\n    c.fetch()\n');
    graph = await CodeGraph.init(dir, { index: true });
    expect(targets('local')).not.toContain('beta/client.py');
  });

  it('does not prefer an import overwritten through the module namespace', async () => {
    write('alpha/client.py', 'class Client:\n    def fetch(self):\n        return "alpha"\n');
    write('beta/client.py', 'class Client:\n    def fetch(self):\n        return "beta"\n');
    write('app/use.py', 'import alpha.client\nfrom beta.client import Client\nglobals()["Client"] = alpha.client.Client\n\ndef local():\n    c = Client()\n    c.fetch()\n');
    graph = await CodeGraph.init(dir, { index: true });
    expect(targets('local')).not.toContain('beta/client.py');
  });

  it('does not link a base method hidden by a subclass class attribute', async () => {
    write('alpha/client.py', 'class Client:\n    def fetch(self):\n        return "alpha"\n');
    write('base/client.py', 'class Base:\n    def fetch(self):\n        return "base"\n');
    write('beta/client.py', 'from base.client import Base\n\nclass Client(Base):\n    fetch = None\n');
    write('app/use.py', 'from beta.client import Client\n\ndef local():\n    c = Client()\n    c.fetch()\n');
    graph = await CodeGraph.init(dir, { index: true });
    expect(targets('local')).toEqual([]);
    write('beta/client.py', 'from base.client import Base\n\nclass Client(Base):\n    pass\n');
    await graph.sync();
    expect(targets('local')).toEqual(['base/client.py']);
    write('beta/client.py', 'from base.client import Base\n\nclass Client(Base):\n    fetch = None\n');
    await graph.sync();
    expect(targets('local')).toEqual([]);
  });

  it('rechecks an existing edge when the imported class rebinds its method', async () => {
    write('alpha/client.py', 'class Client:\n    def fetch(self):\n        return "alpha"\n');
    write('beta/client.py', 'class Client:\n    def fetch(self):\n        return "beta"\n');
    write('app/use.py', 'from beta.client import Client\n\ndef local():\n    c = Client()\n    c.fetch()\n');
    graph = await CodeGraph.init(dir, { index: true });
    expect(targets('local')).toEqual(['beta/client.py']);
    write('beta/client.py', 'class Client:\n    def fetch(self):\n        return "beta"\n    fetch = None\n');
    await graph.sync();
    expect(targets('local')).toEqual([]);
  });

  it('rechecks an inherited edge when the base class rebinds its method', async () => {
    write('alpha/client.py', 'class Client:\n    def fetch(self):\n        return "alpha"\n');
    write('base/client.py', 'class Base:\n    def fetch(self):\n        return "base"\n');
    write('beta/client.py', 'from base.client import Base\n\nclass Client(Base):\n    pass\n');
    write('app/use.py', 'from beta.client import Client\n\ndef local():\n    c = Client()\n    c.fetch()\n');
    graph = await CodeGraph.init(dir, { index: true });
    expect(targets('local')).toEqual(['base/client.py']);
    write('base/client.py', 'class Base:\n    def fetch(self):\n        return "base"\n    fetch = None\n');
    await graph.sync();
    expect(targets('local')).toEqual([]);
  });

  it('counts repeated calls once against the sync retry ceiling', async () => {
    const prior = process.env.CODEGRAPH_PY_ATTR_RETRY_CEILING;
    process.env.CODEGRAPH_PY_ATTR_RETRY_CEILING = '1';
    try {
      write('alpha/client.py', 'class Client:\n    def fetch(self):\n        return "alpha"\n');
      write('base/client.py', 'class Base:\n    def fetch(self):\n        return "base"\n');
      write('beta/client.py', 'from base.client import Base\n\nclass Client(Base):\n    fetch = None\n');
      write('app/use.py', 'from beta.client import Client\n\ndef local():\n    c = Client()\n    c.fetch()\n    c.fetch()\n');
      graph = await CodeGraph.init(dir, { index: true });
      expect(targets('local')).toEqual([]);
      write('beta/client.py', 'from base.client import Base\n\nclass Client(Base):\n    pass\n');
      await graph.sync();
      expect(targets('local')).toEqual(['base/client.py', 'base/client.py']);
    } finally {
      if (prior === undefined) delete process.env.CODEGRAPH_PY_ATTR_RETRY_CEILING;
      else process.env.CODEGRAPH_PY_ATTR_RETRY_CEILING = prior;
    }
  });

  it('does not switch to a namesake when the imported module disappears', async () => {
    write('alpha/client.py', 'class Client:\n    def fetch(self):\n        return "alpha"\n');
    write('beta/client.py', 'class Client:\n    def fetch(self):\n        return "beta"\n');
    write('app/use.py', 'from beta.client import Client\n\ndef local():\n    c = Client()\n    c.fetch()\n');
    graph = await CodeGraph.init(dir, { index: true });
    expect(targets('local')).toEqual(['beta/client.py']);
    fs.unlinkSync(path.join(dir, 'beta/client.py'));
    await graph.sync();
    expect(targets('local')).not.toContain('alpha/client.py');
    write('beta/client.py', 'class Client:\n    def fetch(self):\n        return "restored"\n');
    await graph.sync();
    expect(targets('local')).toEqual(['beta/client.py']);
  });

  it('retries the imported method when the missing module appears', async () => {
    write('alpha/client.py', 'class Client:\n    def fetch(self):\n        return "alpha"\n');
    write('app/use.py', 'from beta.client import Client\n\ndef local():\n    c = Client()\n    c.fetch()\n');
    graph = await CodeGraph.init(dir, { index: true });
    expect(targets('local')).not.toContain('alpha/client.py');
    write('beta/client.py', 'class Client:\n    def fetch(self):\n        return "beta"\n');
    await graph.sync();
    expect(targets('local')).toEqual(['beta/client.py']);
  });
});
