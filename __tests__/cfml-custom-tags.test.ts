/**
 * CFML custom tags (#3816). `<cfmodule template="x.cfm">` and `<cf_x>` run
 * another template, and neither linked to it, so a tag used by 32 pages had
 * no dependents. `<cfmodule>`'s template is a path, read as `<cfinclude>`'s
 * is. `<cf_x>` is the `x.cfm` beside the calling file, or else one in a
 * custom tag folder, which only the server's settings name.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';

let dir = '';
let cg: CodeGraph;

const files: Record<string, string> = {
  'app/page.cfm': `<cf_greet name="World">
<cf_near>
<cfmodule template="parts/row.cfm" id="1">
<cfmodule template="/app/parts/cell.cfm"/>
`,
  // In a function, in control flow, with a body holding a call and another tag.
  'app/report.cfc': `<cfcomponent>
\t<cffunction name="helper"><cfreturn 1></cffunction>
\t<cffunction name="render">
\t\t<cfif arguments.full>
\t\t\t<CF_Near a="1"><cfset x = helper()><cf_greet /></CF_Near>
\t\t</cfif>
\t</cffunction>
\t<cffunction name="other">
\t\t<cfmodule template="#variables.view#">
\t\t<cfmodule name="tags.greet">
\t\t<cf_twice>
\t\t<cf_missing>
\t\t<cf_report>
\t</cffunction>
</cfcomponent>
`,
  'app/near.cfm': `<cfset x = 1>\n`,
  'other/near.cfm': `<cfset x = 1>\n`,
  // Its own name: a tag never links to the file that calls it.
  'app/self.cfm': `<cf_self>\n`,
  // An include of a bare name is still matched as one.
  'app/inc.cfm': `<cfinclude template="twice.cfm">\n`,
  'app/inline.cfm': `<cf_near><cfscript>include "twice.cfm";</cfscript>\n`,
  'app/parts/row.cfm': `<cfset x = 1>\n`,
  'app/parts/cell.cfm': `<cfset x = 1>\n`,
  'CustomTags/greet.cfm': `<cfoutput>#attributes.name#</cfoutput>\n`,
  // Two files of a name, neither beside the caller.
  'CustomTags/a/twice.cfm': `<cfset x = 1>\n`,
  'CustomTags/b/twice.cfm': `<cfset x = 1>\n`,
};

const write = (rel: string, body: string): void => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), body);
};

const targets = (from: string, kind = 'imports'): string[] =>
  (cg as any).db.db
    .prepare(
      `SELECT DISTINCT t.qualified_name q, t.file_path f, t.kind k FROM edges e
         JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
        WHERE e.kind = ? AND s.qualified_name = ?`
    )
    .all(kind, from)
    .map((r: any) => (r.k === 'file' ? r.f : r.q))
    .sort();

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfml-custom-tags-'));
  for (const [rel, body] of Object.entries(files)) write(rel, body);
  cg = await CodeGraph.init(dir, { silent: true });
  await cg.indexAll();
});

afterAll(() => {
  cg?.close?.();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

describe('CFML custom tags (#3816)', () => {
  it('links <cfmodule template="…"> and <cf_name> in a template to the files they run', () => {
    expect(targets('app/page.cfm')).toEqual(['CustomTags/greet.cfm', 'app/near.cfm', 'app/parts/cell.cfm', 'app/parts/row.cfm']);
  });

  it('links a tag in a function from that function, and still reads its body', () => {
    expect(targets('report::render')).toEqual(['CustomTags/greet.cfm', 'app/near.cfm']);
    expect(targets('report::render', 'calls')).toEqual(['report::helper']);
  });

  it('guesses at no file: a runtime path, a module by name, an ambiguous or unknown tag, the caller itself', () => {
    expect(targets('report::other')).toEqual([]);
    expect(targets('app/self.cfm')).toEqual([]);
  });

  it('leaves an include of the same bare name as it was', () => {
    expect(targets('app/inc.cfm')).toHaveLength(1);
    // A script's first line counts its columns from the script, so this one is read at the tag's.
    expect(targets('app/inline.cfm')).toHaveLength(2);
  });

  it('links a tag once a sync adds its file', async () => {
    write('CustomTags/missing.cfm', `<cfset x = 1>\n`);
    await cg.sync();
    expect(targets('report::other')).toEqual(['CustomTags/missing.cfm']);
  });
});
