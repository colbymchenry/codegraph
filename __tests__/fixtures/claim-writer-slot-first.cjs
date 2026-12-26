/**
 * Preloaded with `--require` into a server: the first time it claims a
 * project's writer slot, another live process (the test's own) has claimed it a
 * moment before, after the server found it free. Sessions asked at the same
 * moment do this to each other.
 */
const fs = require('fs');

const linkSync = fs.linkSync;
let claimed = false;
fs.linkSync = function claimFirst(from, to) {
  if (!claimed && String(to).endsWith('writer.pid')) {
    claimed = true;
    fs.writeFileSync(to, JSON.stringify({ pid: process.ppid, mode: 'fallback', startedAt: Date.now(), ready: true }) + '\n');
  }
  return linkSync.call(this, from, to);
};
