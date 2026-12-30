import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { dirname, isAbsolute } from 'node:path';
import { logWarn } from '../errors';

/**
 * CODEGRAPH_POST_INDEX_HOOK is an absolute executable path, or a JSON argv
 * array such as ["/absolute/node", "/absolute/on-index.cjs"]. Append the
 * operation, absolute project root and actual SQLite path. A consumer should
 * take its own read transaction: a newer writer can already have committed.
 *
 * Only the indexing process's environment selects the executable. In shared
 * MCP mode this is the daemon's launch environment, not a client's request.
 */
export async function runPostIndexHook(
  command: string,
  operation: 'index' | 'sync',
  root: string,
  database: string
): Promise<void> {
  try {
    const argv: unknown = isAbsolute(command) ? [command] : JSON.parse(command);
    const [file, ...args] = Array.isArray(argv) ? argv : [];
    if (typeof file !== 'string' || !isAbsolute(file) || !args.every(arg => typeof arg === 'string')) {
      throw new Error('expected an absolute executable or a JSON argument array starting with one');
    }
    const env = { ...process.env };
    // A hook may itself query or sync the graph. Do not invoke it recursively.
    for (const name of Object.keys(env)) {
      if (name.toUpperCase() === 'CODEGRAPH_POST_INDEX_HOOK') delete env[name];
    }
    const child = spawn(file, [...args, operation, root, database], {
      cwd: dirname(file), env, shell: false, windowsHide: true,
      stdio: ['ignore', 'ignore', 'inherit'], // stdout belongs to the MCP protocol
      timeout: 60_000, killSignal: 'SIGKILL',
    });
    const [code, signal] = await once(child, 'exit');
    if (code !== 0) throw new Error(signal ? `terminated by ${signal}` : `exited with status ${code}`);
  } catch (error) {
    // The graph is already committed. A failing consumer must not mark a
    // successful index failed or make the file watcher retry a healthy sync.
    logWarn(`Post-index hook failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
