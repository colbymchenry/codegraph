import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { extractImportMappings } from '../src/resolution/import-resolver';

describe('Python dotted package imports', () => {
  it('distinguishes unaliased dotted imports from aliases', () => {
    const imports = extractImportMappings('app.py', 'import pkg.utils, pkg.types\nimport other.tools as tool\n', 'python');
    expect(imports.filter((m) => m.pythonUnaliasedDotted).map((m) => m.source)).toEqual(['pkg.utils', 'pkg.types']);
  });

  it('resolves package exports after importing a submodule', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-dotted-package-'));
    const files: Record<string, string> = {
      'pkg/__init__.py': 'from .utils import echo\nfrom .types import Path\n',
      'pkg/utils.py': 'def echo(value):\n    return value\n',
      'pkg/types.py': 'class Path:\n    pass\n',
      'app.py': 'import pkg.utils\n\ndef direct():\n    pkg.echo("a")\n\ndef construct():\n    pkg.Path()\n\ndef qualified():\n    pkg.utils.echo("b")\n',
      'alias.py': 'import pkg.utils as util\n\ndef call_alias():\n    util.echo("a")\n\ndef unbound_package():\n    pkg.echo("a")\n',
      'repeat.py': 'import pkg.utils\nimport pkg.types\nimport pkg\n\ndef repeated():\n    pkg.echo("a")\n',
      'shadow.py': 'import pkg.utils\n\ndef shadow(pkg):\n    pkg.echo("a")\n',
      'other.py': 'class Other:\n    def echo(self, value):\n        return value\npkg = Other()\n',
      'rebound.py': 'import pkg.utils\nfrom other import pkg\n\ndef rebound():\n    pkg.echo("a")\n',
      'assigned.py': 'import pkg.utils\npkg = None\n\ndef assigned():\n    pkg.echo("a")\n',
      'defined.py': 'import pkg.utils\n\ndef pkg():\n    pass\n\ndef defined():\n    pkg.echo("a")\n',
      'global_write.py': 'import pkg.utils\n\ndef change():\n    global pkg\n    pkg = None\n\ndef read():\n    pkg.echo("a")\n',
      'star.py': 'import pkg.utils\nfrom other import *\n\ndef star():\n    pkg.echo("a")\n',
      'dynamic.py': 'import pkg.utils\nglobals()["pkg"] = None\n\ndef dynamic():\n    pkg.echo("a")\n',
    };
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(root, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
    const cg = await CodeGraph.init(root, { index: true });
    try {
      const targets = (name: string, file: string, kind: string) => {
        const source = cg.getNodesInFile(file).find((n) => n.name === name)!;
        return cg.getOutgoingEdges(source.id).filter((e) => e.kind === kind)
          .map((e) => cg.getNode(e.target)).map((n) => `${n!.name}@${n!.filePath.replace(/\\/g, '/')}`);
      };
      expect(targets('direct', 'app.py', 'calls')).toContain('echo@pkg/utils.py');
      expect(targets('construct', 'app.py', 'instantiates')).toContain('Path@pkg/types.py');
      expect(targets('qualified', 'app.py', 'calls')).toContain('echo@pkg/utils.py');
      expect(targets('call_alias', 'alias.py', 'calls')).toContain('echo@pkg/utils.py');
      expect(targets('unbound_package', 'alias.py', 'calls')).not.toContain('echo@pkg/utils.py');
      expect(targets('repeated', 'repeat.py', 'calls')).toContain('echo@pkg/utils.py');
      expect(targets('shadow', 'shadow.py', 'calls')).not.toContain('echo@pkg/utils.py');
      expect(targets('rebound', 'rebound.py', 'calls')).not.toContain('echo@pkg/utils.py');
      expect(targets('assigned', 'assigned.py', 'calls')).not.toContain('echo@pkg/utils.py');
      expect(targets('defined', 'defined.py', 'calls')).not.toContain('echo@pkg/utils.py');
      expect(targets('read', 'global_write.py', 'calls')).not.toContain('echo@pkg/utils.py');
      expect(targets('star', 'star.py', 'calls')).not.toContain('echo@pkg/utils.py');
      expect(targets('dynamic', 'dynamic.py', 'calls')).not.toContain('echo@pkg/utils.py');

      // Sync must reconsider a root when the file gains or loses a competing binding.
      fs.writeFileSync(path.join(root, 'app.py'), files['app.py']! + '\npkg = None\n');
      await cg.sync();
      expect(targets('direct', 'app.py', 'calls')).not.toContain('echo@pkg/utils.py');
      fs.writeFileSync(path.join(root, 'app.py'), files['app.py']!);
      await cg.sync();
      expect(targets('direct', 'app.py', 'calls')).toContain('echo@pkg/utils.py');
    } finally {
      cg.destroy();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});
