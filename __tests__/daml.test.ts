/**
 * Daml extraction, on the vendored tree-sitter-daml grammar. What Daml shares
 * with Haskell is covered in haskell.test.ts; this file holds the contract
 * model and that the shared hooks still run on Daml's grammar.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { extractFromSource } from '../src/extraction';
import { detectLanguage, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['daml']);
});

describe('Daml Extraction', () => {
  const template = `
module B where

template Widget with
    owner : Party
    size : Int
  where
    signatory owner
    observer owner
    choice Resize : ContractId Widget
      with newSize : Int
      controller owner
      do create this with size = newSize
`;

  it('detects .daml as daml', () => {
    expect(detectLanguage('daml/Trade.daml')).toBe('daml');
  });

  it('models a template as a struct owning its payload\'s fields and its choices, whose arguments are their signature', () => {
    const result = extractFromSource('B.daml', `${template}\ndata Rec = Rec with label : Text\n`);
    expect(result.nodes.filter((n) => ['struct', 'field', 'method'].includes(n.kind)).map((n) => [n.qualifiedName, n.signature ?? null]))
      .toEqual([
        ['B::Widget', null],
        ['B::Widget::owner', 'Party'],
        ['B::Widget::size', 'Int'],
        ['B::Widget::Resize', '(newSize : Int) -> ContractId Widget'],
        ['B::Rec', 'data Rec = Rec with label : Text'],
        ['B::Rec::label', 'Text'],
      ]);
  });

  it('reads a choice body as its code, and an exercised choice as a call to it', () => {
    const code = `
module B where

import Settlement qualified as Batch

template Auction with
    provider : Party
  where
    signatory provider
    choice Process : ()
      with batchCid : ContractId Batch.Batch
      controller provider
      do
        prepare
        allocate batchCid
        exercise batchCid Batch.Settle with actors = provider
        forA_ [batchCid] (\`exercise\` Batch.Retry with actors = provider)
        exerciseByKey @Batch.Batch provider (Batch.Cancel with reason = "late")
        exercise batchCid Archive
        price <- exercisePrice Call
        pure (Some batchCid)
`;
    const result = extractFromSource('B.daml', code);
    const process = result.nodes.find((n) => n.name === 'Process')!;
    const calls = result.unresolvedReferences
      .filter((r) => r.fromNodeId === process.id && r.referenceKind === 'calls')
      .map((r) => r.referenceName);
    // The choice's own calls, and each exercised choice -- bare, heading a
    // \`with\` record, in parens, or in an \`exercise\` section.
    // A constructor nothing exercises is a value, not a call: `exercisePrice` is a project function.
    expect(calls).toEqual([
      'prepare', 'allocate', 'exercise', 'Batch.Settle', 'forA_', 'Batch.Retry', 'exerciseByKey', 'Batch.Cancel',
      'exercise', 'Archive', 'exercisePrice', 'pure',
    ]);
  });

  describe('once resolved', () => {
    let dir: string;
    let cg: CodeGraph | undefined;

    afterEach(() => {
      cg?.destroy();
      cg = undefined;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });

    it('links each party to its own template\'s field when templates share the name', async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-daml-'));
      const holding = (name: string, choice: string) =>
        `template ${name} with\n    owner : Party\n  where\n    signatory owner\n    choice ${choice} : ()\n      controller owner\n      do pure ()\n\n`;
      fs.writeFileSync(path.join(dir, 'A.daml'), 'module A where\n\n' + holding('Alpha', 'Ping') + holding('Beta', 'Pong'));
      cg = await CodeGraph.init(dir, { index: true });
      cg.resolveReferences();
      const owner = (from: string) => {
        const source = cg!.getNodesByName(from)[0]!;
        const edge = cg!.getOutgoingEdges(source.id).find((e) => e.kind === 'references');
        return edge && cg!.getNode(edge.target)?.qualifiedName;
      };
      expect(owner('Alpha')).toBe('A::Alpha::owner');
      expect(owner('Ping')).toBe('A::Alpha::owner');
      expect(owner('Beta')).toBe('A::Beta::owner');
      expect(owner('Pong')).toBe('A::Beta::owner');
    });

    it('runs an interface method through each template\'s interface instance', async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-daml-'));
      fs.mkdirSync(path.join(dir, 'Settlement'));
      fs.writeFileSync(path.join(dir, 'Settlement', 'Batch.daml'),
        'module Settlement.Batch where\n\ntype I = Batch\n\ninterface Batch where\n' +
        '  settle : Party -> Update ()\n  choice Settle : ()\n    with actor : Party\n    controller actor\n' +
        '    do settle this actor\n');
      fs.writeFileSync(path.join(dir, 'Settlement', 'Impl.daml'),
        'module Settlement.Impl where\n\nimport Settlement.Batch qualified as Batch\n\ntemplate Batch with\n' +
        '    owner : Party\n  where\n    signatory owner\n    interface instance Batch.I for Batch where\n' +
        '      settle actor = pure ()\n');
      cg = await CodeGraph.init(dir, { index: true });
      cg.resolveReferences();
      const out = (qualifiedName: string, kind: string) => {
        const from = cg!.getNodesByQualifiedName(qualifiedName)[0]!;
        return cg!.getOutgoingEdges(from.id).filter((e) => e.kind === kind).map((e) => cg!.getNode(e.target)!.qualifiedName);
      };
      const instance = 'Settlement.Impl::Batch::Batch.I for Batch';
      // `Batch.I` is the synonym `type I = Batch`: the instance implements the interface.
      expect(out(instance, 'implements')).toEqual(['Settlement.Batch::Batch']);
      expect(out('Settlement.Batch::Batch::Settle', 'calls')).toEqual(['Settlement.Batch::Batch::settle']);
      expect(out('Settlement.Batch::Batch::settle', 'calls')).toEqual([`${instance}::settle`]);
    });

    it('links a controller to its template\'s field, never a choice argument to another template\'s', async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-daml-'));
      fs.writeFileSync(path.join(dir, 'Request.daml'),
        'module Request where\n\ntemplate Request with\n    actor : Party\n  where\n    signatory actor\n');
      fs.writeFileSync(path.join(dir, 'Batch.daml'),
        'module Batch where\n\nimport Request\n\ntemplate Batch with\n    owner : Party\n  where\n    signatory owner\n' +
        '    choice Settle : ()\n      with actor : Party\n      controller actor, owner\n      do pure ()\n');
      cg = await CodeGraph.init(dir, { index: true });
      cg.resolveReferences();
      const settle = cg.getNodesByName('Settle')[0]!;
      const named = cg.getOutgoingEdges(settle.id).filter((e) => e.kind === 'references').map((e) => cg!.getNode(e.target)!.qualifiedName);
      expect(named).toEqual(['Batch::Batch::owner']);
    });

    it('links an exercise to the choice it runs, and nothing to another language', async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-daml-'));
      fs.writeFileSync(path.join(dir, 'Settlement.daml'),
        'module Settlement where\n\ntemplate Batch with\n    owner : Party\n  where\n    signatory owner\n' +
        '    choice Settle : ()\n      controller owner\n      do pure ()\n');
      fs.writeFileSync(path.join(dir, 'Auction.daml'),
        'module Auction where\n\nimport Settlement qualified as S\n\ntemplate Auction with\n    provider : Party\n  where\n' +
        '    signatory provider\n    choice Process : ()\n      with batchCid : ContractId S.Batch\n      controller provider\n' +
        '      do\n        exercise batchCid S.Settle\n        pure (singleton provider)\n');
      // The app's UI, in the same repository, has a function of the same name.
      fs.writeFileSync(path.join(dir, 'util.ts'), 'export function singleton<T>(x: T): T[] { return [x]; }\n');
      cg = await CodeGraph.init(dir, { index: true });
      cg.resolveReferences();
      const process = cg.getNodesByName('Process')[0]!;
      const calls = cg.getOutgoingEdges(process.id).filter((e) => e.kind === 'calls').map((e) => cg!.getNode(e.target)!);
      expect(calls.map((n) => n.qualifiedName)).toEqual(['Settlement::Batch::Settle']);
    });
  });

  it('shares Haskell\'s definitions, imports, Haddocks, constructors, instances and type synonyms', () => {
    const code = `module C where

import DA.Text qualified as T

-- | Who holds it.
template Holding with
    owner : Party
  where
    signatory owner
    -- | Hand it over.
    choice Give : ContractId Holding
      with to : Party
      controller owner
      do create this with owner = to

data Colour = Red | Green

class HasOwner a where
  ownerOf : a -> Party

instance HasOwner Holding where
  ownerOf = (.owner)

type Owner = Party

describe : Colour -> Text
describe c = T.show c
`;
    const result = extractFromSource('C.daml', code);
    const named = (name: string) => result.nodes.find((n) => n.name === name);
    expect(named('DA.Text')?.kind).toBe('import');
    expect(named('describe')).toMatchObject({ kind: 'function', signature: 'Colour -> Text' });
    expect(named('Holding')?.docstring).toBe('Who holds it.');
    expect(named('Give')?.docstring).toBe('Hand it over.');
    expect(named('Red')?.kind).toBe('enum_member');
    expect(named('Owner')?.kind).toBe('type_alias');
    expect(result.unresolvedReferences).toContainEqual(
      expect.objectContaining({ fromNodeId: named('HasOwner Holding')?.id, referenceKind: 'implements' })
    );
  });
});
