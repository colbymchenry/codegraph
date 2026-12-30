/**
 * Haskell extraction, on the vendored tree-sitter-haskell grammar.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { extractFromSource } from '../src/extraction';
import { hasSynthesisPattern } from '../src/resolution/callback-synthesizer';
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

first, second :: Pair -> Int
first (Pair a _) = a
second (Pair _ b) = b
`;
    // No signature's arrow is a definition, though the grammar calls it a `function` too.
    expect(extractFromSource('M.hs', code).nodes.filter((n) => n.kind === 'function').map((n) => [n.name, n.signature]))
      .toEqual([
        ['urlEncode', 'Text -> Text'],
        ['multi', 'Int -> Int'],
        ['first', 'Pair -> Int'],
        ['second', 'Pair -> Int'],
      ]);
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

  it('signs a type declaration with itself as written, and a class or instance with its head', () => {
    const declarations = extractFromSource('Shapes.hs', `${shapes}\ntype Area = Double\n`).nodes
      .filter((n) => ['struct', 'type_alias', 'trait', 'class'].includes(n.kind));
    expect(declarations.map((n) => n.signature)).toEqual([
      'data Shape = Circle Double | Rect { width :: Double , height :: Double }',
      'newtype Score = Score { unScore :: Int }',
      'data Expr a where Lit :: Int -> Expr Int',
      'data a :+: b = a :+: b',
      'class HasArea a',
      'instance HasArea Shape',
      'type Area = Double',
    ]);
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

  it('names a type operator however it is declared', () => {
    const result = extractFromSource('TypeOps.hs', `module TypeOps where

data a :+: b = L a
data (:*:) a b = P a b
newtype (f \`Sum\` g) a = InL (f a)
type a ~> b = a -> b
class a <: b where
  up :: a -> b
`);
    expect(result.nodes.filter((n) => ['struct', 'type_alias', 'trait'].includes(n.kind)).map((n) => n.name))
      .toEqual([':+:', ':*:', 'Sum', '~>', '<:']);
  });

  it('keeps a kind annotation in an instance head out of its name', () => {
    const result = extractFromSource('K.hs', 'module K where\n\ninstance Show (Proxy (a :: Type)) where\n  show _ = "proxy"\n');
    expect(result.nodes.filter((n) => n.qualifiedName.startsWith('K::Show')).map((n) => n.qualifiedName))
      .toEqual(['K::Show (Proxy (a))', 'K::Show (Proxy (a))::show']);
  });

  it('links dispatch again when a sync changes a file that holds an instance', () => {
    expect(hasSynthesisPattern('Cube.hs', 'module Cube where\n\ninstance Solid Cube where\n  volume _ = 1\n')).toBe(true);
    expect(hasSynthesisPattern('Cube.hs', 'module Cube where\n\nvolume :: Cube -> Double\nvolume _ = 1\n')).toBe(false);
  });

  it('declares a class\'s methods, and makes an instance\'s definitions its methods', () => {
    const code = `module Geometry where

class Solid a where
  -- | Square units.
  volume, surface :: a -> Double
  describe :: a -> String
  describe _ = "solid"

instance Solid Cube where
  volume (Cube s) = s * s * s
`;
    const methods = extractFromSource('Geometry.hs', code).nodes.filter((n) => n.kind === 'method');
    expect(methods.map((n) => [n.qualifiedName, n.signature ?? null, n.docstring ?? null])).toEqual([
      ['Geometry::Solid::volume', 'a -> Double', 'Square units.'],
      ['Geometry::Solid::surface', 'a -> Double', 'Square units.'],
      // The default definition is the method, and takes the signature.
      ['Geometry::Solid::describe', 'a -> String', null],
      ['Geometry::Solid Cube::volume', null, null],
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

    it('calls a class method through the class, which runs each instance\'s definition', async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-haskell-'));
      fs.writeFileSync(path.join(dir, 'Geometry.hs'), `module Geometry where

class Solid a where
  volume :: a -> Double

data Cube = Cube Double
data Ball = Ball Double

instance Solid Cube where
  volume (Cube s) = s * s * s

instance Solid Ball where
  volume (Ball r) = 4 * r * r * r

instance Show Cube where
  show (Cube s) = "cube " ++ show s
`);
      fs.writeFileSync(path.join(dir, 'Main.hs'),
        'module Main where\n\nimport Geometry\n\nmain :: IO ()\nmain = putStrLn (show (volume (Cube 1)))\n');
      cg = await CodeGraph.init(dir, { index: true });
      cg.resolveReferences();
      const calls = (qualifiedName: string) => {
        const from = cg!.getNodesByQualifiedName(qualifiedName)[0]!;
        return cg!.getOutgoingEdges(from.id).filter((e) => e.kind === 'calls')
          .map((e) => cg!.getNode(e.target)!.qualifiedName).sort();
      };
      // `show` is Prelude's: the project's one instance of it is not what a bare name calls.
      expect(calls('Main::main')).toEqual(['Geometry::Solid::volume']);
      expect(calls('Geometry::Solid::volume')).toEqual(['Geometry::Solid Ball::volume', 'Geometry::Solid Cube::volume']);
      // Nor inside the instance: `show s` shows a Double.
      expect(calls('Geometry::Show Cube::show')).toEqual([]);
    });

    it('resolves a bare name only into a module the file imports, or to what an import passes on', async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-haskell-'));
      const write = (file: string, code: string) => fs.writeFileSync(path.join(dir, file), code);
      write('Util.hs', 'module Util where\n\nsingleton :: a -> [a]\nsingleton x = [x]\n');
      write('Api.hs', 'module Api (module Util) where\n\nimport Util\n');
      write('ViaApi.hs', 'module ViaApi where\n\nimport Api\n\none = singleton 1\n');
      // Data.List's `singleton`, which the project does not define.
      write('Elsewhere.hs', 'module Elsewhere where\n\nimport Data.List\n\ntwo = singleton 2\n');
      write('Qualified.hs', 'module Qualified where\n\nimport qualified Util as U\n\nthree = singleton 3\nfour = U.singleton 4\n');
      // An export list passes names on one by one, and a type's members with `(..)`.
      write('Shapes.hs', 'module Shapes where\n\nscale :: Int -> Int\nscale n = n\n\n(<+>) :: Int -> Int -> Int\na <+> b = a\n\ndata Shape = Circle Int | Square\n');
      write('Facade.hs', 'module Facade (scale, Shape (..), (<+>)) where\n\nimport Shapes\n');
      write('Narrow.hs', 'module Narrow (scale) where\n\nimport Shapes\n');
      write('ViaFacade.hs', 'module ViaFacade where\n\nimport Facade\n\nfive = scale 5 <+> 1\nsix = Circle 6\n');
      write('ViaNarrow.hs', 'module ViaNarrow where\n\nimport Narrow\n\nseven = scale 7\neight = Circle 8\n');
      cg = await CodeGraph.init(dir, { index: true });
      cg.resolveReferences();
      const out = (name: string, kind = 'calls') => cg!.getOutgoingEdges(cg!.getNodesByName(name)[0]!.id)
        .filter((e) => e.kind === kind).map((e) => cg!.getNode(e.target)!.qualifiedName);
      expect(out('one')).toEqual(['Util::singleton']);
      expect(out('two')).toEqual([]);
      expect(out('three')).toEqual([]);
      expect(out('four')).toEqual(['Util::singleton']);
      expect(out('five').sort()).toEqual(['Shapes::<+>', 'Shapes::scale']);
      expect(out('six', 'instantiates')).toEqual(['Shapes::Shape::Circle']);
      expect(out('seven')).toEqual(['Shapes::scale']);
      expect(out('eight', 'instantiates')).toEqual([]);
    });

    /** What each definition calls, by name, once the files are indexed. */
    async function callsAmong(files: Record<string, string>): Promise<(name: string) => string[]> {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-haskell-'));
      for (const [file, code] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.writeFileSync(path.join(dir, file), code);
      }
      cg = await CodeGraph.init(dir, { index: true });
      cg.resolveReferences();
      return (name) => cg!.getOutgoingEdges(cg!.getNodesByName(name)[0]!.id)
        .filter((e) => e.kind === 'calls').map((e) => cg!.getNode(e.target)!.qualifiedName).sort();
    }

    it('keeps the definitions of one Main from another, though both modules have the name', async () => {
      const calls = await callsAmong({
        'app/Main.hs': 'module Main where\n\nimport Data.Char (toUpper)\n\nshout = map toUpper "a"\nloud = toUpper \'b\'\n',
        'bench/Main.hs': 'module Main where\n\ntoUpper :: Char -> Char\ntoUpper c = c\n\nquiet = toUpper \'c\'\n',
      });
      expect(calls('loud')).toEqual([]);
      expect(calls('quiet')).toEqual(['Main::toUpper']);
    });

    it('never reaches a where or let helper from another file', async () => {
      const calls = await callsAmong({
        'Walk.hs': 'module Walk (walk, module Step) where\n\nimport Step\n\nwalk :: Int -> Int\nwalk n = advance n\n  where advance k = k\n',
        'Step.hs': 'module Step where\n\nadvance :: Int -> Int\nadvance n = n + 1\n',
        'Lone.hs': 'module Lone where\n\nlone :: Int -> Int\nlone n = inner n\n  where inner k = k\n',
        'Use.hs': 'module Use where\n\nimport qualified Walk as W\nimport qualified Lone\nimport Lone\n\n' +
          'passedOn = W.advance 1\nqualifiedLocal = Lone.inner 1\nbareLocal = inner 1\n',
      });
      // Walk passes on Step's `advance`; its own is a helper of `walk`.
      expect(calls('passedOn')).toEqual(['Step::advance']);
      expect(calls('qualifiedLocal')).toEqual([]);
      expect(calls('bareLocal')).toEqual([]);
      expect(calls('walk')).toEqual(['Walk::walk::advance']);
    });

    it('never reaches a definition its module\'s export list leaves out', async () => {
      const calls = await callsAmong({
        'Closed.hs': 'module Closed\n  ( open -- the only way in\n  , (-->) , Box (..), Jar (lid), Tin\n  , size#\n  , Kit (.., Handy), (:*:) (..)\n  ) where\n\n' +
          'open :: Int -> Int\nopen n = helper n\n\nhelper :: Int -> Int\nhelper n = n\n\n' +
          '(-->) :: Int -> Int -> Int\na --> b = a\n\nsize# :: Int -> Int\nsize# n = n\n\n' +
          'data Box = Box { side :: Int }\ndata Jar = Jar { lid :: Int, glass :: Int }\ndata Tin = Tin { rim :: Int }\n' +
          'data Kit = Kit { tools :: Int }\ndata a :*: b = Pair { left :: a, right :: b }\n\npattern Handy :: Kit\npattern Handy = Kit 1\n',
        'Shared.hs': 'module Shared (helper) where\n\nhelper :: Int -> Int\nhelper n = n\n',
        'Whole.hs': 'module Whole (module Whole) where\n\nwhole :: Int -> Int\nwhole n = n\n',
        'Use.hs': 'module Use where\n\nimport Closed\nimport Shared\nimport Whole\nimport qualified Closed as C\n\n' +
          'one = helper 1\ntwo = open 2\nthree = 3 --> 4\nfour = side 4\nfive = lid 5\nsix = glass 6\nseven = rim 7\n' +
          'eight = size# 8\nnine = whole 9\nten = C.helper 10\neleven = C.open 11\n' +
          'twelve = tools 12\nthirteen = left 13\n',
      });
      expect(calls('one')).toEqual(['Shared::helper']);
      expect(calls('two')).toEqual(['Closed::open']);
      expect(calls('three')).toEqual(['Closed::-->']);
      expect(calls('four')).toEqual(['Closed::Box::side']);
      expect(calls('five')).toEqual(['Closed::Jar::lid']);
      expect(calls('six')).toEqual([]);
      expect(calls('seven')).toEqual([]);
      expect(calls('eight')).toEqual(['Closed::size#']);
      expect(calls('nine')).toEqual(['Whole::whole']);
      expect(calls('ten')).toEqual([]);
      expect(calls('eleven')).toEqual(['Closed::open']);
      // `(..)` with a pattern beside it, and of a type that is an operator.
      expect(calls('twelve')).toEqual(['Closed::Kit::tools']);
      expect(calls('thirteen')).toEqual(['Closed:::*:::left']);
      // Inside the module the export list hides nothing.
      expect(calls('open')).toEqual(['Closed::helper']);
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
