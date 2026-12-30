/**
 * Slint extraction tests.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';
import { extractFromSource } from '../src/extraction';
import { extractImportMappings, extractReExports } from '../src/resolution/import-resolver';
import {
  detectLanguage,
  getSupportedLanguages,
  initGrammars,
  isLanguageSupported,
  isSourceFile,
  loadGrammarsForLanguages,
} from '../src/extraction/grammars';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['slint']);
});

describe('Slint Extraction', () => {
  describe('Language detection', () => {
    it('should detect Slint files', () => {
      expect(detectLanguage('ui/main.slint')).toBe('slint');
      expect(isSourceFile('ui/main.slint')).toBe(true);
    });

    it('should report Slint as supported', () => {
      expect(isLanguageSupported('slint')).toBe(true);
      expect(getSupportedLanguages()).toContain('slint');
    });
  });

  it('extracts components, globals, interfaces, structs, enums, members, and imports', () => {
    const code = `
import { Button, VerticalBox } from "std-widgets.slint";

export struct Person {
    name: string,
    age: int,
}

export enum Mode {
    Light,
    Dark,
}

global AppState {
    in-out property <int> counter: 0;
    callback increment(int);

    public function bump(delta: int, scale: int) -> int {
        counter += delta;
        return counter;
    }
}

export interface Greeter {
    callback greet(string) -> string;
    function reset();
}

export component MainWindow inherits Window {
    implement Greeter <=> self;
    in property <string> title: "Demo";
    out property <int> doubled: AppState.counter * 2;
    callback accepted(string);

    function handle-click(name: string) {
        AppState.bump(1, 1);
        accepted(name);
    }

    VerticalBox {
        Button {
            text: title;
            clicked => {
                root.handle-click("world");
            }
        }
    }
}
`;
    const result = extractFromSource('ui/main.slint', code);
    const byName = new Map(result.nodes.map((n) => [`${n.kind}:${n.name}`, n]));

    expect(byName.get('import:std-widgets.slint')?.signature).toContain('Button');
    expect(byName.get('struct:Person')?.isExported).toBe(true);
    expect(byName.get('field:name')?.qualifiedName).toBe('Person::name');
    expect(byName.get('enum:Mode')?.isExported).toBe(true);
    expect(byName.get('enum_member:Light')?.qualifiedName).toBe('Mode::Light');
    expect(byName.get('class:AppState')?.language).toBe('slint');
    expect(byName.get('property:counter')?.qualifiedName).toBe('AppState::counter');
    expect(byName.get('method:bump')?.signature).toBe('(delta: int, scale: int) -> int');
    expect(byName.get('interface:Greeter')?.isExported).toBe(true);
    expect(byName.get('method:greet')?.qualifiedName).toBe('Greeter::greet');
    expect(byName.get('component:MainWindow')?.isExported).toBe(true);
    expect(byName.get('property:title')?.qualifiedName).toBe('MainWindow::title');
    expect(byName.get('method:handle-click')?.qualifiedName).toBe('MainWindow::handle-click');
  });

  it('records Slint inheritance, implemented interfaces, child components, and calls', () => {
    const code = `
interface Greeter {
    callback greet(string);
}

export component MainWindow inherits Window {
    implement Greeter <=> self;
    callback accepted(string);

    function handle-click(name: string) {
        accepted(name);
    }

    Button {
        clicked => {
            root.handle-click("world");
        }
    }
}
`;
    const result = extractFromSource('ui/main.slint', code);
    const main = result.nodes.find((n) => n.kind === 'component' && n.name === 'MainWindow');
    const handler = result.nodes.find((n) => n.kind === 'method' && n.name === 'handle-click');
    expect(main).toBeDefined();
    expect(handler).toBeDefined();

    expect(result.unresolvedReferences).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ fromNodeId: main?.id, referenceKind: 'extends', referenceName: 'Window' }),
        expect.objectContaining({ fromNodeId: main?.id, referenceKind: 'implements', referenceName: 'Greeter' }),
        expect.objectContaining({ fromNodeId: main?.id, referenceKind: 'references', referenceName: 'Button' }),
        expect.objectContaining({ fromNodeId: main?.id, referenceKind: 'calls', referenceName: 'root.handle-click' }),
        expect.objectContaining({ fromNodeId: handler?.id, referenceKind: 'calls', referenceName: 'accepted' }),
      ])
    );
  });

  it('records Slint re-export barrels as import dependencies', () => {
    const code = `
export { AboutPage } from "about_page.slint";
export { TableViewPage, TableViewPageAdapter } from "table_view_page.slint";
`;
    const result = extractFromSource('ui/pages/pages.slint', code);
    const file = result.nodes.find((n) => n.kind === 'file' && n.name === 'pages.slint');
    expect(file).toBeDefined();

    expect(result.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'import',
          name: 'about_page.slint',
          signature: 'export { AboutPage } from "about_page.slint";',
        }),
        expect.objectContaining({
          kind: 'import',
          name: 'table_view_page.slint',
          signature: 'export { TableViewPage, TableViewPageAdapter } from "table_view_page.slint";',
        }),
      ])
    );
    expect(result.unresolvedReferences).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ fromNodeId: file?.id, referenceKind: 'imports', referenceName: 'AboutPage' }),
        expect.objectContaining({ fromNodeId: file?.id, referenceKind: 'imports', referenceName: 'TableViewPage' }),
        expect.objectContaining({ fromNodeId: file?.id, referenceKind: 'imports', referenceName: 'TableViewPageAdapter' }),
      ])
    );
  });
  it('handles modern interface forwarding and legacy component inheritance', () => {
    const result = extractFromSource('ui/forward.slint', `
/* outer /* inner */ outer */
interface Contract { callback done(); }
component Child inherits Rectangle {
    implement Contract <=> self;
    callback done();
}
Legacy := Rectangle {}
export component Parent inherits Legacy {
    implement Contract <=> child;
    child := Child {}
}
`);
    const parent = result.nodes.find((n) => n.kind === 'component' && n.name === 'Parent')!;
    const child = result.nodes.find((n) => n.kind === 'component' && n.name === 'Child')!;
    const legacy = result.nodes.find((n) => n.kind === 'component' && n.name === 'Legacy')!;
    expect(parent).toBeDefined();
    expect(child).toBeDefined();
    expect(legacy).toBeDefined();
    expect(result.unresolvedReferences).toEqual(expect.arrayContaining([
      expect.objectContaining({ fromNodeId: parent.id, referenceKind: 'implements', referenceName: 'Contract' }),
      expect.objectContaining({ fromNodeId: child.id, referenceKind: 'implements', referenceName: 'Contract' }),
      expect.objectContaining({ fromNodeId: legacy.id, referenceKind: 'extends', referenceName: 'Rectangle' }),
      expect.objectContaining({ fromNodeId: parent.id, referenceKind: 'extends', referenceName: 'Legacy' }),
    ]));
    expect(result.unresolvedReferences.filter((r) => r.referenceKind === 'implements').map((r) => r.referenceName)).toEqual(['Contract', 'Contract']);
  });

  it('indexes a gallery-style barrel and resolves target symbol edges in SQLite', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-slint-barrel-'));
    let graph: CodeGraph | undefined;
    try {
      const write = (file: string, content: string) => {
        const filename = path.join(dir, file);
        fs.mkdirSync(path.dirname(filename), { recursive: true });
        fs.writeFileSync(filename, content);
      };
      write('ui/pages/pages.slint', 'export { AboutPage } from "about_page.slint";\nexport { TableViewPage, TableViewPageAdapter } from "table_view_page.slint";\n');
      write('ui/pages/about_page.slint', 'export component AboutPage inherits Rectangle {}');
      write('ui/pages/table_view_page.slint', 'export component TableViewPage inherits Rectangle {}\nexport global TableViewPageAdapter { in property <int> count: 0; }');
      graph = await CodeGraph.init(dir, { index: true });
      const file = graph.getNodesInFile('ui/pages/pages.slint').find((n) => n.kind === 'file');
      expect(file).toBeDefined();
      const targets = graph.getOutgoingEdges(file!.id)
        .filter((edge) => edge.kind === 'imports')
        .map((edge) => graph!.getNode(edge.target))
        .map((target) => [target?.name, target?.filePath]);
      expect(targets).toEqual(expect.arrayContaining([
        ['AboutPage', 'ui/pages/about_page.slint'],
        ['TableViewPage', 'ui/pages/table_view_page.slint'],
        ['TableViewPageAdapter', 'ui/pages/table_view_page.slint'],
      ]));
    } finally {
      graph?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);


  it('resolves qualified and bare calls and executable property bindings to exact owners', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-slint-calls-'));
    let graph: CodeGraph | undefined;
    const code = `
global AppState {
    public function bump(v: int) -> int { return v; }
}
export component Main inherits Rectangle {
    out property <int> total: compute();
    out property <int> block: { return compute(); }
    in property <int> declaration;
    function compute() -> int { return AppState.bump(bump()); }
    function bump() -> int { return 1; }
    function root-call() -> int { return root.bump(); }
    function missing-call() -> int { return missing.bump(); }
}
`;
    try {
      fs.writeFileSync(path.join(dir, 'main.slint'), code);
      graph = await CodeGraph.init(dir, { index: true });
      const nodes = graph.getNodesInFile('main.slint');
      const calls = (name: string) => {
        const node = nodes.find((n) => n.qualifiedName === name)!;
        expect(node).toBeDefined();
        return graph!.getOutgoingEdges(node.id).filter((e) => e.kind === 'calls')
          .map((e) => graph!.getNode(e.target)?.qualifiedName).sort();
      };
      expect.soft(calls('Main::compute')).toEqual(['AppState::bump', 'Main::bump']);
      expect.soft(calls('Main::total')).toEqual(['Main::compute']);
      expect.soft(calls('Main::block')).toEqual(['Main::compute']);
      expect.soft(calls('Main::declaration')).toEqual([]);
      expect.soft(calls('Main::root-call')).toEqual(['Main::bump']);
      expect.soft(calls('Main::missing-call')).toEqual([]);
    } finally {
      graph?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('resolves relative aliased imports and re-exports without choosing namesakes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-slint-alias-'));
    let graph: CodeGraph | undefined;
    try {
      const write = (file: string, content: string) => {
        const filename = path.join(dir, file);
        fs.mkdirSync(path.dirname(filename), { recursive: true });
        fs.writeFileSync(filename, content);
      };
      write('ui/widgets.slint', 'export component WidgetButton inherits Rectangle {}\nexport global Settings { public function bump() -> int { return 2; } }');
      write('other/widgets.slint', 'export component WidgetButton inherits Rectangle {}');
      write('ui/barrel.slint', 'export { WidgetButton as PublicButton } from "widgets.slint";');
      write('ui/local.slint', 'import { WidgetButton as Local } from "./widgets.slint";\nexport { Local as FurtherButton };');
      write('ui/direct.slint', 'import { WidgetButton as DirectButton, Settings as State } from "widgets.slint";\nexport component Direct inherits DirectButton { function bump() -> int { return 1; } function run() -> int { return State.bump(); } }');
      write('ui/further.slint', 'import { FurtherButton } from "local.slint";\nexport component Further inherits FurtherButton {}');
      write('ui/screens/main.slint', 'import { PublicButton as LocalButton } from "../barrel.slint";\nexport component Screen inherits LocalButton {}');
      graph = await CodeGraph.init(dir, { index: true });
      const screen = graph.getNodesInFile('ui/screens/main.slint').find((n) => n.kind === 'component')!;
      const targets = graph.getOutgoingEdges(screen.id).filter((e) => e.kind === 'extends')
        .map((e) => graph!.getNode(e.target)?.filePath);
      expect(targets).toEqual(['ui/widgets.slint']);
      for (const file of ['ui/direct.slint', 'ui/further.slint']) {
        const component = graph.getNodesInFile(file).find((n) => n.kind === 'component')!;
        expect(graph.getOutgoingEdges(component.id).filter((e) => e.kind === 'extends')
          .map((e) => graph!.getNode(e.target)?.filePath)).toEqual(['ui/widgets.slint']);
      }
      const run = graph.getNodesInFile('ui/direct.slint').find((n) => n.qualifiedName === 'Direct::run')!;
      expect(graph.getOutgoingEdges(run.id).filter((e) => e.kind === 'calls')
        .map((e) => graph!.getNode(e.target)?.qualifiedName)).toEqual(['Settings::bump']);
      const barrel = graph.getNodesInFile('ui/barrel.slint').find((n) => n.kind === 'file')!;
      expect(graph.getOutgoingEdges(barrel.id).filter((e) => e.kind === 'imports')
        .map((e) => graph!.getNode(e.target)?.filePath)).toContain('ui/widgets.slint');
    } finally {
      graph?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('maps hyphenated bindings and skips nested comments and strings', () => {
    const code = `
/* outer /* nested import { Nope } from "wrong.slint"; */ still comment */
import { Original-Name as Renamed, Other, } from "widgets.slint";
export { Renamed as Public-Name };
export { Direct as Routed } from "./barrel.slint";
component Main inherits Rectangle {
    in property <string> text: "import { Fake } from \\"wrong.slint\\";";
}
`;
    expect(extractImportMappings('main.slint', code, 'slint')).toEqual([
      { localName: 'Renamed', exportedName: 'Original-Name', source: 'widgets.slint', isDefault: false, isNamespace: false },
      { localName: 'Other', exportedName: 'Other', source: 'widgets.slint', isDefault: false, isNamespace: false },
    ]);
    expect(extractReExports(code, 'slint')).toEqual([
      { kind: 'named', originalName: 'Renamed', exportedName: 'Public-Name', source: '' },
      { kind: 'named', originalName: 'Direct', exportedName: 'Routed', source: './barrel.slint' },
    ]);
  });

});
