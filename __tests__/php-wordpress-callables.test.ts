/**
 * WordPress registry calls name their callback as a string:
 * `add_action('init', 'boot')`, `add_submenu_page(..., 'render')`. The string
 * at the callable's position becomes a function reference; every other string
 * argument, the hook name above all, stays a plain string. `function_exists`
 * joins the core callable-taking functions.
 *
 * Run once with the native kernel and once with CODEGRAPH_KERNEL=0, so both
 * walkers are held to the same answers.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { CodeGraph } from '../src';

describe('PHP WordPress string callables', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'php-wp-callables-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const write = (rel: string, body: string) => {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  };

  /** Every non-`contains` edge into a function or method, as `<source-name> -> <target-name>`. */
  const load = async (): Promise<string[]> => {
    const cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();
    const db = (cg as any).db.db;
    const rows: { src: string; tgt: string }[] = db
      .prepare(
        `SELECT s.name src, t.name tgt
         FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
         WHERE e.kind <> 'contains' AND t.kind IN ('function', 'method')`,
      )
      .all();
    cg.close?.();
    return rows.map((r) => `${r.src} -> ${r.tgt}`);
  };

  const targets = `<?php
function wpcb_boot() {}
function wpcb_filter($v) { return $v; }
function wpcb_render() {}
function wpcb_exists() {}
function init() {}
class Wpcb_Admin { public static function page() {} }
`;

  it('links a callback registered inside a function', async () => {
    // Mutation: drop add_action from PHP_WP_CALLABLE_ARG / wp_callable_arg.
    write('targets.php', targets);
    write('setup.php', `<?php
function wpcb_setup() { add_action('init', 'wpcb_boot'); }
`);
    expect(await load()).toContain('wpcb_setup -> wpcb_boot');
  });

  it('links a callback registered at file level', async () => {
    // Mutation: as above. A plugin's main file registers its hooks at top level.
    write('targets.php', targets);
    write('plugin.php', `<?php
add_filter('the_content', 'wpcb_filter', 20);
`);
    expect(await load()).toContain('plugin.php -> wpcb_filter');
  });

  it('never reads the hook name as a function', async () => {
    // Mutation: accept any string argument (drop the position check). A
    // function named `init` exists, so the hook name would bind to it.
    write('targets.php', targets);
    write('setup.php', `<?php
function wpcb_setup() { add_action('init', 'wpcb_boot'); }
`);
    const edges = await load();
    expect(edges).toContain('wpcb_setup -> wpcb_boot');
    expect(edges).not.toContain('wpcb_setup -> init');
  });

  it('reads the callable position per function', async () => {
    // Mutation: give add_submenu_page the hook functions' position 1.
    write('targets.php', targets);
    write('menu.php', `<?php
function wpcb_menu() {
  add_submenu_page('tools.php', 'wpcb_boot', 'Menu', 'manage_options', 'slug', 'wpcb_render');
}
`);
    const edges = await load();
    expect(edges).toContain('wpcb_menu -> wpcb_render');
    expect(edges).not.toContain('wpcb_menu -> wpcb_boot');
  });

  it('links a callback through a fully-qualified call', async () => {
    // Mutation: drop the leading-backslash strip.
    write('targets.php', targets);
    write('ns.php', `<?php
namespace Wpcb\\Plugin;
function wpcb_ns_setup() { \\add_action('init', 'wpcb_boot'); }
`);
    expect(await load()).toContain('wpcb_ns_setup -> wpcb_boot');
  });

  it("links a 'Class::method' callback", async () => {
    // Mutation: as the first case — the qualified string shape rides along.
    write('targets.php', targets);
    write('setup.php', `<?php
function wpcb_admin_setup() { add_action('admin_menu', 'Wpcb_Admin::page'); }
`);
    expect(await load()).toContain('wpcb_admin_setup -> page');
  });

  it('links the name function_exists checks', async () => {
    // Mutation: drop function_exists from PHP_CALLABLE_HOFS / is_php_callable_hof.
    write('targets.php', targets);
    write('guard.php', `<?php
function wpcb_guard() { if (function_exists('wpcb_exists')) { wpcb_render(); } }
`);
    expect(await load()).toContain('wpcb_guard -> wpcb_exists');
  });

  it('ignores a WordPress call written as a method', async () => {
    // Negative control, green before this change too: it guards a future
    // resolver that starts reading method names, not today's code.
    write('targets.php', targets);
    write('obj.php', `<?php
function wpcb_obj($o) { $o->add_action('init', 'wpcb_boot'); }
`);
    expect(await load()).not.toContain('wpcb_obj -> wpcb_boot');
  });

  it('never reads a hook name moved to the callable position by named arguments', async () => {
    // Mutation: drop the named-argument check in both walkers.
    write('targets.php', targets);
    write('named.php', `<?php
function wpcb_named() { add_action(callback: 'wpcb_boot', hook_name: 'init'); }
`);
    expect(await load()).not.toContain('wpcb_named -> init');
  });

  it('counts positions past a comment in the argument list', async () => {
    // Mutation: count every named child of the arguments, comments included.
    write('targets.php', targets);
    write('comment.php', `<?php
function wpcb_commented() { add_action(/* hook */ 'init', 'wpcb_boot'); }
`);
    const edges = await load();
    expect(edges).toContain('wpcb_commented -> wpcb_boot');
    expect(edges).not.toContain('wpcb_commented -> init');
  });

  it('reads no fragment of an interpolated or escaped string', async () => {
    // Mutation: return the first string_content of a multi-part string.
    write('targets.php', targets + `function _boot() {}
function My() {}
`);
    write('parts.php', `<?php
function wpcb_parts($p) {
  add_action('wp', "{$p}_boot");
  add_action('wp', 'My\\\\Ns\\\\boot');
}
`);
    const edges = await load();
    expect(edges).not.toContain('wpcb_parts -> _boot');
    expect(edges).not.toContain('wpcb_parts -> My');
  });

  it('links a fully-qualified core callable call', async () => {
    // Mutation: drop the leading-backslash strip at the core-list check.
    write('targets.php', targets);
    write('guard.php', `<?php
namespace Wpcb\\Plugin;
function wpcb_ns_guard() { return \\function_exists('wpcb_exists'); }
`);
    expect(await load()).toContain('wpcb_ns_guard -> wpcb_exists');
  });
});
