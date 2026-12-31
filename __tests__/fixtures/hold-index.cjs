/**
 * Preloaded with `--require` into a `codegraph index` or `init`, to stop it at
 * the moment another process can do it the most harm: while the indexes it drops
 * for its bulk load are gone, inside its first edge transaction, which has read
 * its endpoints and not yet written. It says so by creating `<CG_TEST_HOLD>.held` and goes on once
 * `<CG_TEST_HOLD>.go` exists. `CODEGRAPH_PARALLEL_RESOLVE_MIN=0` gives a small
 * project the bulk edge load of a large one.
 *
 * `CG_TEST_HOLD_AT=start` stops it earlier instead: with the database open, as it
 * counts the nodes to learn whether this is a first index.
 */
const fs = require('fs');
const path = require('path');
const { isMainThread } = require('worker_threads');

const hold = process.env.CG_TEST_HOLD;
if (hold && isMainThread) {
  const { QueryBuilder } = require(path.resolve(__dirname, '../../dist/db/queries.js'));
  const heldCall = process.env.CG_TEST_HOLD_AT === 'start' ? 'getNodeAndEdgeCount' : 'getExistingNodeIds';
  const read = QueryBuilder.prototype[heldCall];
  QueryBuilder.prototype[heldCall] = function heldAfterReading(...args) {
    const existing = read.apply(this, args);
    QueryBuilder.prototype[heldCall] = read;
    fs.writeFileSync(`${hold}.held`, '');
    const pause = new Int32Array(new SharedArrayBuffer(4));
    // Bounded, so a test that failed cannot leave this process behind.
    for (const end = Date.now() + 50_000; !fs.existsSync(`${hold}.go`) && Date.now() < end;) Atomics.wait(pause, 0, 0, 20);
    return existing;
  };
}
