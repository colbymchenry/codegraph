/**
 * AtomCode target, global only.
 *
 *   - MCP server entry under `mcpServers` in `$ATOMCODE_HOME/mcp.json` (default
 *     `~/.atomcode`). An entry with `command` is a stdio server; AtomCode
 *     documents no `type` key.
 *   - Instructions to `ATOMCODE.md` in the same folder.
 *
 * AtomCode's only project-level MCP file is `.mcp.json` at the project root,
 * which is Claude Code's local config too, so an uninstall here would take the
 * server away from Claude. `supportsLocation('local')` is therefore false: a
 * local install for Claude Code already reaches AtomCode.
 *
 * `autoAllow` is a no-op: the entry's own `autoApprove` list belongs to the user.
 *
 * Docs: https://atomcode.atomgit.com/docs/en/mcp.html
 *       https://atomcode.atomgit.com/docs/en/project-instructions.html
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentTarget, DetectionResult, InstallOptions, Location, WriteResult } from './types';
import { hasCodegraphServer, removeCodegraphServer, upsertCodegraphServer } from './json-config';
import {
  configDirFromEnv,
  getStdioServerConfig,
  removeInstructionsEntry,
  upsertInstructionsEntry,
} from './shared';

const LOCAL_NOTE =
  'AtomCode shares the project .mcp.json with Claude Code — use --location=global, or --target=claude for a project install.';

function configDir(): string {
  return configDirFromEnv('ATOMCODE_HOME', path.join(os.homedir(), '.atomcode'));
}

function mcpJsonPath(): string {
  return path.join(configDir(), 'mcp.json');
}

function instructionsPath(): string {
  return path.join(configDir(), 'ATOMCODE.md');
}

class AtomcodeTarget implements AgentTarget {
  readonly id = 'atomcode' as const;
  readonly displayName = 'AtomCode';
  readonly docsUrl = 'https://atomcode.atomgit.com/docs/en/mcp.html';

  supportsLocation(loc: Location): boolean {
    return loc === 'global';
  }

  detect(loc: Location): DetectionResult {
    if (loc !== 'global') return { installed: false, alreadyConfigured: false };
    const file = mcpJsonPath();
    return {
      installed: fs.existsSync(configDir()),
      alreadyConfigured: hasCodegraphServer(file),
      configPath: file,
    };
  }

  install(loc: Location, _opts: InstallOptions): WriteResult {
    if (loc !== 'global') return { files: [], notes: [LOCAL_NOTE] };
    return {
      files: [
        upsertCodegraphServer(mcpJsonPath(), getStdioServerConfig()),
        upsertInstructionsEntry(instructionsPath()),
      ],
      notes: ['In a running AtomCode session, use /mcp reload to load CodeGraph.'],
    };
  }

  uninstall(loc: Location): WriteResult {
    if (loc !== 'global') return { files: [] };
    return {
      files: [
        removeCodegraphServer(mcpJsonPath()),
        removeInstructionsEntry(instructionsPath()),
      ],
    };
  }

  printConfig(loc: Location): string {
    if (loc !== 'global') return `# ${LOCAL_NOTE}\n`;
    const snippet = JSON.stringify({ mcpServers: { codegraph: getStdioServerConfig() } }, null, 2);
    return `# Add to ${mcpJsonPath()}\n\n${snippet}\n`;
  }

  describePaths(loc: Location): string[] {
    return loc === 'global' ? [mcpJsonPath(), instructionsPath()] : [];
  }
}

export const atomcodeTarget: AgentTarget = new AtomcodeTarget();
