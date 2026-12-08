/**
 * Preloaded with `--require` into a `serve --mcp` launcher to keep it from ever
 * reaching a daemon: every detached spawn (the launcher starting its daemon)
 * runs a process that exits at once instead, so no daemon binds and the
 * session is served in-process, holding the writer lock as `fallback`. With
 * `CODEGRAPH_DAEMON_RETRY_MS=0` it stays that way for the whole session.
 */
const childProcess = require('child_process');

const spawn = childProcess.spawn;
childProcess.spawn = function refuseDetached(...args) {
  const options = args.find((arg) => arg !== null && typeof arg === 'object' && !Array.isArray(arg));
  if (options && options.detached) {
    return spawn.call(this, process.execPath, ['-e', ''], { detached: true, stdio: 'ignore', windowsHide: true });
  }
  return spawn.apply(this, args);
};
