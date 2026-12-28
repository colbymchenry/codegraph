const fs = require('node:fs');
const path = require('node:path');
const { isMainThread, threadId } = require('node:worker_threads');

if (isMainThread) {
  const {
    UNINIT_REBUILD_MODE: mode, UNINIT_REBUILD_SIGNALS: signals, UNINIT_REBUILD_DIR: dir,
  } = process.env;
  const dbPath = path.join(dir, 'codegraph.db');
  const slot = path.join(dir, 'rebuild.pid');
  const sleep = new Int32Array(new SharedArrayBuffer(4));

  function signal(label) {
    fs.writeFileSync(path.join(signals, label), '');
  }

  function pause(label) {
    signal(label);
    const release = path.join(signals, 'release-' + label);
    const deadline = Date.now() + 12_000;
    while (!fs.existsSync(release)) {
      if (Date.now() >= deadline) throw new Error('Timed out at ' + label);
      Atomics.wait(sleep, 0, 0, 5);
    }
  }

  if (mode === 'temp-collision') {
    const staged = [`${slot}.${process.pid}.tmp`, path.join(dir, `codegraph.lock.${process.pid}.${threadId}.tmp`)];
    for (const file of staged) fs.linkSync(path.join(signals, 'outside-index'), file);
    let removingData = false;
    const remove = fs.rmSync;
    fs.rmSync = function (file, ...args) {
      if (typeof file === 'string' && file.startsWith(dir + path.sep)) removingData = true;
      return remove.call(this, file, ...args);
    };
    const unlink = fs.unlinkSync;
    fs.unlinkSync = function (file, ...args) {
      // Once data cleanup begins, the entries in the index directory belong
      // to the requested removal, even when their contents are linked elsewhere.
      if (!removingData && staged.includes(file)) signal('unlinked-staging-entry');
      return unlink.call(this, file, ...args);
    };
  }

  if (mode === 'bulk') {
    const { DatabaseConnection } = require('../../dist/db');
    const begin = DatabaseConnection.prototype.beginBulkEdgeLoad;
    DatabaseConnection.prototype.beginBulkEdgeLoad = function () {
      begin.call(this);
      pause('bulk');
    };
  }

  if (mode === 'claim' || mode === 'server') {
    let visited = false;
    function publish(file, operation) {
      if (file !== slot || visited) return operation();
      visited = true;
      if (mode === 'claim') pause('claim');
      const result = operation();
      if (mode === 'server') pause('claim');
      return result;
    }

    const link = fs.linkSync;
    fs.linkSync = function (source, destination) {
      return publish(destination, () => link.call(this, source, destination));
    };
    const open = fs.openSync;
    const writer = path.join(dir, 'writer.pid');
    fs.openSync = function (file, flags, ...args) {
      if (mode === 'claim' && visited && file === writer) signal('writer-after-claim');
      const exclusive = flags === 'wx' ||
        (typeof flags === 'number' && (flags & fs.constants.O_EXCL) !== 0);
      const operation = () => open.call(this, file, flags, ...args);
      return exclusive ? publish(file, operation) : operation();
    };

    if (mode === 'claim') {
      // The CLI before claiming was introduced can still run the race.
      const { DatabaseConnection } = require('../../dist/db');
      const dbOpen = DatabaseConnection.open;
      DatabaseConnection.open = function (file, options) {
        if (file === dbPath && !options?.readOnly && !visited) {
          visited = true;
          pause('claim');
        }
        return dbOpen.call(this, file, options);
      };
    }
  }

  if (mode === 'probe' || mode === 'claim' || mode === 'server') {
    const { DatabaseConnection } = require('../../dist/db');
    const open = DatabaseConnection.open;
    DatabaseConnection.open = function (file, options) {
      if (file === dbPath && !options?.readOnly) signal('writable');
      return open.call(this, file, options);
    };
  }

  if (mode === 'cleanup' || mode === 'busy') {
    function beforeRemove(file) {
      if (mode === 'cleanup' && (file === dir || path.basename(file) === 'cleanup-sentinel')) pause('cleanup');
      if (mode === 'busy' && (file === dir || path.basename(file) === 'codegraph.db')) {
        throw Object.assign(new Error('Database file is busy'), { code: 'EPERM' });
      }
    }

    const remove = fs.rmSync;
    fs.rmSync = function (file, ...args) {
      beforeRemove(file);
      return remove.call(this, file, ...args);
    };
    const unlink = fs.unlinkSync;
    fs.unlinkSync = function (file, ...args) {
      beforeRemove(file);
      return unlink.call(this, file, ...args);
    };
    const rmdir = fs.rmdirSync;
    fs.rmdirSync = function (file, ...args) {
      if (mode === 'cleanup' && file === dir) pause('rmdir');
      return rmdir.call(this, file, ...args);
    };
  }
}
