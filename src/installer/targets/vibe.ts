/**
 * Mistral Vibe's CLI and VS Code extension share config.toml and AGENTS.md.
 * Project config is loaded only in a trusted folder.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { OPENCODE_INSTRUCTIONS_BLOCK } from '../instructions-template';
import type { AgentTarget, DetectionResult, InstallOptions, Location, WriteResult } from './types';
import { atomicWriteFileSync, removeFileUnlessLinked, removeInstructionsEntry, upsertInstructionsEntry } from './shared';
import {
  addMcpServer,
  inspectCodegraphMcpServerConfig,
  removeMcpServer,
  codegraphMcpServerBlock,
  type CodegraphMcpServerInfo,
} from './vibe-mcp';

function configDir(loc: Location): string {
  if (loc === 'local') return path.join(process.cwd(), '.vibe');
  const override = process.env.VIBE_HOME;
  if (!override) return path.join(os.homedir(), '.vibe');
  const inHome = override === '~' || override.startsWith('~/') ||
    (process.platform === 'win32' && override.startsWith('~\\'));
  if (override.startsWith('~') && !inHome) {
    throw new Error('VIBE_HOME uses a named-user home; set it to an absolute path before installing for Vibe.');
  }
  return path.resolve(inHome ? path.join(os.homedir(), override.slice(1)) : override);
}

function configPath(loc: Location): string {
  return path.join(configDir(loc), 'config.toml');
}

function instructionsPath(loc: Location): string {
  return loc === 'global' ? path.join(configDir(loc), 'AGENTS.md') : path.join(process.cwd(), 'AGENTS.md');
}

function editConfig<T>(file: string, operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot safely edit ${file}: ${reason}. Nothing was changed; fix the Vibe config and try again.`, { cause: error });
  }
}

function installServer(file: string): { file: WriteResult['files'][number]; info: CodegraphMcpServerInfo } {
  const existed = fs.existsSync(file);
  const before = existed ? fs.readFileSync(file, 'utf-8') : '';
  const result = editConfig(file, () => addMcpServer(before));
  if (result.action === 'unchanged') return { file: { path: file, action: 'unchanged' }, info: result.info };
  atomicWriteFileSync(file, result.content);
  return { file: { path: file, action: existed ? 'updated' : 'created' }, info: result.info };
}

function uninstallServer(file: string): WriteResult['files'][number] {
  if (!fs.existsSync(file)) return { path: file, action: 'not-found' };
  const before = fs.readFileSync(file, 'utf-8');
  const result = editConfig(file, () => removeMcpServer(before));
  if (result.action === 'not-found') return { path: file, action: 'not-found' };
  if (result.content.trim() === '') removeFileUnlessLinked(file, '');
  else atomicWriteFileSync(file, result.content);
  return { path: file, action: 'removed' };
}

class VibeTarget implements AgentTarget {
  readonly id = 'vibe' as const;
  readonly displayName = 'Mistral Vibe';
  readonly docsUrl = 'https://docs.mistral.ai/vibe/code/cli/mcp-servers';

  supportsLocation(loc: Location): boolean {
    return loc === 'global' || loc === 'local';
  }

  detect(loc: Location): DetectionResult {
    let configFile: string;
    try {
      configFile = configPath(loc);
    } catch {
      // If we cannot determine the config path, assume Vibe is not installed.
      return { installed: false, alreadyConfigured: false };
    }
    const configExists = fs.existsSync(configFile);
    if (!configExists) return { installed: false, alreadyConfigured: false };
    let alreadyConfigured = false;
    try {
      alreadyConfigured = inspectCodegraphMcpServerConfig(fs.readFileSync(configFile, 'utf-8')).configured;
    } catch { /* detection is read-only and quiet */ }
    return { installed: configExists, alreadyConfigured, configPath: configFile };
  }

  install(loc: Location, opts: InstallOptions): WriteResult {
    const configFile = configPath(loc);
    const serverInstallResult = installServer(configFile);
    const instructionInstallResult = upsertInstructionsEntry(instructionsPath(loc), OPENCODE_INSTRUCTIONS_BLOCK);
    const notes = ['Start a new Mistral Vibe session; it lists the MCP tool as codegraph_codegraph_explore.'];
    if (serverInstallResult.info.disabled) {
      notes.unshift(`The existing CodeGraph server in ${configFile} is disabled; enable it in Vibe to use it.`);
    }
    if (loc === 'local') notes.push(`Vibe loads ${configFile} only in a trusted project; trust the project when Vibe asks.`);
    for (const option of Object.keys(opts)) {
      notes.unshift(`The ${option} option was ignored for Vibe.`);
    }
    return {
      files: [serverInstallResult.file, instructionInstallResult],
      notes,
    };
  }

  uninstall(loc: Location): WriteResult {
    return { files: [uninstallServer(configPath(loc)), removeInstructionsEntry(instructionsPath(loc))] };
  }

  printConfig(loc: Location): string {
    return `# Add to ${configPath(loc)}\n\n${codegraphMcpServerBlock()}\n`;
  }

  describePaths(loc: Location): string[] {
    return [configPath(loc), instructionsPath(loc)];
  }
}

export const vibeTarget: AgentTarget = new VibeTarget();
