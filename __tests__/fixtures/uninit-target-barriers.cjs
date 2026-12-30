const fs = require('node:fs');
const path = require('node:path');
const { isMainThread } = require('node:worker_threads');

if (isMainThread) {
  const {
    UNINIT_TEST_DB: target, UNINIT_TEST_BARRIER: directory, UNINIT_TEST_MODE: mode, UNINIT_TEST_WSL_ROOT: wslRoot,
  } = process.env;
  if (wslRoot) {
    const { __setWslWindowsDriveForTests } = require('../../dist/sync/watch-policy');
    __setWslWindowsDriveForTests(project => project === wslRoot || project.startsWith(wslRoot + path.sep));
  }
  const sleep = new Int32Array(new SharedArrayBuffer(4));

  function pause(label) {
    fs.writeFileSync(path.join(directory, label), '');
    const release = path.join(directory, `release-${label}`);
    const deadline = Date.now() + 15_000;
    while (!fs.existsSync(release)) {
      if (Date.now() >= deadline) throw new Error(`Timed out at ${label}`);
      Atomics.wait(sleep, 0, 0, 5);
    }
  }

  if (mode === 'remove') {
    const remove = fs.rmSync;
    fs.rmSync = function (file, ...args) {
      const result = remove.call(this, file, ...args);
      if (file === target) pause('removed');
      return result;
    };
  } else if (mode) {
    const stat = fs.statSync;
    let observed = false;
    fs.statSync = function (file, ...args) {
      if (observed || file !== target) return stat.call(this, file, ...args);
      observed = true;
      if (mode === 'permission') throw Object.assign(new Error('Permission denied by test'), { code: 'EPERM' });
      pause('before-stat');
      try {
        return stat.call(this, file, ...args);
      } catch (error) {
        if (error.code === 'ENOENT') pause('missing');
        throw error;
      }
    };
  }
}
