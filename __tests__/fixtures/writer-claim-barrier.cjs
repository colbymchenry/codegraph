/**
 * Stop each session immediately before its first writer.pid link for a race.
 * The test releases the barrier after it sees every contender at that point.
 */
const fs = require('node:fs');
const path = require('node:path');

const barrier = process.env.CODEGRAPH_TEST_WRITER_BARRIER;
const pause = new Int32Array(new SharedArrayBuffer(4));
const linkSync = fs.linkSync;
let lastStage;

fs.linkSync = function awaitWriterContenders(from, to) {
  if (path.basename(String(to)) !== 'writer.pid') return linkSync.call(this, from, to);
  const stage = fs.readFileSync(path.join(barrier, 'stage'), 'utf8');
  if (stage === '' || stage === lastStage) return linkSync.call(this, from, to);
  lastStage = stage;
  const race = path.join(barrier, stage);
  const pid = String(process.pid);
  const release = path.join(race, 'release');
  fs.writeFileSync(path.join(race, 'arrived', pid), '');
  const deadline = Date.now() + 12_000;
  while (!fs.existsSync(release)) {
    if (Date.now() >= deadline) throw new Error(`Writer claim barrier timed out for ${stage}`);
    Atomics.wait(pause, 0, 0, 10);
  }
  return linkSync.call(this, from, to);
};
