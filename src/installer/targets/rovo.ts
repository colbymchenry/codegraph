/**
 * Rovo CLI uses ~/.rovo/mcp.json and ~/.rovo/AGENTS.md. The older
 * Rovo Dev CLI keeps its own files under ~/.rovodev.
 * https://community.atlassian.com/forums/discussion/3315222/introducing-rovo-cli-beta
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentTarget, DetectionResult, InstallOptions, Location, WriteResult } from './types';
import { hasCodegraphServer, removeCodegraphServer, upsertCodegraphServer } from './json-config';
import { getStdioServerConfig, removeInstructionsEntry, upsertInstructionsEntry } from './shared';

function configDir(): string {
  return path.join(os.homedir(), '.rovo');
}

function mcpPath(): string {
  return path.join(configDir(), 'mcp.json');
}

function instructionsPath(): string {
  return path.join(configDir(), 'AGENTS.md');
}

function serverConfig() {
  return { transport: 'stdio', ...getStdioServerConfig() };
}

const GLOBAL_ONLY = 'Rovo CLI has no project-local installer target. Use --location=global.';

class RovoTarget implements AgentTarget {
  readonly id = 'rovo' as const;
  readonly displayName = 'Rovo CLI';
  readonly docsUrl = 'https://community.atlassian.com/forums/discussion/3315222/introducing-rovo-cli-beta';

  supportsLocation(loc: Location): boolean {
    return loc === 'global';
  }

  detect(loc: Location): DetectionResult {
    if (loc !== 'global') return { installed: false, alreadyConfigured: false };
    const file = mcpPath();
    return {
      installed: fs.existsSync(configDir()),
      alreadyConfigured: hasCodegraphServer(file),
      configPath: file,
    };
  }

  install(loc: Location, _opts: InstallOptions): WriteResult {
    if (loc !== 'global') return { files: [], notes: [GLOBAL_ONLY] };
    return {
      files: [
        upsertCodegraphServer(mcpPath(), serverConfig()),
        upsertInstructionsEntry(instructionsPath()),
      ],
    };
  }

  uninstall(loc: Location): WriteResult {
    if (loc !== 'global') return { files: [] };
    return {
      files: [removeCodegraphServer(mcpPath()), removeInstructionsEntry(instructionsPath())],
    };
  }

  printConfig(loc: Location): string {
    if (loc !== 'global') return `# ${GLOBAL_ONLY}\n`;
    const snippet = JSON.stringify({ mcpServers: { codegraph: serverConfig() } }, null, 2);
    return `# Add to ${mcpPath()}\n\n${snippet}\n`;
  }

  describePaths(loc: Location): string[] {
    return loc === 'global' ? [mcpPath(), instructionsPath()] : [];
  }
}

export const rovoTarget: AgentTarget = new RovoTarget();
