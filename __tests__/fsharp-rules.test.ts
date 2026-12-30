/** The rules of F# beyond its core, each a module of its own (`src/resolution/fsharp-modules`), asked beside each other. */
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import type { FsharpRules } from '../src/resolution/fsharp-rules';

vi.mock('../src/resolution/fsharp-modules', async (actual) => {
  const leavesNothing: FsharpRules = { leftToUses: () => null };
  return { leavesNothing, ...(await actual<object>()) };
});

const USES = `module Shop.Uses

type Money =
    { Cents: int }
    static member (+) (a: Money, b: Money) = { Cents = a.Cents + b.Cents }
    static member (+) (a: Money, b: int) = { Cents = a.Cents + b }

let inline withFee (price: Money) fee = price + fee
`;

describe('two rules that say what `inline` code leaves to its uses', () => {
  it('each count: what one says nothing of, the other may leave', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-rules-'));
    fs.writeFileSync(path.join(dir, 'Uses.fs'), USES);
    const cg = await CodeGraph.init(dir, { index: true });
    try {
      const [withFee] = cg.getNodesInFile('Uses.fs').filter((n) => n.name === 'withFee');
      const called = cg.getOutgoingEdges(withFee!.id).filter((e) => e.kind === 'calls');
      // Either may be meant, and so may one of the type that a use gives.
      expect(called.map((e) => [cg.getNode(e.target)!.startLine, e.metadata?.oneOf]).sort()).toEqual([[5, 3], [6, 3]]);
    } finally {
      cg.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
