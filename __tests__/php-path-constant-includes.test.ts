/**
 * A WordPress include built from a path constant, `require_once MY_PATH .
 * 'includes/a.php'` where some file declares `define('MY_PATH',
 * plugin_dir_path(__FILE__))`, links the file the constant's folder and the
 * appended path name, from any file of the project. A constant built from
 * another (`define('MOD', MY_PATH . 'mod/')`) follows it. Every definition of
 * the constant that can be read must agree on one folder; a definition built
 * at run time is skipped. A theme's `get_stylesheet_directory()` (and
 * WordPress's `STYLESHEETPATH`) is the folder of the nearest `style.css` with
 * a `Theme Name:` header; `get_template_directory()` (`TEMPLATEPATH`) is the
 * same folder only when that theme is not a child theme, whose parent lies
 * outside the project.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

let root = '';
let cg: CodeGraph | undefined;

afterEach(() => {
  cg?.close();
  cg = undefined;
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

async function index(files: Record<string, string>): Promise<CodeGraph> {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-php-const-include-'));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  cg = await CodeGraph.init(root, { index: true });
  return cg;
}

/** The files anything in `file` imports, sorted. */
function importsOf(graph: CodeGraph, file: string): string[] {
  const out = new Set<string>();
  for (const node of graph.getNodesInFile(file)) {
    for (const e of graph.getOutgoingEdges(node.id)) {
      const t = graph.getNode(e.target);
      if (e.kind === 'imports' && t?.kind === 'file') out.add(t.filePath);
    }
  }
  return [...out].sort();
}

const fn = (name: string) => `<?php\nfunction ${name}() {}\n`;
const php = (...lines: string[]) => ['<?php', ...lines, ''].join('\n');

describe('PHP includes built from a path constant', () => {
  it('links through a plugin path constant, from the defining file and from others', async () => {
    const graph = await index({
      'plugin/my-plugin.php': php(
        "define('MP_PATH', plugin_dir_path(__FILE__));",
        "define('MP_MOD', MP_PATH . 'modules/');",
        "require_once MP_PATH . 'includes/a.php';",
        "require_once MP_MOD . 'm.php';",
        "require_once(MP_PATH . 'includes' . DIRECTORY_SEPARATOR . 'c.php');",
      ),
      'plugin/includes/a.php': php("require_once MP_PATH . 'includes/b.php';", 'function a_fn() {}'),
      'plugin/includes/b.php': fn('b_fn'),
      'plugin/includes/c.php': fn('c_fn'),
      'plugin/modules/m.php': fn('m_fn'),
      // A test bootstrap that agrees, and one built at run time (skipped).
      'plugin/tests/bootstrap.php': php("define('MP_PATH', dirname(__DIR__) . '/');", "define('MP_PATH', $root . '/');"),
    });
    expect(importsOf(graph, 'plugin/my-plugin.php')).toEqual(['plugin/includes/a.php', 'plugin/includes/c.php', 'plugin/modules/m.php']);
    expect(importsOf(graph, 'plugin/includes/a.php')).toEqual(['plugin/includes/b.php']);
  });

  it('links nothing when readable definitions disagree, the file is missing, or the path is glued wrong', async () => {
    const graph = await index({
      'p/one.php': php("define('CX', __DIR__ . '/one/');", "define('ND', __DIR__);"),
      'p/sub/two.php': php("define('CX', dirname(__DIR__) . '/two/');"),
      'p/main.php': php(
        "require CX . 'g.php';",
        "require ND . 'one/f.php';",
        "require ND . '/one/f.php';",
        "require CX_UNDEFINED . 'one/f.php';",
      ),
      'p/one/f.php': fn('f1'),
      'p/two/f.php': fn('f2'),
      'p/one/g.php': fn('g1'),
      'p/two/g.php': fn('g2'),
      'p/inc.php': php("define('IP', __DIR__ . '/');", "require IP . 'missing.php';", "require IP . 'one/f';"),
    });
    // CX: two folders. ND: no slash between folder and 'one/f.php'. Only ND . '/one/f.php' names a file.
    expect(importsOf(graph, 'p/main.php')).toEqual(['p/one/f.php']);
    // A missing file, and no extension added.
    expect(importsOf(graph, 'p/inc.php')).toEqual([]);
  });

  it('places a theme include under the theme folder, and a child theme\'s template folder nowhere', async () => {
    const graph = await index({
      'child/style.css': '/*\nTheme Name: Child\nTemplate: parent\n*/\n',
      'child/functions.php': php(
        "require get_stylesheet_directory() . '/inc/x.php';",
        "require get_template_directory() . '/inc/y.php';",
      ),
      'child/inc/x.php': fn('x_fn'),
      'child/inc/y.php': fn('y_fn'),
      'solo/style.css': '/*\nTheme Name: Solo\n*/\n',
      'solo/functions.php': php(
        "require_once get_template_directory() . '/inc/t.php';",
        "require_once STYLESHEETPATH . '/inc/s.php';",
      ),
      'solo/inc/t.php': fn('t_fn'),
      'solo/inc/s.php': fn('s_fn'),
      // A style.css with no theme header is no theme.
      'solo/assets/style.css': 'body {}\n',
      'solo/assets/load.php': php("require get_stylesheet_directory() . '/inc/s.php';"),
    });
    expect(importsOf(graph, 'child/functions.php')).toEqual(['child/inc/x.php']);
    expect(importsOf(graph, 'solo/functions.php')).toEqual(['solo/inc/s.php', 'solo/inc/t.php']);
    expect(importsOf(graph, 'solo/assets/load.php')).toEqual(['solo/inc/s.php']);
  });

  it('reads more value forms, and skips a commented-out or cyclic definition', async () => {
    const graph = await index({
      'app/deep/inner/boot.php': php(
        "define('UP2', dirname(__DIR__, 2) . '/');",
        "define('ROOTED', dirname(__FILE__, 3) . '/') or die;",
        'define("DQ_LIB", ROOTED . "lib/");',
        "// define('UP2', '/elsewhere/');",
        "/* define('ROOTED', '/elsewhere/'); */",
        "define('CYC_A', CYC_B . 'a/');",
        "define('CYC_B', CYC_A . 'b/');",
      ),
      'app/main.php': php(
        "require UP2 . 'lib/a.php';",
        "require ROOTED . 'lib/b.php';",
        "require CYC_A . 'lib/a.php';",
        "require DQ_LIB . 'c.php';",
      ),
      'app/lib/a.php': fn('a_fn'),
      'app/lib/b.php': fn('b_fn'),
      'app/lib/c.php': fn('c_fn'),
      // An empty Template: line is no parent theme.
      'theme/style.css': '/*\nTheme Name: T\nTemplate:\nVersion: 1\n*/\n',
      'theme/functions.php': php("require get_template_directory() . '/inc/t.php';"),
      'theme/inc/t.php': fn('t_fn'),
    });
    expect(importsOf(graph, 'app/main.php')).toEqual(['app/lib/a.php', 'app/lib/b.php', 'app/lib/c.php']);
    expect(importsOf(graph, 'theme/functions.php')).toEqual(['theme/inc/t.php']);
  });

  it('writes no include for a call with arguments, a lower-case name, a folder, or a WordPress core constant', async () => {
    const graph = await index({
      'style.css': '/*\nTheme Name: T\n*/\n',
      'functions.php': php(
        "define('MP', __DIR__ . '/');",
        "define('lower_mp', __DIR__ . '/');",
        "require get_stylesheet_directory('x') . '/inc/a.php';",
        "require lower_mp . 'inc/a.php';",
        "require MP . 'inc/';",
        "require ABSPATH . 'inc/a.php';",
        "require \\GET_STYLESHEET_DIRECTORY() . '/inc/b.php';",
      ),
      'inc/a.php': fn('a_fn'),
      'inc/b.php': fn('b_fn'),
    });
    expect(importsOf(graph, 'functions.php')).toEqual(['inc/b.php']);
    const names = graph.getNodesInFile('functions.php').filter((n) => n.kind === 'import').map((n) => n.name);
    expect(names).toEqual(["constant('STYLESHEETPATH')/inc/b.php"]);
  });
});
