/**
 * Haskell extraction, on the vendored tree-sitter-haskell grammar.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { extractFromSource } from '../src/extraction';
import { detectLanguage, initGrammars, isSourceFile, loadGrammarsForLanguages } from '../src/extraction/grammars';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['haskell']);
});

describe('Haskell Extraction', () => {
  it('detects .hs as haskell', () => {
    expect(detectLanguage('src/Lib.hs')).toBe('haskell');
    // Literate Haskell is deliberately unmapped -- the grammar cannot parse
    // bird-track or LaTeX styles, so indexing it would produce garbage.
    expect(isSourceFile('src/Lib.lhs')).toBe(false);
  });

  it('indexes each definition once, with or without arguments, typed by its detached signature', () => {
    const code = `
module M where

urlEncode :: Text -> Text
urlEncode = escape

multi :: Int -> Int
multi 0 = 0
multi n = n
`;
    const result = extractFromSource('M.hs', code);
    // The type lives in a separate sibling declaration, so this only works if
    // getSignature correlates the two by name.
    expect(result.nodes.find((n) => n.name === 'urlEncode')?.signature).toBe('Text -> Text');
    // Still found across the intervening clause of a multi-clause definition.
    expect(result.nodes.find((n) => n.name === 'multi')?.signature).toBe('Int -> Int');
  });

  it('does not mint a function for the type-level arrow', () => {
    const code = `
module M where

handle :: Request a -> Env m a
handle req = run req
`;
    const result = extractFromSource('M.hs', code);
    // `Request a -> Env m a` is ALSO a `function` node in this grammar, with
    // no name. Left alone, every arrow in every signature becomes a symbol.
    const functions = result.nodes.filter((n) => n.kind === 'function');
    expect(functions.map((n) => n.name)).toEqual(['handle']);
  });

  it('extracts data types, newtypes, type synonyms, and each name of a record field', () => {
    const code = `
module M where

data Pool = Pool { poolId, poolSize :: Int, poolName :: Text }

newtype Wrapper = Wrapper Int

type Alias = Int
`;
    const result = extractFromSource('M.hs', code);
    expect(result.nodes.filter((n) => n.kind === 'struct' || n.kind === 'type_alias').map((n) => [n.kind, n.name]))
      .toEqual([['struct', 'Pool'], ['struct', 'Wrapper'], ['type_alias', 'Alias']]);
    // `poolId, poolSize :: Int` is one field node.
    expect(result.nodes.filter((n) => n.kind === 'field').map((n) => [n.name, n.signature]))
      .toEqual([['poolId', 'Int'], ['poolSize', 'Int'], ['poolName', 'Text']]);
  });

  it('resolves a curried call to the head of its spine, once', () => {
    const code = `
module M where

run :: Int -> IO ()
run n = mapM_ handleOne (filter isGood [n])
`;
    const result = extractFromSource('M.hs', code);
    const calls = result.unresolvedReferences
      .filter((r) => r.referenceKind === 'calls')
      .map((r) => r.referenceName);
    // `mapM_ a b` nests as apply(apply(mapM_, a), b): only the outermost link emits.
    expect(calls).toEqual(['mapM_', 'filter']);
  });
});

describe('Haskell call sites', () => {
  const callsIn = (code: string, file = 'M.hs') =>
    extractFromSource(file, code)
      .unresolvedReferences.filter((r) => r.referenceKind === 'calls')
      .map((r) => r.referenceName);


  it('records a name that runs with no argument written', () => {
    const code = `
module M where
main = do
  setup
  cfg <- loadConfig
  let p = prepare
  runWith cfg
start = runApp
`;
    expect(callsIn(code)).toEqual(['setup', 'loadConfig', 'prepare', 'runWith', 'runApp']);
    // A body that is one of its own parameters returns it.
    expect(callsIn(`
module M where
go acc [] = acc
pick m = case m of
  Just v -> v
x <+> y = x
`)).toEqual([]);
  });

  it('reads what each operator of a chain runs, though the grammar nests every chain to the right', () => {
    const targets = (body: string) => callsIn(`\nmodule M where\nrun x = ${body}\n`);
    expect(targets('parse . strip')).toEqual(['parse', 'strip']);
    // Any other operator is the function applied.
    expect(targets('x =: y')).toEqual(['=:']);
    expect(targets('fetch >>= parse >>= store')).toEqual(['fetch', 'parse', 'store']);
    expect(targets('x & clean & render')).toEqual(['clean', 'render']);
    expect(targets('Build <$> pa <*> pb <*> pc')).toEqual(['pa', 'pb', 'pc']);
    // `$` applies its left only: what follows is an argument.
    expect(targets('print $ x & clean')).toEqual(['print', 'clean']);
  });

  it('reads a backticked name as the function it names', () => {
    const refs = extractFromSource('M.hs', `
module M where
run a b = (a \`elem\` b, a \`M.combine\` b, a \`Pair\` b, a Seq.:<| b)
`).unresolvedReferences.map((r) => [r.referenceKind, r.referenceName]);
    expect(refs).toEqual(expect.arrayContaining([
      ['calls', 'elem'], ['calls', 'M.combine'], ['instantiates', 'Pair'], ['instantiates', 'Seq.:<|'],
    ]));
  });

  it('records data construction as instantiation, not a call', () => {
    const code = `
module M where

mk :: Int -> Maybe Int
mk n = Just (localHelper n)
`;
    expect(extractFromSource('M.hs', code).unresolvedReferences.map((r) => [r.referenceKind, r.referenceName]))
      .toEqual([['instantiates', 'Just'], ['calls', 'localHelper']]);
  });

  it('excludes type application, which shares the apply node', () => {
    const code = `
module M where

act :: IO (Maybe Int)
act = pure Nothing
`;
    expect(callsIn(code)).toEqual(['pure']);
  });
});

describe('Haskell symbols', () => {
  const shapes = `module Shapes where

import Data.List (sort)

-- | The area of a shape.
-- In square units.
area :: Shape -> Double
area (Circle r) = r * r
area (Rect w h) = w * h

{- | A plane figure. -}
data Shape
  = -- | A round one.
    Circle Double
  | Rect
      { -- | Across.
        width :: Double
      , height :: Double -- ^ Up.
      }

newtype Score = Score { unScore :: Int }

data Expr a where
  Lit :: Int -> Expr Int

data a :+: b = a :+: b

class HasArea a where
  -- | Zero unless overridden.
  areaOf :: a -> Double
  areaOf _ = 0

instance HasArea Shape where
  areaOf = area
`;
  const named = (name: string) => extractFromSource('Shapes.hs', shapes).nodes.find((n) => n.name === name);

  it('reads the Haddock above a definition, even the first one after the imports', () => {
    // The grammar hangs that comment on the end of `imports`, not beside the signature.
    expect(named('area')?.docstring).toBe('The area of a shape.\nIn square units.');
  });

  it('reads a block Haddock, and one above the first declaration of a class', () => {
    expect(named('Shape')?.docstring).toBe('A plane figure.');
    expect(named('areaOf')?.docstring).toBe('Zero unless overridden.');
  });

  it('documents constructors and fields from the Haddock above each, never a -- ^ after one', () => {
    expect(named('Circle')?.docstring).toBe('A round one.');
    expect(named('width')?.docstring).toBe('Across.');
    expect(named('Rect')?.docstring).toBeUndefined();
    expect(named('height')?.docstring).toBeUndefined();
  });

  it('makes every constructor a member of its type, written any way', () => {
    const result = extractFromSource('Shapes.hs', shapes);
    const members = result.nodes.filter((n) => n.kind === 'enum_member');
    expect(members.map((n) => n.name).sort()).toEqual([':+:', 'Circle', 'Lit', 'Rect', 'Score']);
    const shape = result.nodes.find((n) => n.kind === 'struct' && n.name === 'Shape')!;
    const circle = members.find((n) => n.name === 'Circle')!;
    expect(result.edges).toContainEqual(expect.objectContaining({ source: shape.id, target: circle.id, kind: 'contains' }));
    // Record fields are still the type's own.
    for (const field of ['width', 'height', 'unScore']) {
      expect(result.nodes.find((n) => n.kind === 'field' && n.name === field), field).toBeDefined();
    }
  });

  it('names an operator or backticked function however it is defined', () => {
    const result = extractFromSource('Ops.hs', `module Ops where

(<+>) :: Int -> Int -> Int
Z <+> b = b
S a <+> b = a

(<->) :: Int -> Int -> Int
(<->) a b = b

x \`plus\` y = x
`);
    expect(result.nodes.filter((n) => n.kind === 'function').map((n) => [n.name, n.signature ?? null])).toEqual([
      ['<+>', 'Int -> Int -> Int'], ['<->', 'Int -> Int -> Int'], ['plus', null],
    ]);
  });

  it('keeps a kind annotation in an instance head out of its name', () => {
    const result = extractFromSource('K.hs', 'module K where\n\ninstance Show (Proxy (a :: Type)) where\n  show _ = "proxy"\n');
    expect(result.nodes.filter((n) => n.qualifiedName.startsWith('K::Show')).map((n) => n.qualifiedName))
      .toEqual(['K::Show (Proxy (a))', 'K::Show (Proxy (a))::show']);
  });

  it('records that an instance implements its class', () => {
    const result = extractFromSource('Shapes.hs', shapes);
    const instance = result.nodes.find((n) => n.kind === 'class' && n.name === 'HasArea Shape')!;
    expect(result.unresolvedReferences).toContainEqual(
      expect.objectContaining({ fromNodeId: instance.id, referenceName: 'HasArea', referenceKind: 'implements' })
    );
  });

  describe('once resolved', () => {
    let dir: string;
    let cg: CodeGraph | undefined;

    afterEach(() => {
      cg?.destroy();
      cg = undefined;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });

    it('links an instance to the class it implements', async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-haskell-'));
      fs.writeFileSync(path.join(dir, 'Shapes.hs'), shapes);
      cg = await CodeGraph.init(dir, { index: true });
      cg.resolveReferences();
      const instance = cg.getNodesByName('HasArea Shape')[0]!;
      const implemented = cg.getOutgoingEdges(instance.id).filter((e) => e.kind === 'implements').map((e) => cg!.getNode(e.target));
      expect(implemented).toEqual([expect.objectContaining({ kind: 'trait', name: 'HasArea' })]);
    });

    it('resolves a qualified name through the import that names its module', async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-haskell-'));
      fs.mkdirSync(path.join(dir, 'Data'));
      fs.writeFileSync(path.join(dir, 'Data', 'Stack.hs'),
        'module Data.Stack where\n\nsink :: Int -> Int\nsink n = n\n\ndata Point = Point { current :: Int }\n');
      // A second `sink`, which a match on the bare name could take instead.
      fs.writeFileSync(path.join(dir, 'Other.hs'), 'module Other where\n\nsink :: Int -> Int\nsink n = n + 1\n');
      fs.writeFileSync(path.join(dir, 'Main.hs'),
        'module Main where\n\nimport qualified Data.Stack as W\nimport Other ()\n\n' +
        'main :: IO ()\nmain = print (W.sink (W.current (W.Point 1)))\n');
      cg = await CodeGraph.init(dir, { index: true });
      cg.resolveReferences();
      const main = cg.getNodesByName('main')[0]!;
      const edges = cg.getOutgoingEdges(main.id).map((e) => `${e.kind} ${cg!.getNode(e.target)?.qualifiedName}`);
      expect(edges).toEqual(expect.arrayContaining([
        'calls Data.Stack::sink',
        'calls Data.Stack::Point::current',
        'instantiates Data.Stack::Point',
      ]));
      expect(edges).not.toContain('calls Other::sink');
    });

    it('never links a call to a same-named definition in another language', async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-haskell-'));
      fs.writeFileSync(path.join(dir, 'Main.hs'), 'module Main where\n\nmain :: IO ()\nmain = report 1\n');
      fs.writeFileSync(path.join(dir, 'report.py'), 'def report(n):\n    return n\n');
      cg = await CodeGraph.init(dir, { index: true });
      cg.resolveReferences();
      const main = cg.getNodesByName('main').find((n) => n.language === 'haskell')!;
      expect(cg.getOutgoingEdges(main.id).filter((e) => e.kind === 'calls')).toEqual([]);
    });
  });
});
