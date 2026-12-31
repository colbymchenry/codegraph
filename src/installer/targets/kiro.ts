/**
 * Kiro CLI / IDE target. Writes:
 *
 *   - MCP server entry to `~/.kiro/settings/mcp.json` (global) or
 *     `./.kiro/settings/mcp.json` (local). Standard `mcpServers.codegraph`
 *     shape, same as Claude / Cursor / Gemini.
 * Install and uninstall also remove the legacy steering file at
 * `~/.kiro/steering/codegraph.md` (global) or
 * `./.kiro/steering/codegraph.md` (local).
 *
 * No permissions concept — Kiro gates tool invocations through its own
 * UI prompts rather than an external allowlist. `autoAllow` is silently
 * ignored.
 *
 * Paths are identical on macOS / Linux / Windows because Kiro resolves
 * its config root from `os.homedir()` on all three (Windows `~` →
 * `%USERPROFILE%\.kiro`).
 *
 * Docs: https://kiro.dev/docs/cli/mcp/
 *       https://kiro.dev/docs/cli/steering/
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  AgentTarget,
  DetectionResult,
  InstallOptions,
  Location,
  WriteResult,
} from './types';
import { ConfigNotEditableError, getMcpServerConfig } from './shared';
import { hasCodegraphServer, removeStrictCodegraphServer, upsertStrictCodegraphServer } from './json-config';

function configDir(loc: Location): string {
  return loc === 'global'
    ? path.join(os.homedir(), '.kiro')
    : path.join(process.cwd(), '.kiro');
}
function mcpJsonPath(loc: Location): string {
  return path.join(configDir(loc), 'settings', 'mcp.json');
}
function steeringPath(loc: Location): string {
  return path.join(configDir(loc), 'steering', 'codegraph.md');
}

class KiroTarget implements AgentTarget {
  readonly id = 'kiro' as const;
  readonly displayName = 'Kiro';
  readonly docsUrl = 'https://kiro.dev/docs/cli/mcp/';

  supportsLocation(_loc: Location): boolean {
    return true;
  }

  detect(loc: Location): DetectionResult {
    const file = mcpJsonPath(loc);
    const alreadyConfigured = hasCodegraphServer(file, true);
    const installed = loc === 'global'
      ? fs.existsSync(configDir('global')) || fs.existsSync(file)
      : fs.existsSync(file) || fs.existsSync(configDir('local'));
    return { installed, alreadyConfigured, configPath: file };
  }

  install(loc: Location, _opts: InstallOptions): WriteResult {
    const mcpChange = writeMcpEntry(loc);
    const files: WriteResult['files'] = [mcpChange];

    // The steering doc is no longer written — the codegraph usage
    // guidance ships in the MCP server's `initialize` response (issue
    // #529). Delete a `codegraph.md` a previous install created so an
    // upgrade self-heals.
    try {
      const steeringCleanup = removeSteeringEntry(steeringPath(loc));
      if (steeringCleanup.action === 'removed') files.push(steeringCleanup);
    } catch (error) {
      if (error instanceof ConfigNotEditableError &&
          (mcpChange.action === 'created' || mcpChange.action === 'updated')) {
        error.changedFiles = [mcpChange];
      }
      throw error;
    }

    return {
      files,
      // The IDE-only enable-MCP step is load-bearing: Kiro IDE ships
      // with MCP support disabled by default, so even a valid
      // `~/.kiro/settings/mcp.json` at the documented path is ignored
      // until the user flips the toggle. Kiro CLI reads the same file
      // without a gate, so we call out which audience this applies to.
      notes: [
        'Restart Kiro for MCP changes to take effect.',
        'Kiro IDE: also enable MCP in Settings (search "MCP" → "Enabled"). Kiro CLI users can skip this step.',
      ],
    };
  }

  uninstall(loc: Location): WriteResult {
    const files: WriteResult['files'] = [removeStrictCodegraphServer(mcpJsonPath(loc))];
    const steering = steeringPath(loc);
    try {
      files.push(removeSteeringEntry(steering));
    } catch (error) {
      if (!(error instanceof ConfigNotEditableError)) throw error;
      files.push({ path: steering, action: 'kept' });
      return { files, notes: [error.message] };
    }
    return { files };
  }

  printConfig(loc: Location): string {
    const target = mcpJsonPath(loc);
    const snippet = JSON.stringify({ mcpServers: { codegraph: getMcpServerConfig() } }, null, 2);
    return `# Add to ${target}\n\n${snippet}\n`;
  }

  describePaths(loc: Location): string[] {
    return [mcpJsonPath(loc), steeringPath(loc)];
  }
}

function writeMcpEntry(loc: Location): WriteResult['files'][number] {
  const file = mcpJsonPath(loc);
  return upsertStrictCodegraphServer(file, getMcpServerConfig());
}

/**
 * Delete the steering file we own. If a user has hand-edited the file
 * out of recognition we still remove it — codegraph.md is a name we
 * claim, and a partial install leaving the file behind is worse than
 * a clean delete. Used by both install (self-heal on upgrade — see
 * issue #529) and uninstall.
 */
function removeSteeringEntry(file: string): WriteResult['files'][number] {
  try {
    // Follow links for the existence check, as before, so dangling links stay untouched.
    if (!fs.statSync(file, { throwIfNoEntry: false })) return { path: file, action: 'not-found' };
    fs.unlinkSync(file);
    return { path: file, action: 'removed' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { path: file, action: 'not-found' };
    const reason = code ?? (error instanceof Error ? error.message : String(error));
    throw new ConfigNotEditableError(`Could not remove legacy steering file ${file} (${reason}).`);
  }
}

export const kiroTarget: AgentTarget = new KiroTarget();
