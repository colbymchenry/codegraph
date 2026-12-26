/** Maki MCP configuration and instructions. See https://maki.sh/docs/mcp/. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentTarget, DetectionResult, InstallOptions, Location, WriteResult } from './types';
import { getMcpServerConfig, removeInstructionsEntry, upsertInstructionsEntry } from './shared';
import { buildTomlTable, deleteTomlTable, tomlDefinesTable, writeTomlTable } from './toml';

const HEADER = 'mcp.codegraph';

function isHomeDirectory(dir: string): boolean {
  const normalize = (value: string) => {
    let resolved = path.resolve(value);
    try { resolved = fs.realpathSync(resolved); } catch { /* use the resolved path */ }
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(dir) === normalize(os.homedir());
}

function projectRoot(): string {
  const cwd = process.cwd();
  let current = cwd;
  while (!isHomeDirectory(current)) {
    // Maki detects a .git file, directory, or symlink without running Git.
    try { fs.lstatSync(path.join(current, '.git')); return current; } catch { /* keep looking */ }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return cwd;
}

function globalConfigDir(): string {
  if (process.platform === 'win32') {
    const roaming = process.env.APPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(roaming, 'maki');
  }
  const xdg = process.env.XDG_CONFIG_HOME;
  const configHome = xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), '.config');
  return path.join(configHome, 'maki');
}

function configDir(loc: Location): string {
  return loc === 'global' ? globalConfigDir() : path.join(projectRoot(), '.maki');
}

function instructionsPath(loc: Location): string {
  return loc === 'global' ? path.join(globalConfigDir(), 'AGENTS.md') : path.join(projectRoot(), 'AGENTS.md');
}

function configPath(loc: Location): string {
  return path.join(configDir(loc), 'mcp.toml');
}

function serverBlock(): string {
  const { command, args } = getMcpServerConfig();
  return buildTomlTable(HEADER, { command: [process.platform === 'win32' ? `${command}.cmd` : command, ...args] });
}

class MakiTarget implements AgentTarget {
  readonly id = 'maki' as const;
  readonly displayName = 'Maki';
  readonly docsUrl = 'https://maki.sh/docs/mcp/';

  supportsLocation(_loc: Location): boolean { return true; }

  detect(loc: Location): DetectionResult {
    const file = configPath(loc);
    if (loc === 'local' && isHomeDirectory(process.cwd())) {
      return { installed: false, alreadyConfigured: false, configPath: file };
    }
    let alreadyConfigured = false;
    try { alreadyConfigured = tomlDefinesTable(fs.readFileSync(file, 'utf8'), HEADER); } catch { /* no config */ }
    return { installed: fs.existsSync(configDir(loc)), alreadyConfigured, configPath: file };
  }

  install(loc: Location, _opts: InstallOptions): WriteResult {
    if (loc === 'local' && isHomeDirectory(process.cwd())) {
      throw new Error('Maki does not load project configuration from the home directory; use a project folder or a global install.');
    }
    const mcp = writeTomlTable(configPath(loc), HEADER, serverBlock(), { keepExisting: true });
    const notes = mcp.note ? [mcp.note] : [];
    if (loc === 'local') notes.push('Maki loads project MCP configuration only after the folder is trusted.');
    return { files: [mcp.file, upsertInstructionsEntry(instructionsPath(loc))], notes };
  }

  uninstall(loc: Location): WriteResult {
    if (loc === 'local' && isHomeDirectory(process.cwd())) {
      return { files: [], notes: ['Maki does not use the home directory as a project; no project configuration was removed.'] };
    }
    const mcp = deleteTomlTable(configPath(loc), HEADER);
    const files = [mcp.file, removeInstructionsEntry(instructionsPath(loc))];
    return mcp.note ? { files, notes: [mcp.note] } : { files };
  }

  printConfig(loc: Location): string {
    return `# Add to ${configPath(loc)}\n\n${serverBlock()}\n`;
  }

  describePaths(loc: Location): string[] { return [configPath(loc), instructionsPath(loc)]; }
}

export const makiTarget: AgentTarget = new MakiTarget();
