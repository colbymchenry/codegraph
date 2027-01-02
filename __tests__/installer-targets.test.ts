/**
 * Multi-target installer tests.
 *
 * Each `AgentTarget` is exercised against the same contract:
 *   - `install` writes the expected files
 *   - re-running `install` is byte-identical (idempotent)
 *   - sibling MCP servers / unrelated config is preserved
 *   - `uninstall` reverses `install`
 *   - `printConfig` returns parseable, non-empty content
 *
 * For agent-config destinations we redirect HOME to a tmpdir via
 * `os.homedir` spying, and CWD via `process.chdir` — same pattern as
 * the legacy `installer.test.ts`. No real `~/.claude/` etc. ever
 * touched.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawn, spawnSync } from 'child_process';
import { parse as parseJsonc, type ParseError } from 'jsonc-parser';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { getStaticTOMLValue, parseTOML } from 'toml-eslint-parser';
import { ALL_TARGETS, getTarget, resolveTargetFlag } from '../src/installer/targets/registry';
import { uninstallTargets, uninstallSummary, refreshTargets, promptHookQuestion, type UninstallReport } from '../src/installer';
import { upsertTomlTable, removeTomlTable, buildTomlTable, tomlDefinesTable } from '../src/installer/targets/toml';
import { cleanupLegacyHooks, writePromptHookEntry, removePromptHookEntry } from '../src/installer/targets/claude';
import {
  writePromptHookEntry as writeCodexPromptHook,
  removePromptHookEntry as removeCodexPromptHook,
} from '../src/installer/targets/codex';
import { atomicWriteFileSync, ConfigNotEditableError, configDirFromEnv, replaceOrAppendMarkedSection, removeMarkedSection } from '../src/installer/targets/shared';
import {
  CODEGRAPH_INSTRUCTIONS_BLOCK,
  CODEGRAPH_SECTION_END,
  CODEGRAPH_SECTION_START,
  OPENCODE_INSTRUCTIONS_BLOCK,
} from '../src/installer/instructions-template';

// Keep real file operations while allowing targeted read failures on every platform.
vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

/**
 * A fresh temp folder, by its real path. On macOS `os.tmpdir()` is under
 * `/var`, a link to `/private/var`, and a process that chdirs there reads its
 * cwd back as `/private/var/…`. The installer's local paths come from
 * `process.cwd()`, so a test that built expected paths from the unresolved
 * folder compared `/var/…` with `/private/var/…` and failed on macOS alone.
 */
function mkTmpDir(label: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `cg-targets-${label}-`)));
}

function denyUnlink(file: string) {
  const unlink = fs.unlinkSync;
  return vi.spyOn(fs, 'unlinkSync').mockImplementation((candidate) => {
    if (candidate === file) {
      throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
    }
    unlink(candidate);
  });
}

function removeBeforeUnlink(file: string) {
  const unlink = fs.unlinkSync;
  return vi.spyOn(fs, 'unlinkSync').mockImplementation((candidate) => {
    if (candidate === file) unlink(file);
    unlink(candidate);
  });
}

describe('standalone installer Windows shell guidance (#1294)', () => {
  const command = 'irm https://raw.githubusercontent.com/colbymchenry/codegraph/main/install.ps1 | iex';
  const source = fs.readFileSync(path.join(__dirname, '..', 'install.sh'), 'utf8');

  // Stub uname and downloads, but execute the complete shipped installer.
  // This exercises shell dispatch on POSIX too without installing anything.
  it.runIf(process.platform !== 'win32').each([
    'MINGW64_NT-10.0-26200-ARM64', 'MSYS_NT-10.0-26200', 'CYGWIN_NT-10.0',
  ])('gives actionable guidance for %s before downloading', (platform) => {
    const result = spawnSync('sh', ['-s'], {
      input: `uname() { echo '${platform}'; }\ncurl() { echo UNEXPECTED_DOWNLOAD >&2; exit 99; }\n${source}`,
      encoding: 'utf8',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('open PowerShell');
    expect(result.stderr).toContain(command);
    expect(result.stderr).not.toContain('UNEXPECTED_DOWNLOAD');
    expect(result.stderr).not.toContain('unsupported OS');
  });

  it.runIf(process.platform === 'win32')('guides real Git Bash users to PowerShell', () => {
    const bash = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe');
    const result = spawnSync(bash, ['--noprofile', '--norc', '-s'], {
      input: `curl() { echo UNEXPECTED_DOWNLOAD >&2; exit 99; }\n${source}`,
      encoding: 'utf8',
      timeout: 15000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('open PowerShell');
    expect(result.stderr).toContain(command);
    expect(result.stderr).not.toContain('UNEXPECTED_DOWNLOAD');
    expect(result.stderr).not.toContain('unsupported OS');
  });
});

// `os.homedir` is non-configurable on Node, so we redirect it via the
// `$HOME` (POSIX) / `$USERPROFILE` (Windows) env vars that
// `os.homedir()` reads first. Same trick the rest of the suite uses
// when it needs a mock home.
const AGENT_HOME_OVERRIDES = ['QWEN_HOME', 'DSH_HOME', 'GROK_HOME', 'KIMI_CODE_HOME', 'QODER_CONFIG_DIR', 'PI_CODING_AGENT_DIR', 'VIBE_HOME'];

function setHome(dir: string): { restore: () => void } {
  const overrides = AGENT_HOME_OVERRIDES.map((name) => [name, process.env[name]] as const);
  for (const [name] of overrides) delete process.env[name];
  const prev = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    APPDATA: process.env.APPDATA,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    HERMES_HOME: process.env.HERMES_HOME,
    COPILOT_HOME: process.env.COPILOT_HOME,
    CODEX_HOME: process.env.CODEX_HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  };
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  process.env.APPDATA = path.join(dir, '.config');
  process.env.XDG_CONFIG_HOME = path.join(dir, '.config');
  delete process.env.HERMES_HOME;
  delete process.env.COPILOT_HOME;
  delete process.env.CODEX_HOME;
  delete process.env.CLAUDE_CONFIG_DIR;
  return {
    restore() {
      if (prev.HOME === undefined) delete process.env.HOME; else process.env.HOME = prev.HOME;
      if (prev.USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prev.USERPROFILE;
      if (prev.APPDATA === undefined) delete process.env.APPDATA; else process.env.APPDATA = prev.APPDATA;
      if (prev.XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prev.XDG_CONFIG_HOME;
      if (prev.HERMES_HOME === undefined) delete process.env.HERMES_HOME; else process.env.HERMES_HOME = prev.HERMES_HOME;
      if (prev.COPILOT_HOME === undefined) delete process.env.COPILOT_HOME; else process.env.COPILOT_HOME = prev.COPILOT_HOME;
      if (prev.CODEX_HOME === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prev.CODEX_HOME;
      if (prev.CLAUDE_CONFIG_DIR === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev.CLAUDE_CONFIG_DIR;
      for (const [name, value] of overrides) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    },
  };
}

// A marker-delimited CodeGraph block exactly as a previous installer
// wrote it. Issue #529: the installer no longer writes an instructions
// file, but install (self-heal on upgrade) and uninstall both still
// strip a block a prior install left, so we plant this to exercise it.
const LEGACY_BLOCK = [
  '<!-- CODEGRAPH_START -->',
  '## CodeGraph',
  '',
  'Prefer `codegraph_search` / `codegraph_callers` over grep.',
  '<!-- CODEGRAPH_END -->',
].join('\n');

// The frontmatter a previous install wrote ahead of the marked block.
// `removeRulesEntry` recognizes it to decide whether the leftover .mdc
// is ours-to-delete or carries user content worth keeping.
const CURSOR_MDC_FRONTMATTER = [
  '---',
  'description: CodeGraph MCP usage guide — when to use which tool',
  'alwaysApply: true',
  '---',
  '',
].join('\n');

/** OpenCode and Vibe prefix MCP tool names with the server name. */
function blockFor(id: string): string {
  return id === 'opencode' || id === 'vibe' ? OPENCODE_INSTRUCTIONS_BLOCK : CODEGRAPH_INSTRUCTIONS_BLOCK;
}

describe('Installer targets — contract', () => {
  let tmpHome: string;
  let tmpCwd: string;
  let origCwd: string;
  let homeRestore: { restore: () => void };

  beforeEach(() => {
    tmpHome = mkTmpDir('home');
    tmpCwd = mkTmpDir('cwd');
    origCwd = process.cwd();
    process.chdir(tmpCwd);
    homeRestore = setHome(tmpHome);
  });

  afterEach(() => {
    homeRestore.restore();
    process.chdir(origCwd);
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  });

  for (const target of ALL_TARGETS) {
    describe(target.id, () => {
      const supportedLocations = (['global', 'local'] as const).filter((l) =>
        target.supportsLocation(l),
      );

      for (const location of supportedLocations) {
        describe(`location=${location}`, () => {
          it('install writes files; detect.alreadyConfigured becomes true', () => {
            expect(target.detect(location).alreadyConfigured).toBe(false);

            const result = target.install(location, { autoAllow: true });
            expect(result.files.length).toBeGreaterThan(0);
            for (const file of result.files) {
              if (file.action !== 'unchanged') {
                expect(fs.existsSync(file.path)).toBe(true);
              }
            }

            expect(target.detect(location).alreadyConfigured).toBe(true);
          });

          it('re-running install is idempotent (no actions other than unchanged)', () => {
            target.install(location, { autoAllow: true });
            const second = target.install(location, { autoAllow: true });
            for (const file of second.files) {
              expect(file.action).toBe('unchanged');
            }
          });

          it('install preserves a pre-existing sibling MCP server (where applicable)', () => {
            // Plant a sibling entry in the same JSON config, install,
            // and verify the sibling survives. Skip for Codex (TOML)
            // and any target with no JSON config — they get covered
            // by their own dedicated tests below.
            const paths = target.describePaths(location);
            // Match .json or .jsonc — opencode prefers .jsonc. Codex's
            // hooks.json holds hooks, not MCP servers (#3335).
            const jsonPath = paths.find((p) => /\.jsonc?$/.test(p) && path.basename(p) !== 'hooks.json');
            if (!jsonPath) return;

            // Seed pre-existing config.
            fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
            const seed: Record<string, any> = { mcpServers: { other: { command: 'x' } } };
            // opencode uses `mcp` not `mcpServers`. Match its shape too.
            if (target.id === 'opencode') {
              delete seed.mcpServers;
              // Keep a v1-shaped sibling — real configs mix shapes during the
              // OpenCode 1→2 transition; install must not disturb it (#1698).
              seed.mcp = { other: { type: 'local', command: ['x'], enabled: true } };
            }
            // VS Code's mcp.json uses `servers`; the JetBrains Copilot
            // plugin's mcp.json is schema-compatible with it.
            if (target.id === 'copilot-vscode' || target.id === 'copilot-jetbrains') {
              delete seed.mcpServers;
              seed.servers = { other: { command: 'x' } };
            }
            fs.writeFileSync(jsonPath, JSON.stringify(seed, null, 2) + '\n');

            target.install(location, { autoAllow: true });

            const after = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
            if (target.id === 'opencode') {
              expect(after.mcp.other).toBeDefined();
              expect(after.mcp.servers.codegraph).toBeDefined();
              expect(after.mcp.servers.codegraph.codemode).toBe(false);
              expect(after.mcp.servers.codegraph.disabled).toBe(false);
              expect(after.mcp.codegraph).toBeUndefined();
            } else if (target.id === 'copilot-vscode' || target.id === 'copilot-jetbrains') {
              expect(after.servers.other).toBeDefined();
              expect(after.servers.codegraph).toBeDefined();
            } else {
              expect(after.mcpServers.other).toBeDefined();
              expect(after.mcpServers.codegraph).toBeDefined();
            }
          });

          it('uninstall reverses install (alreadyConfigured returns to false)', () => {
            target.install(location, { autoAllow: true });
            expect(target.detect(location).alreadyConfigured).toBe(true);

            target.uninstall(location);
            expect(target.detect(location).alreadyConfigured).toBe(false);
          });

          it('printConfig returns non-empty output without writing anything', () => {
            const before = listAllFiles(tmpHome).concat(listAllFiles(tmpCwd));
            const out = target.printConfig(location);
            expect(out.length).toBeGreaterThan(0);
            const after = listAllFiles(tmpHome).concat(listAllFiles(tmpCwd));
            expect(after.sort()).toEqual(before.sort());
          });
        });
      }
    });
  }
});

describe('Installer targets — partial-state idempotency', () => {
  let tmpHome: string;
  let tmpCwd: string;
  let origCwd: string;
  let homeRestore: { restore: () => void };

  beforeEach(() => {
    tmpHome = mkTmpDir('home');
    tmpCwd = mkTmpDir('cwd');
    origCwd = process.cwd();
    process.chdir(tmpCwd);
    homeRestore = setHome(tmpHome);
  });

  afterEach(() => {
    homeRestore.restore();
    process.chdir(origCwd);
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  });

  it('codex: install writes config.toml AND the AGENTS.md codegraph block (#704)', () => {
    const codex = getTarget('codex')!;
    const first = codex.install('global', { autoAllow: false });
    const agentsMd = path.join(tmpHome, '.codex', 'AGENTS.md');
    expect(first.files.some((f) => f.path.endsWith('config.toml'))).toBe(true);
    // The short instructions block IS written (subagents / non-MCP
    // harnesses read AGENTS.md but never the MCP initialize instructions).
    expect(fs.existsSync(agentsMd)).toBe(true);
    const body = fs.readFileSync(agentsMd, 'utf-8');
    expect(body).toContain('## CodeGraph');
    expect(body).toContain('codegraph explore');
    // Re-install is fully unchanged (byte-equal block → idempotent).
    const second = codex.install('global', { autoAllow: false });
    for (const f of second.files) expect(f.action).toBe('unchanged');
  });

  it('codex: install replaces a legacy AGENTS.md codegraph block with the current one, keeping user content', () => {
    const codex = getTarget('codex')!;
    const dir = path.join(tmpHome, '.codex');
    fs.mkdirSync(dir, { recursive: true });
    const agentsMd = path.join(dir, 'AGENTS.md');
    fs.writeFileSync(agentsMd, `# My codex notes\n\nBe terse.\n\n${LEGACY_BLOCK}\n`);

    const result = codex.install('global', { autoAllow: false });

    const body = fs.readFileSync(agentsMd, 'utf-8');
    expect(body).toContain('# My codex notes');
    expect(body).toContain('Be terse.');
    // Self-heal: the stale pre-#529 body is gone, the current block is in.
    expect(body).not.toContain('Prefer `codegraph_search`');
    expect(body).toContain('codegraph explore');
    const mdEntry = result.files.find((f) => f.path.endsWith('AGENTS.md'));
    expect(mdEntry?.action).toBe('updated');
  });

  it('codex: local install writes ./.codex/config.toml and the project-root ./AGENTS.md block (#1531)', () => {
    const codex = getTarget('codex')!;
    const result = codex.install('local', { autoAllow: false });
    const paths = result.files.map((f) => f.path.replace(/\\/g, '/'));
    // macOS realpath shenanigans (/var vs /private/var) — suffix match.
    expect(paths.some((p) => p.endsWith('/.codex/config.toml'))).toBe(true);
    // AGENTS.md sits at the project root, NOT under .codex/ — that's the
    // file Codex reads for repo instructions.
    expect(paths.some((p) => p.endsWith('/AGENTS.md') && !p.includes('/.codex/'))).toBe(true);

    const toml = fs.readFileSync(path.join(process.cwd(), '.codex', 'config.toml'), 'utf-8');
    expect(toml).toContain('[mcp_servers.codegraph]');
    expect(fs.readFileSync(path.join(process.cwd(), 'AGENTS.md'), 'utf-8')).toContain('codegraph explore');

    // The project layer is only applied in a trusted project, so say so
    // instead of reporting a silent success.
    expect(result.notes?.join(' ')).toMatch(/trusted/);

    // Global config is untouched by a local install.
    expect(fs.existsSync(path.join(tmpHome, '.codex', 'config.toml'))).toBe(false);
  });

  it('codex: local uninstall reverses the local install and leaves the global entry alone (#1531)', () => {
    const codex = getTarget('codex')!;
    codex.install('global', { autoAllow: false });
    codex.install('local', { autoAllow: false });
    expect(codex.detect('local').alreadyConfigured).toBe(true);

    codex.uninstall('local');

    expect(codex.detect('local').alreadyConfigured).toBe(false);
    expect(codex.detect('global').alreadyConfigured).toBe(true);
    expect(fs.readFileSync(path.join(tmpHome, '.codex', 'config.toml'), 'utf-8'))
      .toContain('[mcp_servers.codegraph]');
  });

  it('opencode: prefers .jsonc when both .json and .jsonc exist', () => {
    const opencode = getTarget('opencode')!;
    const dir = path.join(tmpHome, '.config', 'opencode');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'opencode.json'), '{\n  "$schema": "https://opencode.ai/config.json"\n}\n');
    fs.writeFileSync(path.join(dir, 'opencode.jsonc'), '{\n  "$schema": "https://opencode.ai/config.json"\n}\n');

    const result = opencode.install('global', { autoAllow: true });
    const written = result.files.find((f) => /\.jsonc$/.test(f.path))!;
    expect(written).toBeDefined();
    expect(written.action).not.toBe('not-found');
    // The .json file is left alone.
    const jsonText = fs.readFileSync(path.join(dir, 'opencode.json'), 'utf-8');
    expect(jsonText).not.toContain('codegraph');
  });

  it('opencode: uses .json when only .json exists (no .jsonc)', () => {
    const opencode = getTarget('opencode')!;
    const dir = path.join(tmpHome, '.config', 'opencode');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'opencode.json'), '{\n  "$schema": "https://opencode.ai/config.json"\n}\n');

    const result = opencode.install('global', { autoAllow: true });
    expect(result.files[0].path).toMatch(/opencode\.json$/);
    expect(fs.existsSync(path.join(dir, 'opencode.jsonc'))).toBe(false);
  });

  it('opencode: defaults to .jsonc for fresh installs (no existing file)', () => {
    const opencode = getTarget('opencode')!;
    const result = opencode.install('global', { autoAllow: true });
    expect(result.files[0].path).toMatch(/opencode\.jsonc$/);
    expect(result.files[0].action).toBe('created');
  });

  it('opencode: preserves line and block comments through install + idempotent re-run', () => {
    const opencode = getTarget('opencode')!;
    const dir = path.join(tmpHome, '.config', 'opencode');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'opencode.jsonc');
    const original = [
      '{',
      '  // top-level note about my opencode setup',
      '  "$schema": "https://opencode.ai/config.json",',
      '  /* multi-line block comment',
      '     describing the providers section */',
      '  "providers": {',
      '    "anthropic": { "model": "claude-opus-4-7" } // pinned',
      '  }',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(file, original);

    opencode.install('global', { autoAllow: true });
    const afterInstall = fs.readFileSync(file, 'utf-8');
    expect(afterInstall).toContain('// top-level note about my opencode setup');
    expect(afterInstall).toContain('/* multi-line block comment');
    expect(afterInstall).toContain('// pinned');
    expect(afterInstall).toContain('"codegraph"');
    expect(afterInstall).toContain('"providers"');

    // Idempotent re-run reports unchanged, file is byte-identical.
    const second = opencode.install('global', { autoAllow: true });
    expect(second.files[0].action).toBe('unchanged');
    expect(fs.readFileSync(file, 'utf-8')).toBe(afterInstall);
  });

  it('opencode: install writes the AGENTS.md codegraph block (#704)', () => {
    const opencode = getTarget('opencode')!;
    const result = opencode.install('global', { autoAllow: true });
    const agentsMd = path.join(tmpHome, '.config', 'opencode', 'AGENTS.md');
    expect(fs.existsSync(agentsMd)).toBe(true);
    expect(fs.readFileSync(agentsMd, 'utf-8')).toContain('codegraph explore');
    expect(result.files.find((f) => f.path.endsWith('AGENTS.md'))?.action).toBe('created');
  });

  it('opencode: install replaces a legacy AGENTS.md codegraph block, preserving user content', () => {
    const opencode = getTarget('opencode')!;
    const dir = path.join(tmpHome, '.config', 'opencode');
    fs.mkdirSync(dir, { recursive: true });
    const agentsMd = path.join(dir, 'AGENTS.md');
    fs.writeFileSync(agentsMd, `# My personal opencode instructions\n\nAlways respond in pirate.\n\n${LEGACY_BLOCK}\n`);

    const result = opencode.install('global', { autoAllow: true });

    const body = fs.readFileSync(agentsMd, 'utf-8');
    expect(body).toContain('# My personal opencode instructions');
    expect(body).toContain('Always respond in pirate.');
    expect(body).not.toContain('Prefer `codegraph_search`');
    expect(body).toContain('codegraph explore');
    expect(result.files.find((f) => f.path.endsWith('AGENTS.md'))?.action).toBe('updated');
  });

  it('opencode: uninstall strips a leftover codegraph block from AGENTS.md, keeping user content', () => {
    const opencode = getTarget('opencode')!;
    const dir = path.join(tmpHome, '.config', 'opencode');
    fs.mkdirSync(dir, { recursive: true });
    const agentsMd = path.join(dir, 'AGENTS.md');
    fs.writeFileSync(agentsMd, `# My personal opencode instructions\n\nAlways respond in pirate.\n\n${LEGACY_BLOCK}\n`);

    opencode.uninstall('global');

    const body = fs.readFileSync(agentsMd, 'utf-8');
    expect(body).toContain('# My personal opencode instructions');
    expect(body).toContain('Always respond in pirate.');
    expect(body).not.toContain('CODEGRAPH_START');
  });

  it('opencode: local install writes ./opencode.jsonc and the ./AGENTS.md block (#704)', () => {
    const opencode = getTarget('opencode')!;
    const result = opencode.install('local', { autoAllow: true });
    const paths = result.files.map((f) => f.path.replace(/\\/g, '/'));
    // macOS realpath shenanigans (/var vs /private/var) — suffix match.
    expect(paths.some((p) => p.endsWith('/opencode.jsonc'))).toBe(true);
    expect(paths.some((p) => p.endsWith('/AGENTS.md'))).toBe(true);
    expect(fs.existsSync(path.join(process.cwd(), 'AGENTS.md'))).toBe(true);
  });

  it('gemini: install writes settings.json (mcpServers.codegraph) and the GEMINI.md block (#704)', () => {
    const gemini = getTarget('gemini')!;
    const result = gemini.install('global', { autoAllow: true });
    const settings = path.join(tmpHome, '.gemini', 'settings.json');
    const geminiMd = path.join(tmpHome, '.gemini', 'GEMINI.md');
    expect(result.files.some((f) => f.path === settings)).toBe(true);
    expect(result.files.some((f) => f.path === geminiMd)).toBe(true);
    expect(fs.existsSync(geminiMd)).toBe(true);
    expect(fs.readFileSync(geminiMd, 'utf-8')).toContain('codegraph explore');

    const cfg = JSON.parse(fs.readFileSync(settings, 'utf-8'));
    expect(cfg.mcpServers.codegraph).toEqual({ type: 'stdio', command: 'codegraph', args: ['serve', '--mcp'] });
  });

  it('gemini: install preserves pre-existing settings (security.auth survives)', () => {
    const gemini = getTarget('gemini')!;
    const settings = path.join(tmpHome, '.gemini', 'settings.json');
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, JSON.stringify({
      security: { auth: { selectedType: 'oauth-personal' } },
    }, null, 2) + '\n');

    gemini.install('global', { autoAllow: true });

    const after = JSON.parse(fs.readFileSync(settings, 'utf-8'));
    expect(after.security?.auth?.selectedType).toBe('oauth-personal');
    expect(after.mcpServers?.codegraph).toBeDefined();
  });

  it('gemini: uninstall strips codegraph but leaves pre-existing settings (security.auth) intact', () => {
    const gemini = getTarget('gemini')!;
    const settings = path.join(tmpHome, '.gemini', 'settings.json');
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, JSON.stringify({
      security: { auth: { selectedType: 'oauth-personal' } },
    }, null, 2) + '\n');

    gemini.install('global', { autoAllow: true });
    gemini.uninstall('global');

    const after = JSON.parse(fs.readFileSync(settings, 'utf-8'));
    expect(after.security?.auth?.selectedType).toBe('oauth-personal');
    expect(after.mcpServers).toBeUndefined();
  });

  it('gemini: local install writes ./.gemini/settings.json and the project-root ./GEMINI.md block (#704)', () => {
    const gemini = getTarget('gemini')!;
    const result = gemini.install('local', { autoAllow: true });
    const paths = result.files.map((f) => f.path.replace(/\\/g, '/'));
    expect(paths.some((p) => p.endsWith('/.gemini/settings.json'))).toBe(true);
    expect(paths.some((p) => p.endsWith('/GEMINI.md'))).toBe(true);
    expect(fs.existsSync(path.join(process.cwd(), 'GEMINI.md'))).toBe(true);
  });

  it('gemini: uninstall strips a leftover GEMINI.md codegraph block, keeping user content', () => {
    const gemini = getTarget('gemini')!;
    const geminiMd = path.join(tmpHome, '.gemini', 'GEMINI.md');
    fs.mkdirSync(path.dirname(geminiMd), { recursive: true });
    fs.writeFileSync(geminiMd, `# My personal Gemini context\n\nAlways respond concisely.\n\n${LEGACY_BLOCK}\n`);

    gemini.uninstall('global');

    const body = fs.readFileSync(geminiMd, 'utf-8');
    expect(body).toContain('# My personal Gemini context');
    expect(body).toContain('Always respond concisely.');
    expect(body).not.toContain('CODEGRAPH_START');
  });

  it('kiro: install writes settings/mcp.json (mcpServers.codegraph) and no steering doc (#529)', () => {
    const kiro = getTarget('kiro')!;
    const result = kiro.install('global', { autoAllow: true });
    const mcp = path.join(tmpHome, '.kiro', 'settings', 'mcp.json');
    const steering = path.join(tmpHome, '.kiro', 'steering', 'codegraph.md');
    expect(result.files.some((f) => f.path === mcp)).toBe(true);
    expect(result.files.some((f) => f.path === steering)).toBe(false);
    expect(fs.existsSync(steering)).toBe(false);

    const cfg = JSON.parse(fs.readFileSync(mcp, 'utf-8'));
    expect(cfg.mcpServers.codegraph).toEqual({ type: 'stdio', command: 'codegraph', args: ['serve', '--mcp'] });
  });

  it('kiro: install deletes a leftover steering codegraph.md (self-heal) (#529)', () => {
    const kiro = getTarget('kiro')!;
    const steering = path.join(tmpHome, '.kiro', 'steering', 'codegraph.md');
    fs.mkdirSync(path.dirname(steering), { recursive: true });
    fs.writeFileSync(steering, `${LEGACY_BLOCK}\n`);

    const result = kiro.install('global', { autoAllow: true });
    expect(fs.existsSync(steering)).toBe(false);
    expect(result.files.find((f) => f.path === steering)?.action).toBe('removed');
  });

  it('kiro: install preserves a pre-existing sibling MCP server in mcp.json', () => {
    const kiro = getTarget('kiro')!;
    const mcp = path.join(tmpHome, '.kiro', 'settings', 'mcp.json');
    fs.mkdirSync(path.dirname(mcp), { recursive: true });
    fs.writeFileSync(mcp, JSON.stringify({
      mcpServers: { other: { command: 'uvx', args: ['other-server'] } },
    }, null, 2) + '\n');

    kiro.install('global', { autoAllow: true });

    const after = JSON.parse(fs.readFileSync(mcp, 'utf-8'));
    expect(after.mcpServers.other).toBeDefined();
    expect(after.mcpServers.codegraph).toBeDefined();
  });

  it('kiro: uninstall strips codegraph but leaves sibling MCP servers intact', () => {
    const kiro = getTarget('kiro')!;
    const mcp = path.join(tmpHome, '.kiro', 'settings', 'mcp.json');
    fs.mkdirSync(path.dirname(mcp), { recursive: true });
    fs.writeFileSync(mcp, JSON.stringify({
      mcpServers: { other: { command: 'uvx', args: ['other-server'] } },
    }, null, 2) + '\n');

    kiro.install('global', { autoAllow: true });
    kiro.uninstall('global');

    const after = JSON.parse(fs.readFileSync(mcp, 'utf-8'));
    expect(after.mcpServers.other).toBeDefined();
    expect(after.mcpServers.codegraph).toBeUndefined();
  });

  it('kiro: uninstall removes a leftover steering codegraph.md file outright', () => {
    const kiro = getTarget('kiro')!;
    const steering = path.join(tmpHome, '.kiro', 'steering', 'codegraph.md');
    fs.mkdirSync(path.dirname(steering), { recursive: true });
    fs.writeFileSync(steering, `${LEGACY_BLOCK}\n`);

    kiro.uninstall('global');
    expect(fs.existsSync(steering)).toBe(false);
  });

  it('Kiro uninstall reports failed steering cleanup alongside MCP removal', () => {
    const kiro = getTarget('kiro')!;
    const mcp = path.join(tmpHome, '.kiro', 'settings', 'mcp.json');
    const steering = path.join(tmpHome, '.kiro', 'steering', 'codegraph.md');
    kiro.install('global', { autoAllow: true });
    fs.mkdirSync(path.dirname(steering), { recursive: true });
    fs.writeFileSync(steering, LEGACY_BLOCK);

    const unlink = fs.unlinkSync;
    const spy = vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
      if (file === steering) {
        throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
      }
      unlink(file);
    });
    try {
      const reports = uninstallTargets([kiro], 'global');
      expect(fs.readFileSync(steering, 'utf-8')).toBe(LEGACY_BLOCK);
      expect(JSON.parse(fs.readFileSync(mcp, 'utf-8')).mcpServers?.codegraph).toBeUndefined();
      expect(reports[0]!.removedPaths).toEqual([mcp]);
      expect(reports[0]!.notes).toEqual([expect.stringContaining(steering)]);
      expect(uninstallSummary(reports, 'global', false)).toContain('still in the config of Kiro');
    } finally {
      spy.mockRestore();
    }
  });

  it.each(['install', 'uninstall'] as const)('Kiro %s tolerates a steering file concurrently removed', (operation) => {
    const kiro = getTarget('kiro')!;
    const steering = path.join(tmpHome, '.kiro', 'steering', 'codegraph.md');
    fs.mkdirSync(path.dirname(steering), { recursive: true });
    fs.writeFileSync(steering, LEGACY_BLOCK);

    const unlink = fs.unlinkSync;
    const spy = vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
      if (file === steering) unlink(file); // Another process removed it first.
      unlink(file);
    });
    try {
      const result = operation === 'install'
        ? kiro.install('global', { autoAllow: true })
        : kiro.uninstall('global');
      const action = result.files.find((file) => file.path === steering)?.action;
      expect(action).toBe(operation === 'install' ? undefined : 'not-found');
      expect(fs.existsSync(steering)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('kiro: uninstall removes our steering doc but leaves a sibling (product.md) untouched', () => {
    const kiro = getTarget('kiro')!;
    const sibling = path.join(tmpHome, '.kiro', 'steering', 'product.md');
    const ours = path.join(tmpHome, '.kiro', 'steering', 'codegraph.md');
    fs.mkdirSync(path.dirname(sibling), { recursive: true });
    fs.writeFileSync(sibling, '# Product\n\nMy team practices.\n');
    fs.writeFileSync(ours, `${LEGACY_BLOCK}\n`);

    kiro.uninstall('global');

    expect(fs.existsSync(ours)).toBe(false);
    expect(fs.existsSync(sibling)).toBe(true);
    expect(fs.readFileSync(sibling, 'utf-8')).toContain('My team practices.');
  });

  it('kiro: local install writes ./.kiro/settings/mcp.json and no steering doc (#529)', () => {
    const kiro = getTarget('kiro')!;
    const result = kiro.install('local', { autoAllow: true });
    const paths = result.files.map((f) => f.path.replace(/\\/g, '/'));
    expect(paths.some((p) => p.endsWith('/.kiro/settings/mcp.json'))).toBe(true);
    expect(paths.some((p) => p.endsWith('/.kiro/steering/codegraph.md'))).toBe(false);
  });

  it('antigravity: install writes to LEGACY ~/.gemini/antigravity/mcp_config.json when no migration marker', () => {
    const antigravity = getTarget('antigravity')!;
    antigravity.install('global', { autoAllow: true });

    const legacyFile = path.join(tmpHome, '.gemini', 'antigravity', 'mcp_config.json');
    expect(fs.existsSync(legacyFile)).toBe(true);
    const cfg = JSON.parse(fs.readFileSync(legacyFile, 'utf-8'));
    expect(cfg.mcpServers.codegraph).toBeDefined();
    // Crucially: does NOT touch the Gemini CLI's settings.json.
    expect(fs.existsSync(path.join(tmpHome, '.gemini', 'settings.json'))).toBe(false);
  });

  it('antigravity: install writes to UNIFIED ~/.gemini/config/mcp_config.json when .migrated marker present', () => {
    const antigravity = getTarget('antigravity')!;
    // Plant the migration marker — same signal Antigravity itself drops
    // when it migrates a user's config.
    const unifiedDir = path.join(tmpHome, '.gemini', 'config');
    fs.mkdirSync(unifiedDir, { recursive: true });
    fs.writeFileSync(path.join(unifiedDir, '.migrated'), '');

    antigravity.install('global', { autoAllow: true });

    const unifiedFile = path.join(unifiedDir, 'mcp_config.json');
    expect(fs.existsSync(unifiedFile)).toBe(true);
    const cfg = JSON.parse(fs.readFileSync(unifiedFile, 'utf-8'));
    expect(cfg.mcpServers.codegraph).toBeDefined();
    // Legacy path is NOT touched when the marker tells us migration happened.
    expect(fs.existsSync(path.join(tmpHome, '.gemini', 'antigravity', 'mcp_config.json'))).toBe(false);
  });

  it('antigravity: install writes to UNIFIED path when ~/.gemini/config/mcp_config.json already exists (even without marker)', () => {
    const antigravity = getTarget('antigravity')!;
    // Antigravity creates this file on first launch post-migration — its
    // presence is the second signal we accept, in case the .migrated
    // marker semantics change across Antigravity versions.
    const unifiedFile = path.join(tmpHome, '.gemini', 'config', 'mcp_config.json');
    fs.mkdirSync(path.dirname(unifiedFile), { recursive: true });
    fs.writeFileSync(unifiedFile, JSON.stringify({ mcpServers: {} }, null, 2) + '\n');

    antigravity.install('global', { autoAllow: true });

    const cfg = JSON.parse(fs.readFileSync(unifiedFile, 'utf-8'));
    expect(cfg.mcpServers.codegraph).toBeDefined();
  });

  it('antigravity: entry has NO `type` field (Antigravity rejects entries with it)', () => {
    const antigravity = getTarget('antigravity')!;
    // Marker → unified path; doesn't matter which path, just inspect the entry shape.
    fs.mkdirSync(path.join(tmpHome, '.gemini', 'config'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, '.gemini', 'config', '.migrated'), '');

    antigravity.install('global', { autoAllow: true });

    const cfg = JSON.parse(fs.readFileSync(
      path.join(tmpHome, '.gemini', 'config', 'mcp_config.json'), 'utf-8'
    ));
    expect(cfg.mcpServers.codegraph.type).toBeUndefined();
    expect(cfg.mcpServers.codegraph.command).toBeDefined();
    expect(cfg.mcpServers.codegraph.args).toEqual(['serve', '--mcp']);
  });

  it('antigravity: install migrates a legacy codegraph entry to the unified path when marker appears', () => {
    const antigravity = getTarget('antigravity')!;
    // Simulate: user installed on the legacy path, then Antigravity
    // migrated their config (dropped the `.migrated` marker + created
    // the unified file). Re-running codegraph install should land
    // codegraph in the new file AND strip the stale legacy entry.
    const legacyFile = path.join(tmpHome, '.gemini', 'antigravity', 'mcp_config.json');
    fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
    fs.writeFileSync(legacyFile, JSON.stringify({
      mcpServers: { codegraph: { command: 'codegraph', args: ['serve', '--mcp'] } },
    }, null, 2) + '\n');
    fs.mkdirSync(path.join(tmpHome, '.gemini', 'config'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, '.gemini', 'config', '.migrated'), '');

    antigravity.install('global', { autoAllow: true });

    const unified = JSON.parse(fs.readFileSync(
      path.join(tmpHome, '.gemini', 'config', 'mcp_config.json'), 'utf-8'
    ));
    expect(unified.mcpServers.codegraph).toBeDefined();
    // Legacy file's codegraph entry got stripped.
    const legacy = JSON.parse(fs.readFileSync(legacyFile, 'utf-8'));
    expect(legacy.mcpServers).toBeUndefined();
  });

  it('antigravity: install preserves a sibling MCP server in mcp_config.json (legacy path)', () => {
    const antigravity = getTarget('antigravity')!;
    const mcpFile = path.join(tmpHome, '.gemini', 'antigravity', 'mcp_config.json');
    fs.mkdirSync(path.dirname(mcpFile), { recursive: true });
    fs.writeFileSync(mcpFile, JSON.stringify({
      mcpServers: { other: { command: 'uvx', args: ['other-server'] } },
    }, null, 2) + '\n');

    antigravity.install('global', { autoAllow: true });

    const after = JSON.parse(fs.readFileSync(mcpFile, 'utf-8'));
    expect(after.mcpServers.other).toBeDefined();
    expect(after.mcpServers.codegraph).toBeDefined();
  });

  it('antigravity: install preserves Antigravity-managed fields on sibling servers (e.g. disabled flag)', () => {
    const antigravity = getTarget('antigravity')!;
    // Antigravity adds `"disabled": true` to entries the user disables via
    // the IDE. Install must not clobber that on sibling entries.
    fs.mkdirSync(path.join(tmpHome, '.gemini', 'config'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, '.gemini', 'config', '.migrated'), '');
    const unified = path.join(tmpHome, '.gemini', 'config', 'mcp_config.json');
    fs.writeFileSync(unified, JSON.stringify({
      mcpServers: {
        'code-review-graph': {
          command: 'uvx', args: ['code-review-graph', 'serve'], disabled: true,
        },
      },
    }, null, 2) + '\n');

    antigravity.install('global', { autoAllow: true });

    const after = JSON.parse(fs.readFileSync(unified, 'utf-8'));
    expect(after.mcpServers['code-review-graph'].disabled).toBe(true);
    expect(after.mcpServers.codegraph).toBeDefined();
  });

  it('antigravity: uninstall removes only codegraph, sibling MCP server survives', () => {
    const antigravity = getTarget('antigravity')!;
    const mcpFile = path.join(tmpHome, '.gemini', 'antigravity', 'mcp_config.json');
    fs.mkdirSync(path.dirname(mcpFile), { recursive: true });
    fs.writeFileSync(mcpFile, JSON.stringify({
      mcpServers: { other: { command: 'uvx', args: ['other-server'] } },
    }, null, 2) + '\n');

    antigravity.install('global', { autoAllow: true });
    antigravity.uninstall('global');

    const after = JSON.parse(fs.readFileSync(mcpFile, 'utf-8'));
    expect(after.mcpServers.other).toBeDefined();
    expect(after.mcpServers.codegraph).toBeUndefined();
  });

  it('antigravity: uninstall sweeps BOTH legacy and unified paths (handles migration half-state)', () => {
    const antigravity = getTarget('antigravity')!;
    // User had codegraph in BOTH files (e.g. legacy install + post-migration
    // re-install before our migration cleanup landed). Uninstall must clean
    // both so a "fresh slate" really is fresh.
    const legacy = path.join(tmpHome, '.gemini', 'antigravity', 'mcp_config.json');
    const unified = path.join(tmpHome, '.gemini', 'config', 'mcp_config.json');
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.mkdirSync(path.dirname(unified), { recursive: true });
    fs.writeFileSync(legacy, JSON.stringify({
      mcpServers: { codegraph: { command: 'codegraph', args: ['serve', '--mcp'] } },
    }, null, 2) + '\n');
    fs.writeFileSync(unified, JSON.stringify({
      mcpServers: { codegraph: { command: 'codegraph', args: ['serve', '--mcp'] } },
    }, null, 2) + '\n');
    fs.writeFileSync(path.join(path.dirname(unified), '.migrated'), '');

    antigravity.uninstall('global');

    const legacyAfter = JSON.parse(fs.readFileSync(legacy, 'utf-8'));
    const unifiedAfter = JSON.parse(fs.readFileSync(unified, 'utf-8'));
    expect(legacyAfter.mcpServers).toBeUndefined();
    expect(unifiedAfter.mcpServers).toBeUndefined();
  });

  it('antigravity: rejects --location=local with a clear note (global-only IDE)', () => {
    const antigravity = getTarget('antigravity')!;
    expect(antigravity.supportsLocation('local')).toBe(false);
    const result = antigravity.install('local', { autoAllow: true });
    expect(result.files).toEqual([]);
    expect(result.notes?.join(' ')).toMatch(/no project-local config/);
  });

  it('antigravity: does not write GEMINI.md (only gemini target owns instructions)', () => {
    const antigravity = getTarget('antigravity')!;
    antigravity.install('global', { autoAllow: true });
    const geminiMd = path.join(tmpHome, '.gemini', 'GEMINI.md');
    expect(fs.existsSync(geminiMd)).toBe(false);
  });

  it('gemini + antigravity: both installed coexist (separate MCP files, shared GEMINI.md)', () => {
    const gemini = getTarget('gemini')!;
    const antigravity = getTarget('antigravity')!;
    gemini.install('global', { autoAllow: true });
    antigravity.install('global', { autoAllow: true });

    const cliCfg = JSON.parse(fs.readFileSync(path.join(tmpHome, '.gemini', 'settings.json'), 'utf-8'));
    // Antigravity lands on the LEGACY path here since no .migrated marker
    // was planted — same end-to-end check either way.
    const ideCfg = JSON.parse(fs.readFileSync(path.join(tmpHome, '.gemini', 'antigravity', 'mcp_config.json'), 'utf-8'));
    expect(cliCfg.mcpServers.codegraph).toBeDefined();
    expect(ideCfg.mcpServers.codegraph).toBeDefined();

    // Uninstall one — the other's MCP entry must survive.
    antigravity.uninstall('global');
    const cliAfter = JSON.parse(fs.readFileSync(path.join(tmpHome, '.gemini', 'settings.json'), 'utf-8'));
    expect(cliAfter.mcpServers.codegraph).toBeDefined();
  });

  it('hermes: install adds the codegraph MCP server and leaves platform_toolsets alone, preserving existing yaml (#2485)', () => {
    const hermes = getTarget('hermes')!;
    const config = path.join(tmpHome, '.hermes', 'config.yaml');
    fs.mkdirSync(path.dirname(config), { recursive: true });
    const toolsets = [
      'platform_toolsets:',
      '  cli:',
      '    - hermes-cli',
      '  discord:',
      '    - hermes-discord',
      '',
    ].join('\n');
    fs.writeFileSync(config, ['model:', '  default: qwen-3.7', 'mcp_servers:', '  other:', '    command: other', toolsets].join('\n'));

    const result = hermes.install('global', { autoAllow: true });
    expect(result.files[0].action).toBe('updated');
    const body = fs.readFileSync(config, 'utf-8');
    expect(body).toContain('model:\n  default: qwen-3.7');
    expect(body).toContain('mcp_servers:\n  other:\n    command: other\n  codegraph:\n    command: codegraph');
    // No toolset entry: a list naming no MCP server loads every enabled one.
    expect(body.endsWith(toolsets)).toBe(true);
    expect(body).not.toContain('mcp-codegraph');

    const second = hermes.install('global', { autoAllow: true });
    expect(second.files[0].action).toBe('unchanged');
  });

  it('hermes: uninstall removes only codegraph MCP server and toolset entry', () => {
    const hermes = getTarget('hermes')!;
    const config = path.join(tmpHome, '.hermes', 'config.yaml');
    fs.mkdirSync(path.dirname(config), { recursive: true });

    hermes.install('global', { autoAllow: true });
    fs.appendFileSync(config, 'custom:\n  keep: true\n');

    hermes.uninstall('global');
    const body = fs.readFileSync(config, 'utf-8');
    expect(body).not.toContain('codegraph:');
    expect(body).not.toContain('mcp-codegraph');
    expect(body).toContain('custom:\n  keep: true');
  });

  // Regression for #456: PyYAML's default block style writes list items at the
  // SAME indent as the parent key (`cli:` and its `- hermes-cli` are both at
  // indent 2). The pre-fix line-based patcher mistook that first list item for
  // the next sibling key and truncated the cli block. Install no longer adds to
  // that list (#2485), but it still has to read it to take out the
  // `- mcp-codegraph` line an earlier install appended there.
  it('hermes: install reads the PyYAML-default list-at-same-indent style (issue #456)', () => {
    const hermes = getTarget('hermes')!;
    const config = path.join(tmpHome, '.hermes', 'config.yaml');
    fs.mkdirSync(path.dirname(config), { recursive: true });
    const lines = [
      'model:',
      '  default: gpt-4o',
      'platform_toolsets:',
      '  cli:',
      '  - hermes-cli',
      '  - browser',
      '  - clarify',
      '  - terminal',
      '  - web',
      '  telegram:',
      '  - hermes-telegram',
      '  discord:',
      '  - hermes-discord',
      '',
    ];
    // As an earlier install left it: our entry appended at the items' indent.
    fs.writeFileSync(config, [...lines.slice(0, 9), '  - mcp-codegraph', ...lines.slice(9)].join('\n'));

    hermes.install('global', { autoAllow: true });
    const body = fs.readFileSync(config, 'utf-8');

    // The old entry is gone and every other line is where it was.
    expect(body).not.toContain('mcp-codegraph');
    expect(body.startsWith(lines.join('\n'))).toBe(true);
    // No list items leaked to the platform_toolsets level (indent 0).
    expect(body).not.toMatch(/^- browser/m);
    expect(body).not.toMatch(/^- hermes-telegram/m);

    // Idempotent
    const second = hermes.install('global', { autoAllow: true });
    expect(second.files[0]?.action).toBe('unchanged');
  });

  it('hermes: uninstall reverses the install on a PyYAML-default config', () => {
    const hermes = getTarget('hermes')!;
    const config = path.join(tmpHome, '.hermes', 'config.yaml');
    fs.mkdirSync(path.dirname(config), { recursive: true });
    const original = [
      'platform_toolsets:',
      '  cli:',
      '  - hermes-cli',
      '  - browser',
      '  telegram:',
      '  - hermes-telegram',
      '',
    ].join('\n');
    fs.writeFileSync(config, original);

    hermes.install('global', { autoAllow: true });
    const installed = fs.readFileSync(config, 'utf-8');
    expect(installed).not.toContain('mcp-codegraph');
    expect(installed.startsWith(original)).toBe(true);
    expect(installed).toContain('codegraph:');

    hermes.uninstall('global');
    const body = fs.readFileSync(config, 'utf-8');
    expect(body).not.toContain('mcp-codegraph');
    expect(body).not.toContain('command: codegraph');
    expect(body.startsWith(original)).toBe(true);
  });

  it('opencode: uninstall removes only mcp.servers.codegraph, preserves comments and siblings', () => {
    const opencode = getTarget('opencode')!;
    const dir = path.join(tmpHome, '.config', 'opencode');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'opencode.jsonc');
    fs.writeFileSync(file, [
      '{',
      '  // important comment',
      '  "$schema": "https://opencode.ai/config.json",',
      '  "mcp": {',
      '    "other": { "type": "local", "command": ["x"], "enabled": true }',
      '  }',
      '}',
      '',
    ].join('\n'));

    opencode.install('global', { autoAllow: true });
    const afterInstall = parseJsonc(fs.readFileSync(file, 'utf-8'));
    expect(afterInstall.mcp.servers.codegraph).toBeDefined();
    expect(afterInstall.mcp.servers.codegraph.codemode).toBe(false);
    expect(afterInstall.mcp.other).toBeDefined();

    opencode.uninstall('global');
    const afterUninstall = fs.readFileSync(file, 'utf-8');
    expect(afterUninstall).not.toContain('codegraph');
    expect(afterUninstall).not.toContain('"servers"');
    expect(afterUninstall).toContain('// important comment');
    expect(afterUninstall).toContain('"other"');
  });

  it('codex: user-added key inside [mcp_servers.codegraph] survives idempotent re-install', () => {
    const codex = getTarget('codex')!;
    codex.install('global', { autoAllow: false });
    const tomlPath = path.join(tmpHome, '.codex', 'config.toml');
    const original = fs.readFileSync(tomlPath, 'utf-8');
    // User edits the block to add a custom key.
    const edited = original.replace(
      'args = ["serve", "--mcp"]',
      'args = ["serve", "--mcp"]\nenabled = true',
    );
    fs.writeFileSync(tomlPath, edited);
    // Re-install: our serializer doesn't know `enabled = true`, so
    // the block no longer matches the canonical form — we'll
    // overwrite it. This is the documented contract: we own the
    // codegraph block exclusively.
    const second = codex.install('global', { autoAllow: false });
    const tomlEntry = second.files.find((f) => f.path.endsWith('config.toml'))!;
    expect(tomlEntry.action).toBe('updated');
    const after = fs.readFileSync(tomlPath, 'utf-8');
    expect(after).not.toContain('enabled = true');
  });

  it('codex: install, re-install, and uninstall preserve trailing array-of-tables siblings', () => {
    const codex = getTarget('codex')!;
    const tomlPath = path.join(tmpHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(tomlPath), { recursive: true });
    const historyTables = [
      '[[history]]',
      'id = 1',
      'note = "keep first"',
      '',
      '[[history]]',
      'id = 2',
      'note = "keep second"',
      '',
    ].join('\n');
    fs.writeFileSync(tomlPath, [
      '[mcp_servers.codegraph]',
      'command = "old-codegraph"',
      'args = ["old"]',
      'description = """',
      'header-shaped text inside a multiline string:',
      '[[not-a-table]]',
      'still part of the string',
      '"""',
      '',
      historyTables,
    ].join('\n'));

    const first = codex.install('global', { autoAllow: false });
    expect(first.files.find((f) => f.path === tomlPath)?.action).toBe('updated');
    const afterInstall = fs.readFileSync(tomlPath, 'utf-8');
    expect(afterInstall).toContain('command = "codegraph"');
    expect(afterInstall).not.toContain('[[not-a-table]]');
    expect(afterInstall.endsWith(historyTables)).toBe(true);

    const second = codex.install('global', { autoAllow: false });
    expect(second.files.find((f) => f.path === tomlPath)?.action).toBe('unchanged');
    expect(fs.readFileSync(tomlPath, 'utf-8')).toBe(afterInstall);

    codex.uninstall('global');
    expect(fs.readFileSync(tomlPath, 'utf-8')).toBe(historyTables);
  });

  it('claude: local install writes ./.mcp.json (project scope), not ./.claude.json', () => {
    const claude = getTarget('claude')!;
    const result = claude.install('local', { autoAllow: false });
    // The MCP entry lands in ./.mcp.json — the file Claude Code reads.
    expect(result.files.some((f) => f.path.replace(/\\/g, '/').endsWith('/.mcp.json'))).toBe(true);
    expect(fs.existsSync(path.join(tmpCwd, '.mcp.json'))).toBe(true);
    expect(fs.existsSync(path.join(tmpCwd, '.claude.json'))).toBe(false);
    const cfg = JSON.parse(fs.readFileSync(path.join(tmpCwd, '.mcp.json'), 'utf-8'));
    expect(cfg.mcpServers.codegraph).toBeDefined();
    // Exempt from Claude Code's tool-search deferral (#1696).
    expect(cfg.mcpServers.codegraph.alwaysLoad).toBe(true);
  });

  it('claude: re-running install on an entry that predates alwaysLoad adds the key (#1696)', () => {
    const claude = getTarget('claude')!;
    fs.writeFileSync(
      path.join(tmpCwd, '.mcp.json'),
      JSON.stringify({ mcpServers: { codegraph: { type: 'stdio', command: 'codegraph', args: ['serve', '--mcp'] } } }, null, 2),
    );
    const result = claude.install('local', { autoAllow: false });
    const mcp = result.files.find((f) => f.path.replace(/\\/g, '/').endsWith('/.mcp.json'));
    expect(mcp?.action).toBe('updated');
    const cfg = JSON.parse(fs.readFileSync(path.join(tmpCwd, '.mcp.json'), 'utf-8'));
    expect(cfg.mcpServers.codegraph.alwaysLoad).toBe(true);
    expect(cfg.mcpServers.codegraph.args).toEqual(['serve', '--mcp']);
  });

  it('claude: install creates the CLAUDE.md codegraph block (#704)', () => {
    const claude = getTarget('claude')!;
    const result = claude.install('local', { autoAllow: false });
    const claudeMd = path.join(tmpCwd, '.claude', 'CLAUDE.md');
    expect(fs.existsSync(claudeMd)).toBe(true);
    const body = fs.readFileSync(claudeMd, 'utf-8');
    expect(body).toContain('## CodeGraph');
    expect(body).toContain('codegraph explore');
    expect(result.files.find((f) => f.path.endsWith('CLAUDE.md'))?.action).toBe('created');
  });

  it('claude: install replaces a legacy CLAUDE.md codegraph block, keeping user content', () => {
    const claude = getTarget('claude')!;
    const claudeMd = path.join(tmpCwd, '.claude', 'CLAUDE.md');
    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
    fs.writeFileSync(claudeMd, `# My project rules\n\nUse tabs.\n\n${LEGACY_BLOCK}\n`);

    const result = claude.install('local', { autoAllow: false });

    const body = fs.readFileSync(claudeMd, 'utf-8');
    expect(body).toContain('# My project rules');
    expect(body).toContain('Use tabs.');
    expect(body).not.toContain('Prefer `codegraph_search`');
    expect(body).toContain('codegraph explore');
    expect(result.files.find((f) => f.path.endsWith('CLAUDE.md'))?.action).toBe('updated');
  });

  it('claude: global install targets ~/.claude.json (user scope)', () => {
    const claude = getTarget('claude')!;
    claude.install('global', { autoAllow: false });
    const cfg = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude.json'), 'utf-8'));
    expect(cfg.mcpServers.codegraph).toBeDefined();
    expect(cfg.mcpServers.codegraph.alwaysLoad).toBe(true);
  });

  it('claude: local install migrates a legacy ./.claude.json codegraph entry into ./.mcp.json', () => {
    const claude = getTarget('claude')!;
    const legacy = path.join(tmpCwd, '.claude.json');
    fs.writeFileSync(
      legacy,
      JSON.stringify({ mcpServers: { codegraph: { type: 'stdio', command: 'codegraph', args: ['serve', '--mcp'] } } }, null, 2),
    );

    claude.install('local', { autoAllow: false });

    // codegraph now lives in .mcp.json; the legacy file (which held only
    // codegraph) is gone.
    const mcp = JSON.parse(fs.readFileSync(path.join(tmpCwd, '.mcp.json'), 'utf-8'));
    expect(mcp.mcpServers.codegraph).toBeDefined();
    expect(fs.existsSync(legacy)).toBe(false);
  });

  it('claude: legacy ./.claude.json migration preserves sibling servers and unrelated keys', () => {
    const claude = getTarget('claude')!;
    const legacy = path.join(tmpCwd, '.claude.json');
    fs.writeFileSync(
      legacy,
      JSON.stringify({
        mcpServers: {
          codegraph: { type: 'stdio', command: 'codegraph', args: ['serve', '--mcp'] },
          other: { command: 'x' },
        },
        somethingElse: true,
      }, null, 2),
    );

    claude.install('local', { autoAllow: false });

    // Only codegraph is stripped from the legacy file; siblings survive.
    const after = JSON.parse(fs.readFileSync(legacy, 'utf-8'));
    expect(after.mcpServers.codegraph).toBeUndefined();
    expect(after.mcpServers.other).toBeDefined();
    expect(after.somethingElse).toBe(true);
    const mcp = JSON.parse(fs.readFileSync(path.join(tmpCwd, '.mcp.json'), 'utf-8'));
    expect(mcp.mcpServers.codegraph).toBeDefined();
  });

  it('claude: uninstall strips codegraph from ./.mcp.json and a legacy ./.claude.json', () => {
    const claude = getTarget('claude')!;
    // A user left with both the working .mcp.json and a stale .claude.json.
    fs.writeFileSync(
      path.join(tmpCwd, '.mcp.json'),
      JSON.stringify({ mcpServers: { codegraph: { command: 'codegraph' } } }, null, 2),
    );
    fs.writeFileSync(
      path.join(tmpCwd, '.claude.json'),
      JSON.stringify({ mcpServers: { codegraph: { command: 'codegraph' }, other: { command: 'x' } } }, null, 2),
    );

    claude.uninstall('local');

    const mcp = JSON.parse(fs.readFileSync(path.join(tmpCwd, '.mcp.json'), 'utf-8'));
    expect(mcp.mcpServers).toBeUndefined();
    const legacy = JSON.parse(fs.readFileSync(path.join(tmpCwd, '.claude.json'), 'utf-8'));
    expect(legacy.mcpServers.codegraph).toBeUndefined();
    expect(legacy.mcpServers.other).toBeDefined();
  });

  // ---- Legacy auto-sync hook cleanup ----
  // Pre-0.8 installs wrote `codegraph mark-dirty` / `sync-if-dirty`
  // hooks to settings.json. Both subcommands were removed from the CLI,
  // so the Stop hook fails every turn ("unknown command
  // 'sync-if-dirty'"). The installer must strip them on upgrade and
  // uninstall — without touching the user's unrelated hooks.

  function seedSettings(loc: 'global' | 'local', settings: Record<string, any>): string {
    const dir = path.join(loc === 'global' ? tmpHome : tmpCwd, '.claude');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'settings.json');
    fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
    return file;
  }

  // Realistic pre-0.8 settings.json: our two auto-sync hooks plus an
  // unrelated GitKraken Stop hook the user added (matches the report).
  function legacyHookSettings(): Record<string, any> {
    return {
      hooks: {
        PostToolUse: [
          { matcher: 'Edit|Write', hooks: [{ type: 'command', command: 'codegraph mark-dirty', async: true }] },
        ],
        Stop: [
          { hooks: [{ type: 'command', command: 'codegraph sync-if-dirty' }] },
          { hooks: [{ type: 'command', command: '"/Users/me/gk" ai hook run --host claude-code' }] },
        ],
      },
    };
  }

  it('claude: install strips stale codegraph auto-sync hooks but keeps the user\'s GitKraken hook', () => {
    const claude = getTarget('claude')!;
    const file = seedSettings('global', legacyHookSettings());

    claude.install('global', { autoAllow: true });

    const after = JSON.parse(fs.readFileSync(file, 'utf-8'));
    // The only PostToolUse group held mark-dirty → the event is gone.
    expect(after.hooks?.PostToolUse).toBeUndefined();
    const stopCommands = (after.hooks?.Stop ?? []).flatMap((g: any) =>
      (g.hooks ?? []).map((h: any) => h.command),
    );
    expect(stopCommands).not.toContain('codegraph sync-if-dirty');
    // The unrelated GitKraken hook survives untouched.
    expect(stopCommands.some((c: string) => c.includes('gk') && c.includes('ai hook run'))).toBe(true);
    // Permissions still written as normal alongside the cleanup.
    expect(after.permissions?.allow).toContain('mcp__codegraph__*');
  });

  it('claude: cleanupLegacyHooks preserves a sibling hook sharing our matcher group', () => {
    const file = seedSettings('global', {
      hooks: {
        Stop: [
          {
            hooks: [
              { type: 'command', command: 'codegraph sync-if-dirty' },
              { type: 'command', command: 'gk ai hook run --host claude-code' },
            ],
          },
        ],
      },
    });

    expect(cleanupLegacyHooks('global').action).toBe('removed');

    const after = JSON.parse(fs.readFileSync(file, 'utf-8'));
    expect(after.hooks.Stop[0].hooks.map((h: any) => h.command)).toEqual([
      'gk ai hook run --host claude-code',
    ]);
  });

  it('claude: cleanupLegacyHooks is a byte-for-byte no-op without codegraph hooks', () => {
    const original =
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'gk ai hook run' }] }] } }, null, 2) + '\n';
    const file = seedSettings('global', JSON.parse(original));

    expect(cleanupLegacyHooks('global').action).toBe('unchanged');
    expect(fs.readFileSync(file, 'utf-8')).toBe(original);
  });

  it('claude: cleanupLegacyHooks reports not-found when settings.json is absent', () => {
    expect(cleanupLegacyHooks('global').action).toBe('not-found');
  });

  it('claude: re-running install after a legacy cleanup leaves settings.json unchanged', () => {
    const claude = getTarget('claude')!;
    const file = seedSettings('global', legacyHookSettings());
    claude.install('global', { autoAllow: true });
    const firstPass = fs.readFileSync(file, 'utf-8');
    claude.install('global', { autoAllow: true });
    expect(fs.readFileSync(file, 'utf-8')).toBe(firstPass);
  });

  it('claude: uninstall strips stale hooks written in the npx form (local)', () => {
    const claude = getTarget('claude')!;
    const file = seedSettings('local', {
      hooks: {
        PostToolUse: [
          { matcher: 'Edit|Write', hooks: [{ type: 'command', command: 'npx @colbymchenry/codegraph mark-dirty', async: true }] },
        ],
        Stop: [
          { hooks: [{ type: 'command', command: 'npx @colbymchenry/codegraph sync-if-dirty' }] },
        ],
      },
    });

    claude.uninstall('local');

    const after = JSON.parse(fs.readFileSync(file, 'utf-8'));
    // Both events emptied → the whole `hooks` object is removed.
    expect(after.hooks).toBeUndefined();
  });

  // ---- Front-load prompt hook (UserPromptSubmit) — #841 follow-up ----
  // Opt-in (default-yes in the installer) UserPromptSubmit hook that runs
  // `codegraph prompt-hook`. Must write/remove surgically, be idempotent, and
  // round-trip an opt-out — without disturbing the user's own hooks.
  // Platform-aware since #1466: Windows writes `codegraph.cmd prompt-hook`
  // (Git Bash applies no PATHEXT, so the bare form is exit 127 there), and
  // install self-heals the other platform's spelling in place.
  const HOOK_CMD = process.platform === 'win32' ? 'codegraph.cmd prompt-hook' : 'codegraph prompt-hook';
  const OTHER_PLATFORM_HOOK_CMD = process.platform === 'win32' ? 'codegraph prompt-hook' : 'codegraph.cmd prompt-hook';
  const promptCommands = (s: any): string[] =>
    (s.hooks?.UserPromptSubmit ?? []).flatMap((g: any) => (g.hooks ?? []).map((h: any) => h.command));

  describe('Claude settings backups', () => {
    const claude = getTarget('claude')!;
    const permission = 'mcp__codegraph__*';
    const ownHook = [{ hooks: [{ type: 'command', command: 'my-own-hook' }] }];
    const promptHook = [{ hooks: [{ type: 'command', command: HOOK_CMD }] }];

    it.each([
      { label: 'a permissions string', permissions: 'mine', extra: {} },
      { label: 'a permissions array', permissions: ['mine'], extra: {} },
      { label: 'an allow string', permissions: { allow: 'mine', deny: ['Bash'] }, extra: { deny: ['Bash'] } },
    ])('backs up $label before adding the opted-in permission', ({ permissions, extra }) => {
      const file = seedSettings('global', { permissions, hooks: 'untouched', other: { keep: true } });
      const original = fs.readFileSync(file, 'utf-8');

      claude.install('global', { autoAllow: true, promptHook: false });

      expect(fs.readFileSync(file + '.backup', 'utf-8')).toBe(original);
      expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({
        permissions: { ...extra, allow: [permission] },
        hooks: 'untouched',
        other: { keep: true },
      });
    });

    it.each([
      { label: 'a hooks string', hooks: 'mine', extra: {} },
      { label: 'a UserPromptSubmit object', hooks: { UserPromptSubmit: { mine: true }, Stop: ownHook }, extra: { Stop: ownHook } },
    ])('backs up $label before adding the opted-in hook', ({ hooks, extra }) => {
      const file = seedSettings('global', { hooks, permissions: 'untouched', other: { keep: true } });
      const original = fs.readFileSync(file, 'utf-8');

      claude.install('global', { autoAllow: false, promptHook: true });

      expect(fs.readFileSync(file + '.backup', 'utf-8')).toBe(original);
      expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({
        hooks: { ...extra, UserPromptSubmit: promptHook },
        permissions: 'untouched',
        other: { keep: true },
      });
    });

    it('keeps an earlier backup and captures both malformed fields in one backup', () => {
      const file = seedSettings('global', { permissions: { allow: 'mine' }, hooks: { UserPromptSubmit: {} } });
      const original = fs.readFileSync(file, 'utf-8');
      fs.writeFileSync(file + '.backup', 'earlier backup');

      claude.install('global', { autoAllow: true, promptHook: true });

      expect(fs.readFileSync(file + '.backup', 'utf-8')).toBe('earlier backup');
      expect(fs.readFileSync(file + '.backup.1', 'utf-8')).toBe(original);
      expect(fs.existsSync(file + '.backup.2')).toBe(false);
      const repaired = fs.readFileSync(file, 'utf-8');
      expect(JSON.parse(repaired)).toEqual({
        permissions: { allow: [permission] },
        hooks: { UserPromptSubmit: promptHook },
      });

      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const second = claude.install('global', { autoAllow: true, promptHook: true });
        expect(second.files).toContainEqual({ path: file, action: 'unchanged' });
        expect(fs.readFileSync(file, 'utf-8')).toBe(repaired);
        expect(fs.existsSync(file + '.backup.2')).toBe(false);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it('backs up the original settings before permission and legacy hook edits', () => {
      const file = seedSettings('global', {
        permissions: { allow: ['Bash'] },
        hooks: {
          UserPromptSubmit: {},
          Stop: [{ hooks: [{ type: 'command', command: 'codegraph sync-if-dirty' }] }, ...ownHook],
        },
      });
      const original = fs.readFileSync(file, 'utf-8');

      claude.install('global', { autoAllow: true, promptHook: true });

      expect(fs.readFileSync(file + '.backup', 'utf-8')).toBe(original);
      expect(fs.existsSync(file + '.backup.1')).toBe(false);
      expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({
        permissions: { allow: ['Bash', permission] },
        hooks: { UserPromptSubmit: promptHook, Stop: ownHook },
      });
    });

    it('preserves a user edit made immediately after the settings write', () => {
      const legacyHook = { hooks: [{ type: 'command', command: 'codegraph sync-if-dirty' }] };
      const file = seedSettings('global', {
        permissions: { allow: ['Read'] },
        hooks: { UserPromptSubmit: ownHook, Stop: [legacyHook, ...ownHook] },
      });
      const userEdit = JSON.stringify({
        permissions: { allow: ['Read', permission] },
        hooks: { UserPromptSubmit: 'draft hook', Stop: [legacyHook, ...ownHook] },
        preferredTheme: 'dark',
      });
      let installed: unknown;
      let settingsWrites = 0;
      const renameSync = fs.renameSync;
      const rename = vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
        renameSync(source, destination);
        if (destination !== file) return;
        settingsWrites += 1;
        if (settingsWrites !== 1) return;
        installed = JSON.parse(fs.readFileSync(file, 'utf-8'));
        fs.writeFileSync(file, userEdit);
      });
      try {
        claude.install('global', { autoAllow: true, promptHook: true });
      } finally {
        rename.mockRestore();
      }

      expect(fs.readFileSync(file, 'utf-8')).toBe(userEdit);
      expect(settingsWrites).toBe(1);
      expect(installed).toEqual({
        permissions: { allow: ['Read', permission] },
        hooks: { UserPromptSubmit: [...ownHook, ...promptHook], Stop: ownHook },
      });
      expect(fs.existsSync(file + '.backup')).toBe(false);
    });

    it('refuses to overwrite a user edit made after reading settings', () => {
      const file = seedSettings('global', {
        permissions: { allow: [permission] },
        hooks: { UserPromptSubmit: ownHook },
      });
      const userEdit = JSON.stringify({
        permissions: { allow: [permission] },
        hooks: { UserPromptSubmit: 'draft hook', Stop: ownHook },
        preferredTheme: 'dark',
      }, null, '\t').replace(/\n/g, '\r\n') + '\r\n';
      const readFile = fs.readFileSync;
      let edited = false;
      const read = vi.spyOn(fs, 'readFileSync').mockImplementation(((
        source: fs.PathOrFileDescriptor,
        options?: Parameters<typeof fs.readFileSync>[1],
      ) => {
        const bytes = readFile(source, options);
        if (source === file && !edited) {
          edited = true;
          fs.writeFileSync(file, userEdit);
        }
        return bytes;
      }) as typeof fs.readFileSync);

      let error: unknown;
      try {
        claude.install('global', { autoAllow: true, promptHook: true });
      } catch (caught) {
        error = caught;
      } finally {
        read.mockRestore();
      }

      expect(edited).toBe(true);
      expect.soft(error).toBeInstanceOf(ConfigNotEditableError);
      expect.soft(fs.readFileSync(file, 'utf-8')).toBe(userEdit);
      expect(error).toMatchObject({ changedFiles: [{ path: path.join(tmpHome, '.claude.json'), action: 'created' }] });
      expect(fs.existsSync(file + '.backup')).toBe(false);
    });

    it.each(['created', 'deleted'] as const)('refuses to replace settings %s during the write', (change) => {
      const file = path.join(tmpHome, '.claude', 'settings.json');
      claude.install('global', { autoAllow: false });
      if (change === 'deleted') seedSettings('global', { preferredTheme: 'dark' });
      const userEdit = '{"preferredTheme":"light"}\r\n';
      const writeFile = fs.writeFileSync;
      let edited = false;
      // Settings are the only file this install will write. Intervene after
      // it stages the replacement and before it renames the temporary file.
      const write = vi.spyOn(fs, 'writeFileSync').mockImplementation((destination, data, options) => {
        writeFile(destination, data, options);
        if (typeof destination !== 'number' || edited) return;
        edited = true;
        if (change === 'created') writeFile(file, userEdit);
        else fs.unlinkSync(file);
      });
      try {
        expect(() => claude.install('global', { autoAllow: true })).toThrow(ConfigNotEditableError);
      } finally {
        write.mockRestore();
      }

      expect(edited).toBe(true);
      if (change === 'created') expect(fs.readFileSync(file, 'utf-8')).toBe(userEdit);
      else expect(fs.existsSync(file)).toBe(false);
    });

    it('refuses to change settings when the backup cannot be made', () => {
      const file = seedSettings('global', { permissions: { allow: ['Bash'] }, hooks: 'mine' });
      const original = fs.readFileSync(file, 'utf-8');
      for (let i = 0; i < 1000; i++) {
        const suffix = i === 0 ? '.backup' : `.backup.${i}`;
        fs.writeFileSync(file + suffix, 'earlier backup');
      }

      expect(() => claude.install('global', { autoAllow: true, promptHook: true }))
        .toThrow(ConfigNotEditableError);
      expect(fs.readFileSync(file, 'utf-8')).toBe(original);
      expect(fs.readFileSync(file + '.backup', 'utf-8')).toBe('earlier backup');
    });

    it('leaves malformed settings alone during detection, refresh and opt-out', () => {
      claude.install('global', { autoAllow: false });
      const file = seedSettings('global', { permissions: 'mine', hooks: { UserPromptSubmit: {} } });
      const original = fs.readFileSync(file, 'utf-8');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(claude.detect('global').alreadyConfigured).toBe(true);
        expect(refreshTargets([claude], 'global')[0].status).toBe('unchanged');
        claude.install('global', { autoAllow: false, promptHook: false });
        expect(fs.readFileSync(file, 'utf-8')).toBe(original);
        expect(fs.existsSync(file + '.backup')).toBe(false);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it('adds missing settings without a backup and preserves valid user preferences', () => {
      const file = seedSettings('global', { permissions: { deny: ['Bash'] }, hooks: { Stop: ownHook } });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        claude.install('global', { autoAllow: true, promptHook: true });
        expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({
          permissions: { allow: [permission], deny: ['Bash'] },
          hooks: { UserPromptSubmit: promptHook, Stop: ownHook },
        });
        fs.writeFileSync(file, JSON.stringify({
          permissions: { allow: ['Read', permission], deny: ['Bash'] },
          hooks: { UserPromptSubmit: [...ownHook, ...promptHook], Stop: ownHook },
        }));
        const edited = fs.readFileSync(file, 'utf-8');
        claude.install('global', { autoAllow: true, promptHook: true });
        expect(fs.readFileSync(file, 'utf-8')).toBe(edited);
        expect(fs.existsSync(file + '.backup')).toBe(false);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('claude: install with promptHook:true writes the UserPromptSubmit hook (alongside permissions)', () => {
    const claude = getTarget('claude')!;
    claude.install('global', { autoAllow: true, promptHook: true });
    const s = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude', 'settings.json'), 'utf-8'));
    expect(promptCommands(s)).toContain(HOOK_CMD);
    expect(s.permissions?.allow).toContain('mcp__codegraph__*');
  });

  it('claude: install without promptHook does NOT add the hook', () => {
    const claude = getTarget('claude')!;
    claude.install('global', { autoAllow: true });
    const s = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude', 'settings.json'), 'utf-8'));
    expect(promptCommands(s)).not.toContain(HOOK_CMD);
  });

  it('claude: install with promptHook:true is idempotent (no duplicate, byte-identical re-run)', () => {
    const claude = getTarget('claude')!;
    const file = path.join(tmpHome, '.claude', 'settings.json');
    claude.install('global', { autoAllow: true, promptHook: true });
    const first = fs.readFileSync(file, 'utf-8');
    claude.install('global', { autoAllow: true, promptHook: true });
    expect(fs.readFileSync(file, 'utf-8')).toBe(first);
    const s = JSON.parse(first);
    expect(promptCommands(s).filter((c: string) => c === HOOK_CMD)).toHaveLength(1);
  });

  it('claude: install with promptHook:false strips a hook a prior install wrote (opt-out round-trips)', () => {
    const claude = getTarget('claude')!;
    claude.install('global', { autoAllow: true, promptHook: true });
    claude.install('global', { autoAllow: true, promptHook: false });
    const s = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude', 'settings.json'), 'utf-8'));
    expect(promptCommands(s)).not.toContain(HOOK_CMD);
  });

  it('claude: writePromptHookEntry preserves a sibling UserPromptSubmit hook', () => {
    const file = seedSettings('global', {
      hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'my-own-hook' }] }] },
    });
    expect(writePromptHookEntry('global').action).toBe('updated');
    const s = JSON.parse(fs.readFileSync(file, 'utf-8'));
    expect(promptCommands(s)).toEqual(['my-own-hook', HOOK_CMD]);
  });

  it('claude: writePromptHookEntry migrates the other platform\'s spelling in place (#1466 self-heal)', () => {
    const file = seedSettings('global', {
      hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: OTHER_PLATFORM_HOOK_CMD }] }] },
    });
    expect(writePromptHookEntry('global').action).toBe('updated');
    const s = JSON.parse(fs.readFileSync(file, 'utf-8'));
    expect(promptCommands(s)).toEqual([HOOK_CMD]);
    // A re-run after migration is byte-identical.
    const healed = fs.readFileSync(file, 'utf-8');
    expect(writePromptHookEntry('global').action).toBe('unchanged');
    expect(fs.readFileSync(file, 'utf-8')).toBe(healed);
  });

  it('claude: writePromptHookEntry leaves an npx-form hook untouched (no duplicate, no rewrite)', () => {
    const npxCmd = 'npx @colbymchenry/codegraph prompt-hook';
    const file = seedSettings('global', {
      hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: npxCmd }] }] },
    });
    expect(writePromptHookEntry('global').action).toBe('unchanged');
    const s = JSON.parse(fs.readFileSync(file, 'utf-8'));
    expect(promptCommands(s)).toEqual([npxCmd]);
  });

  it('claude: uninstall removes the prompt hook but keeps the user\'s sibling', () => {
    const file = seedSettings('global', {
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: HOOK_CMD }] },
          { hooks: [{ type: 'command', command: 'my-own-hook' }] },
        ],
      },
    });
    getTarget('claude')!.uninstall('global');
    const s = JSON.parse(fs.readFileSync(file, 'utf-8'));
    expect(promptCommands(s)).toEqual(['my-own-hook']);
  });

  it('claude: removePromptHookEntry removes the other platform\'s spelling too', () => {
    const file = seedSettings('global', {
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: OTHER_PLATFORM_HOOK_CMD }] }],
      },
    });
    expect(removePromptHookEntry('global').action).toBe('removed');
    const s = JSON.parse(fs.readFileSync(file, 'utf-8'));
    expect(promptCommands(s)).toEqual([]);
  });

  it('claude: removePromptHookEntry leaves the legacy auto-sync hook untouched', () => {
    const file = seedSettings('global', {
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: HOOK_CMD }] }],
        Stop: [{ hooks: [{ type: 'command', command: 'codegraph sync-if-dirty' }] }],
      },
    });
    expect(removePromptHookEntry('global').action).toBe('removed');
    const s = JSON.parse(fs.readFileSync(file, 'utf-8'));
    expect(promptCommands(s)).not.toContain(HOOK_CMD);
    const stopCmds = (s.hooks?.Stop ?? []).flatMap((g: any) => (g.hooks ?? []).map((h: any) => h.command));
    expect(stopCmds).toContain('codegraph sync-if-dirty');
  });
});

describe('Installer targets — registry', () => {
  it('getTarget returns the right target for each id', () => {
    expect(getTarget('claude')?.id).toBe('claude');
    expect(getTarget('cursor')?.id).toBe('cursor');
    expect(getTarget('codex')?.id).toBe('codex');
    expect(getTarget('opencode')?.id).toBe('opencode');
    expect(getTarget('hermes')?.id).toBe('hermes');
    expect(getTarget('gemini')?.id).toBe('gemini');
    expect(getTarget('antigravity')?.id).toBe('antigravity');
    expect(getTarget('kiro')?.id).toBe('kiro');
    expect(getTarget('copilot-vscode')?.id).toBe('copilot-vscode');
    expect(getTarget('copilot-cli')?.id).toBe('copilot-cli');
    expect(getTarget('copilot-jetbrains')?.id).toBe('copilot-jetbrains');
    for (const id of ['bob', 'droid', 'windsurf', 'qwen', 'dsh', 'grok', 'kimi', 'qoder', 'pi', 'vibe']) {
      expect(getTarget(id)?.id).toBe(id);
    }
    expect(getTarget('not-a-real-target')).toBeUndefined();
  });

  it('resolveTargetFlag handles auto/all/none/csv', () => {
    expect(resolveTargetFlag('none', 'global')).toEqual([]);
    expect(resolveTargetFlag('all', 'global').length).toBe(ALL_TARGETS.length);
    const csv = resolveTargetFlag('claude,cursor', 'global');
    expect(csv.map((t) => t.id)).toEqual(['claude', 'cursor']);
  });

  it("resolveTargetFlag('all') includes every Copilot target", () => {
    const ids = resolveTargetFlag('all', 'global').map((t) => t.id);
    expect(ids).toContain('copilot-vscode');
    expect(ids).toContain('copilot-cli');
    expect(ids).toContain('copilot-jetbrains');
  });

  it('resolveTargetFlag resolves the Copilot ids from a csv list', () => {
    const csv = resolveTargetFlag('copilot-vscode,copilot-cli,copilot-jetbrains', 'global');
    expect(csv.map((t) => t.id)).toEqual(['copilot-vscode', 'copilot-cli', 'copilot-jetbrains']);
  });

  it('resolveTargetFlag throws on unknown id', () => {
    expect(() => resolveTargetFlag('claude,bogus', 'global')).toThrow(/Unknown --target/);
  });
});

describe('Installer targets — TOML serializer (Codex backbone)', () => {
  it('builds a [mcp_servers.codegraph] block with command + args', () => {
    const block = buildTomlTable('mcp_servers.codegraph', {
      command: 'codegraph',
      args: ['serve', '--mcp'],
    });
    expect(block).toContain('[mcp_servers.codegraph]');
    expect(block).toContain('command = "codegraph"');
    expect(block).toContain('args = ["serve", "--mcp"]');
  });

  it('upsert inserts into empty content', () => {
    const block = buildTomlTable('mcp_servers.codegraph', { command: 'codegraph', args: ['serve'] });
    const { content, action } = upsertTomlTable('', 'mcp_servers.codegraph', block);
    expect(action).toBe('inserted');
    expect(content.startsWith('[mcp_servers.codegraph]')).toBe(true);
  });

  it('upsert is idempotent — second call returns unchanged', () => {
    const block = buildTomlTable('mcp_servers.codegraph', { command: 'codegraph', args: ['serve'] });
    const first = upsertTomlTable('', 'mcp_servers.codegraph', block);
    const second = upsertTomlTable(first.content, 'mcp_servers.codegraph', block);
    expect(second.action).toBe('unchanged');
    expect(second.content).toBe(first.content);
  });

  it('upsert replaces an existing block in place, preserving sibling tables', () => {
    const existing = [
      '[other_table]',
      'foo = "bar"',
      '',
      '[mcp_servers.codegraph]',
      'command = "old-codegraph"',
      'args = ["old"]',
      '',
      '[zzz]',
      'baz = "qux"',
      '',
    ].join('\n');
    const newBlock = buildTomlTable('mcp_servers.codegraph', {
      command: 'codegraph',
      args: ['serve', '--mcp'],
    });
    const { content, action } = upsertTomlTable(existing, 'mcp_servers.codegraph', newBlock);
    expect(action).toBe('replaced');
    expect(content).toContain('[other_table]');
    expect(content).toContain('foo = "bar"');
    expect(content).toContain('[zzz]');
    expect(content).toContain('baz = "qux"');
    expect(content).toContain('command = "codegraph"');
    expect(content).not.toContain('old-codegraph');
  });

  it('removeTomlTable strips the block and preserves siblings', () => {
    const existing = [
      '[other_table]',
      'foo = "bar"',
      '',
      '[mcp_servers.codegraph]',
      'command = "codegraph"',
      'args = ["serve"]',
    ].join('\n');
    const { content, action } = removeTomlTable(existing, 'mcp_servers.codegraph');
    expect(action).toBe('removed');
    expect(content).toContain('[other_table]');
    expect(content).toContain('foo = "bar"');
    expect(content).not.toContain('mcp_servers.codegraph');
  });

  it('removeTomlTable on missing table returns not-found, no content change', () => {
    const existing = '[other]\nfoo = "bar"\n';
    const { content, action } = removeTomlTable(existing, 'mcp_servers.codegraph');
    expect(action).toBe('not-found');
    expect(content).toBe(existing);
  });

  it('upsert preserves an array-of-tables sibling [[foo]]', () => {
    const existing = [
      '[[foo]]',
      'name = "a"',
      '',
      '[[foo]]',
      'name = "b"',
      '',
    ].join('\n');
    const block = buildTomlTable('mcp_servers.codegraph', { command: 'codegraph', args: ['serve'] });
    const { content } = upsertTomlTable(existing, 'mcp_servers.codegraph', block);
    expect(content.match(/\[\[foo\]\]/g)?.length).toBe(2);
    expect(content).toContain('[mcp_servers.codegraph]');
  });

  it('upsert replaces the managed table without consuming trailing array-of-tables siblings', () => {
    const historyTables = [
      '[[history]]',
      'id = 1',
      'note = "keep first"',
      '',
      '[[history]]',
      'id = 2',
      'note = "keep second"',
      '',
    ].join('\n');
    const existing = [
      '[mcp_servers.codegraph]',
      'command = "old-codegraph"',
      'args = ["old"]',
      '',
      historyTables,
    ].join('\n');
    const block = buildTomlTable('mcp_servers.codegraph', {
      command: 'codegraph',
      args: ['serve', '--mcp'],
    });

    const { content, action } = upsertTomlTable(existing, 'mcp_servers.codegraph', block);

    expect(action).toBe('replaced');
    expect(content).toBe(`${block}\n\n${historyTables}`);
  });

  it('remove preserves trailing array-of-tables siblings byte-for-byte', () => {
    const historyTables = [
      '[[history]]',
      'id = 1',
      'note = "keep first"',
      '',
      '[[history]]',
      'id = 2',
      'note = "keep second"',
      '',
    ].join('\n');
    const existing = [
      '[mcp_servers.codegraph]',
      'command = "codegraph"',
      'args = ["serve", "--mcp"]',
      '',
      historyTables,
    ].join('\n');

    const { content, action } = removeTomlTable(existing, 'mcp_servers.codegraph');

    expect(action).toBe('removed');
    expect(content).toBe(historyTables);
  });

  it.each([
    ['table', '[ mcp_servers.other ]'],
    ['array-of-tables', '[[ history ]]'],
  ])('preserves a trailing %s header with inner whitespace', (_kind, siblingHeader) => {
    const siblingTable = `${siblingHeader}\nvalue = "keep"\n`;
    const existing = [
      '[mcp_servers.codegraph]',
      'command = "old-codegraph"',
      'args = ["old"]',
      '',
      siblingTable,
    ].join('\n');
    const block = buildTomlTable('mcp_servers.codegraph', {
      command: 'codegraph',
      args: ['serve', '--mcp'],
    });

    const upserted = upsertTomlTable(existing, 'mcp_servers.codegraph', block);
    const removed = removeTomlTable(existing, 'mcp_servers.codegraph');

    expect(upserted.content).toBe(`${block}\n\n${siblingTable}`);
    expect(removed.content).toBe(siblingTable);
  });

  it.each([
    ['basic', '"""'],
    ['literal', "'''"],
  ])('ignores header-shaped text inside a multiline %s string', (_kind, delimiter) => {
    const historyTable = '[[history]]\nid = 1\n';
    const existing = [
      '[mcp_servers.codegraph]',
      'command = "old-codegraph"',
      'args = [',
      `  ${delimiter}first line`,
      '[[not-a-table]]',
      `last line${delimiter},`,
      '  "serve",',
      ']',
      '',
      historyTable,
    ].join('\n');
    const block = buildTomlTable('mcp_servers.codegraph', {
      command: 'codegraph',
      args: ['serve', '--mcp'],
    });

    const upserted = upsertTomlTable(existing, 'mcp_servers.codegraph', block);
    const removed = removeTomlTable(existing, 'mcp_servers.codegraph');

    expect(upserted.content).toBe(`${block}\n\n${historyTable}`);
    expect(removed.content).toBe(historyTable);
  });

  it.each(['"', "'"])('recognizes the end of an array after a multiline string ending in a %s', (quote) => {
    const value = `phrases = [${quote.repeat(3)}quoted${quote.repeat(4)}]\n`;
    const existing = `${value}\n[mcp_servers.codegraph]\ncommand = "old"\n`;
    const block = buildTomlTable('mcp_servers.codegraph', { command: 'codegraph' });

    expect(upsertTomlTable(existing, 'mcp_servers.codegraph', block).content).toBe(`${value}\n${block}\n`);
    expect(removeTomlTable(existing, 'mcp_servers.codegraph').content).toBe(value);
  });
});

// ---------------------------------------------------------------------------
// The Codex table is found however it is written (#2562)
//
// The header search matched only a column-0 `[mcp_servers.codegraph]`, so an
// indented one (valid TOML, and what formatters that indent sub-tables
// write) was taken for absent and a second table was appended: a table
// defined twice is invalid TOML, and Codex then loaded none of its config.
// ---------------------------------------------------------------------------
describe('Installer — the Codex table is found however it is written (#2562)', () => {
  const HEADER = 'mcp_servers.codegraph';
  const BLOCK = buildTomlTable(HEADER, { command: 'codegraph', args: ['serve', '--mcp'] });
  const OLD_BODY = 'command = "codegraph"\nargs = ["serve"]';
  const BS = String.fromCharCode(92);
  const crlf = (s: string) => s.replace(/\n/g, '\r\n');
  const top = 'model = "o3"';
  const other = '[mcp_servers.other]\ncommand = "other-server"';

  it.each([
    ['indented with spaces (the report)', '  [mcp_servers.codegraph]', '    command = "codegraph"\n    args = ["serve"]'],
    ['indented with a tab', '\t[mcp_servers.codegraph]', OLD_BODY],
    ['spaces inside the brackets', '[ mcp_servers.codegraph ]', OLD_BODY],
    ['spaces around the dot', '[mcp_servers . codegraph]', OLD_BODY],
    ['a quoted key', '[mcp_servers."codegraph"]', OLD_BODY],
    ['a literal-quoted key', "['mcp_servers'.codegraph]", OLD_BODY],
    ['an escape in a quoted key', `[mcp_servers."code${BS}u0067raph"]`, OLD_BODY],
    ['a comment after it', '[mcp_servers.codegraph] # added by hand', OLD_BODY],
  ])('a header written with %s is replaced in place, once, and removed', (_form, header, body) => {
    const input = `${top}\n\n[mcp_servers]\n\n${header}\n${body}\n\n${other}\n`;

    const up = upsertTomlTable(input, HEADER, BLOCK);
    expect(up.action).toBe('replaced');
    expect(up.content).toBe(`${top}\n\n[mcp_servers]\n\n${BLOCK}\n\n${other}\n`);
    expect(upsertTomlTable(up.content, HEADER, BLOCK).action).toBe('unchanged');

    const rm = removeTomlTable(input, HEADER);
    expect(rm.action).toBe('removed');
    expect(rm.content).toBe(`${top}\n\n[mcp_servers]\n\n${other}\n`);
    expect(tomlDefinesTable(input, HEADER)).toBe(true);
  });

  it('a CRLF file stays CRLF, and an up-to-date CRLF table is unchanged', () => {
    const input = crlf(`${top}\n\n[mcp_servers.codegraph]\n${OLD_BODY}\n\n${other}\n`);
    const up = upsertTomlTable(input, HEADER, BLOCK);
    expect(up.content).toBe(crlf(`${top}\n\n${BLOCK}\n\n${other}\n`));
    expect(upsertTomlTable(up.content, HEADER, BLOCK).action).toBe('unchanged');
    expect(removeTomlTable(up.content, HEADER).content).toBe(crlf(`${top}\n\n${other}\n`));
    // Inserting into a CRLF file uses CRLF too.
    expect(upsertTomlTable(crlf(`${top}\n`), HEADER, BLOCK).content).toBe(crlf(`${top}\n\n${BLOCK}\n`));
  });

  it('a second table, as the old bug appended, is removed: the file parses again', () => {
    const input = `${top}\n\n  [mcp_servers.codegraph]\n    command = "codegraph"\n    args = ["serve"]\n\n${other}\n\n${BLOCK}\n`;
    const up = upsertTomlTable(input, HEADER, BLOCK);
    expect(up.action).toBe('replaced');
    expect(up.content).toBe(`${top}\n\n${BLOCK}\n\n${other}\n`);
    expect(removeTomlTable(input, HEADER).content).toBe(`${top}\n\n${other}\n`);
  });

  it('look-alikes are never taken for the table: other names, and header-shaped text inside values', () => {
    const lookalikes = [
      top,
      '',
      '[mcp_servers.codegraph2]',
      'command = "x"',
      '',
      '[mcp_servers.other]',
      'note = """',
      '[mcp_servers.codegraph]',
      '"""',
      "literal = '''",
      '[mcp_servers.codegraph]',
      "'''",
      'args = [',
      '  "[mcp_servers.codegraph]",',
      ']',
      '',
    ].join('\n');
    const up = upsertTomlTable(lookalikes, HEADER, BLOCK);
    expect(up.action).toBe('inserted');
    expect(up.content).toBe(`${lookalikes.trimEnd()}\n\n${BLOCK}\n`);
    expect(removeTomlTable(lookalikes, HEADER)).toEqual({ content: lookalikes, action: 'not-found' });
    expect(tomlDefinesTable(lookalikes, HEADER)).toBe(false);
  });

  it('a sub-table such as [mcp_servers.codegraph.env] is kept by install and removed with the table', () => {
    const env = '[mcp_servers.codegraph.env]\nCODEGRAPH_MCP_TOOLS = "all"';
    const input = `${top}\n\n[mcp_servers.codegraph]\n${OLD_BODY}\n\n${env}\n\n${other}\n`;
    expect(upsertTomlTable(input, HEADER, BLOCK).content).toBe(`${top}\n\n${BLOCK}\n\n${env}\n\n${other}\n`);
    expect(removeTomlTable(input, HEADER).content).toBe(`${top}\n\n${other}\n`);
    // Only the sub-table left (a server with no command): install adds the table.
    expect(tomlDefinesTable(`${top}\n\n${env}\n`, HEADER)).toBe(true);
    expect(upsertTomlTable(`${top}\n\n${env}\n`, HEADER, BLOCK).content).toBe(`${top}\n\n${env}\n\n${BLOCK}\n`);
  });

  it('a comment heading the next table stays with it', () => {
    const input = `${top}\n\n[mcp_servers.codegraph]\n${OLD_BODY}\n\n# the other server, set up by hand\n${other}\n`;
    expect(upsertTomlTable(input, HEADER, BLOCK).content).toBe(`${top}\n\n${BLOCK}\n\n# the other server, set up by hand\n${other}\n`);
    expect(removeTomlTable(input, HEADER).content).toBe(`${top}\n\n# the other server, set up by hand\n${other}\n`);
  });

  it.each([
    ['dotted keys at the top level', `mcp_servers.codegraph.command = "codegraph"\nmcp_servers.codegraph.args = ["serve", "--mcp"]\n${top}\n\n${other}\n`, 1, 'dotted keys', `${top}\n\n${other}\n`],
    ['dotted keys under [mcp_servers]', `${top}\n\n[mcp_servers]\ncodegraph.command = "codegraph"\ncodegraph.args = [\n  "serve",\n  "--mcp",\n]\nother.command = "x"\n`, 4, 'dotted keys', `${top}\n\n[mcp_servers]\nother.command = "x"\n`],
    ['an inline table under [mcp_servers]', `${top}\n\n[mcp_servers]\ncodegraph = { command = "codegraph", args = ["serve", "--mcp"] }\n`, 4, 'an inline table', `${top}\n\n[mcp_servers]\n`],
    ['[[mcp_servers.codegraph]]', `${top}\n\n[[mcp_servers.codegraph]]\ncommand = "codegraph"\n`, 3, 'an array of tables', `${top}\n`],
  ])('written with %s: install leaves it as is (no second table), uninstall removes it', (_form, input, line, form, removed) => {
    expect(upsertTomlTable(input, HEADER, BLOCK)).toEqual({
      content: input,
      action: 'conflict',
      conflict: expect.objectContaining({ kind: 'defined', line, form }),
    });
    const rm = removeTomlTable(input, HEADER);
    expect(rm.action).toBe('removed');
    expect(rm.content).toBe(removed);
    expect(tomlDefinesTable(input, HEADER)).toBe(true);
  });

  it.each([
    ['mcp_servers as an inline table', `${top}\nmcp_servers = { other = { command = "x" } }\n`, 'an inline table'],
    ['mcp_servers as an array of tables', `${top}\n\n[[mcp_servers]]\nname = "other"\n`, 'an array of tables'],
  ])('%s: a [mcp_servers.codegraph] table can\'t be added, so nothing is', (_form, input, form) => {
    expect(upsertTomlTable(input, HEADER, BLOCK)).toEqual({
      content: input,
      action: 'conflict',
      conflict: expect.objectContaining({ kind: 'blocked', key: 'mcp_servers', form }),
    });
    expect(removeTomlTable(input, HEADER).action).toBe('not-found');
    expect(tomlDefinesTable(input, HEADER)).toBe(false);
  });

  it('codegraph inside an inline mcp_servers table is reported, never edited', () => {
    const input = `${top}\nmcp_servers = { codegraph = { command = "codegraph", args = ["serve", "--mcp"] } }\n`;
    expect(upsertTomlTable(input, HEADER, BLOCK).action).toBe('conflict');
    expect(removeTomlTable(input, HEADER)).toEqual({
      content: input,
      action: 'conflict',
      conflict: expect.objectContaining({ key: 'mcp_servers', form: 'an inline table', line: 2 }),
    });
    expect(tomlDefinesTable(input, HEADER)).toBe(true);
  });
});

describe('Installer — Codex install, re-install, refresh and uninstall find the table however it is written (#2562)', () => {
  let tmpHome: string;
  let tmpCwd: string;
  let origCwd: string;
  let homeRestore: { restore: () => void };

  beforeEach(() => {
    tmpHome = mkTmpDir('codex2562-home');
    tmpCwd = mkTmpDir('codex2562-cwd');
    origCwd = process.cwd();
    process.chdir(tmpCwd);
    homeRestore = setHome(tmpHome);
  });

  afterEach(() => {
    homeRestore.restore();
    process.chdir(origCwd);
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  });

  const configToml = () => path.join(tmpHome, '.codex', 'config.toml');
  function writeConfig(text: string): void {
    fs.mkdirSync(path.dirname(configToml()), { recursive: true });
    fs.writeFileSync(configToml(), text);
  }
  const block = buildTomlTable('mcp_servers.codegraph', { command: 'codegraph', args: ['serve', '--mcp'] });

  it('the reported indented table: detected, replaced once, unchanged after, refreshed in place, removed by uninstall', () => {
    const siblings = 'model = "o3"\n\n[mcp_servers]\n\n  [mcp_servers.other]\n    command = "other-server"\n';
    writeConfig(`${siblings}\n  [mcp_servers.codegraph]\n    command = "codegraph"\n    args = ["serve", "--mcp"]\n`);
    const codex = getTarget('codex')!;
    expect(codex.detect('global').alreadyConfigured).toBe(true);

    const first = codex.install('global', { autoAllow: false });
    expect(first.files.find((f) => f.path === configToml())!.action).toBe('updated');
    expect(fs.readFileSync(configToml(), 'utf-8')).toBe(`${siblings}\n${block}\n`);
    expect(codex.install('global', { autoAllow: false }).files.find((f) => f.path === configToml())!.action).toBe('unchanged');
    expect(refreshTargets(ALL_TARGETS, 'global').find((r) => r.id === 'codex')!.status).toBe('unchanged');

    codex.uninstall('global');
    expect(fs.readFileSync(configToml(), 'utf-8')).toBe(siblings);
    expect(codex.detect('global').alreadyConfigured).toBe(false);
  });

  it('a CRLF config keeps CRLF through install and uninstall', () => {
    writeConfig('model = "o3"\r\n\r\n[mcp_servers.codegraph]\r\ncommand = "codegraph"\r\nargs = ["serve"]\r\n');
    const codex = getTarget('codex')!;
    codex.install('global', { autoAllow: false });
    expect(fs.readFileSync(configToml(), 'utf-8')).toBe(`model = "o3"\r\n\r\n${block.replace(/\n/g, '\r\n')}\r\n`);
    codex.uninstall('global');
    expect(fs.readFileSync(configToml(), 'utf-8')).toBe('model = "o3"\r\n');
  });

  it('an entry written with dotted keys is left as written, with a note; uninstall removes it', () => {
    const input = 'model = "o3"\n\n[mcp_servers]\ncodegraph.command = "codegraph"\ncodegraph.args = ["serve", "--mcp"]\n';
    writeConfig(input);
    const codex = getTarget('codex')!;
    expect(codex.detect('global').alreadyConfigured).toBe(true);

    const result = codex.install('global', { autoAllow: false });
    expect(result.files.find((f) => f.path === configToml())!.action).toBe('unchanged');
    expect(result.notes?.join('\n')).toMatch(/Left the mcp_servers\.codegraph entry in .*config\.toml as you wrote it \(dotted keys, line 4\)/);
    expect(fs.readFileSync(configToml(), 'utf-8')).toBe(input);
    expect(fs.readFileSync(path.join(tmpHome, '.codex', 'AGENTS.md'), 'utf-8')).toContain('codegraph explore');
    expect(refreshTargets(ALL_TARGETS, 'global').find((r) => r.id === 'codex')!.status).toBe('unchanged');

    codex.uninstall('global');
    expect(fs.readFileSync(configToml(), 'utf-8')).toBe('model = "o3"\n\n[mcp_servers]\n');
  });

  it('mcp_servers as an inline table: install refuses with a clear error and changes nothing', () => {
    const input = 'model = "o3"\nmcp_servers = { other = { command = "x" } }\n';
    writeConfig(input);
    expect(() => getTarget('codex')!.install('global', { autoAllow: false })).toThrow(
      /config\.toml sets mcp_servers as an inline table \(line 2\), so a \[mcp_servers\.codegraph\] table can't be added without breaking the file\. Nothing was changed/,
    );
    expect(fs.readFileSync(configToml(), 'utf-8')).toBe(input);
  });

  it('codegraph inside an inline mcp_servers table: uninstall says it can\'t remove it, and leaves the file alone', () => {
    const input = 'model = "o3"\nmcp_servers = { codegraph = { command = "codegraph", args = ["serve", "--mcp"] } }\n';
    writeConfig(input);
    const [report] = uninstallTargets([getTarget('codex')!], 'global');
    expect(report!.notes.join('\n')).toMatch(/sets mcp_servers\.codegraph inside mcp_servers \(an inline table, line 2\), which CodeGraph can't edit safely/);
    expect(fs.readFileSync(configToml(), 'utf-8')).toBe(input);
  });
});

// ---------------------------------------------------------------------------
// Hermes: no toolset entry, and the user's MCP entry is theirs (#2485)
//
// Install and refresh appended `mcp-codegraph` to `platform_toolsets.cli`.
// Hermes up to 0.22.2 rejects that name at startup ("Unknown toolsets"), and
// 0.22.4 reads it as naming codegraph, which turns the list into an MCP
// allowlist and hides every other server from CLI sessions
// (hermes_cli/tools_config.py `_merge_mcp_servers`). No entry is needed: a
// list that names no MCP server loads every enabled one. The refresh also
// replaced the whole `mcp_servers.codegraph` block with CodeGraph's template,
// undoing an absolute command path, timeouts, `enabled: false` and env.
// ---------------------------------------------------------------------------
describe('Installer — Hermes never writes platform_toolsets and keeps the user\'s MCP entry (#2485)', () => {
  let tmpHome: string;
  let tmpCwd: string;
  let origCwd: string;
  let homeRestore: { restore: () => void };

  beforeEach(() => {
    tmpHome = mkTmpDir('hermes2485-home');
    tmpCwd = mkTmpDir('hermes2485-cwd');
    origCwd = process.cwd();
    process.chdir(tmpCwd);
    homeRestore = setHome(tmpHome);
  });

  afterEach(() => {
    homeRestore.restore();
    process.chdir(origCwd);
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  });

  const hermes = getTarget('hermes')!;
  const config = () => path.join(tmpHome, '.hermes', 'config.yaml');
  function writeConfig(text: string): void {
    fs.mkdirSync(path.dirname(config()), { recursive: true });
    fs.writeFileSync(config(), text);
  }
  const read = () => fs.readFileSync(config(), 'utf-8');
  const codegraphKeys = (text: string) => text.split(/\r?\n/).filter((l) => /^\s*["']?codegraph["']?\s*:/.test(l)).length;
  const OTHERS = 'mcp_servers:\n  agentmail:\n    command: npx\n    args:\n    - -y\n    - agentmail-mcp\n';
  const ENTRY = '  codegraph:\n    command: codegraph\n    args:\n      - serve\n      - --mcp\n    timeout: 120\n    connect_timeout: 60\n    enabled: true\n';

  it('a fresh install writes the server and no platform_toolsets', () => {
    hermes.install('global', { autoAllow: false });
    expect(read()).toBe(`mcp_servers:\n${ENTRY}`);
    expect(hermes.install('global', { autoAllow: false }).files[0]!.action).toBe('unchanged');
    expect(hermes.printConfig('global')).not.toContain('platform_toolsets');
  });

  it('the mcp-codegraph line an earlier install added is taken out, so every server loads again; a second refresh is unchanged', () => {
    const before = `model: big\n${OTHERS}${ENTRY}platform_toolsets:\n  cli:\n  - hermes-cli\n  - browser\n`;
    writeConfig(`model: big\n${OTHERS}${ENTRY}platform_toolsets:\n  cli:\n  - hermes-cli\n  - browser\n  - mcp-codegraph\n`);
    const report = refreshTargets(ALL_TARGETS, 'global').find((r) => r.id === 'hermes')!;
    expect(report.status).toBe('refreshed');
    expect(read()).toBe(before);
    expect(refreshTargets(ALL_TARGETS, 'global').find((r) => r.id === 'hermes')!.status).toBe('unchanged');
  });

  it('a line the user removed is not put back', () => {
    const text = `model: big\n${OTHERS}${ENTRY}platform_toolsets:\n  cli:\n  - hermes-cli\n`;
    writeConfig(text);
    expect(refreshTargets(ALL_TARGETS, 'global').find((r) => r.id === 'hermes')!.status).toBe('unchanged');
    expect(read()).toBe(text);
  });

  it('in an allowlist of MCP servers, mcp-codegraph becomes codegraph, the name every Hermes version reads', () => {
    writeConfig(`${OTHERS}${ENTRY}platform_toolsets:\n  cli:\n    - hermes-cli\n    - agentmail\n    - mcp-codegraph # added by codegraph\n`);
    hermes.install('global', { autoAllow: false });
    expect(read()).toBe(`${OTHERS}${ENTRY}platform_toolsets:\n  cli:\n    - hermes-cli\n    - agentmail\n    - codegraph\n`);
  });

  it('an allowlist that leaves CodeGraph out is left alone, with a note', () => {
    const text = `${OTHERS}${ENTRY}platform_toolsets:\n  cli:\n  - hermes-cli\n  - agentmail\n`;
    writeConfig(text);
    const result = hermes.install('global', { autoAllow: false });
    expect(result.files[0]!.action).toBe('unchanged');
    expect(result.notes?.join('\n')).toMatch(/platform_toolsets\.cli in .*config\.yaml names MCP servers, so CLI sessions load only those\. Add `codegraph`/);
    expect(read()).toBe(text);
  });

  it('a customized entry is kept byte-for-byte by install and refresh', () => {
    const text = `model: big\n${OTHERS}  codegraph:\n    command: /home/u/.local/bin/codegraph\n    args: [serve, --mcp]\n    timeout: 300\n    connect_timeout: 90\n    enabled: false\n    env:\n      CODEGRAPH_MCP_TOOLS: all\n`;
    writeConfig(text);
    expect(hermes.detect('global').alreadyConfigured).toBe(true);
    expect(hermes.install('global', { autoAllow: false }).files[0]!.action).toBe('unchanged');
    expect(refreshTargets(ALL_TARGETS, 'global').find((r) => r.id === 'hermes')!.status).toBe('unchanged');
    expect(read()).toBe(text);
  });

  it('an entry missing command or args gets only those, at its own indent', () => {
    writeConfig('mcp_servers:\n  codegraph:\n    enabled: true\n    timeout: 300\n');
    hermes.install('global', { autoAllow: false });
    expect(read()).toBe('mcp_servers:\n  codegraph:\n    enabled: true\n    timeout: 300\n    command: codegraph\n    args: [serve, --mcp]\n');
  });

  it('a 4-space-indented mcp_servers gets the new entry at 4 spaces', () => {
    writeConfig('mcp_servers:\n    agentmail:\n        command: npx\n');
    hermes.install('global', { autoAllow: false });
    expect(read()).toBe([
      'mcp_servers:', '    agentmail:', '        command: npx',
      '    codegraph:', '        command: codegraph', '        args:', '            - serve', '            - --mcp',
      '        timeout: 120', '        connect_timeout: 60', '        enabled: true', '',
    ].join('\n'));
  });

  it('an entry written on one line or with a quoted key is found, so no second codegraph key is added', () => {
    for (const entry of ['  codegraph: {command: /opt/bin/codegraph, args: [serve, --mcp]}\n', '  "codegraph":\n    command: /opt/bin/codegraph\n    args: [serve, --mcp]\n']) {
      const text = `mcp_servers:\n${entry}`;
      writeConfig(text);
      expect(hermes.detect('global').alreadyConfigured).toBe(true);
      hermes.install('global', { autoAllow: false });
      expect(read()).toBe(text);
      hermes.uninstall('global');
      expect(codegraphKeys(read())).toBe(0);
    }
  });

  it('mcp_servers written as a one-line mapping: install refuses with a clear error and changes nothing; {} becomes a block', () => {
    const text = 'model: big\nmcp_servers: {agentmail: {command: npx, args: [-y, agentmail-mcp]}}\n';
    writeConfig(text);
    expect(() => hermes.install('global', { autoAllow: false })).toThrow(
      /config\.yaml writes mcp_servers as a one-line mapping \(line 2\), so CodeGraph can't add its server without rewriting it\. Nothing was changed/,
    );
    expect(read()).toBe(text);

    writeConfig('model: big\nmcp_servers: {}\n');
    hermes.install('global', { autoAllow: false });
    expect(read()).toBe(`model: big\nmcp_servers:\n${ENTRY}`);
  });

  it('codegraph inside a one-line mcp_servers mapping is left as written; uninstall says it can\'t remove it', () => {
    const text = 'mcp_servers: {codegraph: {command: codegraph, args: [serve, --mcp]}}\n';
    writeConfig(text);
    expect(hermes.detect('global').alreadyConfigured).toBe(true);
    const result = hermes.install('global', { autoAllow: false });
    expect(result.notes?.join('\n')).toMatch(/Left the mcp_servers\.codegraph entry in .*config\.yaml \(line 1\) as you wrote it/);
    const removed = hermes.uninstall('global');
    expect(removed.notes?.join('\n')).toMatch(/inside a one-line mcp_servers mapping \(line 1\), which CodeGraph can't edit safely/);
    expect(read()).toBe(text);
  });

  it('a CRLF config stays CRLF', () => {
    writeConfig(`model: big\r\nplatform_toolsets:\r\n  cli:\r\n  - hermes-cli\r\n  - mcp-codegraph\r\n`);
    hermes.install('global', { autoAllow: false });
    expect(read()).toBe(`model: big\r\nplatform_toolsets:\r\n  cli:\r\n  - hermes-cli\r\n\r\nmcp_servers:\r\n${ENTRY.replace(/\n/g, '\r\n')}`);
  });

  it('uninstall removes the server and any codegraph toolset name, and keeps the rest', () => {
    writeConfig(`${OTHERS}${ENTRY}platform_toolsets:\n  cli:\n  - hermes-cli\n  - agentmail\n  - codegraph\n  telegram:\n  - hermes-telegram\n`);
    hermes.uninstall('global');
    expect(read()).toBe(`${OTHERS}platform_toolsets:\n  cli:\n  - hermes-cli\n  - agentmail\n  telegram:\n  - hermes-telegram\n`);
    expect(hermes.detect('global').alreadyConfigured).toBe(false);
  });
});

describe('Installer — removing configs that only contain CodeGraph', () => {
  const dirs = useTmpDirs('empty-config-uninstall');

  for (const [label, id, configIndex] of [
    ['Codex TOML', 'codex', 0],
    ['Factory Droid JSON', 'droid', 0],
    ['Codex hooks JSON', 'codex', 2],
    ['DeepSeek Harness patch', 'dsh', 0],
  ] as const) {
    const target = getTarget(id)!;
    const seed = () => {
      const result = target.install('global', { autoAllow: false, promptHook: configIndex === 2 });
      const file = target.describePaths('global')[configIndex]!;
      const otherPaths = result.files.map(({ path }) => path).filter((candidate) => candidate !== file);
      return { file, otherPaths };
    };

    it(`${label}: reports refusal and keeps successful removals`, () => {
      const { file, otherPaths } = seed();
      const original = fs.readFileSync(file, 'utf-8');
      const unlink = denyUnlink(file);
      try {
        const reports = uninstallTargets([target], 'global');

        expect(unlink).toHaveBeenCalledWith(file);
        expect(fs.readFileSync(file, 'utf-8')).toBe(original);
        expect(reports[0]!.removedPaths).toEqual(otherPaths);
        expect(reports[0]!.notes).toEqual([expect.stringContaining(file)]);
        expect(reports[0]!.notes[0]).toContain('permissions');
        expect(otherPaths.every((candidate) => !fs.existsSync(candidate))).toBe(true);
        expect(uninstallSummary(reports, 'global', false))
          .toBe(`CodeGraph is still in the config of ${target.displayName}, see above.`);
      } finally {
        unlink.mockRestore();
      }
    });

    it(`${label}: does not count a config removed by another process`, () => {
      const { file, otherPaths } = seed();
      for (const other of otherPaths) fs.unlinkSync(other);
      const unlink = removeBeforeUnlink(file);
      try {
        const reports = uninstallTargets([target], 'global');

        expect(unlink).toHaveBeenCalledWith(file);
        expect(fs.existsSync(file)).toBe(false);
        expect(reports[0]).toMatchObject({ status: 'not-configured', removedPaths: [], notes: [] });
        expect(uninstallSummary(reports, 'global', false)).toContain('nothing to remove');
      } finally {
        unlink.mockRestore();
      }
    });

    it(`${label}: counts successful deletion`, () => {
      const { file, otherPaths } = seed();
      for (const other of otherPaths) fs.unlinkSync(other);

      const reports = uninstallTargets([target], 'global');

      expect(fs.existsSync(file)).toBe(false);
      expect(reports[0]).toMatchObject({ status: 'removed', removedPaths: [file], notes: [] });
      expect(uninstallSummary(reports, 'global', false)).toContain(`Removed CodeGraph from 1 agent: ${target.displayName}.`);
    });
  }

  it('reports a refused Codex prompt hook removal when opting out on install', () => {
    const target = getTarget('codex')!;
    const hooks = target.describePaths('global')[2]!;
    target.install('global', { autoAllow: false, promptHook: true });
    const original = fs.readFileSync(hooks, 'utf-8');
    const unlink = denyUnlink(hooks);
    try {
      const result = target.install('global', { autoAllow: false, promptHook: false });

      expect(unlink).toHaveBeenCalledWith(hooks);
      expect(fs.readFileSync(hooks, 'utf-8')).toBe(original);
      expect(result.files.some(({ path }) => path === hooks)).toBe(false);
      expect(result.notes).toEqual([expect.stringContaining(hooks)]);
    } finally {
      unlink.mockRestore();
    }
  });

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0).each(['codex', 'droid'] as const)(
    '%s CLI names the config left in a read-only directory',
    (id) => {
      const target = getTarget(id)!;
      const paths = target.describePaths('local');
      const file = paths[0]!;
      const instructions = paths[1]!;
      const dir = path.dirname(file);
      fs.mkdirSync(dir, { recursive: true });
      const original = id === 'codex' ? '[mcp_servers.codegraph]\ncommand = "codegraph"\n'
        : '{"mcpServers":{"codegraph":{"command":"codegraph"}}}\n';
      fs.writeFileSync(file, original);
      fs.writeFileSync(instructions, `${CODEGRAPH_INSTRUCTIONS_BLOCK}\n`);

      fs.chmodSync(dir, 0o555);
      const run = () => spawnSync(process.execPath, [
        path.resolve(__dirname, '../dist/bin/codegraph.js'), 'uninstall', '--yes', '--location', 'local', '--target', id,
      ], {
        cwd: dirs.cwd(),
        encoding: 'utf-8',
        env: { ...process.env, CODEGRAPH_NO_DAEMON: '1', NO_COLOR: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 120_000,
      });
      let result;
      try {
        result = run();
      } finally {
        fs.chmodSync(dir, 0o755);
      }

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(fs.readFileSync(file, 'utf-8')).toBe(original);
      expect(result.stdout).toContain(`Could not remove CodeGraph from ${file}`);
      expect(result.stdout).toContain(`CodeGraph is still in the config of ${target.displayName}, see above.`);
      expect(result.stdout).not.toContain(`removed ${file}`);
      expect(result.stdout).toContain(`${target.displayName}: removed ${instructions}`);
      expect(fs.existsSync(instructions)).toBe(false);

      fs.unlinkSync(file);
      const absent = run();
      expect(absent.status, absent.stdout + absent.stderr).toBe(0);
      expect(absent.stdout).toContain('CodeGraph was not configured in any local agent');
      expect(absent.stdout).not.toContain('Could not remove CodeGraph');
    },
  );
});

describe('Installer — removing CodeGraph-only strict JSON configs', () => {
  const dirs = useTmpDirs('strict-json-uninstall');
  const original = '{"mcpServers":{"codegraph":{"command":"codegraph"}}}\n';

  for (const [label, id, location, configPath] of [
    ['Copilot CLI', 'copilot-cli', 'global', () => path.join(dirs.home(), '.copilot', 'mcp-config.json')],
    ['Claude legacy local', 'claude', 'local', () => path.join(dirs.cwd(), '.claude.json')],
  ] as const) {
    const target = getTarget(id)!;
    const seed = () => {
      const file = configPath();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, original);
      return file;
    };

    it(`${label}: reports the retained config when unlink is denied and still sweeps Cursor`, () => {
      const file = seed();
      const cursor = getTarget('cursor')!;
      const [cursorConfig] = cursor.describePaths(location);
      cursor.install(location, { autoAllow: false });
      const unlink = denyUnlink(file);
      try {
        const reports = uninstallTargets([target, cursor], location);

        expect(unlink).toHaveBeenCalledWith(file);
        expect(fs.readFileSync(file, 'utf-8')).toBe(original);
        expect(reports[0]).toMatchObject({ removedPaths: [], notes: [expect.stringContaining(file)] });
        expect(reports[0]!.notes[0]).toContain('permissions');
        expect(reports[1]).toMatchObject({ status: 'removed', removedPaths: [cursorConfig], notes: [] });
        expect(cursor.detect(location).alreadyConfigured).toBe(false);
        expect(uninstallSummary(reports, location, false)).toBe(
          `Removed CodeGraph from 1 agent: Cursor. Restart it to apply. CodeGraph is still in the config of ${target.displayName}, see above.`,
        );
      } finally {
        unlink.mockRestore();
      }
    });

    it(`${label}: treats an already deleted config as absent`, () => {
      const file = seed();
      const unlink = removeBeforeUnlink(file);
      try {
        const result = target.uninstall(location);

        expect(unlink).toHaveBeenCalledWith(file);
        expect(fs.existsSync(file)).toBe(false);
        const configResult = result.files.find(({ path }) => path === file);
        expect(configResult?.action).toBe(id === 'copilot-cli' ? 'not-found' : undefined);
      } finally {
        unlink.mockRestore();
      }
    });

    it(`${label}: reports successful deletion`, () => {
      const file = seed();

      const reports = uninstallTargets([target], location);

      expect(fs.existsSync(file)).toBe(false);
      expect(reports[0]).toMatchObject({ status: 'removed', removedPaths: [file], notes: [] });
    });
  }

  it('Claude keeps successful edits to the active config when legacy deletion is denied', () => {
    const claude = getTarget('claude')!;
    const legacy = path.join(dirs.cwd(), '.claude.json');
    const active = path.join(dirs.cwd(), '.mcp.json');
    fs.writeFileSync(legacy, original);
    fs.writeFileSync(active, '{"mcpServers":{"codegraph":{"command":"codegraph"},"other":{"command":"other"}},"setting":true}\n');
    const unlink = denyUnlink(legacy);
    try {
      const reports = uninstallTargets([claude], 'local');

      expect(fs.readFileSync(legacy, 'utf-8')).toBe(original);
      expect(JSON.parse(fs.readFileSync(active, 'utf-8'))).toEqual({ mcpServers: { other: { command: 'other' } }, setting: true });
      expect(reports[0]).toMatchObject({
        status: 'removed', removedPaths: [active], notes: [expect.stringContaining(legacy)],
      });
      expect(uninstallSummary(reports, 'local', false))
        .toBe(`CodeGraph is still in the config of ${claude.displayName}, see above.`);
    } finally {
      unlink.mockRestore();
    }
  });
});

describe('Installer — uninstallTargets sweep (codegraph uninstall)', () => {
  let tmpHome: string;
  let tmpCwd: string;
  let origCwd: string;
  let homeRestore: { restore: () => void };

  beforeEach(() => {
    tmpHome = mkTmpDir('un-home');
    tmpCwd = mkTmpDir('un-cwd');
    origCwd = process.cwd();
    process.chdir(tmpCwd);
    homeRestore = setHome(tmpHome);
  });

  afterEach(() => {
    homeRestore.restore();
    process.chdir(origCwd);
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  });

  it('sweeps every agent it was installed on and reports removed for each (global)', () => {
    for (const t of ALL_TARGETS) {
      if (t.supportsLocation('global')) t.install('global', { autoAllow: true });
    }

    const reports = uninstallTargets(ALL_TARGETS, 'global');

    for (const t of ALL_TARGETS) {
      const r = reports.find((x) => x.id === t.id)!;
      expect(r.status).toBe('removed');
      expect(r.removedPaths.length).toBeGreaterThan(0);
      // The actual config is gone afterward.
      expect(t.detect('global').alreadyConfigured).toBe(false);
    }
  });

  it('is safe on a clean slate — every agent reports not-configured, nothing removed', () => {
    const reports = uninstallTargets(ALL_TARGETS, 'global');
    for (const r of reports) {
      expect(r.status).toBe('not-configured');
      expect(r.removedPaths).toEqual([]);
    }
  });

  it('reports partial uninstall when marked instructions cleanup is denied', () => {
    const qwen = getTarget('qwen')!;
    const [config, instructions] = qwen.describePaths('global');
    qwen.install('global', { autoAllow: false });
    const original = fs.readFileSync(instructions!, 'utf-8');
    const unlink = denyUnlink(instructions!);
    try {
      const reports = uninstallTargets([qwen], 'global');

      expect(unlink).toHaveBeenCalledWith(instructions);
      expect(fs.readFileSync(instructions!, 'utf-8')).toBe(original);
      expect(qwen.detect('global').alreadyConfigured).toBe(false);
      expect(reports[0]!.removedPaths).toEqual([config]);
      expect(reports[0]!.notes).toEqual([expect.stringContaining(instructions)]);
      expect(uninstallSummary(reports, 'global', false))
        .toBe(`CodeGraph is still in the config of ${qwen.displayName}, see above.`);
    } finally {
      unlink.mockRestore();
    }
  });

  it('reports only its own changes when marked instructions cleanup races another removal', () => {
    const qwen = getTarget('qwen')!;
    const [config, instructions] = qwen.describePaths('global');
    qwen.install('global', { autoAllow: false });
    const unlink = removeBeforeUnlink(instructions!);
    try {
      const reports = uninstallTargets([qwen], 'global');

      expect(unlink).toHaveBeenCalledWith(instructions);
      expect(fs.existsSync(instructions!)).toBe(false);
      expect(qwen.detect('global').alreadyConfigured).toBe(false);
      expect(reports[0]).toMatchObject({ removedPaths: [config], notes: [] });
      expect(uninstallSummary(reports, 'global', false)).toContain(`Removed CodeGraph from 1 agent: ${qwen.displayName}.`);
    } finally {
      unlink.mockRestore();
    }
  });

  it('reports removed only for agents that were actually configured', () => {
    // Install on Claude only; the rest stay untouched.
    getTarget('claude')!.install('global', { autoAllow: true });

    const reports = uninstallTargets(ALL_TARGETS, 'global');

    const claude = reports.find((r) => r.id === 'claude')!;
    expect(claude.status).toBe('removed');
    expect(claude.displayName).toBe(getTarget('claude')!.displayName);

    for (const r of reports.filter((x) => x.id !== 'claude')) {
      expect(r.status).toBe('not-configured');
    }
  });

  it('marks global-only agents as unsupported for a local sweep (and never touches them)', () => {
    const reports = uninstallTargets(ALL_TARGETS, 'local');
    for (const t of ALL_TARGETS) {
      const r = reports.find((x) => x.id === t.id)!;
      if (t.supportsLocation('local')) {
        expect(r.status).toBe('not-configured');
      } else {
        expect(r.status).toBe('unsupported');
        expect(r.removedPaths).toEqual([]);
        expect(r.notes[0]).toMatch(/global-only/);
      }
    }
  });

  it('is idempotent — a second sweep finds nothing left to remove', () => {
    for (const t of ALL_TARGETS) {
      if (t.supportsLocation('global')) t.install('global', { autoAllow: true });
    }
    const first = uninstallTargets(ALL_TARGETS, 'global');
    expect(first.some((r) => r.status === 'removed')).toBe(true);

    const second = uninstallTargets(ALL_TARGETS, 'global');
    for (const r of second) {
      expect(r.status).toBe('not-configured');
      expect(r.removedPaths).toEqual([]);
    }
  });

  it('a --target subset removes only the chosen agents, leaving siblings configured', () => {
    getTarget('claude')!.install('global', { autoAllow: true });
    getTarget('cursor')!.install('global', { autoAllow: true });

    const reports = uninstallTargets(resolveTargetFlag('claude', 'global'), 'global');

    expect(reports.map((r) => r.id)).toEqual(['claude']);
    expect(reports[0].status).toBe('removed');
    // Cursor was not in the subset — still configured.
    expect(getTarget('cursor')!.detect('global').alreadyConfigured).toBe(true);
    expect(getTarget('claude')!.detect('global').alreadyConfigured).toBe(false);
  });
});

describe('Installer — refreshTargets sweep (codegraph install --refresh)', () => {
  let tmpHome: string;
  let tmpCwd: string;
  let origCwd: string;
  let homeRestore: { restore: () => void };

  beforeEach(() => {
    tmpHome = mkTmpDir('rf-home');
    tmpCwd = mkTmpDir('rf-cwd');
    origCwd = process.cwd();
    process.chdir(tmpCwd);
    homeRestore = setHome(tmpHome);
  });

  afterEach(() => {
    homeRestore.restore();
    process.chdir(origCwd);
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  });

  it('preserves Claude server settings and surrounding JSON on install and refresh', () => {
    const claude = getTarget('claude')!;
    const file = claude.describePaths('global')[0]!;
    const before = '{\n  "duplicate" : 1.50,\n  "duplicate": 2,\n';
    const after = '\n  "other" : [ 3, 4 ]\n}\n';
    fs.writeFileSync(file, before +
      '  "mcpServers": {\n    "codegraph": {"command":"my-codegraph","env":{"KEEP":"yes"}}\n  },' + after);

    const installed = claude.install('global', { autoAllow: false });
    expect(installed.files).toContainEqual({ path: file, action: 'updated' });
    const text = fs.readFileSync(file, 'utf-8');
    expect(JSON.parse(text).mcpServers.codegraph).toEqual({
      command: 'my-codegraph', env: { KEEP: 'yes' }, args: ['serve', '--mcp'],
      type: 'stdio', alwaysLoad: true,
    });
    expect(text.startsWith(before)).toBe(true);
    expect(text.endsWith(after)).toBe(true);
    expect(refreshTargets([claude], 'global')[0]?.status).toBe('unchanged');
    expect(refreshTargets([claude], 'global')[0]?.status).toBe('unchanged');
    expect(fs.readFileSync(file, 'utf-8')).toBe(text);
  });

  it.each(['opencode', 'copilot-vscode'] as const)('preserves %s server settings and surrounding JSON on refresh and uninstall', (id) => {
    const target = getTarget(id)!;
    const file = target.describePaths('global')[0]!;
    const head = id === 'opencode'
      ? '{\n  "$schema":"https://opencode.ai/config.json",\n  "mcp": { "servers": {\n'
      : '{\n  "servers": {\n';
    const tail = '    // about the other server\n    "other" : { "command":"another-server" }\n' +
      (id === 'opencode' ? '  } },\n' : '  },\n') + '  "display" : 1.50\n}\n';
    const command = id === 'opencode' ? '["my-codegraph","serve","--mcp"]' : '"my-codegraph"';
    const switches = id === 'opencode' ? '      "disabled" : true,\n      "codemode" : true,\n' : '';
    const server = `    "codegraph": {\n      "command":${command}, // custom launch\n${switches}      "env" : { "KEEP":"yes" }\n    },\n`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, head + server + tail);

    expect(refreshTargets([target], 'global')[0]?.status).toBe('refreshed');
    const text = fs.readFileSync(file, 'utf-8');
    expect(text).toContain(`"command":${command}, // custom launch`);
    expect(text).toContain('"env" : { "KEEP":"yes" }');
    if (switches) expect(text).toContain(switches);
    expect(text.endsWith(tail)).toBe(true);
    expect(refreshTargets([target], 'global')[0]?.status).toBe('unchanged');
    expect(refreshTargets([target], 'global')[0]?.status).toBe('unchanged');
    expect(fs.readFileSync(file, 'utf-8')).toBe(text);
    target.uninstall('global');
    expect(fs.readFileSync(file, 'utf-8')).toBe(head + tail);
  });

  function plantServerConfig(id: string, text: string): string {
    const file = getTarget(id)!.describePaths('global')[0]!;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  }

  it.each([
    ['claude', 'mcpServers', 'command'], ['cursor', 'mcpServers', 'args'],
    ['gemini', 'mcpServers', 'type'], ['kiro', 'mcpServers', 'command'],
    ['antigravity', 'mcpServers', 'args'], ['copilot-cli', 'mcpServers', 'tools'],
    ['copilot-vscode', 'servers', 'args'], ['copilot-jetbrains', 'servers', 'command'],
    ['bob', 'mcpServers', 'command'], ['droid', 'mcpServers', 'args'],
    ['windsurf', 'mcpServers', 'command'], ['qwen', 'mcpServers', 'command'],
    ['kimi', 'mcpServers', 'args'], ['qoder', 'mcpServers', 'command'],
    ['pi', 'mcpServers', 'args'], ['opencode', 'servers', 'command'],
  ])('%s refuses repeated keys in its server path', (id, list, field) => {
    const target = getTarget(id)!;
    const wrap = (body: string) => id === 'opencode' ? `{"mcp":{${body}}}\n` : `{${body}}\n`;
    const seed = (body: string) => plantServerConfig(id, wrap(body));
    const repeatedField = `"${list}":{"codegraph":{"${field}":1,"${field}":2}}`;
    const fieldFile = seed(repeatedField);
    expect(() => target.install('global', { autoAllow: false })).toThrow(`${list}.codegraph.${field}`);
    expect(fs.readFileSync(fieldFile, 'utf-8')).toBe(wrap(repeatedField));

    for (const body of [`"${list}":{},"${list}":{"codegraph":{}}`, `"${list}":{"codegraph":{},"codegr\\u0061ph":{}}`]) {
      const file = seed(body);
      expect(() => target.install('global', { autoAllow: false })).toThrow('more than once');
      expect(refreshTargets([target], 'global')[0]).toMatchObject({ status: 'failed', changedPaths: [], error: expect.stringContaining(file) });
      const [report] = uninstallTargets([target], 'global');
      expect(report?.removedPaths).not.toContain(file);
      expect(report?.notes.join('\n')).toContain(file);
      expect(fs.readFileSync(file, 'utf-8')).toBe(wrap(body));
    }
  });

  it.each([
    ['cursor', 'mcpServers', ['serve', '--mcp'], ['serve', '--mcp', '--path', '${workspaceFolder}']],
    ['copilot-vscode', 'servers', ['serve', '--mcp', '--path', '${workspaceFolder}'], ['serve', '--mcp']],
  ] as const)('%s updates its older default launch arguments while retaining custom commands', (id, list, args, updated) => {
    const target = getTarget(id)!;
    for (const command of ['codegraph', 'custom-wrapper']) {
      const entry = { type: 'stdio', command, args, env: { KEEP: 'yes' } };
      const bytes = JSON.stringify({ [list]: { codegraph: entry } });
      const file = plantServerConfig(id, bytes);
      target.install('global', { autoAllow: false });
      const text = fs.readFileSync(file, 'utf-8');
      if (command === 'codegraph') {
        expect(JSON.parse(text)[list].codegraph).toEqual({ ...entry, args: updated });
      } else {
        expect(text).toBe(bytes);
      }
    }
  });

  it('preserves a remote VS Code server without adding local launch fields', () => {
    const vscode = getTarget('copilot-vscode')!;
    const bytes = '{ "servers" : { "codegraph": { "type":"http", "url":"https://example.test/mcp" } } }\n';
    const file = plantServerConfig('copilot-vscode', bytes);
    expect(vscode.install('global', { autoAllow: false }).files[0]?.action).toBe('unchanged');
    expect(fs.readFileSync(file, 'utf-8')).toBe(bytes);
  });

  it.each([
    ['gemini', 'mcpServers', 'httpUrl'], ['gemini', 'mcpServers', 'url'],
    ['cursor', 'mcpServers', 'url'], ['copilot-vscode', 'servers', 'url'],
    ['qwen', 'mcpServers', 'httpUrl'], ['antigravity', 'mcpServers', 'serverUrl'],
  ])('%s keeps its implicit remote transport in %s.%s', (id, list, endpoint) => {
    const target = getTarget(id)!;
    const text = JSON.stringify({ [list]: { codegraph: { [endpoint]: 'https://example.test/mcp', headers: { X: 'keep' } } } });
    const file = plantServerConfig(id, text);
    expect(target.install('global', { autoAllow: false }).files[0]?.action).toBe('unchanged');
    expect(refreshTargets([target], 'global')[0]?.status).toBe('unchanged');
    expect(fs.readFileSync(file, 'utf-8')).toBe(text);
  });

  it.each([
    ['cursor', 'mcpServers', ['serve', '--mcp'], ['serve', '--mcp', '--path', '${workspaceFolder}']],
    ['copilot-vscode', 'servers', ['serve', '--mcp', '--path', '${workspaceFolder}'], ['serve', '--mcp']],
  ] as const)('%s updates old default args in one refresh when command is missing', (id, list, args, updated) => {
    const target = getTarget(id)!;
    const file = plantServerConfig(id, JSON.stringify({ [list]: { codegraph: { args } } }));
    expect(refreshTargets([target], 'global')[0]?.status).toBe('refreshed');
    const text = fs.readFileSync(file, 'utf-8');
    expect(JSON.parse(text)[list].codegraph).toMatchObject({ command: 'codegraph', args: updated });
    expect(refreshTargets([target], 'global')[0]?.status).toBe('unchanged');
    expect(fs.readFileSync(file, 'utf-8')).toBe(text);
  });

  it.each([
    ['cursor', 'mcpServers'], ['copilot-vscode', 'servers'], ['qwen', 'mcpServers'],
  ])('%s reports an ambiguous server list when refresh sees an empty last definition', (id, list) => {
    const target = getTarget(id)!;
    const text = `{"${list}":{"codegraph":{"command":"custom"}},"${list}":{}}`;
    const file = plantServerConfig(id, text);
    expect(refreshTargets([target], 'global')[0]).toMatchObject({ status: 'failed', changedPaths: [], error: expect.stringContaining('more than once') });
    expect(fs.readFileSync(file, 'utf-8')).toBe(text);
  });

  it.each(['claude', 'antigravity'] as const)('%s carries custom settings to its current config and preflights both paths', (id) => {
    const target = getTarget(id)!;
    const location = id === 'claude' ? 'local' : 'global';
    const legacy = id === 'claude' ? path.join(tmpCwd, '.claude.json')
      : path.join(tmpHome, '.gemini', 'antigravity', 'mcp_config.json');
    if (id === 'antigravity') {
      const dir = path.join(tmpHome, '.gemini', 'config');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, '.migrated'), '');
    }
    const file = target.describePaths(location)[0]!;
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}');
    fs.writeFileSync(legacy, '{"mcpServers":{"codegraph":{"command":"pinned","env":{"CUSTOM":"yes"}}}}');
    target.install(location, { autoAllow: false });
    expect(JSON.parse(fs.readFileSync(file, 'utf-8')).mcpServers.codegraph)
      .toMatchObject({ command: 'pinned', env: { CUSTOM: 'yes' } });

    const original = '{"mcpServers":{"codegraph":{"env":{"KEEP":"yes"}}}}';
    const duplicate = '{"mcpServers":{"codegraph":{"command":"one"},"codegraph":{"command":"two"}}}';
    fs.writeFileSync(file, original);
    fs.writeFileSync(legacy, duplicate);
    expect(() => target.install(location, { autoAllow: false })).toThrow('more than once');
    expect(refreshTargets([target], location)[0]).toMatchObject({ status: 'failed', changedPaths: [] });
    const [report] = uninstallTargets([target], location);
    expect(report?.removedPaths).toEqual([]);
    expect(report?.notes.join(' ')).toContain(legacy);
    expect(fs.readFileSync(file, 'utf-8')).toBe(original);
    expect(fs.readFileSync(legacy, 'utf-8')).toBe(duplicate);
  });

  it.each([
    ['incompatible transports', '{"mcp":{"codegraph":{"type":"local","enabled":true,"command":["pinned"]},"servers":{"codegraph":{"type":"remote","url":"https://example.test"}}}}'],
    ['more than once', String.raw`{"mcp":{"codegraph":{"type":"local","enabled":false,"environment":{"KEEP":"one","K\u0045EP":"two"}}}}`],
  ])('OpenCode leaves an ambiguous legacy config intact when it defines %s', (error, text) => {
    const target = getTarget('opencode')!;
    const file = plantServerConfig('opencode', text);
    expect(refreshTargets([target], 'global')[0]).toMatchObject({ status: 'failed', changedPaths: [], error: expect.stringContaining(error) });
    expect(fs.readFileSync(file, 'utf-8')).toBe(text);
  });

  it('migrates custom OpenCode settings and refuses conflicting settings', () => {
    const opencode = getTarget('opencode')!;
    const legacy = { type: 'local', enabled: false, command: ['custom-wrapper'], environment: { KEEP: 'yes' } };
    const bytes = JSON.stringify({ mcp: { codegraph: legacy, servers: { codegraph: { timeout: 9000 } } } });
    const file = plantServerConfig('opencode', bytes);
    opencode.install('global', { autoAllow: false });
    const config = parsesAs(fs.readFileSync(file, 'utf-8'));
    expect(config.mcp.codegraph).toBeUndefined();
    expect(config.mcp.servers.codegraph).toEqual({
      type: 'local', command: ['custom-wrapper'], environment: { KEEP: 'yes' },
      disabled: true, codemode: false, timeout: 9000,
    });

    const conflicting = JSON.stringify({ mcp: { codegraph: legacy, servers: { codegraph: { command: ['other-wrapper'] } } } });
    fs.writeFileSync(file, conflicting);
    expect(() => opencode.install('global', { autoAllow: false })).toThrow('conflicting "command"');
    expect(fs.readFileSync(file, 'utf-8')).toBe(conflicting);
  });

  it.each([['claude', 'local'], ['antigravity', 'global']] as const)(
    '%s rechecks the old path after replacing a hard-linked config on uninstall', (id, location) => {
      const target = getTarget(id)!;
      const legacy = id === 'claude' ? path.join(tmpCwd, '.claude.json')
        : path.join(tmpHome, '.gemini', 'antigravity', 'mcp_config.json');
      if (id === 'antigravity') {
        const dir = path.join(tmpHome, '.gemini', 'config');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, '.migrated'), '');
      }
      const current = target.describePaths(location)[0]!;
      fs.mkdirSync(path.dirname(current), { recursive: true });
      fs.mkdirSync(path.dirname(legacy), { recursive: true });
      const other = { command: 'keep' };
      fs.writeFileSync(current, JSON.stringify({ mcpServers: { codegraph: { command: 'pinned' }, other } }));
      fs.linkSync(current, legacy);

      target.uninstall(location);

      for (const file of [current, legacy]) {
        expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({ mcpServers: { other } });
      }
    },
  );

  it.runIf(canCreateFileSymlink())('keeps the active server when the old link differs only in case', () => {
    const target = getTarget('claude')!;
    const current = path.join(tmpCwd, '.mcp.json');
    const alternate = path.join(tmpCwd, '.MCP.JSON');
    const legacy = path.join(tmpCwd, '.claude.json');
    const settings = { command: 'pinned', env: { KEEP: 'yes' } };
    const content = JSON.stringify({ mcpServers: { codegraph: settings } });
    fs.writeFileSync(current, content);
    const shared = fs.existsSync(alternate);
    if (!shared) fs.writeFileSync(alternate, content);
    fs.symlinkSync(alternate, legacy, 'file');

    target.install('local', { autoAllow: false });

    expect(JSON.parse(fs.readFileSync(current, 'utf-8')).mcpServers?.codegraph).toMatchObject(settings);
    expect(fs.lstatSync(legacy).isSymbolicLink()).toBe(true);
    if (!shared) expect(JSON.parse(fs.readFileSync(alternate, 'utf-8')).mcpServers?.codegraph).toBeUndefined();
    expect(refreshTargets([target], 'local')[0]?.status).toBe('unchanged');
  });

  it.runIf(canCreateFileSymlink()).each([
    ['claude', 'local', true], ['claude', 'local', false],
    ['antigravity', 'global', true], ['antigravity', 'global', false],
  ] as const)('%s keeps aliased old and current %s configs installed (existing: %s)', (id, location, existing) => {
    const target = getTarget(id)!;
    const legacy = id === 'claude' ? path.join(tmpCwd, '.claude.json')
      : path.join(tmpHome, '.gemini', 'antigravity', 'mcp_config.json');
    if (id === 'antigravity') {
      const dir = path.join(tmpHome, '.gemini', 'config');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, '.migrated'), '');
    }
    const current = target.describePaths(location)[0]!;
    fs.mkdirSync(path.dirname(current), { recursive: true });
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    if (existing) fs.writeFileSync(current, '{"mcpServers":{"codegraph":{"command":"pinned"}}}');
    fs.symlinkSync(current, legacy, 'file');
    target.install(location, { autoAllow: false });
    expect(target.detect(location).alreadyConfigured).toBe(true);
    expect(fs.lstatSync(legacy).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(legacy, 'utf-8')).toBe(fs.readFileSync(current, 'utf-8'));
    if (existing) expect(JSON.parse(fs.readFileSync(current, 'utf-8')).mcpServers.codegraph.command).toBe('pinned');
    expect(refreshTargets([target], location)[0]?.status).toBe('unchanged');
  });

  it.each([false, true])('OpenCode migrates a URL-only server as remote (empty native entry: %s)', (emptyNative) => {
    const target = getTarget('opencode')!;
    const legacy = { url: 'https://example.test/mcp', headers: { X: 'keep' }, enabled: false };
    const file = plantServerConfig('opencode', JSON.stringify({ mcp: {
      codegraph: legacy, ...(emptyNative ? { servers: { codegraph: {} } } : {}),
    } }));
    expect(refreshTargets([target], 'global')[0]?.status).toBe('refreshed');
    const text = fs.readFileSync(file, 'utf-8');
    const { mcp } = JSON.parse(text);
    expect(mcp.codegraph).toBeUndefined();
    expect(mcp.servers.codegraph).toMatchObject({ type: 'remote', url: legacy.url, headers: legacy.headers, disabled: true });
    expect(mcp.servers.codegraph).not.toHaveProperty('command');
    expect(refreshTargets([target], 'global')[0]?.status).toBe('unchanged');
  });

  it('OpenCode refuses a duplicate native setting even when the last value agrees with legacy', () => {
    const target = getTarget('opencode')!;
    const text = String.raw`{"mcp":{"codegraph":{"type":"remote","url":"https://b.test","enabled":true},"servers":{"codegraph":{"type":"remote","disabled":false,"url":"https://a.test","u\u0072l":"https://b.test"}}}}`;
    const file = plantServerConfig('opencode', text);
    expect(refreshTargets([target], 'global')[0]).toMatchObject({ status: 'failed', changedPaths: [], error: expect.stringContaining('more than once') });
    expect(fs.readFileSync(file, 'utf-8')).toBe(text);
  });

  describe('Refresh detection failures', () => {
    afterEach(() => vi.restoreAllMocks());

    it.each([
      ['opencode', 'global'], ['opencode', 'local'],
      ['copilot-vscode', 'global'], ['copilot-vscode', 'local'],
      ['copilot-jetbrains', 'global'],
    ] as const)('%s %s reports a read failure and continues', (id, location) => {
      const target = getTarget(id)!;
      target.install(location, { autoAllow: false });
      const file = target.detect(location).configPath!;
      const before = fs.readFileSync(file, 'utf-8');
      const claude = getTarget('claude')!;
      claude.install(location, { autoAllow: false });
      const claudeMd = path.join(location === 'global' ? tmpHome : tmpCwd, '.claude', 'CLAUDE.md');
      fs.writeFileSync(claudeMd, LEGACY_BLOCK + '\n');
      const originalRead = fs.readFileSync;
      const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((name: fs.PathOrFileDescriptor, ...args: unknown[]) => {
        if (name === file) throw new Error('config read failed');
        return (originalRead as (...args: any[]) => any)(name, ...args);
      }) as typeof fs.readFileSync);
      const reports = refreshTargets([target, claude], location);
      spy.mockRestore();
      expect(reports[0]).toMatchObject({ status: 'failed', error: 'config read failed', changedPaths: [] });
      expect(fs.readFileSync(file, 'utf-8')).toBe(before);
      expect(reports[1].status).toBe('refreshed');
      expect(reports[1].changedPaths).toContain(claudeMd);
    });

    it('skips unsupported and unsafe local targets without detecting them', () => {
      const jetbrains = getTarget('copilot-jetbrains')!;
      const opencode = getTarget('opencode')!;
      const file = opencode.detect('global').configPath!;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{}');
      process.chdir(tmpHome);
      const jetbrainsDetect = vi.spyOn(jetbrains, 'detect');
      const opencodeDetect = vi.spyOn(opencode, 'detect');
      const reports = refreshTargets([jetbrains, opencode], 'local');
      expect(jetbrainsDetect).not.toHaveBeenCalled();
      expect(opencodeDetect).not.toHaveBeenCalled();
      jetbrainsDetect.mockRestore();
      opencodeDetect.mockRestore();
      expect(reports.map((r) => [r.status, r.changedPaths])).toEqual([
        ['unsupported', []], ['not-configured', []],
      ]);
      expect(fs.readFileSync(file, 'utf-8')).toBe('{}');
    });
  });

  it.each([
    ['ConfigNotEditableError', ConfigNotEditableError, 'instructions cannot be edited'],
    ['Error', Error, 'instructions could not be read'],
  ] as const)('reports partial Claude refresh for %s and continues', (_name, ErrorType, message) => {
    const claude = getTarget('claude')!;
    const [mcpPath, , instructionsPath] = claude.describePaths('global');
    claude.install('global', { autoAllow: false });
    fs.writeFileSync(mcpPath, JSON.stringify({ mcpServers: { codegraph: { command: 'codegraph' } } }));
    const instructions = fs.readFileSync(instructionsPath, 'utf-8');

    const opencode = getTarget('opencode')!;
    const [, opencodeInstructions] = opencode.describePaths('global');
    opencode.install('global', { autoAllow: false });
    fs.writeFileSync(opencodeInstructions, LEGACY_BLOCK + '\n');

    const readFile = fs.readFileSync;
    const read = vi.spyOn(fs, 'readFileSync').mockImplementation(((
      source: fs.PathOrFileDescriptor,
      options?: Parameters<typeof fs.readFileSync>[1],
    ) => {
      if (source === instructionsPath) throw new ErrorType(message);
      return readFile(source, options);
    }) as typeof fs.readFileSync);
    try {
      const [failed, refreshed] = refreshTargets([claude, opencode], 'global');
      expect(refreshed).toMatchObject({ id: 'opencode', status: 'refreshed', changedPaths: [opencodeInstructions] });
      expect(JSON.parse(fs.readFileSync(mcpPath, 'utf-8')).mcpServers.codegraph.args).toEqual(['serve', '--mcp']);
      expect(refreshTargets([claude], 'global')[0]).toMatchObject({
        status: 'failed', changedPaths: [], error: message,
      });
      expect(failed).toMatchObject({
        id: 'claude', status: 'failed', changedPaths: [mcpPath], error: message,
      });
    } finally {
      read.mockRestore();
    }
    expect(fs.readFileSync(instructionsPath, 'utf-8')).toBe(instructions);
  });

  it('rewrites a stale instructions block a previous version left, and reports refreshed', () => {
    const claude = getTarget('claude')!;
    claude.install('global', { autoAllow: true });

    // Simulate the file as an old install left it: same markers, the old
    // multi-tool wording.
    const claudeMd = path.join(tmpHome, '.claude', 'CLAUDE.md');
    fs.writeFileSync(claudeMd, LEGACY_BLOCK + '\n');

    const reports = refreshTargets([claude], 'global');
    expect(reports[0].status).toBe('refreshed');
    expect(reports[0].changedPaths).toContain(claudeMd);

    const md = fs.readFileSync(claudeMd, 'utf-8');
    expect(md).not.toContain('codegraph_search');
    expect(md).toContain('codegraph_explore');
  });

  it('never performs a first install — unconfigured agents stay untouched', () => {
    const reports = refreshTargets(ALL_TARGETS, 'global');
    for (const t of ALL_TARGETS) {
      const r = reports.find((x) => x.id === t.id)!;
      expect(r.status).toBe(t.supportsLocation('global') ? 'not-configured' : 'unsupported');
      expect(r.changedPaths).toEqual([]);
      expect(t.detect('global').alreadyConfigured).toBe(false);
    }
  });

  it('preserves the user\'s permission choices (refresh never writes permissions)', () => {
    const claude = getTarget('claude')!;
    claude.install('global', { autoAllow: true });

    // The user has since trimmed the allowlist by hand.
    const settingsPath = path.join(tmpHome, '.claude', 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    settings.permissions.allow = [];
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');

    refreshTargets([claude], 'global');

    const after = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    expect(after.permissions.allow).toEqual([]);
  });

  it('is idempotent — a second sweep on a current machine reports unchanged everywhere', () => {
    for (const t of ALL_TARGETS) {
      if (t.supportsLocation('global')) t.install('global', { autoAllow: true });
    }
    const first = refreshTargets(ALL_TARGETS, 'global');
    // Fresh installs are already current, so even the first sweep may be
    // all-unchanged; what matters is the second definitely is.
    const second = refreshTargets(ALL_TARGETS, 'global');
    for (const r of [...first, ...second]) {
      expect(['unchanged', 'refreshed']).toContain(r.status);
    }
    for (const r of second) {
      expect(r.status).toBe('unchanged');
      expect(r.changedPaths).toEqual([]);
    }
  });

  // `codegraph upgrade` runs this sweep, for both locations, in whatever folder
  // the terminal is in, and a new terminal starts in the home folder. There an
  // agent's project file is its user-wide one (`./.cursor/mcp.json` is
  // `~/.cursor/mcp.json`, `./.codex/config.toml` is `~/.codex/config.toml`), so
  // the local half took every global install for a project's and rewrote it as
  // one: Cursor's server was pinned to the home folder, and `~/AGENTS.md`,
  // `~/GEMINI.md` and `~/QWEN.md` appeared (#3234).
  it('a local sweep from the home folder leaves every agent\'s user-wide setup as it was (#3234)', () => {
    for (const t of ALL_TARGETS) {
      if (t.supportsLocation('global')) t.install('global', { autoAllow: true });
    }
    const snapshot = (root: string): Map<string, string> => {
      const files = new Map<string, string>();
      const walk = (dir: string): void => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else files.set(path.relative(root, full), fs.readFileSync(full, 'utf-8'));
        }
      };
      walk(root);
      return files;
    };
    const before = snapshot(tmpHome);
    // Every agent the global sweep can see, so none of them is skipped for
    // want of a configuration.
    expect(before.size).toBeGreaterThan(ALL_TARGETS.length);

    process.chdir(tmpHome);
    for (const r of refreshTargets(ALL_TARGETS, 'local')) {
      expect(['not-configured', 'unsupported'], r.id).toContain(r.status);
      expect(r.changedPaths, r.id).toEqual([]);
    }

    expect(snapshot(tmpHome)).toEqual(before);
    for (const file of ['AGENTS.md', 'GEMINI.md', 'QWEN.md', 'CLAUDE.md']) {
      expect(fs.existsSync(path.join(tmpHome, file)), file).toBe(false);
    }
    const cursor = JSON.parse(fs.readFileSync(path.join(tmpHome, '.cursor', 'mcp.json'), 'utf-8'));
    expect(cursor.mcpServers.codegraph.args).toContain('${workspaceFolder}');
    // The global half of the same sweep still sees every install.
    for (const r of refreshTargets(ALL_TARGETS, 'global')) {
      expect(['unchanged', 'refreshed', 'unsupported'], r.id).toContain(r.status);
    }
  });

  it('a local sweep inside a project still refreshes what a local install wrote there', () => {
    const codex = getTarget('codex')!;
    codex.install('local', { autoAllow: false });
    const agentsMd = path.join(tmpCwd, 'AGENTS.md');
    fs.writeFileSync(agentsMd, LEGACY_BLOCK + '\n');

    const report = refreshTargets([codex], 'local')[0]!;
    expect(report.status).toBe('refreshed');
    expect(report.changedPaths).toContain(agentsMd);
    expect(fs.readFileSync(agentsMd, 'utf-8')).toContain('codegraph_explore');
  });
});

// ---------------------------------------------------------------------------
// The instructions block never touches anything outside its markers (#2506)
//
// `codegraph upgrade` runs `install --refresh`, which rewrites the block in
// every configured agent's instructions file. The write paired the FIRST
// start marker with the FIRST end marker anywhere in the file, so one stray
// start marker above the real block — an older block whose end marker was
// deleted by hand, or the marker quoted in the user's own notes — made the
// refresh replace everything between the two. With the stray marker on the
// first line, the reported global AGENTS.md came back as just the block.
// ---------------------------------------------------------------------------
describe('Installer — the instructions block keeps everything outside its markers (#2506)', () => {
  const START = CODEGRAPH_SECTION_START;
  const END = CODEGRAPH_SECTION_END;
  const BLOCK = CODEGRAPH_INSTRUCTIONS_BLOCK;
  const BOM = String.fromCharCode(0xfeff);
  const crlf = (s: string) => s.replace(/\n/g, '\r\n');
  // A maintained guidance file like the reporter's, with text below the block too.
  const NOTES = [
    '# Global agent guidance',
    '',
    '## Toolset inventory',
    '- ripgrep, fd, jq',
    '',
    '## Commit policy',
    '- conventional commits',
  ].join('\n');
  const MORE = ['## Runtime notes', '', '- prefer the sandbox'].join('\n');
  // What is left of an older block whose end marker was deleted by hand.
  const STRAY = `${START}\n## CodeGraph\n\n`;

  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkTmpDir('marked');
    file = path.join(dir, 'AGENTS.md');
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function upsert(content: string): { action: string; after: string } {
    fs.writeFileSync(file, content);
    const action = replaceOrAppendMarkedSection(file, BLOCK, START, END);
    return { action, after: fs.readFileSync(file, 'utf-8') };
  }
  function upsertAgain(): { action: string; after: string } {
    const action = replaceOrAppendMarkedSection(file, BLOCK, START, END);
    return { action, after: fs.readFileSync(file, 'utf-8') };
  }
  function remove(content: string): { action: string; after: string | null } {
    fs.writeFileSync(file, content);
    const action = removeMarkedSection(file, START, END);
    return { action, after: fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : null };
  }

  it('a stray start marker on the first line no longer reduces the file to the block (the report)', () => {
    const { action, after } = upsert(`${STRAY}${NOTES}\n\n${LEGACY_BLOCK}\n`);
    expect(action).toBe('updated');
    expect(after).toBe(`${STRAY}${NOTES}\n\n${BLOCK}\n`);
    expect(upsertAgain()).toEqual({ action: 'unchanged', after });
  });

  it('a stray start marker with no block after it: the block is appended, and the next run keeps the text below the stray marker', () => {
    const content = `${NOTES}\n\n${STRAY}old text, end marker deleted\n\n${MORE}\n`;
    const first = upsert(content);
    expect(first.action).toBe('appended');
    expect(first.after).toBe(`${content}\n${BLOCK}\n`);
    expect(upsertAgain()).toEqual({ action: 'unchanged', after: first.after });
  });

  it('the start marker quoted in a sentence of the user\'s is their text, not the edge of a block', () => {
    const prose = `Keep your own notes above the ${START} line.\n\n`;
    const { after } = upsert(`${prose}${NOTES}\n\n${LEGACY_BLOCK}\n`);
    expect(after).toBe(`${prose}${NOTES}\n\n${BLOCK}\n`);
  });

  it('a lone end marker no longer makes every run append another block', () => {
    const content = `${NOTES}\n\nold text, start marker deleted\n${END}\n\n${MORE}\n`;
    const first = upsert(content);
    expect(first.after).toBe(`${content}\n${BLOCK}\n`);
    const second = upsertAgain();
    expect(second).toEqual({ action: 'unchanged', after: first.after });
  });

  it('two blocks: the first is refreshed, the duplicate removed, and the text between them kept', () => {
    const { action, after } = upsert(`${NOTES}\n\n${LEGACY_BLOCK}\n\n${MORE}\n\n${LEGACY_BLOCK}\n`);
    expect(action).toBe('updated');
    expect(after).toBe(`${NOTES}\n\n${BLOCK}\n\n${MORE}\n`);
    expect(upsertAgain()).toEqual({ action: 'unchanged', after });
  });

  it('a CRLF file stays CRLF: the text around the block is untouched and the block takes the file\'s line breaks', () => {
    const { action, after } = upsert(crlf(`${NOTES}\n\n${LEGACY_BLOCK}\n\n${MORE}\n`));
    expect(action).toBe('updated');
    expect(after).toBe(crlf(`${NOTES}\n\n${BLOCK}\n\n${MORE}\n`));
    expect(upsertAgain()).toEqual({ action: 'unchanged', after });
  });

  it('a CRLF file that already holds the current block is left alone', () => {
    const content = crlf(`${NOTES}\n\n${BLOCK}\n`);
    expect(upsert(content)).toEqual({ action: 'unchanged', after: content });
  });

  it('a file without a trailing newline keeps that shape', () => {
    expect(upsert(`${NOTES}\n\n${LEGACY_BLOCK}`).after).toBe(`${NOTES}\n\n${BLOCK}`);
  });

  it('appending keeps every existing byte: nothing is trimmed, only line breaks are added', () => {
    expect(upsert(NOTES).after).toBe(`${NOTES}\n\n${BLOCK}\n`);
    expect(upsert(`${NOTES}\n`).after).toBe(`${NOTES}\n\n${BLOCK}\n`);
    expect(upsert(`${NOTES}\n\n\n`).after).toBe(`${NOTES}\n\n\n${BLOCK}\n`);
    expect(upsert(crlf(`${NOTES}\n`)).after).toBe(crlf(`${NOTES}\n\n${BLOCK}\n`));
  });

  it('a byte-order mark survives', () => {
    expect(upsert(`${BOM}${NOTES}\n\n${LEGACY_BLOCK}\n`).after).toBe(`${BOM}${NOTES}\n\n${BLOCK}\n`);
    expect(upsert(`${BOM}${LEGACY_BLOCK}\n\n${NOTES}\n`).after).toBe(`${BOM}${BLOCK}\n\n${NOTES}\n`);
  });

  it('uninstall removes only the block, never the text after a stray start marker', () => {
    const { action, after } = remove(`${STRAY}${NOTES}\n\n${LEGACY_BLOCK}\n\n${MORE}\n`);
    expect(action).toBe('removed');
    expect(after).toBe(`${STRAY}${NOTES}\n\n${MORE}\n`);
  });

  it('uninstall removes every block, keeps CRLF, and leaves a file holding only stray markers alone', () => {
    expect(remove(crlf(`${NOTES}\n\n${LEGACY_BLOCK}\n\n${MORE}\n\n${LEGACY_BLOCK}\n`)).after).toBe(crlf(`${NOTES}\n\n${MORE}\n`));
    const strays = `${NOTES}\n${START}\n${MORE}\n${END}x\n`;
    expect(remove(strays)).toEqual({ action: 'not-found', after: strays });
    // A file that held nothing but the block is deleted, as before.
    expect(remove(`${LEGACY_BLOCK}\n`)).toEqual({ action: 'removed', after: null });
  });
});

describe('Installer — install --refresh keeps each agent\'s instructions file (#2506)', () => {
  let tmpHome: string;
  let tmpCwd: string;
  let origCwd: string;
  let homeRestore: { restore: () => void };

  beforeEach(() => {
    tmpHome = mkTmpDir('rf2506-home');
    tmpCwd = mkTmpDir('rf2506-cwd');
    origCwd = process.cwd();
    process.chdir(tmpCwd);
    homeRestore = setHome(tmpHome);
  });

  afterEach(() => {
    homeRestore.restore();
    process.chdir(origCwd);
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  });

  // Every target that writes an instructions file, at its global path.
  const INSTRUCTIONS: Array<[string, (home: string) => string]> = [
    ['claude', (home) => path.join(home, '.claude', 'CLAUDE.md')],
    ['codex', (home) => path.join(home, '.codex', 'AGENTS.md')],
    ['gemini', (home) => path.join(home, '.gemini', 'GEMINI.md')],
    ['opencode', (home) => path.join(home, '.config', 'opencode', 'AGENTS.md')],
    ['droid', (home) => path.join(home, '.factory', 'AGENTS.md')],
    ['qwen', (home) => path.join(home, '.qwen', 'QWEN.md')],
    ['dsh', (home) => path.join(home, '.dsh', 'AGENTS.md')],
    ['grok', (home) => path.join(home, '.grok', 'rules', 'codegraph.md')],
    ['kimi', (home) => path.join(home, '.kimi-code', 'AGENTS.md')],
    ['pi', (home) => path.join(home, '.pi', 'agent', 'AGENTS.md')],
    ['vibe', (home) => path.join(home, '.vibe', 'AGENTS.md')],
  ];
  const USER = `${CODEGRAPH_SECTION_START}\n## CodeGraph\n\n# My notes\n\nAlways run the tests first.\n\n`;

  for (const [id, instructionsFile] of INSTRUCTIONS) {
    it(`${id}: the refresh rewrites only the block, and uninstall removes only the block`, () => {
      const target = getTarget(id)!;
      target.install('global', { autoAllow: false });
      const file = instructionsFile(tmpHome);
      fs.writeFileSync(file, `${USER}${LEGACY_BLOCK}\n`);

      const report = refreshTargets(ALL_TARGETS, 'global').find((r) => r.id === id)!;
      expect(report.status).toBe('refreshed');
      expect(report.changedPaths).toContain(file);
      expect(fs.readFileSync(file, 'utf-8')).toBe(`${USER}${blockFor(id)}\n`);
      expect(refreshTargets(ALL_TARGETS, 'global').find((r) => r.id === id)!.status).toBe('unchanged');

      target.uninstall('global');
      expect(fs.readFileSync(file, 'utf-8')).toBe(USER.trimEnd() + '\n');
    });
  }
});

// ---------------------------------------------------------------------------
// OpenCode's block names the tool the way OpenCode lists it (#1267)
//
// OpenCode registers a direct MCP tool as `<server key>_<tool name>`, so under
// the key the installer writes, `codegraph_explore` is
// `codegraph_codegraph_explore` there, and the block's `codegraph_explore` sent
// OpenCode's agents after a tool that doesn't exist. Every other agent keeps
// its block; a file OpenCode shares with one settles on OpenCode's, which names
// the tool both ways.
// ---------------------------------------------------------------------------
describe('Installer — OpenCode\'s instructions block names the tool as OpenCode lists it (#1267)', () => {
  const dirs = useTmpDirs('oc1267');
  const read = (file: string) => fs.readFileSync(file, 'utf-8');
  const globalAgentsMd = () => path.join(dirs.home(), '.config', 'opencode', 'AGENTS.md');
  const projectAgentsMd = () => path.join(dirs.cwd(), 'AGENTS.md');
  const line = (block: string, prefix: string) => block.split('\n').find((l) => l.startsWith(prefix));
  const BARE_EXPLORE = /(?<![A-Za-z0-9_])codegraph_explore(?![A-Za-z0-9_])/;
  const actionOn = (result: { files: Array<{ path: string; action: string }> }, file: string) =>
    result.files.find((f) => f.path === file)?.action;

  it('names the MCP tool `codegraph_codegraph_explore`, keeps the shell line, and maps the name for other agents', () => {
    const mcpLine = line(OPENCODE_INSTRUCTIONS_BLOCK, '- **MCP tool**');
    expect(mcpLine).toContain('`codegraph_codegraph_explore` answers most code questions');
    expect(mcpLine).not.toMatch(BARE_EXPLORE);
    expect(line(OPENCODE_INSTRUCTIONS_BLOCK, '- **Shell**')).toBe(line(CODEGRAPH_INSTRUCTIONS_BLOCK, '- **Shell**'));
    expect(line(OPENCODE_INSTRUCTIONS_BLOCK, '- **Shell**')).toContain('`codegraph explore "<symbol names or question>"`');
    expect(OPENCODE_INSTRUCTIONS_BLOCK).toContain(
      'lists this tool as `codegraph_codegraph_explore` where other agents list `codegraph_explore`; ' +
      'if the server is registered under another key, that key replaces the first `codegraph_`.',
    );
    expect(OPENCODE_INSTRUCTIONS_BLOCK.startsWith(`${CODEGRAPH_SECTION_START}\n`)).toBe(true);
    expect(OPENCODE_INSTRUCTIONS_BLOCK.endsWith(`\n${CODEGRAPH_SECTION_END}`)).toBe(true);
    // The block every other agent writes is the one it always wrote.
    expect(CODEGRAPH_INSTRUCTIONS_BLOCK).not.toContain('codegraph_codegraph_');
  });

  for (const [location, agentsMd] of [['global', globalAgentsMd], ['local', projectAgentsMd]] as const) {
    it(`${location}: install writes OpenCode's block, and installing again changes nothing`, () => {
      const opencode = getTarget('opencode')!;
      expect(actionOn(opencode.install(location, { autoAllow: true }), agentsMd())).toBe('created');
      expect(read(agentsMd())).toBe(`${OPENCODE_INSTRUCTIONS_BLOCK}\n`);
      for (const f of opencode.install(location, { autoAllow: true }).files) expect(f.action, f.path).toBe('unchanged');
    });

    it(`${location}: the block an earlier version wrote is replaced, the user's text kept, and the next install is a no-op`, () => {
      fs.mkdirSync(path.dirname(agentsMd()), { recursive: true });
      const notes = '# My opencode rules\n\nAlways run the tests.\n\n';
      fs.writeFileSync(agentsMd(), `${notes}${CODEGRAPH_INSTRUCTIONS_BLOCK}\n\n## More\n`);
      const opencode = getTarget('opencode')!;

      expect(actionOn(opencode.install(location, { autoAllow: true }), agentsMd())).toBe('updated');
      expect(read(agentsMd())).toBe(`${notes}${OPENCODE_INSTRUCTIONS_BLOCK}\n\n## More\n`);
      expect(actionOn(opencode.install(location, { autoAllow: true }), agentsMd())).toBe('unchanged');
    });
  }

  it('the refresh `codegraph upgrade` runs moves an existing install onto the new block, once', () => {
    getTarget('opencode')!.install('global', { autoAllow: true });
    fs.writeFileSync(globalAgentsMd(), `${CODEGRAPH_INSTRUCTIONS_BLOCK}\n`);

    const report = refreshTargets(ALL_TARGETS, 'global').find((r) => r.id === 'opencode')!;
    expect(report.status).toBe('refreshed');
    expect(report.changedPaths).toEqual([globalAgentsMd()]);
    expect(read(globalAgentsMd())).toBe(`${OPENCODE_INSTRUCTIONS_BLOCK}\n`);
    expect(refreshTargets(ALL_TARGETS, 'global').find((r) => r.id === 'opencode')!.status).toBe('unchanged');
  });

  // Codex, Droid, Kimi and Pi read the project's AGENTS.md too.
  for (const other of ['codex', 'droid', 'kimi', 'pi', 'vibe'] as const) {
    it(`a project AGENTS.md shared with ${other} settles on OpenCode's block in either install order, and re-installs change nothing`, () => {
      for (const order of [[other, 'opencode'], ['opencode', other]]) {
        fs.rmSync(projectAgentsMd(), { force: true });
        for (const id of order) getTarget(id)!.install('local', { autoAllow: true });
        expect(read(projectAgentsMd()), order.join(' then ')).toBe(`${OPENCODE_INSTRUCTIONS_BLOCK}\n`);
        for (const id of order) {
          expect(actionOn(getTarget(id)!.install('local', { autoAllow: true }), projectAgentsMd()), `${id}, after ${order.join(' then ')}`)
            .toBe('unchanged');
        }
      }
    });
  }

  it('another agent leaves OpenCode\'s block in a CRLF file byte for byte', () => {
    const content = `# Team rules\r\n\r\n${OPENCODE_INSTRUCTIONS_BLOCK.replace(/\n/g, '\r\n')}\r\n`;
    fs.writeFileSync(projectAgentsMd(), content);
    expect(actionOn(getTarget('codex')!.install('local', { autoAllow: true }), projectAgentsMd())).toBe('unchanged');
    expect(read(projectAgentsMd())).toBe(content);
  });

  it('another agent still replaces any other block with its own', () => {
    fs.writeFileSync(projectAgentsMd(), `${LEGACY_BLOCK}\n`);
    expect(actionOn(getTarget('codex')!.install('local', { autoAllow: true }), projectAgentsMd())).toBe('updated');
    expect(read(projectAgentsMd())).toBe(`${CODEGRAPH_INSTRUCTIONS_BLOCK}\n`);
  });
});

// ---------------------------------------------------------------------------
// A symbolic link is written through, never replaced (#2721)
//
// Instructions and config files are often symbolic links into a dotfiles or
// team repo (`~/.codex/AGENTS.md -> ~/dotfiles/AGENTS.md`). Every installer
// write went to `<path>.tmp.<pid>` and was renamed onto the path, and a
// rename replaces the link itself: install left a detached copy, so the
// shared file never got CodeGraph's entry and later edits to it never reached
// the agent. Uninstall deleted a link whose file it had emptied.
// ---------------------------------------------------------------------------

/**
 * Whether this machine can create a file symlink. On Windows that needs
 * Developer Mode or admin rights; where it can't, the link tests are skipped,
 * with the reason in their name, rather than passing without running.
 */
function canCreateFileSymlink(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-symlink-probe-'));
  try {
    fs.writeFileSync(path.join(dir, 'target'), '');
    fs.symlinkSync(path.join(dir, 'target'), path.join(dir, 'link'), 'file');
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const FILE_SYMLINKS = canCreateFileSymlink();
const NO_FILE_SYMLINKS = ' — skipped: creating a file symlink needs Developer Mode or admin rights on Windows';

describe('Installer atomic config writes', () => {
  let dir: string;
  let config: string;

  beforeEach(() => {
    dir = mkTmpDir('atomic-config');
    config = path.join(dir, 'config.json');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('updates a config without consuming an existing sibling file', () => {
    const sibling = config + '.tmp.' + process.pid;
    fs.writeFileSync(sibling, 'existing sibling contents');
    fs.writeFileSync(config, 'old config');

    atomicWriteFileSync(config, 'updated config');

    expect(fs.readFileSync(config, 'utf8')).toBe('updated config');
    expect(fs.existsSync(sibling)).toBe(true);
    expect(fs.readFileSync(sibling, 'utf8')).toBe('existing sibling contents');
    expect(fs.readdirSync(dir).sort()).toEqual([path.basename(config), path.basename(sibling)].sort());
  });

  it.runIf(FILE_SYMLINKS)(`leaves a neighboring backup intact${FILE_SYMLINKS ? '' : NO_FILE_SYMLINKS}`, () => {
    const backup = config + '.backup';
    const sibling = config + '.tmp.' + process.pid;
    fs.writeFileSync(backup, 'saved config');
    fs.symlinkSync(backup, sibling, 'file');

    atomicWriteFileSync(config, 'new config');

    expect(fs.readFileSync(backup, 'utf8')).toBe('saved config');
    expect(fs.lstatSync(sibling).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(config).isFile()).toBe(true);
    expect(fs.readFileSync(config, 'utf8')).toBe('new config');
  });

  it('cleans up after a rename failure and keeps existing files', () => {
    const sibling = config + '.tmp.' + process.pid;
    fs.mkdirSync(config);
    fs.writeFileSync(path.join(config, 'keep.txt'), 'existing directory contents');
    fs.writeFileSync(sibling, 'existing sibling contents');

    expect(() => atomicWriteFileSync(config, 'updated config')).toThrow();

    expect(fs.readFileSync(path.join(config, 'keep.txt'), 'utf8')).toBe('existing directory contents');
    expect(fs.existsSync(sibling)).toBe(true);
    expect(fs.readFileSync(sibling, 'utf8')).toBe('existing sibling contents');
    expect(fs.readdirSync(dir).sort()).toEqual([path.basename(config), path.basename(sibling)].sort());
  });

  it('supports a config filename near the filesystem component limit', () => {
    const longConfig = path.join(dir, 'a'.repeat(250) + '.json');

    atomicWriteFileSync(longConfig, 'new config');

    expect(fs.readFileSync(longConfig, 'utf8')).toBe('new config');
    expect(fs.readdirSync(dir)).toEqual([path.basename(longConfig)]);
  });

  it('creates and updates a regular config with standard file creation permissions', () => {
    const reference = path.join(dir, 'reference.json');
    fs.writeFileSync(reference, '');

    atomicWriteFileSync(config, 'new config');
    expect(fs.readFileSync(config, 'utf8')).toBe('new config');
    expect(fs.statSync(config).mode).toBe(fs.statSync(reference).mode);

    atomicWriteFileSync(config, 'updated config');
    expect(fs.readFileSync(config, 'utf8')).toBe('updated config');
    expect(fs.statSync(config).mode).toBe(fs.statSync(reference).mode);
    expect(fs.readdirSync(dir).sort()).toEqual(['config.json', 'reference.json']);
  });
});

describe.skipIf(!FILE_SYMLINKS)(`Installer — a symbolic link is written through, never replaced (#2721)${FILE_SYMLINKS ? '' : NO_FILE_SYMLINKS}`, () => {
  let tmpHome: string;
  let tmpCwd: string;
  let origCwd: string;
  let homeRestore: { restore: () => void };
  let restoreWritable: Array<() => void>;

  beforeEach(() => {
    tmpHome = mkTmpDir('link-home');
    tmpCwd = mkTmpDir('link-cwd');
    origCwd = process.cwd();
    process.chdir(tmpCwd);
    homeRestore = setHome(tmpHome);
    restoreWritable = [];
  });

  afterEach(() => {
    for (const restore of restoreWritable) restore();
    homeRestore.restore();
    process.chdir(origCwd);
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  });

  const isLink = (p: string): boolean => {
    try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; }
  };
  /** Make `linkPath` a file symlink whose text is `text`, creating the folder that holds it. */
  function link(linkPath: string, text: string): void {
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    fs.symlinkSync(text, linkPath, 'file');
  }
  /** A file in the shared folder the links point into, written with `content` when given. */
  function sharedFile(name: string, content?: string): string {
    const file = path.join(tmpHome, 'dotfiles', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (content !== undefined) fs.writeFileSync(file, content);
    return file;
  }

  // Every file each agent's install writes, at both locations: whatever the
  // installer does, it never replaces or removes a link.
  for (const target of ALL_TARGETS) {
    for (const location of (['global', 'local'] as const).filter((l) => target.supportsLocation(l))) {
      it(`${target.id} (${location}): install and uninstall keep every one of its files that is a link`, () => {
        const links = target.describePaths(location).map((p, i) => {
          const dest = sharedFile(`${i}-${path.basename(p)}`);
          link(p, dest);
          return { path: p, dest };
        });

        const result = target.install(location, { autoAllow: true });
        for (const l of links) {
          expect(isLink(l.path), l.path).toBe(true);
          expect(fs.readlinkSync(l.path)).toBe(l.dest);
        }
        for (const f of result.files.filter((x) => x.action === 'created' || x.action === 'updated')) {
          const written = links.find((l) => l.path === f.path);
          expect(written, f.path).toBeDefined();
          expect(fs.existsSync(written!.dest), written!.dest).toBe(true);
        }
        expect(target.detect(location).alreadyConfigured).toBe(true);

        target.uninstall(location);
        for (const l of links) {
          expect(isLink(l.path), l.path).toBe(true);
          expect(fs.readlinkSync(l.path)).toBe(l.dest);
        }
        expect(target.detect(location).alreadyConfigured).toBe(false);
      });
    }
  }

  it('the shared files get CodeGraph\'s entries next to the user\'s own, and uninstall takes only those out again', () => {
    const files = {
      claudeJson: sharedFile('claude.json', '{\n  "numStartups": 3\n}\n'),
      claudeMd: sharedFile('CLAUDE.md', '# my claude notes\n'),
      agentsMd: sharedFile('AGENTS.md', '# shared rules\n\nBe terse.\n'),
      codexToml: sharedFile('codex.toml', 'model = "o3"\n'),
      opencode: sharedFile('opencode.jsonc', '{\n  // my theme\n  "theme": "tokyonight"\n}\n'),
      cursor: sharedFile('cursor-mcp.json', '{\n  "mcpServers": {\n    "other": {\n      "command": "x"\n    }\n  }\n}\n'),
    };
    const original = Object.fromEntries(Object.entries(files).map(([k, f]) => [k, fs.readFileSync(f, 'utf-8')]));
    link(path.join(tmpHome, '.claude.json'), files.claudeJson);
    link(path.join(tmpHome, '.claude', 'CLAUDE.md'), files.claudeMd);
    // Two agents sharing one instructions file.
    link(path.join(tmpHome, '.codex', 'AGENTS.md'), files.agentsMd);
    link(path.join(tmpHome, '.config', 'opencode', 'AGENTS.md'), files.agentsMd);
    link(path.join(tmpHome, '.codex', 'config.toml'), files.codexToml);
    link(path.join(tmpHome, '.config', 'opencode', 'opencode.jsonc'), files.opencode);
    link(path.join(tmpHome, '.cursor', 'mcp.json'), files.cursor);
    const ids = ['claude', 'codex', 'opencode', 'cursor'] as const;

    for (const id of ids) getTarget(id)!.install('global', { autoAllow: false });

    const read = (f: string) => fs.readFileSync(f, 'utf-8');
    expect(JSON.parse(read(files.claudeJson))).toMatchObject({ numStartups: 3, mcpServers: { codegraph: {} } });
    expect(read(files.claudeMd)).toBe(`# my claude notes\n\n${CODEGRAPH_INSTRUCTIONS_BLOCK}\n`);
    // Codex and OpenCode share it: it settles on OpenCode's block, which names
    // the tool both ways (#1267).
    expect(read(files.agentsMd)).toBe(`# shared rules\n\nBe terse.\n\n${OPENCODE_INSTRUCTIONS_BLOCK}\n`);
    expect(read(files.codexToml)).toContain('model = "o3"');
    expect(read(files.codexToml)).toContain('[mcp_servers.codegraph]');
    expect(read(files.opencode)).toContain('// my theme');
    expect(parseJsonc(read(files.opencode)).mcp.servers.codegraph).toBeDefined();
    expect(JSON.parse(read(files.cursor)).mcpServers).toMatchObject({ other: { command: 'x' }, codegraph: {} });
    // Re-running is a no-op through the links too.
    for (const id of ids) {
      for (const f of getTarget(id)!.install('global', { autoAllow: false }).files) expect(f.action, f.path).toBe('unchanged');
    }

    for (const id of ids) getTarget(id)!.uninstall('global');

    expect(JSON.parse(read(files.claudeJson))).toEqual({ numStartups: 3 });
    expect(read(files.claudeMd)).toBe(original.claudeMd);
    expect(read(files.agentsMd)).toBe(original.agentsMd);
    expect(read(files.codexToml)).toBe(original.codexToml);
    expect(parseJsonc(read(files.opencode))).toEqual({ $schema: 'https://opencode.ai/config.json', theme: 'tokyonight' });
    expect(read(files.opencode)).toContain('// my theme');
    expect(JSON.parse(read(files.cursor))).toEqual({ mcpServers: { other: { command: 'x' } } });
  });

  it('a relative link keeps its text, and is followed from the folder that really holds it', () => {
    // `~/.codex` is itself a folder link into the dotfiles repo, and the
    // config inside it points one level up, relative to the real folder.
    const realCodex = path.join(tmpHome, 'dotfiles', 'codex');
    fs.mkdirSync(realCodex, { recursive: true });
    fs.symlinkSync(realCodex, path.join(tmpHome, '.codex'), 'junction');
    const agentsText = path.join('..', 'AGENTS.md');
    const tomlText = path.join('..', 'codex.toml');
    link(path.join(realCodex, 'AGENTS.md'), agentsText);
    link(path.join(realCodex, 'config.toml'), tomlText);
    fs.writeFileSync(path.join(tmpHome, 'dotfiles', 'codex.toml'), 'model = "o3"\n');
    // Only the AGENTS.md target is missing, so it is created where the link
    // really points: dotfiles/AGENTS.md, not a lexical ~/AGENTS.md.

    getTarget('codex')!.install('global', { autoAllow: false });

    expect(fs.readlinkSync(path.join(realCodex, 'AGENTS.md'))).toBe(agentsText);
    expect(fs.readlinkSync(path.join(realCodex, 'config.toml'))).toBe(tomlText);
    expect(isLink(path.join(tmpHome, '.codex'))).toBe(true);
    expect(fs.readFileSync(path.join(tmpHome, 'dotfiles', 'AGENTS.md'), 'utf-8')).toBe(`${CODEGRAPH_INSTRUCTIONS_BLOCK}\n`);
    expect(fs.existsSync(path.join(tmpHome, 'AGENTS.md'))).toBe(false);
    expect(fs.readFileSync(path.join(tmpHome, 'dotfiles', 'codex.toml'), 'utf-8')).toContain('[mcp_servers.codegraph]');
  });

  it('a link into a folder that does not exist is an error naming the link, and nothing is created', () => {
    const agentsMd = path.join(tmpHome, '.codex', 'AGENTS.md');
    const missing = path.join(tmpHome, 'dotfiles-not-cloned-yet', 'AGENTS.md');
    link(agentsMd, missing);

    expect(() => getTarget('codex')!.install('global', { autoAllow: false })).toThrow(
      /AGENTS\.md is a symbolic link to .*dotfiles-not-cloned-yet.*its folder does not exist.*never replaces one with a copy/,
    );
    expect(isLink(agentsMd)).toBe(true);
    expect(fs.readlinkSync(agentsMd)).toBe(missing);
    expect(fs.existsSync(path.dirname(missing))).toBe(false);
  });

  // POSIX refuses the write in a read-only folder, except to root; Windows
  // refuses replacing a file whose read-only attribute is set.
  const POSIX_ROOT = process.platform !== 'win32' && process.getuid?.() === 0;
  it.skipIf(POSIX_ROOT)(`a link to a read-only file is an error naming the link; the file is unchanged and no temp file is left${POSIX_ROOT ? ' — skipped: root can write into a read-only folder' : ''}`, () => {
    const shared = sharedFile(path.join('managed', 'AGENTS.md'), '# managed by home-manager\n');
    const lock = process.platform === 'win32' ? shared : path.dirname(shared);
    fs.chmodSync(lock, process.platform === 'win32' ? 0o444 : 0o555);
    restoreWritable.push(() => fs.chmodSync(lock, process.platform === 'win32' ? 0o666 : 0o755));
    const agentsMd = path.join(tmpHome, '.codex', 'AGENTS.md');
    link(agentsMd, shared);

    expect(() => getTarget('codex')!.install('global', { autoAllow: false })).toThrow(/AGENTS\.md is a symbolic link to .*it is read-only/);
    expect(isLink(agentsMd)).toBe(true);
    expect(fs.readFileSync(shared, 'utf-8')).toBe('# managed by home-manager\n');
    expect(fs.readdirSync(path.dirname(shared))).toEqual([path.basename(shared)]);
  });

  it('uninstall empties a linked file that held only CodeGraph\'s part, instead of deleting the link', () => {
    const agentsMd = sharedFile('AGENTS.md');
    const codexToml = sharedFile('codex.toml');
    const copilot = sharedFile('copilot.json');
    const droid = sharedFile('droid.json');
    const grokToml = sharedFile('grok.toml');
    const dshPatch = sharedFile('cordis.patch.yml');
    link(path.join(tmpHome, '.codex', 'AGENTS.md'), agentsMd);
    link(path.join(tmpHome, '.codex', 'config.toml'), codexToml);
    link(path.join(tmpHome, '.copilot', 'mcp-config.json'), copilot);
    link(path.join(tmpHome, '.factory', 'mcp.json'), droid);
    link(path.join(tmpHome, '.grok', 'config.toml'), grokToml);
    link(path.join(tmpHome, '.dsh', 'cordis.patch.yml'), dshPatch);
    const ids = ['codex', 'copilot-cli', 'droid', 'grok', 'dsh'] as const;
    for (const id of ids) getTarget(id)!.install('global', { autoAllow: false });
    expect(fs.readFileSync(agentsMd, 'utf-8')).toBe(`${CODEGRAPH_INSTRUCTIONS_BLOCK}\n`);

    for (const id of ids) getTarget(id)!.uninstall('global');

    for (const p of ['.codex/AGENTS.md', '.codex/config.toml', '.copilot/mcp-config.json', '.factory/mcp.json', '.grok/config.toml', '.dsh/cordis.patch.yml']) {
      expect(isLink(path.join(tmpHome, p)), p).toBe(true);
    }
    expect(fs.readFileSync(agentsMd, 'utf-8')).toBe('');
    expect(fs.readFileSync(codexToml, 'utf-8')).toBe('');
    expect(fs.readFileSync(grokToml, 'utf-8')).toBe('');
    expect(JSON.parse(fs.readFileSync(copilot, 'utf-8'))).toEqual({});
    expect(JSON.parse(fs.readFileSync(droid, 'utf-8'))).toEqual({});
    expect(fs.readFileSync(dshPatch, 'utf-8')).toBe('[]\n');
  });

  it('a link that can\'t be written fails only its own agent in a refresh: the others are still refreshed', () => {
    getTarget('codex')!.install('global', { autoAllow: false });
    getTarget('gemini')!.install('global', { autoAllow: false });
    // Codex's instructions file is now a link into a folder that is gone,
    // and Gemini's block is stale.
    const agentsMd = path.join(tmpHome, '.codex', 'AGENTS.md');
    fs.unlinkSync(agentsMd);
    link(agentsMd, path.join(tmpHome, 'gone', 'AGENTS.md'));
    const geminiMd = path.join(tmpHome, '.gemini', 'GEMINI.md');
    fs.writeFileSync(geminiMd, `${LEGACY_BLOCK}\n`);

    const reports = refreshTargets(ALL_TARGETS, 'global');

    const codex = reports.find((r) => r.id === 'codex')!;
    expect(codex.status).toBe('failed');
    expect(codex.error).toMatch(/AGENTS\.md is a symbolic link to .*gone.*its folder does not exist/);
    const gemini = reports.find((r) => r.id === 'gemini')!;
    expect(gemini.status).toBe('refreshed');
    expect(fs.readFileSync(geminiMd, 'utf-8')).toBe(`${CODEGRAPH_INSTRUCTIONS_BLOCK}\n`);
    expect(isLink(agentsMd)).toBe(true);
  });
});

describe('Installer — a config folder that is a link keeps working (#2721)', () => {
  let tmpHome: string;
  let tmpCwd: string;
  let origCwd: string;
  let homeRestore: { restore: () => void };

  beforeEach(() => {
    tmpHome = mkTmpDir('dirlink-home');
    tmpCwd = mkTmpDir('dirlink-cwd');
    origCwd = process.cwd();
    process.chdir(tmpCwd);
    homeRestore = setHome(tmpHome);
  });

  afterEach(() => {
    homeRestore.restore();
    process.chdir(origCwd);
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  });

  // A folder link needs no special rights: a junction on Windows, a symlink elsewhere.
  it('~/.codex as a folder link: files are written inside the real folder and the link stays', () => {
    const real = path.join(tmpHome, 'dotfiles', 'codex');
    fs.mkdirSync(real, { recursive: true });
    const dirLink = path.join(tmpHome, '.codex');
    fs.symlinkSync(real, dirLink, 'junction');

    getTarget('codex')!.install('global', { autoAllow: false });
    expect(fs.lstatSync(dirLink).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(real, 'config.toml'), 'utf-8')).toContain('[mcp_servers.codegraph]');
    expect(fs.readFileSync(path.join(real, 'AGENTS.md'), 'utf-8')).toBe(`${CODEGRAPH_INSTRUCTIONS_BLOCK}\n`);

    getTarget('codex')!.uninstall('global');
    expect(fs.lstatSync(dirLink).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(real, 'AGENTS.md'))).toBe(false);
  });
});

describe('Installer — detection never writes (#1870)', () => {
  let tmpHome: string;
  let tmpCwd: string;
  let origCwd: string;
  let homeRestore: { restore: () => void };

  // Antigravity present with an MCP config JSON.parse rejects, and
  // codegraph never installed into it — the reported setup: an empty
  // (0-byte) `~/.gemini/config/mcp_config.json`.
  function plantUnparseableAntigravityConfig(content: string): string {
    const dir = path.join(tmpHome, '.gemini', 'config');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'mcp_config.json');
    fs.writeFileSync(file, content);
    return file;
  }

  beforeEach(() => {
    tmpHome = mkTmpDir('detect-home');
    tmpCwd = mkTmpDir('detect-cwd');
    origCwd = process.cwd();
    process.chdir(tmpCwd);
    homeRestore = setHome(tmpHome);
  });

  afterEach(() => {
    homeRestore.restore();
    process.chdir(origCwd);
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  });

  it('a refresh leaves an unconfigured agent\'s unparseable config alone — no backup, no warning', () => {
    const file = plantUnparseableAntigravityConfig('');

    // Asserted inside the spy: `mockRestore` also clears the recorded
    // calls, so a `not.toHaveBeenCalled()` after it always passes.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const reports = refreshTargets(ALL_TARGETS, 'global');
      expect(reports.find((r) => r.id === 'antigravity')!.status).toBe('not-configured');
      expect(fs.readdirSync(path.dirname(file))).toEqual(['mcp_config.json']);
      expect(fs.readFileSync(file, 'utf-8')).toBe('');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('detect() on its own touches nothing', () => {
    const file = plantUnparseableAntigravityConfig('{ half a config');

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(getTarget('antigravity')!.detect('global').alreadyConfigured).toBe(false);
      expect(fs.readdirSync(path.dirname(file))).toEqual(['mcp_config.json']);
      expect(fs.readFileSync(file, 'utf-8')).toBe('{ half a config');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('an install that really overwrites an unparseable config still backs it up first', () => {
    const file = plantUnparseableAntigravityConfig('{ half a config');

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      getTarget('antigravity')!.install('global', { autoAllow: false });
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }

    expect(fs.readFileSync(file + '.backup', 'utf-8')).toBe('{ half a config');
    expect(JSON.parse(fs.readFileSync(file, 'utf-8')).mcpServers.codegraph).toBeDefined();
  });
});

describe('Installer — Cursor rules file cleanup on uninstall', () => {
  let tmpHome: string;
  let tmpCwd: string;
  let origCwd: string;
  let homeRestore: { restore: () => void };
  const cursor = getTarget('cursor')!;

  beforeEach(() => {
    tmpHome = mkTmpDir('cur-home');
    tmpCwd = mkTmpDir('cur-cwd');
    origCwd = process.cwd();
    process.chdir(tmpCwd);
    homeRestore = setHome(tmpHome);
  });

  afterEach(() => {
    homeRestore.restore();
    process.chdir(origCwd);
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  });

  const rulesFile = () => path.join(process.cwd(), '.cursor', 'rules', 'codegraph.mdc');

  function plantLegacyRulesFile(extra = ''): void {
    fs.mkdirSync(path.dirname(rulesFile()), { recursive: true });
    fs.writeFileSync(rulesFile(), CURSOR_MDC_FRONTMATTER + LEGACY_BLOCK + '\n' + extra);
  }

  it('uninstall deletes a leftover codegraph.mdc entirely (no orphaned frontmatter left behind)', () => {
    plantLegacyRulesFile();
    expect(fs.existsSync(rulesFile())).toBe(true);

    cursor.uninstall('local');

    // The whole file — frontmatter included — is gone, not just the block.
    expect(fs.existsSync(rulesFile())).toBe(false);
  });

  it('install self-heals a leftover codegraph.mdc (#529)', () => {
    plantLegacyRulesFile();
    const result = cursor.install('local', { autoAllow: true });
    expect(fs.existsSync(rulesFile())).toBe(false);
    expect(result.files.some((f) => f.path.endsWith('codegraph.mdc') && f.action === 'removed')).toBe(true);
  });

  it('uninstall preserves user content added outside the codegraph markers (strips only our block)', () => {
    plantLegacyRulesFile('## My own rule\nkeep me\n');

    cursor.uninstall('local');

    expect(fs.existsSync(rulesFile())).toBe(true);
    const after = fs.readFileSync(rulesFile(), 'utf-8');
    expect(after).toContain('keep me');
    // Our tool-usage block is gone.
    expect(after).not.toContain('codegraph_search');
    expect(after).not.toContain('CODEGRAPH_START');
  });

  it('a stray start marker above the block never takes the user\'s rules with it (#2506)', () => {
    fs.mkdirSync(path.dirname(rulesFile()), { recursive: true });
    const userRules = `${CODEGRAPH_SECTION_START}\n## My own rule\nkeep me\n`;
    fs.writeFileSync(rulesFile(), `${CURSOR_MDC_FRONTMATTER}${userRules}\n${LEGACY_BLOCK}\n`);

    cursor.uninstall('local');

    expect(fs.existsSync(rulesFile())).toBe(true);
    expect(fs.readFileSync(rulesFile(), 'utf-8')).toBe(`${CURSOR_MDC_FRONTMATTER}${userRules}`);
  });
});

function listAllFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listAllFiles(full));
    else out.push(full);
  }
  return out;
}

// ---------------------------------------------------------------------------
// opencode OpenCode 2 native MCP shape (#1698)
//
// OpenCode 2 reads `mcp.servers.<name>` with `disabled` / `codemode`. The
// v1 `mcp.<name>` + `enabled` shape still connects but drops `codemode`
// during normalization — so the installer must write the native shape and
// migrate/uninstall either.
// ---------------------------------------------------------------------------
describe('Installer targets — opencode native MCP shape (#1698)', () => {
  let tmpHome: string;
  let tmpCwd: string;
  let origCwd: string;
  let homeRestore: { restore: () => void };

  beforeEach(() => {
    tmpHome = mkTmpDir('home');
    tmpCwd = mkTmpDir('cwd');
    origCwd = process.cwd();
    process.chdir(tmpCwd);
    homeRestore = setHome(tmpHome);
  });

  afterEach(() => {
    homeRestore.restore();
    process.chdir(origCwd);
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  });

  const configFile = () => path.join(tmpHome, '.config', 'opencode', 'opencode.jsonc');

  it('install writes mcp.servers.codegraph with disabled:false and codemode:false', () => {
    const opencode = getTarget('opencode')!;
    opencode.install('global', { autoAllow: true });
    const cfg = JSON.parse(fs.readFileSync(configFile(), 'utf-8'));
    expect(cfg.mcp.codegraph).toBeUndefined();
    expect(cfg.mcp.servers.codegraph).toEqual({
      type: 'local',
      command: ['codegraph', 'serve', '--mcp'],
      disabled: false,
      codemode: false,
    });
  });

  it('printConfig shows the native OpenCode 2 shape', () => {
    const out = getTarget('opencode')!.printConfig('global');
    expect(out).toContain('"servers"');
    expect(out).toContain('"codemode": false');
    expect(out).toContain('"disabled": false');
    expect(out).not.toContain('"enabled"');
    // No v1 top-level mcp.codegraph key in the snippet.
    expect(out).not.toMatch(/"mcp"\s*:\s*\{\s*"codegraph"/);
  });

  it('re-install migrates a v1 mcp.codegraph entry to mcp.servers.codegraph', () => {
    const dir = path.dirname(configFile());
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(configFile(), [
      '{',
      '  // keep me',
      '  "$schema": "https://opencode.ai/config.json",',
      '  "mcp": {',
      '    "codegraph": { "type": "local", "command": ["codegraph", "serve", "--mcp"], "enabled": true },',
      '    "other": { "type": "local", "command": ["x"], "enabled": true }',
      '  }',
      '}',
      '',
    ].join('\n'));

    const opencode = getTarget('opencode')!;
    expect(opencode.detect('global').alreadyConfigured).toBe(true);

    const result = opencode.install('global', { autoAllow: true });
    expect(result.files.find((f) => f.path === configFile())!.action).toBe('updated');

    const text = fs.readFileSync(configFile(), 'utf-8');
    expect(text).toContain('// keep me');
    const cfg = parseJsonc(text);
    expect(cfg.mcp.codegraph).toBeUndefined();
    expect(cfg.mcp.other).toBeDefined();
    expect(cfg.mcp.servers.codegraph).toEqual({
      type: 'local',
      command: ['codegraph', 'serve', '--mcp'],
      disabled: false,
      codemode: false,
    });

    // Idempotent after migration.
    const second = opencode.install('global', { autoAllow: true });
    expect(second.files.find((f) => f.path === configFile())!.action).toBe('unchanged');
  });

  it('uninstall removes a leftover v1 mcp.codegraph entry', () => {
    const dir = path.dirname(configFile());
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(configFile(), [
      '{',
      '  // keep me',
      '  "$schema": "https://opencode.ai/config.json",',
      '  "mcp": {',
      '    "codegraph": { "type": "local", "command": ["codegraph", "serve", "--mcp"], "enabled": true },',
      '    "other": { "type": "local", "command": ["x"], "enabled": true }',
      '  }',
      '}',
      '',
    ].join('\n'));

    const opencode = getTarget('opencode')!;
    opencode.uninstall('global');
    const text = fs.readFileSync(configFile(), 'utf-8');
    expect(text).toContain('// keep me');
    expect(text).toContain('"other"');
    expect(text).not.toContain('codegraph');
    expect(opencode.detect('global').alreadyConfigured).toBe(false);
  });

  it('uninstall removes a native mcp.servers.codegraph entry and an emptied servers wrapper', () => {
    const dir = path.dirname(configFile());
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(configFile(), JSON.stringify({
      $schema: 'https://opencode.ai/config.json',
      mcp: {
        servers: {
          codegraph: {
            type: 'local',
            command: ['codegraph', 'serve', '--mcp'],
            disabled: false,
            codemode: false,
          },
        },
      },
    }, null, 2) + '\n');

    const opencode = getTarget('opencode')!;
    opencode.uninstall('global');
    const text = fs.readFileSync(configFile(), 'utf-8');
    expect(text).not.toContain('codegraph');
    expect(text).not.toContain('"servers"');
    expect(text).not.toContain('"mcp"');
    expect(opencode.detect('global').alreadyConfigured).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// opencode global config path — XDG on every platform (#535)
//
// opencode resolves its config dir with `xdg-basedir`: XDG_CONFIG_HOME if
// set, else ~/.config — on ALL platforms, Windows included. It never reads
// %APPDATA%; we used to write there on Windows, so opencode never saw the
// entry. The suite-wide setHome() points APPDATA and XDG_CONFIG_HOME at the
// SAME directory (which is exactly how this bug stayed invisible), so these
// tests deliberately split them.
// ---------------------------------------------------------------------------
describe('Installer targets — opencode XDG config path (#535)', () => {
  let tmpHome: string;
  let tmpCwd: string;
  let origCwd: string;
  let homeRestore: { restore: () => void };
  let appDataDir: string; // distinct from ~/.config, like real Windows

  beforeEach(() => {
    tmpHome = mkTmpDir('home');
    tmpCwd = mkTmpDir('cwd');
    origCwd = process.cwd();
    process.chdir(tmpCwd);
    homeRestore = setHome(tmpHome);
    appDataDir = path.join(tmpHome, 'AppData', 'Roaming');
    process.env.APPDATA = appDataDir; // realistic split: APPDATA ≠ ~/.config
    delete process.env.XDG_CONFIG_HOME; // default resolution: ~/.config
  });

  afterEach(() => {
    homeRestore.restore();
    process.chdir(origCwd);
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  });

  const xdgConfigFile = () => path.join(tmpHome, '.config', 'opencode', 'opencode.jsonc');
  const legacyDir = () => path.join(appDataDir, 'opencode');
  // NOTE: never match on an 'AppData' substring — on Windows os.tmpdir()
  // itself lives under AppData\Local\Temp, so EVERY harness path contains
  // it. Match on the legacy dir prefix instead.
  const inLegacyDir = (p: string) => path.resolve(p).startsWith(path.resolve(legacyDir()) + path.sep);

  it('global install writes to ~/.config/opencode, never %APPDATA% (#535)', () => {
    const opencode = getTarget('opencode')!;
    const result = opencode.install('global', { autoAllow: true });

    const written = result.files.find((f) => f.path.endsWith('opencode.jsonc'))!;
    expect(written.action).toBe('created');
    expect(path.resolve(written.path)).toBe(path.resolve(xdgConfigFile()));
    expect(fs.existsSync(xdgConfigFile())).toBe(true);
    // Nothing of ours may land in the legacy location.
    expect(fs.existsSync(legacyDir())).toBe(false);
  });

  it('greenfield: targets ~/.config/opencode even when the dir does not exist yet (#535)', () => {
    // The rejected fallback design (#670) would send this install to
    // %APPDATA% — where opencode would never find it. opencode creates
    // ~/.config/opencode itself on first run; installing codegraph FIRST
    // must land where opencode will look.
    expect(fs.existsSync(path.join(tmpHome, '.config', 'opencode'))).toBe(false);
    const opencode = getTarget('opencode')!;
    const result = opencode.install('global', { autoAllow: true });
    expect(path.resolve(result.files[0]!.path)).toBe(path.resolve(xdgConfigFile()));
    expect(fs.existsSync(xdgConfigFile())).toBe(true);
    expect(fs.existsSync(legacyDir())).toBe(false);
  });

  it('honors XDG_CONFIG_HOME for the global path, like opencode does', () => {
    const custom = path.join(tmpHome, 'xdg-custom');
    process.env.XDG_CONFIG_HOME = custom;
    const opencode = getTarget('opencode')!;
    const result = opencode.install('global', { autoAllow: true });
    expect(path.resolve(result.files[0]!.path))
      .toBe(path.resolve(path.join(custom, 'opencode', 'opencode.jsonc')));
  });

  it('install self-heals a pre-#535 %APPDATA% entry, preserving siblings and comments', () => {
    // A previous codegraph version wrote into %APPDATA%/opencode. The user
    // also has another MCP server and a comment there — those must survive.
    fs.mkdirSync(legacyDir(), { recursive: true });
    fs.writeFileSync(path.join(legacyDir(), 'opencode.jsonc'), [
      '{',
      '  // my servers',
      '  "$schema": "https://opencode.ai/config.json",',
      '  "mcp": {',
      '    "codegraph": { "type": "local", "command": ["codegraph", "serve", "--mcp"], "enabled": true },',
      '    "other": { "type": "local", "command": ["other"], "enabled": true }',
      '  }',
      '}',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(legacyDir(), 'AGENTS.md'), LEGACY_BLOCK + '\n');

    const opencode = getTarget('opencode')!;
    const result = opencode.install('global', { autoAllow: true });

    // New entry in the right place…
    expect(fs.existsSync(xdgConfigFile())).toBe(true);
    // …stale entry swept out of the legacy file, siblings + comment intact.
    const legacyText = fs.readFileSync(path.join(legacyDir(), 'opencode.jsonc'), 'utf-8');
    expect(legacyText).not.toContain('codegraph');
    expect(legacyText).toContain('"other"');
    expect(legacyText).toContain('// my servers');
    // …and the legacy AGENTS.md — block-only, so emptied — removed outright
    // (removeMarkedSection unlinks a file it leaves empty).
    expect(fs.existsSync(path.join(legacyDir(), 'AGENTS.md'))).toBe(false);
    // Both cleanups are reported.
    const removed = result.files.filter((f) => f.action === 'removed').map((f) => f.path);
    expect(removed.some((p) => inLegacyDir(p) && p.endsWith('opencode.jsonc'))).toBe(true);
    expect(removed.some((p) => inLegacyDir(p) && p.endsWith('AGENTS.md'))).toBe(true);
  });

  it('uninstall sweeps the legacy %APPDATA% entry too (no prior re-install needed)', () => {
    // A user on the broken version goes straight to `codegraph uninstall`:
    // the only entry that exists is the stale %APPDATA% one.
    fs.mkdirSync(legacyDir(), { recursive: true });
    fs.writeFileSync(path.join(legacyDir(), 'opencode.json'),
      '{\n  "mcp": {\n    "codegraph": { "type": "local", "command": ["codegraph", "serve", "--mcp"], "enabled": true }\n  }\n}\n');

    const opencode = getTarget('opencode')!;
    const result = opencode.uninstall('global');

    expect(fs.readFileSync(path.join(legacyDir(), 'opencode.json'), 'utf-8')).not.toContain('codegraph');
    expect(result.files.some((f) => f.action === 'removed' && inLegacyDir(f.path))).toBe(true);
  });

  it('reports partial OpenCode setup when legacy marked instructions cleanup is denied', () => {
    const opencode = getTarget('opencode')!;
    const agents = path.join(legacyDir(), 'AGENTS.md');
    const original = LEGACY_BLOCK + '\n';
    fs.mkdirSync(legacyDir(), { recursive: true });
    fs.writeFileSync(agents, original);
    const unlink = denyUnlink(agents);
    let failure: unknown;
    try {
      opencode.install('global', { autoAllow: false });
    } catch (error) {
      failure = error;
    } finally {
      unlink.mockRestore();
    }

    expect(fs.readFileSync(agents, 'utf-8')).toBe(original);
    expect(opencode.detect('global').alreadyConfigured).toBe(true);
    expect(failure).toBeInstanceOf(ConfigNotEditableError);
    expect(failure).toMatchObject({
      message: expect.stringContaining(agents),
      changedFiles: opencode.describePaths('global').map((file) => ({ path: file, action: 'created' })),
    });
  });

  it('reports leftover files when legacy marked instructions cleanup is denied on OpenCode uninstall', () => {
    const opencode = getTarget('opencode')!;
    const agents = path.join(legacyDir(), 'AGENTS.md');
    const original = LEGACY_BLOCK + '\n';
    fs.mkdirSync(legacyDir(), { recursive: true });
    fs.writeFileSync(agents, original);
    const unlink = denyUnlink(agents);
    try {
      const reports = uninstallTargets([opencode], 'global');

      expect(unlink).toHaveBeenCalledWith(agents);
      expect(fs.readFileSync(agents, 'utf-8')).toBe(original);
      expect(reports[0]!.removedPaths).toEqual([]);
      expect(reports[0]!.notes).toEqual([expect.stringContaining(agents)]);
      expect(uninstallSummary(reports, 'global', false))
        .toBe(`CodeGraph is still in the config of ${opencode.displayName}, see above.`);
    } finally {
      unlink.mockRestore();
    }
  });

  it('completes OpenCode setup when legacy marked instructions cleanup races another removal', () => {
    const opencode = getTarget('opencode')!;
    const agents = path.join(legacyDir(), 'AGENTS.md');
    fs.mkdirSync(legacyDir(), { recursive: true });
    fs.writeFileSync(agents, LEGACY_BLOCK + '\n');
    const unlink = removeBeforeUnlink(agents);
    try {
      const result = opencode.install('global', { autoAllow: false });

      expect(unlink).toHaveBeenCalledWith(agents);
      expect(fs.existsSync(agents)).toBe(false);
      expect(opencode.detect('global').alreadyConfigured).toBe(true);
      expect(result.files).toEqual(opencode.describePaths('global').map((file) => ({ path: file, action: 'created' })));
    } finally {
      unlink.mockRestore();
    }
  });

  it('reports nothing removed on OpenCode uninstall when legacy marked instructions cleanup races another removal', () => {
    const opencode = getTarget('opencode')!;
    const agents = path.join(legacyDir(), 'AGENTS.md');
    fs.mkdirSync(legacyDir(), { recursive: true });
    fs.writeFileSync(agents, LEGACY_BLOCK + '\n');
    const unlink = removeBeforeUnlink(agents);
    try {
      const reports = uninstallTargets([opencode], 'global');

      expect(unlink).toHaveBeenCalledWith(agents);
      expect(fs.existsSync(agents)).toBe(false);
      expect(reports[0]).toMatchObject({ removedPaths: [], notes: [] });
      expect(uninstallSummary(reports, 'global', false)).toContain('nothing to remove');
    } finally {
      unlink.mockRestore();
    }
  });

  it.runIf(FILE_SYMLINKS).each([false, true])('keeps aliased OpenCode server and instructions installed (existing: %s)', (existing) => {
    const opencode = getTarget('opencode')!;
    const config = xdgConfigFile();
    const agents = path.join(path.dirname(config), 'AGENTS.md');
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.mkdirSync(legacyDir(), { recursive: true });
    if (existing) {
      fs.writeFileSync(config, '{"mcp":{"servers":{"codegraph":{"command":["pinned"]}}}}');
      fs.writeFileSync(agents, '# My instructions\n');
    }
    const configAlias = path.join(legacyDir(), 'opencode.jsonc');
    const agentsAlias = path.join(legacyDir(), 'AGENTS.md');
    fs.symlinkSync(config, configAlias, 'file');
    fs.symlinkSync(agents, agentsAlias, 'file');
    opencode.install('global', { autoAllow: false });
    expect(parseJsonc(fs.readFileSync(config, 'utf-8')).mcp.servers.codegraph).toBeDefined();
    expect(fs.readFileSync(agents, 'utf-8')).toContain(OPENCODE_INSTRUCTIONS_BLOCK);
    for (const alias of [configAlias, agentsAlias]) expect(fs.lstatSync(alias).isSymbolicLink()).toBe(true);
    expect(refreshTargets([opencode], 'global')[0]?.status).toBe('unchanged');
  });

  it.each([
    ['custom', '{"mcp":{"codegraph":{"type":"local","enabled":false,"command":["pinned"],"environment":{"X":"keep"}}}}'],
    ['custom disabled shorthand', '{"mcp":{"codegraph":false}}'],
    ['duplicate', '{"mcp":{"codegraph":{},"codegraph":{}}}'],
    ['duplicate nested key', String.raw`{"mcp":{"codegraph":{"environment":{"KEEP":"one","K\u0045EP":"two"}}}}`],
  ])('preflights both APPDATA files before touching current config for a %s legacy server', (name, text) => {
    const opencode = getTarget('opencode')!;
    const config = xdgConfigFile();
    const agents = path.join(path.dirname(config), 'AGENTS.md');
    const active = '{"mcp":{"servers":{"codegraph":{"command":["mine"]}}}}';
    const oldDefault = '{"mcp":{"codegraph":{"type":"local","command":["codegraph","serve","--mcp"],"enabled":true}}}';
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.mkdirSync(legacyDir(), { recursive: true });
    fs.writeFileSync(config, active);
    const first = path.join(legacyDir(), 'opencode.jsonc');
    const second = path.join(legacyDir(), 'opencode.json');
    fs.writeFileSync(first, oldDefault);
    fs.writeFileSync(second, text);
    expect(() => opencode.install('global', { autoAllow: false })).toThrow(second);
    expect(refreshTargets([opencode], 'global')[0]).toMatchObject({ status: 'failed', changedPaths: [], error: expect.stringContaining(second) });
    if (name.startsWith('duplicate')) expect(uninstallTargets([opencode], 'global')[0]?.removedPaths).toEqual([]);
    expect(fs.readFileSync(config, 'utf-8')).toBe(active);
    expect(fs.existsSync(agents)).toBe(false);
    expect(fs.readFileSync(first, 'utf-8')).toBe(oldDefault);
    expect(fs.readFileSync(second, 'utf-8')).toBe(text);
  });

  it('install after install sweeps only once — second run reports no legacy changes', () => {
    fs.mkdirSync(legacyDir(), { recursive: true });
    fs.writeFileSync(path.join(legacyDir(), 'opencode.json'),
      '{\n  "mcp": {\n    "codegraph": { "type": "local", "command": ["codegraph", "serve", "--mcp"], "enabled": true }\n  }\n}\n');

    const opencode = getTarget('opencode')!;
    const first = opencode.install('global', { autoAllow: true });
    expect(first.files.some((f) => f.action === 'removed' && inLegacyDir(f.path))).toBe(true);

    const second = opencode.install('global', { autoAllow: true });
    expect(second.files.some((f) => inLegacyDir(f.path))).toBe(false);
    expect(second.files.find((f) => f.path.endsWith('opencode.jsonc'))!.action).toBe('unchanged');
  });

  it('detects opencode as installed from a legacy-only %APPDATA% dir (so install can heal it)', () => {
    fs.mkdirSync(legacyDir(), { recursive: true });
    const opencode = getTarget('opencode')!;
    expect(opencode.detect('global').installed).toBe(true);
    // But configuration state is read from the REAL path only.
    expect(opencode.detect('global').alreadyConfigured).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Copilot family — copilot-vscode / copilot-cli / copilot-jetbrains (CG-5)
//
// The registry-driven contract suite above covers the shared surface
// (install/idempotency/sibling/uninstall/printConfig). These pin the
// target-specific behavior: OS-specific global paths, `--path` injection
// (copilot-vscode mirrors Cursor), global-only skip semantics (cli +
// jetbrains, Codex pattern), COPILOT_HOME resolution, JSONC comment
// preservation, empty-`servers`-wrapper cleanup, and printConfig parity
// with what install writes.
// ---------------------------------------------------------------------------
describe('Installer targets — Copilot family', () => {
  let tmpHome: string;
  let tmpCwd: string;
  let origCwd: string;
  let homeRestore: { restore: () => void };

  beforeEach(() => {
    tmpHome = mkTmpDir('cop-home');
    tmpCwd = mkTmpDir('cop-cwd');
    origCwd = process.cwd();
    process.chdir(tmpCwd);
    homeRestore = setHome(tmpHome);
  });

  afterEach(() => {
    homeRestore.restore();
    process.chdir(origCwd);
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  });

  // printConfig embeds the paste-able snippet after a `# Add to <path>`
  // header — extract and parse just the JSON body.
  function snippetJson(out: string): any {
    const start = out.indexOf('{');
    expect(start).toBeGreaterThanOrEqual(0);
    return JSON.parse(out.slice(start));
  }

  // ---- copilot-vscode ----

  it('copilot-vscode: local install writes ./.vscode/mcp.json with servers.codegraph and an absolute --path pin', () => {
    const t = getTarget('copilot-vscode')!;
    const result = t.install('local', { autoAllow: true });

    const file = path.join(process.cwd(), '.vscode', 'mcp.json');
    expect(result.files[0].path).toBe(file);
    expect(result.files[0].action).toBe('created');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf-8'));
    expect(cfg.servers.codegraph.type).toBe('stdio');
    expect(cfg.servers.codegraph.command).toBe('codegraph');
    // Cursor-mirror: local installs pin the project with an absolute path.
    expect(cfg.servers.codegraph.args).toEqual(['serve', '--mcp', '--path', process.cwd()]);
    // No mcpServers wrapper — VS Code's mcp.json uses `servers`.
    expect(cfg.mcpServers).toBeUndefined();
  });

  it('copilot-vscode: global install writes a variable-free entry — no --path, no ${workspaceFolder}', () => {
    // VS Code refuses to start a user-level server whose entry uses
    // ${workspaceFolder} in any window with no folder open, toasting
    // "Variable workspaceFolder can not be resolved" (hit live). VS Code
    // documents cwd = workspace folder for stdio servers, and the
    // codegraph server resolves the project from roots/cwd — so the
    // global entry must carry no --path and no variables at all.
    const t = getTarget('copilot-vscode')!;
    const result = t.install('global', { autoAllow: true });
    const cfg = JSON.parse(fs.readFileSync(result.files[0].path, 'utf-8'));
    expect(cfg.servers.codegraph.args).toEqual(['serve', '--mcp']);
    expect(JSON.stringify(cfg)).not.toContain('${');
  });

  it.runIf(process.platform === 'darwin')('copilot-vscode: global path is ~/Library/Application Support/Code/User/mcp.json on macOS', () => {
    const t = getTarget('copilot-vscode')!;
    const expected = path.join(tmpHome, 'Library', 'Application Support', 'Code', 'User', 'mcp.json');
    expect(t.describePaths('global')).toEqual([expected]);
    const result = t.install('global', { autoAllow: true });
    expect(result.files[0].path).toBe(expected);
    expect(fs.existsSync(expected)).toBe(true);
  });

  it.runIf(process.platform === 'linux')('copilot-vscode: global path honors XDG_CONFIG_HOME on Linux', () => {
    const t = getTarget('copilot-vscode')!;
    // setHome() points XDG_CONFIG_HOME at <home>/.config.
    const expected = path.join(tmpHome, '.config', 'Code', 'User', 'mcp.json');
    expect(t.describePaths('global')).toEqual([expected]);
    const result = t.install('global', { autoAllow: true });
    expect(result.files[0].path).toBe(expected);
  });

  it.runIf(process.platform === 'win32')('copilot-vscode: global path is %APPDATA%\\Code\\User\\mcp.json on Windows', () => {
    const t = getTarget('copilot-vscode')!;
    // setHome() points APPDATA at <home>/.config.
    const expected = path.join(process.env.APPDATA!, 'Code', 'User', 'mcp.json');
    expect(t.describePaths('global')).toEqual([expected]);
    const result = t.install('global', { autoAllow: true });
    expect(result.files[0].path).toBe(expected);
  });

  it('copilot-vscode: supports both global and local locations', () => {
    const t = getTarget('copilot-vscode')!;
    expect(t.supportsLocation('global')).toBe(true);
    expect(t.supportsLocation('local')).toBe(true);
  });

  it('copilot-vscode: preserves comments and sibling servers through install + idempotent re-run (JSONC)', () => {
    const t = getTarget('copilot-vscode')!;
    const dir = path.join(tmpCwd, '.vscode');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'mcp.json');
    fs.writeFileSync(file, [
      '{',
      '  // my MCP servers',
      '  "servers": {',
      '    "other": { "type": "stdio", "command": "other-server" } // keep',
      '  }',
      '}',
      '',
    ].join('\n'));

    t.install('local', { autoAllow: true });
    const afterInstall = fs.readFileSync(file, 'utf-8');
    expect(afterInstall).toContain('// my MCP servers');
    expect(afterInstall).toContain('// keep');
    expect(afterInstall).toContain('"other-server"');
    expect(afterInstall).toContain('"codegraph"');

    const second = t.install('local', { autoAllow: true });
    expect(second.files[0].action).toBe('unchanged');
    expect(fs.readFileSync(file, 'utf-8')).toBe(afterInstall);
  });

  it('copilot-vscode: uninstall drops an emptied servers wrapper but keeps the file and its siblings (e.g. inputs)', () => {
    const t = getTarget('copilot-vscode')!;
    const dir = path.join(tmpCwd, '.vscode');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'mcp.json');
    fs.writeFileSync(file, [
      '{',
      '  // prompt-time inputs',
      '  "inputs": [{ "id": "api-key", "type": "promptString" }]',
      '}',
      '',
    ].join('\n'));

    t.install('local', { autoAllow: true });
    const result = t.uninstall('local');
    expect(result.files[0].action).toBe('removed');

    // File survives; our entry and the now-empty `servers` wrapper are gone.
    expect(fs.existsSync(file)).toBe(true);
    const text = fs.readFileSync(file, 'utf-8');
    expect(text).toContain('// prompt-time inputs');
    const cfg = parseJsonc(text);
    expect(cfg.inputs).toBeDefined();
    expect(cfg.servers).toBeUndefined();
    expect(text).not.toContain('codegraph');
  });

  it('copilot-vscode: uninstall keeps a non-empty servers wrapper (sibling server survives)', () => {
    const t = getTarget('copilot-vscode')!;
    const file = path.join(tmpCwd, '.vscode', 'mcp.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      servers: { other: { type: 'stdio', command: 'other-server' } },
    }, null, 2) + '\n');

    t.install('local', { autoAllow: true });
    t.uninstall('local');

    const cfg = JSON.parse(fs.readFileSync(file, 'utf-8'));
    expect(cfg.servers.other).toBeDefined();
    expect(cfg.servers.codegraph).toBeUndefined();
  });

  it('copilot-vscode: uninstall when never installed reports not-found for both locations, no throw', () => {
    const t = getTarget('copilot-vscode')!;
    for (const loc of ['global', 'local'] as const) {
      const result = t.uninstall(loc);
      expect(result.files).toHaveLength(1);
      expect(result.files[0].action).toBe('not-found');
    }
  });

  it('copilot-vscode: detect() local reports installed only when a .vscode dir exists', () => {
    const t = getTarget('copilot-vscode')!;
    expect(t.detect('local').installed).toBe(false);
    fs.mkdirSync(path.join(tmpCwd, '.vscode'), { recursive: true });
    expect(t.detect('local').installed).toBe(true);
    expect(t.detect('local').alreadyConfigured).toBe(false);
  });

  it('copilot-vscode: detect() global falls back to ~/.vscode (extensions dir) as the installed heuristic', () => {
    const t = getTarget('copilot-vscode')!;
    expect(t.detect('global').installed).toBe(false);
    fs.mkdirSync(path.join(tmpHome, '.vscode'), { recursive: true });
    expect(t.detect('global').installed).toBe(true);
  });

  it('copilot-vscode: printConfig matches what install writes, at both locations', () => {
    const t = getTarget('copilot-vscode')!;
    for (const loc of ['global', 'local'] as const) {
      const printed = snippetJson(t.printConfig(loc));
      const result = t.install(loc, { autoAllow: true });
      const onDisk = JSON.parse(fs.readFileSync(result.files[0].path, 'utf-8'));
      expect(printed.servers.codegraph).toEqual(onDisk.servers.codegraph);
    }
  });

  it('copilot-vscode: install note tells the user to restart VS Code', () => {
    const t = getTarget('copilot-vscode')!;
    const result = t.install('local', { autoAllow: true });
    expect(result.notes?.join(' ')).toMatch(/[Rr]estart VS Code/);
  });


  // ---- copilot-cli ----

  it('copilot-cli: global install writes ~/.copilot/mcp-config.json with the documented entry shape (tools: ["*"], deferTools: "never")', () => {
    const t = getTarget('copilot-cli')!;
    const result = t.install('global', { autoAllow: true });

    const file = path.join(tmpHome, '.copilot', 'mcp-config.json');
    expect(result.files[0].path).toBe(file);
    expect(result.files[0].action).toBe('created');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf-8'));
    expect(cfg.mcpServers.codegraph).toEqual({
      type: 'stdio',
      command: 'codegraph',
      args: ['serve', '--mcp'],
      tools: ['*'],
      // Exempt from Copilot CLI's tool search, the same way `alwaysLoad` exempts it in Claude Code (#1696).
      deferTools: 'never',
    });
  });

  it('copilot-cli: re-running install on an entry that predates deferTools adds the key (#1696)', () => {
    const t = getTarget('copilot-cli')!;
    const file = path.join(tmpHome, '.copilot', 'mcp-config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({ mcpServers: { codegraph: { type: 'stdio', command: 'codegraph', args: ['serve', '--mcp'], tools: ['*'] } } }, null, 2),
    );
    const result = t.install('global', { autoAllow: true });
    expect(result.files[0].action).toBe('updated');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf-8'));
    expect(cfg.mcpServers.codegraph.deferTools).toBe('never');
    expect(cfg.mcpServers.codegraph.tools).toEqual(['*']);
  });

  it('copilot-cli: is global-only — local install skips with a clear note, uninstall is a no-op', () => {
    const t = getTarget('copilot-cli')!;
    expect(t.supportsLocation('local')).toBe(false);
    expect(t.supportsLocation('global')).toBe(true);

    const install = t.install('local', { autoAllow: true });
    expect(install.files).toEqual([]);
    expect(install.notes?.join(' ')).toMatch(/no project-local config/);

    expect(t.uninstall('local').files).toEqual([]);
    expect(t.describePaths('local')).toEqual([]);
    expect(t.detect('local').installed).toBe(false);
  });

  it('copilot-cli: honors the COPILOT_HOME override for install, detect, and uninstall', () => {
    const t = getTarget('copilot-cli')!;
    const custom = path.join(tmpHome, 'copilot-custom');
    process.env.COPILOT_HOME = custom;

    const result = t.install('global', { autoAllow: true });
    const expected = path.join(custom, 'mcp-config.json');
    expect(result.files[0].path).toBe(expected);
    expect(fs.existsSync(expected)).toBe(true);
    expect(t.detect('global').alreadyConfigured).toBe(true);
    // The default location was never touched.
    expect(fs.existsSync(path.join(tmpHome, '.copilot'))).toBe(false);

    t.uninstall('global');
    expect(t.detect('global').alreadyConfigured).toBe(false);
  });

  it('copilot-cli: uninstall removes only codegraph — sibling server and unrelated keys survive', () => {
    const t = getTarget('copilot-cli')!;
    const file = path.join(tmpHome, '.copilot', 'mcp-config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      mcpServers: { other: { type: 'stdio', command: 'other-server' } },
      banner: 'never',
    }, null, 2) + '\n');

    t.install('global', { autoAllow: true });
    t.uninstall('global');

    const after = JSON.parse(fs.readFileSync(file, 'utf-8'));
    expect(after.mcpServers.other).toBeDefined();
    expect(after.mcpServers.codegraph).toBeUndefined();
    expect(after.banner).toBe('never');
  });

  it('copilot-cli: uninstall of a from-scratch install deletes the file — no `{}` husk to fool detect()', () => {
    const t = getTarget('copilot-cli')!;
    t.install('global', { autoAllow: true });
    t.uninstall('global');
    const file = path.join(tmpHome, '.copilot', 'mcp-config.json');
    // A leftover empty mcp-config.json would count as a CLI footprint
    // and keep the target showing as detected after uninstall.
    expect(fs.existsSync(file)).toBe(false);
  });

  it('copilot-cli: uninstall keeps the file when unrelated top-level keys remain', () => {
    const t = getTarget('copilot-cli')!;
    const file = path.join(tmpHome, '.copilot', 'mcp-config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ banner: 'never' }, null, 2) + '\n');
    t.install('global', { autoAllow: true });
    t.uninstall('global');
    const after = JSON.parse(fs.readFileSync(file, 'utf-8'));
    expect(after.mcpServers).toBeUndefined();
    expect(after.banner).toBe('never');
  });

  it('copilot-cli: uninstall when never installed reports not-found, no throw', () => {
    const t = getTarget('copilot-cli')!;
    const result = t.uninstall('global');
    expect(result.files).toHaveLength(1);
    expect(result.files[0].action).toBe('not-found');

    // Same when the file exists but holds no codegraph entry.
    const file = path.join(tmpHome, '.copilot', 'mcp-config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { other: { command: 'x' } } }) + '\n');
    expect(t.uninstall('global').files[0].action).toBe('not-found');
  });

  it('copilot-cli: detect() reports installed from CLI artifacts in ~/.copilot', () => {
    const t = getTarget('copilot-cli')!;
    // The tmp PATH may or may not carry a real `copilot` binary; only
    // assert the positive signal we control. The CLI writes config.json
    // on first run — that's the footprint.
    fs.mkdirSync(path.join(tmpHome, '.copilot'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, '.copilot', 'config.json'), '{}');
    expect(t.detect('global').installed).toBe(true);
    expect(t.detect('global').alreadyConfigured).toBe(false);
  });

  it('copilot-cli: detect() is NOT fooled by the VS Code extension\'s ~/.copilot/ide/ locks', () => {
    // The VS Code Copilot Chat extension writes MCP socket-handoff lock
    // files into ~/.copilot/ide/ on every launch — a machine with only
    // the extension has ~/.copilot with a lone `ide` entry and no CLI.
    const t = getTarget('copilot-cli')!;
    const ideDir = path.join(tmpHome, '.copilot', 'ide');
    fs.mkdirSync(ideDir, { recursive: true });
    fs.writeFileSync(path.join(ideDir, 'some-uuid.lock'), '{"socketPath":"/tmp/mcp.sock"}');

    // Pin PATH to an empty dir so a real `copilot` binary on the host
    // can't turn this negative assertion into a false failure.
    const prevPath = process.env.PATH;
    process.env.PATH = ideDir;
    try {
      expect(t.detect('global').installed).toBe(false);

      // An empty ~/.copilot (no CLI footprint at all) is also not enough.
      fs.rmSync(ideDir, { recursive: true });
      expect(t.detect('global').installed).toBe(false);
    } finally {
      process.env.PATH = prevPath;
    }
  });

  it('copilot-cli: printConfig matches what install writes; local variant points at --location=global', () => {
    const t = getTarget('copilot-cli')!;
    const printed = snippetJson(t.printConfig('global'));
    const result = t.install('global', { autoAllow: true });
    const onDisk = JSON.parse(fs.readFileSync(result.files[0].path, 'utf-8'));
    expect(printed.mcpServers.codegraph).toEqual(onDisk.mcpServers.codegraph);

    expect(t.printConfig('local')).toMatch(/--location=global/);
  });

  // ---- copilot-jetbrains ----

  it('copilot-jetbrains: global install writes github-copilot/intellij/mcp.json with the VS Code-compatible servers shape', () => {
    const t = getTarget('copilot-jetbrains')!;
    const result = t.install('global', { autoAllow: true });

    // setHome() sets XDG_CONFIG_HOME, honored on every platform.
    const file = path.join(tmpHome, '.config', 'github-copilot', 'intellij', 'mcp.json');
    expect(result.files[0].path).toBe(file);
    expect(result.files[0].action).toBe('created');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf-8'));
    // Plain entry — no --path injection for this user-global config.
    expect(cfg.servers.codegraph).toEqual({ type: 'stdio', command: 'codegraph', args: ['serve', '--mcp'] });
    expect(cfg.mcpServers).toBeUndefined();
  });

  it.runIf(process.platform !== 'win32')('copilot-jetbrains: falls back to ~/.config/github-copilot when XDG_CONFIG_HOME is unset', () => {
    delete process.env.XDG_CONFIG_HOME;
    const t = getTarget('copilot-jetbrains')!;
    const expected = path.join(tmpHome, '.config', 'github-copilot', 'intellij', 'mcp.json');
    expect(t.describePaths('global')).toEqual([expected]);
    const result = t.install('global', { autoAllow: true });
    expect(result.files[0].path).toBe(expected);
  });

  it.runIf(process.platform === 'win32')('copilot-jetbrains: falls back to %LOCALAPPDATA%\\github-copilot on Windows when XDG_CONFIG_HOME is unset', () => {
    const prevLocal = process.env.LOCALAPPDATA;
    delete process.env.XDG_CONFIG_HOME;
    process.env.LOCALAPPDATA = path.join(tmpHome, 'AppData', 'Local');
    try {
      const t = getTarget('copilot-jetbrains')!;
      const expected = path.join(tmpHome, 'AppData', 'Local', 'github-copilot', 'intellij', 'mcp.json');
      expect(t.describePaths('global')).toEqual([expected]);
      const result = t.install('global', { autoAllow: true });
      expect(result.files[0].path).toBe(expected);
    } finally {
      if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prevLocal;
    }
  });

  it('copilot-jetbrains: is global-only — local install skips with a clear note, uninstall is a no-op', () => {
    const t = getTarget('copilot-jetbrains')!;
    expect(t.supportsLocation('local')).toBe(false);
    expect(t.supportsLocation('global')).toBe(true);

    const install = t.install('local', { autoAllow: true });
    expect(install.files).toEqual([]);
    expect(install.notes?.join(' ')).toMatch(/no project-local MCP config/);

    expect(t.uninstall('local').files).toEqual([]);
    expect(t.describePaths('local')).toEqual([]);
    expect(t.detect('local').installed).toBe(false);
  });

  it('copilot-jetbrains: preserves comments and sibling servers through install + idempotent re-run (JSONC)', () => {
    const t = getTarget('copilot-jetbrains')!;
    const file = path.join(tmpHome, '.config', 'github-copilot', 'intellij', 'mcp.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, [
      '{',
      '  // hand-edited via Settings → Tools → GitHub Copilot',
      '  "servers": {',
      '    "other": { "type": "stdio", "command": "other-server" }',
      '  }',
      '}',
      '',
    ].join('\n'));

    t.install('global', { autoAllow: true });
    const afterInstall = fs.readFileSync(file, 'utf-8');
    expect(afterInstall).toContain('// hand-edited via Settings');
    expect(afterInstall).toContain('"other-server"');
    expect(afterInstall).toContain('"codegraph"');

    const second = t.install('global', { autoAllow: true });
    expect(second.files[0].action).toBe('unchanged');
    expect(fs.readFileSync(file, 'utf-8')).toBe(afterInstall);
  });

  it('copilot-jetbrains: uninstall removes only codegraph and drops an emptied servers wrapper, keeping the file', () => {
    const t = getTarget('copilot-jetbrains')!;
    t.install('global', { autoAllow: true });
    const file = path.join(tmpHome, '.config', 'github-copilot', 'intellij', 'mcp.json');

    const result = t.uninstall('global');
    expect(result.files[0].action).toBe('removed');
    expect(fs.existsSync(file)).toBe(true);
    const cfg = parseJsonc(fs.readFileSync(file, 'utf-8'));
    expect(cfg.servers).toBeUndefined();
  });

  it('copilot-jetbrains: uninstall keeps a sibling server (wrapper not dropped when non-empty)', () => {
    const t = getTarget('copilot-jetbrains')!;
    const file = path.join(tmpHome, '.config', 'github-copilot', 'intellij', 'mcp.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      servers: { other: { type: 'stdio', command: 'other-server' } },
    }, null, 2) + '\n');

    t.install('global', { autoAllow: true });
    t.uninstall('global');

    const cfg = JSON.parse(fs.readFileSync(file, 'utf-8'));
    expect(cfg.servers.other).toBeDefined();
    expect(cfg.servers.codegraph).toBeUndefined();
  });

  it('copilot-jetbrains: uninstall when never installed reports not-found, no throw', () => {
    const t = getTarget('copilot-jetbrains')!;
    const result = t.uninstall('global');
    expect(result.files).toHaveLength(1);
    expect(result.files[0].action).toBe('not-found');
  });

  it('copilot-jetbrains: detect() reports installed from the intellij config dir', () => {
    const t = getTarget('copilot-jetbrains')!;
    expect(t.detect('global').installed).toBe(false);
    fs.mkdirSync(path.join(tmpHome, '.config', 'github-copilot', 'intellij'), { recursive: true });
    expect(t.detect('global').installed).toBe(true);
    expect(t.detect('global').alreadyConfigured).toBe(false);
  });

  it('copilot-jetbrains: printConfig matches what install writes and names the IDE settings path', () => {
    const t = getTarget('copilot-jetbrains')!;
    const out = t.printConfig('global');
    expect(out).toContain('Settings → Tools → GitHub Copilot');
    const printed = snippetJson(out);
    const result = t.install('global', { autoAllow: true });
    const onDisk = JSON.parse(fs.readFileSync(result.files[0].path, 'utf-8'));
    expect(printed.servers.codegraph).toEqual(onDisk.servers.codegraph);

    expect(t.printConfig('local')).toMatch(/--location=global/);
  });

  it('copilot-jetbrains: install note tells the user to restart the IDE', () => {
    const t = getTarget('copilot-jetbrains')!;
    const result = t.install('global', { autoAllow: true });
    expect(result.notes?.join(' ')).toMatch(/[Rr]estart your JetBrains IDE/);
  });

  it('copilot family: all three coexist — uninstalling one leaves the others configured', () => {
    const vscode = getTarget('copilot-vscode')!;
    const cli = getTarget('copilot-cli')!;
    const jetbrains = getTarget('copilot-jetbrains')!;
    vscode.install('global', { autoAllow: true });
    cli.install('global', { autoAllow: true });
    jetbrains.install('global', { autoAllow: true });

    cli.uninstall('global');

    expect(cli.detect('global').alreadyConfigured).toBe(false);
    expect(vscode.detect('global').alreadyConfigured).toBe(true);
    expect(jetbrains.detect('global').alreadyConfigured).toBe(true);
  });
});

describe('Installer targets — Claude CLAUDE_CONFIG_DIR override (#1627)', () => {
  let tmpHome: string;
  let tmpCwd: string;
  let origCwd: string;
  let homeRestore: { restore: () => void };

  beforeEach(() => {
    // chdir resolves symlinks (macOS /var -> /private/var). Build the
    // expected paths from the same canonical roots without relaxing equality.
    tmpHome = fs.realpathSync(mkTmpDir('home'));
    tmpCwd = fs.realpathSync(mkTmpDir('cwd'));
    origCwd = process.cwd();
    process.chdir(tmpCwd);
    homeRestore = setHome(tmpHome);
  });

  afterEach(() => {
    homeRestore.restore();
    process.chdir(origCwd);
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  });

  it.each(['absolute', 'relative'])('global install honors %s CLAUDE_CONFIG_DIR paths', (kind) => {
    const custom = path.join(tmpHome, 'claude profile');
    process.env.CLAUDE_CONFIG_DIR = kind === 'relative' ? path.relative(tmpCwd, custom) : custom;

    const claude = getTarget('claude')!;
    const result = claude.install('global', { autoAllow: true });
    const paths = [
      path.join(custom, '.claude.json'),
      path.join(custom, 'settings.json'),
      path.join(custom, 'CLAUDE.md'),
    ] as const;

    expect(result.files.map((f) => f.path)).toEqual(paths);
    const mcp = JSON.parse(fs.readFileSync(paths[0], 'utf-8'));
    expect(mcp.mcpServers.codegraph.alwaysLoad).toBe(true);
    const settings = JSON.parse(fs.readFileSync(paths[1], 'utf-8'));
    expect(settings.permissions.allow).toContain('mcp__codegraph__*');
    expect(fs.readFileSync(paths[2], 'utf-8')).toContain('codegraph explore');
    expect(claude.describePaths('global')).toEqual(paths);
    expect(claude.printConfig('global')).toContain(`# Add to ${paths[0]}`);

    const before = paths.map((p) => fs.readFileSync(p, 'utf-8'));
    expect(claude.install('global', { autoAllow: true }).files.every((f) => f.action === 'unchanged')).toBe(true);
    expect(paths.map((p) => fs.readFileSync(p, 'utf-8'))).toEqual(before);
    expect(fs.existsSync(path.join(tmpHome, '.claude'))).toBe(false);
    expect(fs.existsSync(path.join(tmpHome, '.claude.json'))).toBe(false);
  });

  it('detect and uninstall follow CLAUDE_CONFIG_DIR without touching the default profile', () => {
    const claude = getTarget('claude')!;
    claude.install('global', { autoAllow: true });
    const defaults = claude.describePaths('global');
    const before = defaults.map((p) => fs.readFileSync(p, 'utf-8'));

    const custom = path.join(tmpHome, 'claude-profile');
    process.env.CLAUDE_CONFIG_DIR = custom;
    const mcpPath = path.join(custom, '.claude.json');
    expect(claude.detect('global')).toEqual({
      installed: false, alreadyConfigured: false, configPath: mcpPath,
    });

    claude.install('global', { autoAllow: true });
    expect(claude.detect('global')).toEqual({
      installed: true, alreadyConfigured: true, configPath: mcpPath,
    });

    const removed = claude.uninstall('global');
    expect(removed.files).toEqual([
      { path: mcpPath, action: 'removed' },
      { path: path.join(custom, 'settings.json'), action: 'removed' },
      { path: path.join(custom, 'CLAUDE.md'), action: 'removed' },
    ]);
    expect(JSON.parse(fs.readFileSync(mcpPath, 'utf-8')).mcpServers).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(path.join(custom, 'settings.json'), 'utf-8')).permissions).toBeUndefined();
    expect(fs.existsSync(path.join(custom, 'CLAUDE.md'))).toBe(false);
    expect(claude.detect('global').alreadyConfigured).toBe(false);
    expect(defaults.map((p) => fs.readFileSync(p, 'utf-8'))).toEqual(before);
  });

  it.each([undefined, '', '   '])('falls back to the default profile when CLAUDE_CONFIG_DIR is %j', (override) => {
    if (override !== undefined) process.env.CLAUDE_CONFIG_DIR = override;
    const claude = getTarget('claude')!;
    const result = claude.install('global', { autoAllow: true });

    expect(result.files.map((f) => f.path)).toEqual([
      path.join(tmpHome, '.claude.json'),
      path.join(tmpHome, '.claude', 'settings.json'),
      path.join(tmpHome, '.claude', 'CLAUDE.md'),
    ]);
    expect(JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude.json'), 'utf-8')).mcpServers.codegraph).toBeDefined();
    expect(fs.existsSync(path.join(tmpHome, '.claude', 'settings.json'))).toBe(true);
    expect(fs.existsSync(path.join(tmpHome, '.claude', 'CLAUDE.md'))).toBe(true);
    // Claude Code keeps the default MCP JSON beside ~/.claude, not inside it.
    expect(fs.existsSync(path.join(tmpHome, '.claude', '.claude.json'))).toBe(false);
  });

  it('leaves local install, detect, and uninstall unaffected by CLAUDE_CONFIG_DIR', () => {
    const custom = path.join(tmpHome, 'claude-profile');
    process.env.CLAUDE_CONFIG_DIR = custom;
    const claude = getTarget('claude')!;
    const result = claude.install('local', { autoAllow: true });
    const mcpPath = path.join(tmpCwd, '.mcp.json');

    expect(result.files.map((f) => f.path)).toEqual([
      mcpPath,
      path.join(tmpCwd, '.claude', 'settings.json'),
      path.join(tmpCwd, '.claude', 'CLAUDE.md'),
    ]);
    expect(JSON.parse(fs.readFileSync(mcpPath, 'utf-8')).mcpServers.codegraph).toBeDefined();
    expect(claude.detect('local')).toEqual({
      installed: true, alreadyConfigured: true, configPath: mcpPath,
    });
    claude.uninstall('local');
    expect(claude.detect('local').alreadyConfigured).toBe(false);
    expect(fs.existsSync(custom)).toBe(false);
    expect(fs.existsSync(path.join(tmpHome, '.claude'))).toBe(false);
    expect(fs.existsSync(path.join(tmpHome, '.claude.json'))).toBe(false);
  });
});

describe('Installer targets — Codex CODEX_HOME override (#1627)', () => {
  let tmpHome: string;
  let tmpCwd: string;
  let origCwd: string;
  let homeRestore: { restore: () => void };

  beforeEach(() => {
    tmpHome = mkTmpDir('home');
    tmpCwd = mkTmpDir('cwd');
    origCwd = process.cwd();
    process.chdir(tmpCwd);
    homeRestore = setHome(tmpHome);
  });

  afterEach(() => {
    homeRestore.restore();
    process.chdir(origCwd);
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  });

  const defaultDir = () => path.join(tmpHome, '.codex');

  it('global install writes to $CODEX_HOME, not ~/.codex', () => {
    const custom = path.join(tmpHome, 'codex-profile');
    process.env.CODEX_HOME = custom;

    const codex = getTarget('codex')!;
    const result = codex.install('global', { autoAllow: false });

    const toml = result.files.find((f) => f.path.endsWith('config.toml'))!;
    expect(path.resolve(toml.path)).toBe(path.resolve(path.join(custom, 'config.toml')));
    expect(fs.readFileSync(path.join(custom, 'config.toml'), 'utf-8')).toContain('[mcp_servers.codegraph]');
    // The global AGENTS.md follows the config dir.
    expect(fs.existsSync(path.join(custom, 'AGENTS.md'))).toBe(true);
    // Nothing of ours may land in the default profile Codex is not reading.
    expect(fs.existsSync(defaultDir())).toBe(false);
  });

  it('detect and uninstall follow $CODEX_HOME too', () => {
    const custom = path.join(tmpHome, 'codex-profile');
    process.env.CODEX_HOME = custom;
    const codex = getTarget('codex')!;

    expect(codex.detect('global').alreadyConfigured).toBe(false);
    codex.install('global', { autoAllow: false });

    const detected = codex.detect('global');
    expect(detected.alreadyConfigured).toBe(true);
    expect(path.resolve(detected.configPath!)).toBe(path.resolve(path.join(custom, 'config.toml')));

    const removed = codex.uninstall('global');
    expect(path.resolve(removed.files.find((f) => f.path.endsWith('config.toml'))!.path))
      .toBe(path.resolve(path.join(custom, 'config.toml')));
    // Our table was the only content, so the file goes with it.
    expect(fs.existsSync(path.join(custom, 'config.toml'))).toBe(false);
  });

  it('falls back to ~/.codex when CODEX_HOME is unset or blank', () => {
    const codex = getTarget('codex')!;
    codex.install('global', { autoAllow: false });
    expect(fs.existsSync(path.join(defaultDir(), 'config.toml'))).toBe(true);

    fs.rmSync(defaultDir(), { recursive: true, force: true });
    process.env.CODEX_HOME = '   '; // set-but-empty must not become the config dir
    codex.install('global', { autoAllow: false });
    expect(fs.existsSync(path.join(defaultDir(), 'config.toml'))).toBe(true);
  });

  it('leaves the local install alone — CODEX_HOME is the user layer only (#1531)', () => {
    const custom = path.join(tmpHome, 'codex-profile');
    process.env.CODEX_HOME = custom;

    const codex = getTarget('codex')!;
    const result = codex.install('local', { autoAllow: false });

    const paths = result.files.map((f) => f.path.replace(/\\/g, '/'));
    expect(paths.some((p) => p.endsWith('/.codex/config.toml'))).toBe(true);
    expect(fs.existsSync(path.join(process.cwd(), '.codex', 'config.toml'))).toBe(true);
    // The project layer lives beside the project, never under the user profile.
    expect(fs.existsSync(path.join(custom, 'config.toml'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The agents that keep `mcpServers.codegraph` in a JSON file: each one's
// documented paths and entry, and what the shared editor promises all of them.
// ---------------------------------------------------------------------------

interface JsonTargetCase {
  id: string;
  /** Path of the MCP config under the home (global) or the project (local), and the entry written there. */
  global: string[];
  local: string[] | null;
  entry: Record<string, unknown>;
  /** Instructions file under the home; null when the target writes none. */
  globalInstructions: string[] | null;
  /** Instructions file under the project. */
  localInstructions: string[] | null;
}

const STDIO_ENTRY = { command: 'codegraph', args: ['serve', '--mcp'] };

const JSON_TARGETS: JsonTargetCase[] = [
  { id: 'bob', global: ['.bob', 'settings', 'mcp.json'], local: ['.bob', 'mcp.json'], entry: STDIO_ENTRY, globalInstructions: null, localInstructions: null },
  { id: 'droid', global: ['.factory', 'mcp.json'], local: ['.factory', 'mcp.json'], entry: { type: 'stdio', ...STDIO_ENTRY }, globalInstructions: ['.factory', 'AGENTS.md'], localInstructions: ['AGENTS.md'] },
  { id: 'windsurf', global: ['.codeium', 'windsurf', 'mcp_config.json'], local: null, entry: STDIO_ENTRY, globalInstructions: null, localInstructions: null },
  { id: 'qwen', global: ['.qwen', 'settings.json'], local: ['.qwen', 'settings.json'], entry: STDIO_ENTRY, globalInstructions: ['.qwen', 'QWEN.md'], localInstructions: ['QWEN.md'] },
  { id: 'kimi', global: ['.kimi-code', 'mcp.json'], local: ['.kimi-code', 'mcp.json'], entry: STDIO_ENTRY, globalInstructions: ['.kimi-code', 'AGENTS.md'], localInstructions: ['AGENTS.md'] },
  { id: 'qoder', global: ['.qoder', 'settings.json'], local: ['.qoder', 'settings.local.json'], entry: STDIO_ENTRY, globalInstructions: null, localInstructions: null },
  { id: 'pi', global: ['.pi', 'agent', 'mcp.json'], local: ['.pi', 'mcp.json'], entry: { ...STDIO_ENTRY, exposure: 'direct' }, globalInstructions: ['.pi', 'agent', 'AGENTS.md'], localInstructions: ['AGENTS.md'] },
];

/** Runs each test with a throwaway home and working directory. */
function useTmpDirs(label: string): { home: () => string; cwd: () => string } {
  let tmpHome: string;
  let tmpCwd: string;
  let origCwd: string;
  let homeRestore: { restore: () => void };

  beforeEach(() => {
    tmpHome = mkTmpDir(`${label}-home`);
    tmpCwd = mkTmpDir(`${label}-cwd`);
    origCwd = process.cwd();
    process.chdir(tmpCwd);
    homeRestore = setHome(tmpHome);
  });

  afterEach(() => {
    homeRestore.restore();
    process.chdir(origCwd);
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  });

  return { home: () => tmpHome, cwd: () => tmpCwd };
}

describe('Installer targets — Mistral Vibe', () => {
  const dirs = useTmpDirs('vibe');
  const target = () => getTarget('vibe')!;
  const config = (location: 'global' | 'local') =>
    path.join(location === 'global' ? dirs.home() : dirs.cwd(), '.vibe', 'config.toml');
  const parsed = (file: string) => getStaticTOMLValue(parseTOML(fs.readFileSync(file, 'utf-8'), { tomlVersion: '1.0' }));
  const seed = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  const server = { name: 'codegraph', transport: 'stdio', command: 'codegraph', args: ['serve', '--mcp'] };

  it.each(['global', 'local'] as const)('%s: writes Vibe config and prefixed tool guidance without changing permissions or hooks', (location) => {
    const result = target().install(location, { autoAllow: true, promptHook: true });
    const instructions = location === 'global'
      ? path.join(dirs.home(), '.vibe', 'AGENTS.md')
      : path.join(dirs.cwd(), 'AGENTS.md');
    expect(result.files.map((file) => file.path)).toEqual([config(location), instructions]);
    expect(parsed(config(location)).mcp_servers).toEqual([server]);
    expect(fs.readFileSync(instructions, 'utf-8')).toContain('`codegraph_codegraph_explore`');
    expect(target().supportsPromptHook).not.toBe(true);
    if (location === 'local') expect(result.notes?.join(' ')).toMatch(/trusted project/i);
    expect(getStaticTOMLValue(parseTOML(target().printConfig(location), { tomlVersion: '1.0' })).mcp_servers)
      .toEqual([server]);
  });

  it('loads the production installer and configures Vibe without the test-only TOML parser', () => {
    const registry = path.join(__dirname, '..', 'dist', 'installer', 'targets', 'registry.js');
    const script = [
      'const Module = require("module");',
      'const load = Module._load;',
      'Module._load = function (id, ...args) {',
      '  if (id === "toml-eslint-parser") throw new Error("test-only parser loaded");',
      '  return load.call(this, id, ...args);',
      '};',
      'require(process.argv[1]).getTarget("vibe").install("global", { autoAllow: false });',
    ].join('\n');
    const result = spawnSync(process.execPath, ['-e', script, registry], {
      cwd: dirs.cwd(), encoding: 'utf-8', timeout: 15000,
    });

    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(parsed(config('global')).mcp_servers).toEqual([server]);
  });

  it('respects VIBE_HOME, including relative and home-expanded paths, without moving project config', () => {
    const custom = path.join(dirs.home(), 'custom-vibe');
    process.env.VIBE_HOME = custom;
    target().install('global', { autoAllow: false });
    expect(fs.existsSync(path.join(custom, 'config.toml'))).toBe(true);
    expect(fs.existsSync(path.join(custom, 'AGENTS.md'))).toBe(true);
    expect(fs.existsSync(config('global'))).toBe(false);
    expect(target().detect('global')).toMatchObject({ installed: true, alreadyConfigured: true, configPath: path.join(custom, 'config.toml') });
    target().install('local', { autoAllow: false });
    expect(fs.existsSync(config('local'))).toBe(true);

    process.env.VIBE_HOME = '~/other-vibe';
    expect(target().describePaths('global')[0]).toBe(path.join(dirs.home(), 'other-vibe', 'config.toml'));
    process.env.VIBE_HOME = '  relative-vibe  ';
    expect(target().describePaths('global')[0]).toBe(path.join(dirs.cwd(), '  relative-vibe  ', 'config.toml'));
    process.env.VIBE_HOME = '';
    expect(target().describePaths('global')[0]).toBe(config('global'));
  });

  it('refuses a named-user VIBE_HOME instead of writing to a different directory', () => {
    process.env.VIBE_HOME = '~someone-else/.vibe';
    expect(target().detect('global')).toMatchObject({ installed: false, alreadyConfigured: false });
    expect(() => target().install('global', { autoAllow: false })).toThrow(/VIBE_HOME.*absolute path/);
    expect(fs.existsSync(config('global'))).toBe(false);
  });

  it('adds to an empty array left by Vibe and removes only its own entry', () => {
    const file = config('global');
    const original = '# User config\nmcp_servers = [] # Vibe left this empty\nmodel = "test"\n';
    seed(file, original);
    target().install('global', { autoAllow: false });
    expect(parsed(file).mcp_servers).toEqual([server]);
    expect(fs.readFileSync(file, 'utf-8')).toContain('# Vibe left this empty');
    target().uninstall('global');
    expect(parsed(file).mcp_servers).toEqual([]);
    expect(fs.readFileSync(file, 'utf-8')).toBe(original);
  });

  it('preserves sibling inline servers, comments, nested values and CRLF through install and uninstall', () => {
    const file = config('global');
    const original = [
      '# shared config',
      'mcp_servers = [',
      '  { name = "other", transport = "stdio", command = "other", args = ["a,b"], env = { TOKEN = "safe#value" } }, # keep sibling',
      '  # keep array comment',
      ']',
      '[tools.bash]',
      'permission = "ask"',
      '',
    ].join('\r\n');
    seed(file, original);
    target().install('global', { autoAllow: false });
    const after = fs.readFileSync(file, 'utf-8');
    expect(after).not.toMatch(/(?<!\r)\n/);
    expect(after).toContain('# keep sibling');
    expect(after).toContain('# keep array comment');
    expect(parsed(file).mcp_servers).toEqual([
      { name: 'other', transport: 'stdio', command: 'other', args: ['a,b'], env: { TOKEN: 'safe#value' } },
      server,
    ]);
    expect(parsed(file).tools).toEqual({ bash: { permission: 'ask' } });
    target().uninstall('global');
    const removed = fs.readFileSync(file, 'utf-8');
    expect(removed).not.toMatch(/(?<!\r)\n/);
    expect(removed).toContain('# keep sibling');
    expect(removed).toContain('# keep array comment');
    expect(parsed(file).mcp_servers).toEqual([
      { name: 'other', transport: 'stdio', command: 'other', args: ['a,b'], env: { TOKEN: 'safe#value' } },
    ]);
  });

  it('keeps a normalized, customized disabled server and removes its nested tables without touching siblings', () => {
    const file = config('global');
    const original = [
      '# user heading',
      '[[mcp_servers]]',
      'name = "other"',
      'transport = "stdio"',
      'command = "other"',
      '[mcp_servers.env]',
      'TOKEN = "sibling"',
      '',
      '[[mcp_servers]] # target heading',
      'name = "--codegraph--"',
      'transport = "stdio"',
      'command = "custom-command"',
      'disabled = true',
      '# keep comment',
      '[feature]',
      'keep = true',
      '[mcp_servers.env]',
      'CUSTOM = "target"',
      '',
      '[[mcp_servers]]',
      'name = "last"',
      'transport = "stdio"',
      'command = "last"',
      '',
    ].join('\n');
    seed(file, original);
    expect(target().detect('global').alreadyConfigured).toBe(true);
    const result = target().install('global', { autoAllow: true });
    expect(fs.readFileSync(file, 'utf-8')).toBe(original);
    expect(result.notes?.join(' ')).toMatch(/disabled/i);
    target().uninstall('global');
    const remaining = parsed(file);
    expect(remaining.mcp_servers).toEqual([
      { name: 'other', transport: 'stdio', command: 'other', env: { TOKEN: 'sibling' } },
      { name: 'last', transport: 'stdio', command: 'last' },
    ]);
    expect(remaining.feature).toEqual({ keep: true });
    expect(fs.readFileSync(file, 'utf-8')).toContain('# keep comment');
    expect(fs.readFileSync(file, 'utf-8')).toContain('# target heading');
  });

  it('removes all normalized inline matches and reports a disabled explore tool', () => {
    const file = config('global');
    seed(file, 'mcp_servers = [{name = "_codegraph_", disabled_tools = ["codegraph_explore"]}, {name = "--codegraph--"}, {name = "other"}]\n');
    const before = fs.readFileSync(file, 'utf-8');
    expect(target().install('global', { autoAllow: false }).notes?.join(' ')).toMatch(/disabled/i);
    expect(fs.readFileSync(file, 'utf-8')).toBe(before);
    target().uninstall('global');
    expect(parsed(file).mcp_servers).toEqual([{ name: 'other' }]);
  });

  it('finds an escaped name inside a multiline inline array while preserving sibling values and comments', () => {
    const file = config('global');
    const original = [
      'mcp_servers = [',
      '  { name = "other", env = { TOKEN = "},#[]" }, args = [',
      '    "serve", # nested comment',
      '  ] }, # sibling',
      '  { name = "code\\u0067raph", disabled_tools = [',
      '    "codegraph_explore", # disabled',
      '  ] }, # target',
      ']',
      '',
    ].join('\n');
    seed(file, original);

    expect(target().detect('global').alreadyConfigured).toBe(true);
    expect(target().install('global', { autoAllow: false }).notes?.join(' ')).toMatch(/disabled/i);
    expect(fs.readFileSync(file, 'utf-8')).toBe(original);
    target().uninstall('global');

    const remaining = fs.readFileSync(file, 'utf-8');
    expect(remaining).toContain('# sibling');
    expect(remaining).toContain('# target');
    expect(parsed(file).mcp_servers).toEqual([{ name: 'other', env: { TOKEN: '},#[]' }, args: ['serve'] }]);
  });

  it('recognizes a multiline string name and keeps unrelated TOML values intact', () => {
    const file = config('global');
    const original = [
      'started = 1979-05-27T07:32:00Z',
      'ratio = +1.25e+1',
      'description = """',
      '[[mcp_servers]] is only text',
      '"""',
      '[[mcp_servers]]',
      'name = """\\',
      '  --codegraph--"""',
      'command = "custom"',
      '',
    ].join('\n');
    seed(file, original);

    expect(target().detect('global').alreadyConfigured).toBe(true);
    target().install('global', { autoAllow: false });
    expect(fs.readFileSync(file, 'utf-8')).toBe(original);
    target().uninstall('global');
    const remaining = parsed(file);
    expect(remaining.ratio).toBe(12.5);
    expect(remaining.description).toContain('[[mcp_servers]] is only text');
    expect(remaining.mcp_servers).toBeUndefined();
  });

  it.each(['"', "'"])('recognizes a server after an array containing a multiline string ending in a %s', (quote) => {
    const file = config('global');
    const original = `phrases = [${quote.repeat(3)}quoted${quote.repeat(4)}]\n[[mcp_servers]]\nname = "codegraph"\n`;
    seed(file, original);

    expect(target().detect('global').alreadyConfigured).toBe(true);
    target().uninstall('global');
    expect(parsed(file).phrases).toEqual([`quoted${quote}`]);
    expect(parsed(file).mcp_servers).toBeUndefined();
  });

  it('preserves valid unrelated dotted tables and scalar values while adding and removing a server', () => {
    const file = config('global');
    const original = [
      'date = 1979-05-27 07:32:00Z',
      'values = [0xDEAD_BEEF, -0.5, 1e+2, 07:32:00]',
      'empty = ""',
      '[feature.nested.settings]',
      'enabled = true',
      '[feature]',
      'nested.extra = "keep"',
      '',
    ].join('\n');
    seed(file, original);

    target().install('global', { autoAllow: false });
    expect(fs.readFileSync(file, 'utf-8')).toContain(original);
    expect(parsed(file).mcp_servers).toEqual([server]);
    target().uninstall('global');
    expect(parsed(file).feature).toEqual({ nested: { settings: { enabled: true }, extra: 'keep' } });
  });

  it('removes nested array tables only from the named server, including quoted headers', () => {
    const file = config('global');
    const original = [
      '[[ "mcp_servers" ]]',
      "'name' = 'other'",
      '[[mcp_servers.headers]]',
      'value = "sibling"',
      '[[ "mcp_servers" ]] # target',
      '"name" = "codegraph"',
      '[[mcp_servers.headers]]',
      'value = "remove"',
      '[mcp_servers.headers.details]',
      'extra = "remove too"',
      '',
    ].join('\n');
    seed(file, original);

    expect(target().detect('global').alreadyConfigured).toBe(true);
    target().uninstall('global');
    expect(parsed(file).mcp_servers).toEqual([{ name: 'other', headers: [{ value: 'sibling' }] }]);
    expect(fs.readFileSync(file, 'utf-8')).toContain('# target');
  });

  it.each([
    'mcp_servers = { name = "other" }\n',
    'mcp_servers = ["other"]\n',
    '[[mcp_servers]]\ncommand = "other"\n',
    'mcp_servers = [ { name = "unfinished" }\n',
    'mcp_servers = []\n[[mcp_servers]]\nname = "other"\n',
    'model = "unfinished\n',
    'model = "one"\nmodel = "two"\n',
    '[unrelated]\nvalue = !\n',
    '[unrelated]\nvalue = 1979-02-29\n',
    '[unrelated]\nvalue = "\\e"\n',
    'settings = { enabled = true, }\n',
    'settings = { enabled = true, enabled = false }\n',
    'feature.nested = true\n[feature]\nother = true\n',
    '[feature]\nenabled = true\n[feature]\nother = true\n',
  ])('refuses an unsafe or malformed config without changing either file: %s', (original) => {
    const file = config('global');
    const instructions = path.join(dirs.home(), '.vibe', 'AGENTS.md');
    seed(file, original);
    seed(instructions, '# My instructions\n');
    expect(target().detect('global')).toMatchObject({ installed: true, alreadyConfigured: false });
    expect(() => target().install('global', { autoAllow: true })).toThrow(/Cannot safely edit .*Nothing was changed/);
    expect(() => target().uninstall('global')).toThrow(/Cannot safely edit .*Nothing was changed/);
    expect(fs.readFileSync(file, 'utf-8')).toBe(original);
    expect(fs.readFileSync(instructions, 'utf-8')).toBe('# My instructions\n');
  });

  it('does not interpret unrelated TOML keys as JavaScript object prototypes', () => {
    const file = config('global');
    seed(file, '__proto__.__codegraph_vibe_test__ = true\n');
    target().install('global', { autoAllow: false });
    expect(Object.prototype).not.toHaveProperty('__codegraph_vibe_test__');
    expect(fs.readFileSync(file, 'utf-8')).toContain('__proto__.__codegraph_vibe_test__ = true');
  });
});

describe('Installer targets — agents with a JSON mcpServers file', () => {
  const dirs = useTmpDirs('jsoncfg');

  for (const c of JSON_TARGETS) {
    const locations = (['global', 'local'] as const).filter((l) => c[l] !== null);

    for (const location of locations) {
      const file = () => path.join(location === 'global' ? dirs.home() : dirs.cwd(), ...c[location]!);
      const instructions = location === 'global' ? c.globalInstructions : c.localInstructions;
      const instructionsFile = () => path.join(location === 'global' ? dirs.home() : dirs.cwd(), ...instructions!);

      describe(`${c.id} (${location})`, () => {
        it('writes the documented entry to the documented file, and nothing else for the MCP config', () => {
          const result = getTarget(c.id)!.install(location, { autoAllow: false });

          expect(JSON.parse(fs.readFileSync(file(), 'utf-8'))).toEqual({ mcpServers: { codegraph: c.entry } });
          expect(result.files.find((f) => f.path === file())?.action).toBe('created');
        });

        it(instructions ? 'writes the instructions block where the agent reads it' : 'writes no instructions file', () => {
          const result = getTarget(c.id)!.install(location, { autoAllow: false });

          if (instructions) {
            expect(fs.readFileSync(instructionsFile(), 'utf-8')).toBe(`${CODEGRAPH_INSTRUCTIONS_BLOCK}\n`);
            expect(result.files.map((f) => f.path)).toEqual([file(), instructionsFile()]);
          } else {
            expect(result.files.map((f) => f.path)).toEqual([file()]);
          }
        });

        it('an entry the user changed stays as it is through a re-install and a refresh', () => {
          const pinned = { ...c.entry, command: '/opt/bin/codegraph', args: ['serve', '--mcp', '--path', '/work'], cwd: '/work', disabled: true, alwaysAllow: ['codegraph_explore'], exposure: 'deferred' };
          const content = `${JSON.stringify({ mcpServers: { codegraph: pinned } }, null, 2)}\n`;
          fs.mkdirSync(path.dirname(file()), { recursive: true });
          fs.writeFileSync(file(), content);

          const target = getTarget(c.id)!;
          expect(target.detect(location).alreadyConfigured).toBe(true);
          const again = target.install(location, { autoAllow: false });

          expect(again.files.find((f) => f.path === file())?.action).toBe('unchanged');
          expect(fs.readFileSync(file(), 'utf-8')).toBe(content);
          if (location === 'global') {
            expect(refreshTargets([target], 'global')[0]!.status).not.toBe('failed');
            expect(fs.readFileSync(file(), 'utf-8')).toBe(content);
          }
        });

        it('an entry missing a key gets only that key', () => {
          fs.mkdirSync(path.dirname(file()), { recursive: true });
          fs.writeFileSync(file(), JSON.stringify({ mcpServers: { codegraph: { disabled: true } } }));

          getTarget(c.id)!.install(location, { autoAllow: false });

          expect(JSON.parse(fs.readFileSync(file(), 'utf-8')).mcpServers.codegraph).toEqual({ ...c.entry, disabled: true });
        });

        it('the rest of the file is not reformatted, and uninstall gives its values back', () => {
          const content = '{\n    "theme": "dark",\n    "mcpServers": {\n        "other": { "command": "x" }\n    },\n    "tail": [1, 2]\n}\n';
          fs.mkdirSync(path.dirname(file()), { recursive: true });
          fs.writeFileSync(file(), content);
          const target = getTarget(c.id)!;

          target.install(location, { autoAllow: false });

          const installed = fs.readFileSync(file(), 'utf-8');
          expect(installed).toContain('{\n    "theme": "dark",\n    "mcpServers": {\n');
          expect(installed).toContain('    "tail": [1, 2]\n}\n');
          expect(installed).toContain('\n        "codegraph": {\n            "');
          expect(JSON.parse(installed).mcpServers.other).toEqual({ command: 'x' });
          expect(JSON.parse(installed).mcpServers.codegraph).toEqual(c.entry);

          target.uninstall(location);
          expect(JSON.parse(fs.readFileSync(file(), 'utf-8'))).toEqual(JSON.parse(content));
        });

        it('uninstall deletes a file left with nothing in it, and is then a no-op', () => {
          const target = getTarget(c.id)!;
          target.install(location, { autoAllow: false });

          const result = target.uninstall(location);

          expect(result.files.find((f) => f.path === file())?.action).toBe('removed');
          expect(fs.existsSync(file())).toBe(false);
          if (instructions) expect(fs.existsSync(instructionsFile())).toBe(false);
          expect(target.uninstall(location).files.find((f) => f.path === file())?.action).toBe('not-found');
        });

        it.each([
          ['a comma after the servers', '{\n  "mcpServers": {},\n}\n', null],
          ['a comma and a comment after the servers', '{\n  "mcpServers": {}, // mine\n}\n', '// mine'],
          ['a comma after another key', '{\n  "mcpServers": {},\n  "theme": "dark",\n}\n', '"theme": "dark"'],
        ])('install, uninstall and install again leave no stray comma, with %s', (_what, content, kept) => {
          fs.mkdirSync(path.dirname(file()), { recursive: true });
          fs.writeFileSync(file(), content);
          const target = getTarget(c.id)!;
          const read = () => fs.readFileSync(file(), 'utf-8');

          target.install(location, { autoAllow: true });
          const first = parsesAs(read());
          expect(first.mcpServers.codegraph).toEqual(c.entry);

          target.uninstall(location);
          // With nothing of the user's left in it, the file goes, as after any uninstall.
          expect(fs.existsSync(file())).toBe(kept !== null);
          if (kept !== null) {
            expect(read()).toContain(kept);
            expect(read()).not.toContain('codegraph');
            parsesAs(read());
          }

          target.install(location, { autoAllow: true });
          expect(parsesAs(read())).toEqual(first);
          expect(fs.existsSync(`${file()}.backup`)).toBe(false);
        });

        it('a config that does not parse is backed up before it is replaced', () => {
          fs.mkdirSync(path.dirname(file()), { recursive: true });
          fs.writeFileSync(file(), '{ half a config');
          const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
          try {
            expect(getTarget(c.id)!.detect(location).alreadyConfigured).toBe(false);
            expect(warn).not.toHaveBeenCalled();
            getTarget(c.id)!.install(location, { autoAllow: false });
            expect(warn).toHaveBeenCalled();
          } finally {
            warn.mockRestore();
          }
          expect(fs.readFileSync(`${file()}.backup`, 'utf-8')).toBe('{ half a config');
          expect(JSON.parse(fs.readFileSync(file(), 'utf-8')).mcpServers.codegraph).toEqual(c.entry);
        });

        it('uninstall leaves a config that does not parse alone', () => {
          fs.mkdirSync(path.dirname(file()), { recursive: true });
          fs.writeFileSync(file(), '{ half a config');

          const result = getTarget(c.id)!.uninstall(location);

          expect(result.files.find((f) => f.path === file())?.action).toBe('not-found');
          expect(fs.readFileSync(file(), 'utf-8')).toBe('{ half a config');
        });

        it('an mcpServers that is not an object stops the install with nothing changed', () => {
          const content = '{ "mcpServers": ["not", "an", "object"] }\n';
          fs.mkdirSync(path.dirname(file()), { recursive: true });
          fs.writeFileSync(file(), content);

          expect(() => getTarget(c.id)!.install(location, { autoAllow: false })).toThrow(/mcpServers.*Nothing was changed/);
          expect(fs.readFileSync(file(), 'utf-8')).toBe(content);
        });

        it('keeps CRLF line endings and a byte order mark', () => {
          const content = '\uFEFF{\r\n  "theme": "dark"\r\n}\r\n';
          fs.mkdirSync(path.dirname(file()), { recursive: true });
          fs.writeFileSync(file(), content);

          getTarget(c.id)!.install(location, { autoAllow: false });

          const text = fs.readFileSync(file(), 'utf-8');
          expect(text.startsWith('\uFEFF')).toBe(true);
          expect(text.replace(/\r\n/g, '')).not.toContain('\n');
          expect(JSON.parse(text.slice(1)).mcpServers.codegraph).toEqual(c.entry);
          expect(fs.existsSync(`${file()}.backup`)).toBe(false);
        });
      });
    }
  }

  it('bob: a global file under the earlier name is the one used, while mcp.json is absent', () => {
    const settings = path.join(dirs.home(), '.bob', 'settings');
    const earlier = path.join(settings, 'mcp_settings.json');
    fs.mkdirSync(settings, { recursive: true });
    fs.writeFileSync(earlier, '{\n  "mcpServers": {\n    "other": { "command": "x" }\n  }\n}\n');
    const bob = getTarget('bob')!;

    bob.install('global', { autoAllow: false });

    expect(JSON.parse(fs.readFileSync(earlier, 'utf-8')).mcpServers.codegraph).toEqual(STDIO_ENTRY);
    expect(fs.existsSync(path.join(settings, 'mcp.json'))).toBe(false);
    expect(bob.detect('global').alreadyConfigured).toBe(true);

    bob.uninstall('global');
    expect(JSON.parse(fs.readFileSync(earlier, 'utf-8'))).toEqual({ mcpServers: { other: { command: 'x' } } });
  });

  it('bob: mcp.json wins as soon as it exists', () => {
    const settings = path.join(dirs.home(), '.bob', 'settings');
    fs.mkdirSync(settings, { recursive: true });
    fs.writeFileSync(path.join(settings, 'mcp_settings.json'), '{}\n');
    fs.writeFileSync(path.join(settings, 'mcp.json'), '{}\n');

    getTarget('bob')!.install('global', { autoAllow: false });

    expect(JSON.parse(fs.readFileSync(path.join(settings, 'mcp.json'), 'utf-8')).mcpServers.codegraph).toEqual(STDIO_ENTRY);
    expect(fs.readFileSync(path.join(settings, 'mcp_settings.json'), 'utf-8')).toBe('{}\n');
  });

  it('droid: a local install says the file is meant to be committed; a global one has nothing to say', () => {
    const droid = getTarget('droid')!;
    expect(droid.install('global', { autoAllow: false }).notes).toBeUndefined();
    expect(droid.install('local', { autoAllow: false }).notes?.join(' ')).toMatch(/committed/);
  });

  it('windsurf: global only, with a clear note', () => {
    const windsurf = getTarget('windsurf')!;
    expect(windsurf.supportsLocation('local')).toBe(false);
    expect(windsurf.detect('local')).toEqual({ installed: false, alreadyConfigured: false });
    expect(windsurf.describePaths('local')).toEqual([]);
    const result = windsurf.install('local', { autoAllow: false });
    expect(result.files).toEqual([]);
    expect(result.notes?.join(' ')).toMatch(/no project-local/);
    expect(windsurf.uninstall('local').files).toEqual([]);
    expect(windsurf.printConfig('local')).toMatch(/no project-local/);
  });

  it('kimi, pi, qoder: a local install says the folder has to be trusted first', () => {
    for (const id of ['kimi', 'pi', 'qoder']) {
      expect(getTarget(id)!.install('local', { autoAllow: false }).notes?.join(' '), id).toMatch(/trust/i);
      expect(getTarget(id)!.install('global', { autoAllow: false }).notes?.join(' '), id).not.toMatch(/trust/i);
    }
  });

  it('qoder: a local install stays out of the .mcp.json Claude Code shares', () => {
    const shared = path.join(dirs.cwd(), '.mcp.json');
    getTarget('claude')!.install('local', { autoAllow: false });
    const before = fs.readFileSync(shared, 'utf-8');
    const qoder = getTarget('qoder')!;

    qoder.install('local', { autoAllow: false });
    qoder.uninstall('local');

    expect(fs.readFileSync(shared, 'utf-8')).toBe(before);
  });

  it.each([
    ['qwen', 'QWEN_HOME', ['settings.json', 'QWEN.md']],
    ['kimi', 'KIMI_CODE_HOME', ['mcp.json', 'AGENTS.md']],
    ['qoder', 'QODER_CONFIG_DIR', ['settings.json']],
    ['pi', 'PI_CODING_AGENT_DIR', ['mcp.json', 'AGENTS.md']],
    ['dsh', 'DSH_HOME', ['cordis.patch.yml', 'AGENTS.md']],
    ['grok', 'GROK_HOME', ['config.toml', path.join('rules', 'codegraph.md')]],
  ] as const)('%s: a global install follows %s', (id, name, files) => {
    process.env[name] = path.join(dirs.home(), 'moved');
    try {
      const target = getTarget(id)!;
      const result = target.install('global', { autoAllow: false });

      const expected = files.map((f) => path.join(dirs.home(), 'moved', f));
      expect(result.files.map((f) => f.path)).toEqual(expected);
      for (const file of expected) expect(fs.existsSync(file), file).toBe(true);
      expect(fs.readdirSync(dirs.home())).toEqual(['moved']);
      expect(target.detect('global').alreadyConfigured).toBe(true);
    } finally {
      delete process.env[name];
    }
  });

  it.each([
    ['a blank value is unset', '   ', (home: string) => path.join(home, 'fallback')],
    ['~ is the home', '~', (home: string) => home],
    ['~/ starts in the home', '~/moved/here', (home: string) => path.join(home, 'moved', 'here')],
  ])('configDirFromEnv: %s', (_name, value, expected) => {
    process.env.CODEGRAPH_TEST_HOME_DIR = value;
    try {
      expect(configDirFromEnv('CODEGRAPH_TEST_HOME_DIR', path.join(dirs.home(), 'fallback'))).toBe(expected(dirs.home()));
    } finally {
      delete process.env.CODEGRAPH_TEST_HOME_DIR;
    }
  });

  it('configDirFromEnv: a relative path starts in the working directory', () => {
    process.env.CODEGRAPH_TEST_HOME_DIR = path.join('some', 'dir');
    try {
      expect(configDirFromEnv('CODEGRAPH_TEST_HOME_DIR', 'unused')).toBe(path.join(process.cwd(), 'some', 'dir'));
    } finally {
      delete process.env.CODEGRAPH_TEST_HOME_DIR;
    }
  });
});

// ---------------------------------------------------------------------------
// A config file that is edited in place has to parse. In one that doesn't, the
// place of an edit is a guess: with a missing brace, CodeGraph's server went in
// beside the list of servers instead of inside it.
// ---------------------------------------------------------------------------

interface InPlaceCase {
  id: 'copilot-vscode' | 'copilot-jetbrains' | 'opencode';
  location: 'global' | 'local';
  /** The object that lists the servers, given its members' text; every line break is the caller's. */
  wrap: (servers: string) => string;
}

const vscodeShape = (servers: string) => `{\n  // mine\n  "servers": {\n${servers}\n  }\n}\n`;
const opencodeShape = (servers: string) => `{\n  // mine\n  "mcp": {\n    "servers": {\n${servers}\n    }\n  }\n}\n`;

const IN_PLACE_TARGETS: InPlaceCase[] = [
  { id: 'copilot-vscode', location: 'global', wrap: vscodeShape },
  { id: 'copilot-vscode', location: 'local', wrap: vscodeShape },
  { id: 'copilot-jetbrains', location: 'global', wrap: vscodeShape },
  { id: 'opencode', location: 'global', wrap: opencodeShape },
  { id: 'opencode', location: 'local', wrap: opencodeShape },
];

/** What a config holds, for a test that needs it to parse: a mark, comments and trailing commas are fine. */
function parsesAs(text: string): any {
  const errors: ParseError[] = [];
  const value = parseJsonc(text.replace(/^\uFEFF/, ''), errors, { allowTrailingComma: true, allowEmptyContent: true });
  expect(errors, text).toEqual([]);
  return value;
}

describe('Installer targets — a config edited in place is never written while it has a syntax error', () => {
  const dirs = useTmpDirs('syntaxerr');

  for (const c of IN_PLACE_TARGETS) {
    describe(`${c.id} (${c.location})`, () => {
      const target = getTarget(c.id)!;
      const file = () => target.describePaths(c.location)[0]!;
      const plant = (content: string) => {
        fs.mkdirSync(path.dirname(file()), { recursive: true });
        fs.writeFileSync(file(), content);
      };
      const everyFile = () => listAllFiles(dirs.home()).concat(listAllFiles(dirs.cwd())).sort();
      const install = () => target.install(c.location, { autoAllow: false });
      /** The entry this target writes, as text, taken from a real install. */
      const entryText = () => {
        const parsed = JSON.parse(target.printConfig(c.location).replace(/^#.*$/gm, ''));
        return JSON.stringify((parsed.mcp ?? parsed).servers.codegraph);
      };

      it.each<[string, (whole: string) => string, RegExp]>([
        ['a missing closing brace', (whole) => whole.replace('"x" }', '"x"'), /ends before/],
        ['a missing comma', (whole) => whole.replace('},', '}'), /line \d+/],
        ['a string that is never closed', (whole) => whole.replace('"x"', '"x'), /line \d+/],
        ['text after the end', (whole) => `${whole}oops\n`, /line \d+/],
      ])('%s: install changes no file and says which one to fix', (_what, damage, where) => {
        const whole = c.wrap('      "other": { "command": "x" },\n      "third": { "command": "y" }');
        const broken = damage(whole);
        expect(broken).not.toBe(whole);
        plant(broken);
        const filesBefore = everyFile();

        let message = '';
        try {
          install();
        } catch (err) {
          message = (err as Error).message;
        }

        expect(fs.readFileSync(file(), 'utf-8')).toBe(broken);
        expect(everyFile()).toEqual(filesBefore);
        expect(message).toContain(file());
        expect(message).toContain('syntax error');
        expect(message).toMatch(where);
        expect(message).toContain('codegraph install');

        // Once repaired, the same install puts the server among the user's own.
        fs.writeFileSync(file(), whole);
        install();
        const repaired = parseJsonc(fs.readFileSync(file(), 'utf-8'));
        expect(Object.keys((repaired.mcp ?? repaired).servers)).toEqual(['other', 'third', 'codegraph']);
      });

      it('a refresh leaves an out-of-date entry in such a file alone, and reports it', () => {
        const broken = c.wrap('      "codegraph": { "command": "old" }\n      "other": { "command": "x" }');
        plant(broken);

        const [report] = refreshTargets([target], c.location);

        expect(fs.readFileSync(file(), 'utf-8')).toBe(broken);
        expect(report!.status).toBe('failed');
        expect(report!.error).toContain(file());
      });

      it('an entry that is already current needs no write, so such a file is no obstacle', () => {
        const broken = c.wrap(`      "codegraph": ${entryText()}\n      "other": { "command": "x" }`);
        plant(broken);

        expect(install().files[0]!.action).toBe('unchanged');
        expect(fs.readFileSync(file(), 'utf-8')).toBe(broken);
      });

      it('uninstall changes nothing in such a file, and says what is left in it', () => {
        const broken = c.wrap(`      "codegraph": ${entryText()}\n      "other": { "command": "x" }`);
        plant(broken);

        const [report] = uninstallTargets([target], c.location);

        expect(fs.readFileSync(file(), 'utf-8')).toBe(broken);
        expect(report!.removedPaths).toEqual([]);
        expect(report!.notes.join('\n')).toContain(file());
        expect(report!.notes.join('\n')).toContain('syntax error');
      });

      it('uninstall has nothing to say about such a file when CodeGraph is not in it', () => {
        const broken = c.wrap('      "other": { "command": "x"');
        plant(broken);

        const [report] = uninstallTargets([target], c.location);

        expect(fs.readFileSync(file(), 'utf-8')).toBe(broken);
        expect(report).toMatchObject({ status: 'not-configured', notes: [] });
      });

      it('uninstall names our server only when it is there, not the word in a comment or another key', () => {
        const other = '"other": { "command": "x" }';
        const notes = (text: string) => {
          plant(text);
          const [report] = uninstallTargets([target], c.location);
          expect(fs.readFileSync(file(), 'utf-8')).toBe(text);
          return report!.notes.length;
        };
        const broken = (first: string, servers: string) => c.wrap(servers).replace('// mine', `${first} "theme": "dark"`);

        expect(notes(broken('// "codegraph": {}\n ', other))).toBe(0);
        expect(notes(broken('"inputs": { "codegraph": {} },', other))).toBe(0);
        expect(notes(broken('"tools": { "codegraph": false },', other))).toBe(0);
        expect(notes(broken('', `"codegraph" /* ours */ : ${entryText()}, ${other}`))).toBe(1);
        expect(notes(broken('', `'codegraph': ${entryText()}, ${other}`))).toBe(1);
        // A brace is missing in the server before it, so the parser reads ours inside that one.
        expect(notes(c.wrap(`"other": { "command": "x", "codegraph": ${entryText()}`))).toBe(1);
      });

      it.each([
        ['a trailing comma after the list', (list: string) => `{\n  ${list},\n}\n`],
        ['a trailing comma and a comment after the list', (list: string) => `{\n  ${list}, // mine\n}\n`],
        ['everything on one line', (list: string) => `{${list},}`],
        ['a byte order mark and CRLF', (list: string) => `\uFEFF{\r\n  ${list},\r\n}\r\n`],
      ])('install, uninstall and install again: the file parses after each, with %s', (_what, around) => {
        const list = c.id === 'opencode' ? '"mcp": {"servers": {},}' : '"servers": {}';
        plant(around(list));
        const read = () => fs.readFileSync(file(), 'utf-8');

        install();
        const first = parsesAs(read());
        expect((first.mcp ?? first).servers.codegraph).toBeDefined();
        target.uninstall(c.location);
        const removed = read();
        expect(removed).not.toContain('codegraph');
        parsesAs(removed);
        install();

        expect(parsesAs(read())).toEqual(first);
        expect(read().startsWith('\uFEFF')).toBe(around(list).startsWith('\uFEFF'));
        if (around(list).includes('// mine')) expect(read()).toContain('// mine');
      });

      it.each([
        ['an entry with a trailing comma of its own', '"codegraph": { "command": "old" },'],
        ['a comment beside the only entry', '"codegraph": { "command": "old" } /* a */ , /* b */'],
      ])('uninstall leaves a file that parses, with %s', (_what, servers) => {
        plant(c.wrap(servers));

        target.uninstall(c.location);

        const text = fs.readFileSync(file(), 'utf-8');
        parsesAs(text);
        expect(text).not.toContain('"codegraph"');
      });

      it.each([
        ['only a comment', '\uFEFF// mine\n'],
        ['an object', '\uFEFF{\n  "theme": "dark" // mine\n}\n'],
      ])('a byte order mark stays the first thing in the file, before %s', (_what, content) => {
        plant(content);
        const read = () => fs.readFileSync(file(), 'utf-8');

        for (const step of [install, () => target.uninstall(c.location), install]) {
          step();
          expect(read().lastIndexOf('\uFEFF')).toBe(0);
          expect(read()).toContain('// mine');
          parsesAs(read());
        }
        const config = parsesAs(read());
        expect((config.mcp ?? config).servers.codegraph).toBeDefined();
      });

      it.each(['[]', 'null', '"text"', '3', '[{ "servers": {} }]'])('a file that holds %s is refused by name, and is no syntax error', (content) => {
        plant(content);

        expect(install).toThrow(/is not a JSON object/);
        expect(install).toThrow(file());
        expect(install).not.toThrow(/syntax error/);
        expect(uninstallTargets([target], c.location)[0]).toMatchObject({ status: 'not-configured', notes: [] });
        expect(fs.readFileSync(file(), 'utf-8')).toBe(content);
      });

      it.each(['[]', 'null', '"text"'])('a list of servers that is %s is refused by name', (value) => {
        const content = c.id === 'opencode' ? `{ "mcp": { "servers": ${value} } }\n` : `{ "servers": ${value} }\n`;
        plant(content);

        expect(install).toThrow(c.id === 'opencode' ? /sets "mcp\.servers" to something that is not an object/ : /sets "servers" to something that is not an object/);
        expect(install).toThrow(file());
        expect(fs.readFileSync(file(), 'utf-8')).toBe(content);
      });

      it.each([
        ['comments and a trailing comma', '{\n  // mine\n  "theme": "dark", /* why */\n}\n'],
        ['a byte order mark', '\uFEFF{\n  "theme": "dark"\n}\n'],
        ['only a comment', '// nothing here yet\n'],
        ['nothing', ''],
      ])('a file with %s is no syntax error: it is edited as before', (_what, content) => {
        plant(content);

        install();

        const text = fs.readFileSync(file(), 'utf-8');
        const parsed = parseJsonc(text);
        expect((parsed.mcp ?? parsed).servers.codegraph).toBeDefined();
        if (content.includes('theme')) expect(parsed.theme).toBe('dark');
        for (const comment of content.match(/\/\/.*|\/\*.*\*\//g) ?? []) expect(text).toContain(comment);
        expect(text.startsWith('\uFEFF')).toBe(content.startsWith('\uFEFF'));
      });
    });
  }
});

describe('Installer — uninstallSummary, the closing line of an uninstall', () => {
  const report = (displayName: string, status: UninstallReport['status'], ...notes: string[]): UninstallReport =>
    ({ id: 'claude', displayName, status, removedPaths: [], notes });
  const none = report('A', 'not-configured');
  const skipped = report('B', 'unsupported', 'no local config');

  it.each<[string, UninstallReport[], boolean, string]>([
    ['nothing anywhere', [none, skipped], false, 'CodeGraph was not configured in any global agent — nothing to remove.'],
    ['only the CLI', [none, skipped], true, 'No global agent had CodeGraph configured. The CLI is removed too — this was its last run.'],
    ['one removed', [none, report('C', 'removed')], false, 'Removed CodeGraph from 1 agent: C. Restart it to apply.'],
    ['two removed, and the CLI', [report('C', 'removed'), report('D', 'removed')], true,
      'Removed CodeGraph from 2 agents: C, D. Restart them to apply. The CLI is removed too — this was its last run.'],
    ['one removed, one left', [report('C', 'removed'), report('E', 'not-configured', 'why')], false,
      'Removed CodeGraph from 1 agent: C. Restart it to apply. CodeGraph is still in the config of E, see above.'],
    ['one removed in part', [report('F', 'removed', 'why'), none], false, 'CodeGraph is still in the config of F, see above.'],
    ['two left, and the CLI', [report('E', 'not-configured', 'why'), report('F', 'removed', 'why')], true,
      'CodeGraph is still in the config of E, F, see above. The CLI is removed too — this was its last run.'],
  ])('%s', (_what, reports, cliRemoved, line) => {
    expect(uninstallSummary(reports, 'global', cliRemoved)).toBe(line);
  });
});

describe('codegraph install — one agent\'s config has a syntax error', () => {
  const dirs = useTmpDirs('syntaxerr-cli');
  const BROKEN = '{\n  "servers": {\n    "other": {"command": "x"\n  }\n}\n';

  /** The built CLI, in the test's throwaway home and project (`useTmpDirs` points both variables and cwd there). */
  function runWithNodeArgs(nodeArgs: string[], args: string[]) {
    const bin = path.resolve(__dirname, '../dist/bin/codegraph.js');
    return spawnSync(process.execPath, [...nodeArgs, bin, ...args], {
      cwd: dirs.cwd(),
      encoding: 'utf-8',
      env: { ...process.env, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1', CODEGRAPH_NO_UPDATE_CHECK: '1', NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120_000,
    });
  }

  function run(...args: string[]) {
    return runWithNodeArgs([], args);
  }

  function plantBroken(): string {
    const file = path.join(dirs.cwd(), '.vscode', 'mcp.json');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, BROKEN);
    return file;
  }

  it('the others are installed, that one is named, and the exit code is 1', () => {
    const file = plantBroken();

    const r = run('install', '--yes', '--location', 'local', '--target', 'cursor,copilot-vscode,pi');

    expect(fs.readFileSync(file, 'utf-8')).toBe(BROKEN);
    for (const other of [['.cursor', 'mcp.json'], ['.pi', 'mcp.json']]) {
      const config = JSON.parse(fs.readFileSync(path.join(dirs.cwd(), ...other), 'utf-8'));
      expect(config.mcpServers.codegraph).toBeDefined();
    }
    expect(r.stdout).toContain('VS Code (Copilot Chat): not installed');
    expect(r.stdout).toContain('Left alone: VS Code (Copilot Chat)');
    expect(r.stdout).not.toContain('Done!');
    expect(r.status, r.stdout + r.stderr).toBe(1);
  });

  it('an uninstall that left such a file alone does not end by saying CodeGraph was not configured', () => {
    const file = plantBroken();
    const withServer = BROKEN.replace('"other"', '"codegraph"');
    fs.writeFileSync(file, withServer);

    const r = run('uninstall', '--yes', '--location', 'local');

    expect(fs.readFileSync(file, 'utf-8')).toBe(withServer);
    expect(r.stdout).toContain('CodeGraph is still in the config of VS Code (Copilot Chat), see above.');
    expect(r.stdout).not.toContain('CodeGraph was not configured in any');
    expect(r.status, r.stdout + r.stderr).toBe(0);

    // With nothing of CodeGraph's anywhere, that is still what it says.
    fs.writeFileSync(file, BROKEN);
    expect(run('uninstall', '--yes', '--location', 'local').stdout).toContain('CodeGraph was not configured in any local agent');
  });

  it('a config that is not an object is skipped the same way, and does not end the install', () => {
    const file = plantBroken();
    fs.writeFileSync(file, '[]');

    const r = run('install', '--yes', '--location', 'local', '--target', 'cursor,copilot-vscode,pi');

    expect(fs.readFileSync(file, 'utf-8')).toBe('[]');
    expect(fs.existsSync(path.join(dirs.cwd(), '.cursor', 'mcp.json'))).toBe(true);
    expect(fs.existsSync(path.join(dirs.cwd(), '.pi', 'mcp.json'))).toBe(true);
    expect(r.stdout).toContain('is not a JSON object');
    expect(r.stdout).toContain('Left alone: VS Code (Copilot Chat)');
    expect(r.status, r.stdout + r.stderr).toBe(1);
  });

  it('with every chosen agent refused, it says no agent was set up', () => {
    const file = plantBroken();
    const opencode = path.join(dirs.cwd(), 'opencode.json');
    fs.writeFileSync(opencode, '{ "mcp": {');

    const r = run('install', '--yes', '--location', 'local', '--target', 'copilot-vscode,opencode');

    expect(fs.readFileSync(file, 'utf-8')).toBe(BROKEN);
    expect(fs.readFileSync(opencode, 'utf-8')).toBe('{ "mcp": {');
    expect(r.stdout).toContain('No agent was set up. Left alone: VS Code (Copilot Chat), opencode.');
    expect(r.status, r.stdout + r.stderr).toBe(1);
  });

  describe.each(['install', 'uninstall'] as const)('Cursor %s rules cleanup', (operation) => {
    it.each([
      ['frontmatter only', CURSOR_MDC_FRONTMATTER],
      ['a marked block', `${LEGACY_BLOCK}\n`],
      ['frontmatter and a marked block', `${CURSOR_MDC_FRONTMATTER}${LEGACY_BLOCK}\n`],
    ])('reports denied deletion of %s and the completed MCP edit', (_form, content) => {
      const cursorDir = path.join(dirs.cwd(), '.cursor');
      const mcp = path.join(cursorDir, 'mcp.json');
      const rules = path.join(cursorDir, 'rules', 'codegraph.mdc');
      const flags = ['--yes', '--location', 'local', '--target', 'cursor'];
      if (operation === 'uninstall') {
        const initial = run('install', ...flags);
        expect(initial.status, initial.stdout + initial.stderr).toBe(0);
        expect(JSON.parse(fs.readFileSync(mcp, 'utf-8')).mcpServers.codegraph).toBeDefined();
      }
      fs.mkdirSync(path.dirname(rules), { recursive: true });
      fs.writeFileSync(rules, content);

      const preload = path.join(dirs.home(), 'deny-cursor-rules-unlink.cjs');
      fs.writeFileSync(preload, `
        const fs = require('node:fs');
        const unlink = fs.unlinkSync;
        fs.unlinkSync = file => {
          if (file === ${JSON.stringify(rules)}) {
            throw Object.assign(new Error('Fixture denied Cursor rules deletion'), { code: 'EACCES' });
          }
          return unlink(file);
        };
      `);
      const result = runWithNodeArgs([...WASM_RUNTIME_FLAGS, '--require', preload], [operation, ...flags]);

      expect(fs.readFileSync(rules, 'utf-8')).toBe(content);
      expect(result.stdout).not.toContain(`Cursor: Removed ${rules}`);
      expect(result.stdout).not.toContain(`Cursor: removed ${rules}`);
      if (operation === 'install') {
        const config = JSON.parse(fs.readFileSync(mcp, 'utf-8'));
        expect(config.mcpServers.codegraph.args).toEqual(['serve', '--mcp', '--path', dirs.cwd()]);
        expect(result.stdout).toContain(`Cursor: Created ${mcp}`);
        expect(result.stdout).not.toMatch(/Done!|Installed for Cursor/);
        expect(result.status, result.stdout + result.stderr).toBe(1);
        expect(result.stdout).toContain('Partially set up: Cursor.');
      } else {
        expect(JSON.parse(fs.readFileSync(mcp, 'utf-8'))).toEqual({});
        expect(result.stdout).toContain(`Cursor: removed ${mcp}`);
        expect(result.stdout).not.toContain('Removed CodeGraph from 1 agent: Cursor');
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout).toContain('CodeGraph is still in the config of Cursor');
      }
      expect(result.stdout).toContain(`Could not remove the legacy Cursor rules file ${rules}`);
      expect(result.stdout).toContain('Fixture denied Cursor rules deletion');
      expect(result.stdout).toContain(`codegraph ${operation}`);
    });
  });

  it.each([
    ['cursor', 'local', 'Cursor'],
    ['opencode', 'global', 'opencode'],
  ] as const)('reports %s as already configured when only legacy cleanup fails', (id, location, displayName) => {
    const appData = path.join(dirs.home(), 'legacy-appdata');
    if (id === 'opencode') process.env.APPDATA = appData;
    const args = ['install', '--yes', '--location', location, '--target', id];
    const initial = run(...args);
    expect(initial.status, initial.stdout + initial.stderr).toBe(0);

    const [config, extra] = getTarget(id)!.describePaths(location);
    const activeFiles = id === 'cursor' ? [config!] : [config!, extra!];
    const legacy = id === 'cursor' ? extra! : path.join(appData, 'opencode', 'AGENTS.md');
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, `${LEGACY_BLOCK}\n`);

    const contents = activeFiles.map((file) => fs.readFileSync(file, 'utf-8'));
    const preload = path.join(dirs.home(), 'deny-legacy-cleanup.cjs');
    fs.writeFileSync(preload, `
      const fs = require('node:fs');
      const unlink = fs.unlinkSync;
      fs.unlinkSync = file => {
        if (file === ${JSON.stringify(legacy)}) {
          throw Object.assign(new Error('Fixture denied legacy cleanup'), { code: 'EACCES' });
        }
        return unlink(file);
      };
    `);

    const result = runWithNodeArgs([...WASM_RUNTIME_FLAGS, '--require', preload], args);

    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toContain(legacy);
    expect(activeFiles.map((file) => fs.readFileSync(file, 'utf-8'))).toEqual(contents);
    expect(fs.readFileSync(legacy, 'utf-8')).toBe(`${LEGACY_BLOCK}\n`);
    expect(result.stdout).toContain(`${displayName}: already configured (legacy cleanup incomplete)`);
    expect(result.stdout).toContain(`Already configured (legacy cleanup incomplete): ${displayName}.`);
    expect(result.stdout).not.toMatch(/Done!|No agent was set up|Left alone:|not installed|Partially set up:|Removed /);

    const retry = run(...args);
    expect(retry.status, retry.stdout + retry.stderr).toBe(0);
    expect(fs.existsSync(legacy)).toBe(false);
    expect(activeFiles.map((file) => fs.readFileSync(file, 'utf-8'))).toEqual(contents);
  });

  it('leaves OpenCode alone when custom legacy settings block setup before the active config is written', () => {
    process.env.APPDATA = path.join(dirs.home(), 'legacy-appdata');
    const legacy = path.join(process.env.APPDATA, 'opencode', 'opencode.json');
    const custom = '{"mcp":{"codegraph":{"type":"local","command":["custom"],"enabled":true}}}\n';
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, custom);

    const result = run('install', '--yes', '--location', 'global', '--target', 'opencode');

    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toContain(`${legacy} may contain custom CodeGraph settings`);
    expect(result.stdout).toContain('No agent was set up. Left alone: opencode.');
    expect(result.stdout).not.toContain('legacy cleanup incomplete');
    expect(fs.readFileSync(legacy, 'utf-8')).toBe(custom);
    for (const file of getTarget('opencode')!.describePaths('global')) {
      expect(fs.existsSync(file)).toBe(false);
    }
  });

  it('flushes piped uninstall output before a fatal exit', () => {
    const cursor = getTarget('cursor')!;
    const [config, rules] = cursor.describePaths('local');
    cursor.install('local', { autoAllow: false });
    fs.mkdirSync(path.dirname(rules!), { recursive: true });
    const content = `# Keep my settings\n\n${LEGACY_BLOCK}\n`;
    fs.writeFileSync(rules!, content);

    // Hold writes for one event loop turn, like a slow pipe reader. This
    // exercises the real streams without depending on the OS buffer size.
    const preload = path.join(dirs.home(), 'pending-output.cjs');
    fs.writeFileSync(preload, `
      const fs = require('node:fs');
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (to !== ${JSON.stringify(rules)}) return rename(from, to);
        process.stdout.cork();
        process.stderr.cork();
        setImmediate(() => {
          process.stdout.uncork();
          process.stderr.uncork();
        });
        throw Object.assign(new Error('Cannot rewrite Cursor rules'), { code: 'EIO' });
      };
    `);

    const result = runWithNodeArgs([...WASM_RUNTIME_FLAGS, '--require', preload],
      ['uninstall', '--yes', '--keep-cli', '--location', 'local', '--target', 'cursor']);
    expect(result.status).toBe(1);
    expect(fs.readFileSync(rules!, 'utf-8')).toBe(content);
    expect(cursor.detect('local').alreadyConfigured).toBe(false);
    expect(result.stderr).toContain('Cannot rewrite Cursor rules');
    expect(result.stdout).toContain(`Cursor: removed ${config}`);
  });

  describe('Uninstall reports completed removals on fatal errors', () => {
    function writeFixture(file: string, content: string): void {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }

    function failUninstall(
      location: 'local' | 'global',
      targets: string,
      method: 'unlinkSync' | 'renameSync',
      destination: string,
      { throwString = false, deniedDeletion }: { throwString?: boolean; deniedDeletion?: string } = {},
    ): string {
      const diagnostic = throwString ? 'Fixture threw a string' : `Fixture ${method} failed with EIO`;
      const error = JSON.stringify(diagnostic);
      const preload = path.join(dirs.home(), 'fail-uninstall.cjs');
      fs.writeFileSync(preload, `
        const fs = require('node:fs');
        const unlink = fs.unlinkSync;
        fs.unlinkSync = file => {
          if (file === ${JSON.stringify(deniedDeletion)}) {
            throw Object.assign(new Error('Fixture denied deletion'), { code: 'EACCES' });
          }
          return unlink(file);
        };
        const original = fs[${JSON.stringify(method)}];
        fs[${JSON.stringify(method)}] = (...args) => {
          if (args.at(-1) === ${JSON.stringify(destination)}) {
            throw ${throwString ? error : `Object.assign(new Error(${error}), { code: 'EIO' })`};
          }
          return original(...args);
        };
      `);
      const result = runWithNodeArgs([...WASM_RUNTIME_FLAGS, '--require', preload],
        ['uninstall', '--yes', '--keep-cli', '--location', location, '--target', targets]);
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toContain(diagnostic);
      expect(result.stdout).not.toMatch(/Removed CodeGraph from|CodeGraph was not configured in any|CodeGraph is still in the config/);
      return result.stdout;
    }

    function expectRemovals(stdout: string, expected: [target: string, file: string][]): void {
      const removals = stdout.split('\n').filter((line) => line.includes(': removed '));
      expect(removals).toEqual(expected.map(([target, file]) => {
        const shownPath = file.startsWith(dirs.home() + path.sep) ? '~' + file.slice(dirs.home().length) : file;
        return expect.stringContaining(`${target}: removed ${shownPath}`);
      }));
    }

    it('reports edits from the previous target and Cursor once when rules deletion fails', () => {
      const claude = getTarget('claude')!;
      const [claudeMcp, claudeSettings, claudeInstructions] = claude.describePaths('local');
      writeFixture(claudeSettings!, '{"theme":"fixture"}\n');
      claude.install('local', { autoAllow: true, promptHook: true });
      const cursor = getTarget('cursor')!;
      const [cursorMcp, rules] = cursor.describePaths('local');
      cursor.install('local', { autoAllow: false });
      writeFixture(rules!, CURSOR_MDC_FRONTMATTER);
      const qoder = getTarget('qoder')!;
      const [qoderConfig] = qoder.describePaths('local');
      qoder.install('local', { autoAllow: false });
      const qoderBytes = fs.readFileSync(qoderConfig!, 'utf-8');

      const stdout = failUninstall('local', 'claude,cursor,qoder', 'unlinkSync', rules!);

      expect(claude.detect('local').alreadyConfigured).toBe(false);
      expect(JSON.parse(fs.readFileSync(claudeSettings!, 'utf-8'))).toEqual({ theme: 'fixture' });
      expect(fs.existsSync(claudeInstructions!)).toBe(false);
      expect(JSON.parse(fs.readFileSync(cursorMcp!, 'utf-8'))).toEqual({});
      expect(fs.readFileSync(rules!, 'utf-8')).toBe(CURSOR_MDC_FRONTMATTER);
      expect(fs.readFileSync(qoderConfig!, 'utf-8')).toBe(qoderBytes);
      expectRemovals(stdout, [
        [claude.displayName, claudeMcp!],
        [claude.displayName, claudeSettings!],
        [claude.displayName, claudeInstructions!],
        ['Cursor', cursorMcp!],
      ]);
    });

    it.each([
      ['deletion throws a string', 'unlinkSync', CURSOR_MDC_FRONTMATTER, true],
      ['rewriting mixed rules fails', 'renameSync', `# User rules\n\n${LEGACY_BLOCK}\n`, false],
    ] as const)('reports the Cursor MCP edit when %s', (_case, method, content, throwString) => {
      const [config, rules] = getTarget('cursor')!.describePaths('local');
      const sibling = { command: 'fixture' };
      writeFixture(config!, JSON.stringify({ mcpServers: { codegraph: STDIO_ENTRY, sibling } }));
      writeFixture(rules!, content);

      const stdout = failUninstall('local', 'cursor', method, rules!, { throwString });

      expect(JSON.parse(fs.readFileSync(config!, 'utf-8'))).toEqual({ mcpServers: { sibling } });
      expect(fs.readFileSync(rules!, 'utf-8')).toBe(content);
      expect(fs.readdirSync(path.dirname(rules!))).toEqual([path.basename(rules!)]);
      expectRemovals(stdout, [['Cursor', config!]]);
    });

    it('omits an unchanged Cursor MCP config when removing rules fails', () => {
      const [config, rules] = getTarget('cursor')!.describePaths('local');
      const content = '{"mcpServers":{"other":{"command":"fixture"}}}\n';
      writeFixture(config!, content);
      writeFixture(rules!, CURSOR_MDC_FRONTMATTER);

      const stdout = failUninstall('local', 'cursor', 'unlinkSync', rules!);

      expect(fs.readFileSync(config!, 'utf-8')).toBe(content);
      expect(fs.readFileSync(rules!, 'utf-8')).toBe(CURSOR_MDC_FRONTMATTER);
      expectRemovals(stdout, []);
    });

    it.each([
      ['without a config removal', false],
      ['with a config removal', true],
    ] as const)('reports an earlier Cursor warning %s', (_case, hasConfig) => {
      const [cursorConfig, rules] = getTarget('cursor')!.describePaths('local');
      const [codexConfig] = getTarget('codex')!.describePaths('local');
      const codexContent = 'model = "fixture"\n\n[mcp_servers.codegraph]\ncommand = "codegraph"\n';
      writeFixture(codexConfig!, codexContent);
      writeFixture(rules!, CURSOR_MDC_FRONTMATTER);
      if (hasConfig) writeFixture(cursorConfig!, JSON.stringify({ mcpServers: { codegraph: STDIO_ENTRY } }));

      const stdout = failUninstall('local', 'cursor,codex', 'renameSync', codexConfig!, { deniedDeletion: rules });

      expect(fs.readFileSync(codexConfig!, 'utf-8')).toBe(codexContent);
      expect(fs.readFileSync(rules!, 'utf-8')).toBe(CURSOR_MDC_FRONTMATTER);
      if (hasConfig) expect(JSON.parse(fs.readFileSync(cursorConfig!, 'utf-8'))).toEqual({});
      expectRemovals(stdout, hasConfig ? [['Cursor', cursorConfig!]] : []);
      expect(stdout).toContain(`Cursor: Could not remove the legacy Cursor rules file ${rules}`);
    });

    it.each(['profile', 'home'] as const)('reports a mixed DeepSeek warning when the %s write fails', (which) => {
      const base = path.join(dirs.home(), '.dsh');
      const first = path.join(base, 'profiles', 'lab', 'cordis.patch.yml');
      const second = path.join(base, 'profiles', 'office', 'cordis.patch.yml');
      const home = path.join(base, 'cordis.patch.yml');
      const patch = "# keep\n- insert:\n    - id: mcp-codegraph\n      name: '@deepseek-ai/dsh-mcp-client'\n      config:\n        serverName: codegraph\n";
      const mixed = patch + '- insert:\n    - id: managed-elsewhere\n      name: other\n      config: {serverName: codegraph}\n';
      const failed = which === 'profile' ? second : home;
      writeFixture(first, patch);
      writeFixture(second, which === 'profile' ? mixed : patch);
      writeFixture(home, which === 'home' ? mixed : patch);

      const stdout = failUninstall('global', 'dsh', 'renameSync', failed);

      expect(fs.readFileSync(first, 'utf-8')).toBe('# keep\n[]\n');
      expect(fs.readFileSync(failed, 'utf-8')).toBe(mixed);
      if (which === 'profile') expect(fs.readFileSync(home, 'utf-8')).toBe(patch);
      else expect(fs.readFileSync(second, 'utf-8')).toBe('# keep\n[]\n');
      expectRemovals(stdout, (which === 'profile' ? [first] : [first, second]).map(file => ['DeepSeek Harness', file]));
      expect(stdout.match(/sets CodeGraph's server in a form/g)).toHaveLength(1);
    });

    it('reports the Hermes manual warning when its config write fails', () => {
      const [config] = getTarget('hermes')!.describePaths('global');
      const content = 'mcp_servers: {codegraph: {command: codegraph, args: [serve, --mcp]}}\n' +
        'platform_toolsets:\n  cli:\n  - hermes-cli\n  - mcp-codegraph\n';
      writeFixture(config!, content);

      const stdout = failUninstall('global', 'hermes', 'renameSync', config!);

      expect(fs.readFileSync(config!, 'utf-8')).toBe(content);
      expectRemovals(stdout, []);
      expect(stdout.match(/one-line mcp_servers mapping/g)).toHaveLength(1);
    });

    it('reports a denied instructions deletion from a previous target before the fatal error', () => {
      const claude = getTarget('claude')!;
      const [mcp, , instructions] = claude.describePaths('local');
      claude.install('local', { autoAllow: false });
      const originalInstructions = fs.readFileSync(instructions!, 'utf-8');
      const [cursorConfig, rules] = getTarget('cursor')!.describePaths('local');
      const rulesContent = `# User rules\n\n${LEGACY_BLOCK}\n`;
      writeFixture(rules!, rulesContent);

      const stdout = failUninstall('local', 'claude,cursor', 'renameSync', rules!, { deniedDeletion: instructions });

      expect(fs.readFileSync(rules!, 'utf-8')).toBe(rulesContent);
      expect(fs.readFileSync(instructions!, 'utf-8')).toBe(originalInstructions);
      expect(fs.existsSync(cursorConfig!)).toBe(false);
      expectRemovals(stdout, [[claude.displayName, mcp!]]);
      expect(stdout).toContain(`${claude.displayName}: Could not remove CodeGraph instructions from ${instructions}`);
    });

    it('reports a denied config deletion from the target that subsequently fails', () => {
      const target = getTarget('droid')!;
      const [config, instructions] = target.describePaths('local');
      target.install('local', { autoAllow: false });
      const originalConfig = fs.readFileSync(config!, 'utf-8');
      const content = `# User instructions\n\n${LEGACY_BLOCK}\n`;
      writeFixture(instructions!, content);

      const stdout = failUninstall('local', 'droid', 'renameSync', instructions!, { deniedDeletion: config });

      expect(fs.readFileSync(config!, 'utf-8')).toBe(originalConfig);
      expect(fs.readFileSync(instructions!, 'utf-8')).toBe(content);
      expectRemovals(stdout, []);
      expect(stdout).toContain(`${target.displayName}: Could not remove CodeGraph from ${config}`);
    });

    it.each([
      ['in a later target', false],
      ['in Codex itself', true],
    ] as const)('reports a retained Codex config when uninstall fails %s', (_case, sameTarget) => {
      const target = getTarget('codex')!;
      const [config, instructions] = target.describePaths('local');
      const configContent = 'mcp_servers = { codegraph = { command = "codegraph" } }\n';
      const content = `# User instructions\n\n${LEGACY_BLOCK}\n`;
      const [, rules] = getTarget('cursor')!.describePaths('local');
      writeFixture(config!, configContent);
      writeFixture(instructions!, content);
      if (!sameTarget) writeFixture(rules!, content);

      const stdout = failUninstall('local', sameTarget ? 'codex' : 'codex,cursor', 'renameSync', sameTarget ? instructions! : rules!);

      expect(fs.readFileSync(config!, 'utf-8')).toBe(configContent);
      expect(fs.readFileSync(instructions!, 'utf-8')).toBe(sameTarget ? content : '# User instructions\n');
      if (!sameTarget) expect(fs.readFileSync(rules!, 'utf-8')).toBe(content);
      expectRemovals(stdout, sameTarget ? [] : [[target.displayName, instructions!]]);
      expect(stdout).toContain('sets mcp_servers.codegraph inside mcp_servers (an inline table, line 1), which CodeGraph can\'t edit safely');
    });

    it.each([
      ['claude', 'local'],
      ['codex', 'local'],
      ['opencode', 'local'],
      ['gemini', 'local'],
      ['droid', 'local'],
      ['qwen', 'local'],
      ['dsh', 'global'],
      ['grok', 'local'],
      ['kimi', 'local'],
      ['pi', 'local'],
    ] as const)('%s reports its MCP edit when rewriting mixed instructions fails', (id, location) => {
      const target = getTarget(id)!;
      const paths = target.describePaths(location);
      const [config] = paths;
      const instructions = paths[id === 'claude' ? 2 : 1]!;
      target.install(location, { autoAllow: false });
      expect(target.detect(location).alreadyConfigured).toBe(true);
      const content = `# User instructions\n\n${LEGACY_BLOCK}\n`;
      writeFixture(instructions, content);

      const stdout = failUninstall(location, id, 'renameSync', instructions);

      expect(target.detect(location).alreadyConfigured).toBe(false);
      expect(fs.readFileSync(instructions, 'utf-8')).toBe(content);
      expectRemovals(stdout, [[target.displayName, config!]]);
    });

    it('DeepSeek Harness reports a completed profile edit when its home config write fails', () => {
      const target = getTarget('dsh')!;
      const [config] = target.describePaths('global');
      target.install('global', { autoAllow: false });
      const profile = path.join(path.dirname(config!), 'profiles', 'fixture', path.basename(config!));
      const content = `# User configuration\n${fs.readFileSync(config!, 'utf-8')}`;
      writeFixture(config!, content);
      writeFixture(profile, content);

      const stdout = failUninstall('global', 'dsh', 'renameSync', config!);

      expect(fs.readFileSync(config!, 'utf-8')).toBe(content);
      const remaining = fs.readFileSync(profile, 'utf-8');
      expect(remaining).toContain('# User configuration');
      expect(remaining).not.toContain('serverName: codegraph');
      expectRemovals(stdout, [[target.displayName, profile]]);
    });

    it.each(['DeepSeek Harness fails', 'a later target fails', 'uninstall succeeds'] as const)('reports DeepSeek Harness edits when %s', (outcome) => {
      const target = getTarget('dsh')!;
      const [config, instructions] = target.describePaths('global');
      target.install('global', { autoAllow: false });
      const profile = path.join(path.dirname(config!), 'profiles', 'fixture', path.basename(config!));
      const patch = `# User configuration\n${fs.readFileSync(config!, 'utf-8')}`;
      const content = `# User instructions\n\n${LEGACY_BLOCK}\n`;
      writeFixture(config!, patch);
      writeFixture(profile, patch);
      writeFixture(instructions!, content);

      const profileRemoval: [string, string] = [target.displayName, profile];
      const homeRemoval: [string, string] = [target.displayName, config!];
      const instructionsRemoval: [string, string] = [target.displayName, instructions!];
      if (outcome === 'DeepSeek Harness fails') {
        const stdout = failUninstall('global', 'dsh', 'renameSync', instructions!);
        expect(fs.readFileSync(instructions!, 'utf-8')).toBe(content);
        expectRemovals(stdout, [profileRemoval, homeRemoval]);
      } else if (outcome === 'a later target fails') {
        const [laterConfig] = getTarget('codex')!.describePaths('global');
        const laterContent = 'model = "fixture"\n\n[mcp_servers.codegraph]\ncommand = "codegraph"\n';
        writeFixture(laterConfig!, laterContent);
        const stdout = failUninstall('global', 'dsh,codex', 'renameSync', laterConfig!);
        expect(fs.readFileSync(laterConfig!, 'utf-8')).toBe(laterContent);
        expect(fs.readFileSync(instructions!, 'utf-8')).toBe('# User instructions\n');
        expectRemovals(stdout, [profileRemoval, homeRemoval, instructionsRemoval]);
      } else {
        const result = run('uninstall', '--yes', '--keep-cli', '--location', 'global', '--target', 'dsh');
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(fs.readFileSync(instructions!, 'utf-8')).toBe('# User instructions\n');
        expectRemovals(result.stdout, [homeRemoval, profileRemoval, instructionsRemoval]);
      }
      expect(fs.readFileSync(profile, 'utf-8')).toBe('# User configuration\n[]\n');
      expect(fs.readFileSync(config!, 'utf-8')).toBe('# User configuration\n[]\n');
    });

    it('Antigravity reports the preferred config edit when rewriting its legacy config fails', () => {
      const target = getTarget('antigravity')!;
      const preferred = path.join(dirs.home(), '.gemini', 'config', 'mcp_config.json');
      const legacy = path.join(dirs.home(), '.gemini', 'antigravity', 'mcp_config.json');
      const sibling = { command: 'fixture' };
      const content = JSON.stringify({ mcpServers: { codegraph: STDIO_ENTRY, sibling } });
      writeFixture(preferred, content);
      writeFixture(legacy, content);

      const stdout = failUninstall('global', 'antigravity', 'renameSync', legacy);

      expect(JSON.parse(fs.readFileSync(preferred, 'utf-8'))).toEqual({ mcpServers: { sibling } });
      expect(fs.readFileSync(legacy, 'utf-8')).toBe(content);
      expectRemovals(stdout, [[target.displayName, preferred]]);
    });
  });

  describe('Installer reports completed writes on partial setup', () => {
    function expectFileReport(stdout: string, targetName: string, action: string, file: string) {
      const shownPath = file.startsWith(dirs.home() + path.sep)
        ? '~' + file.slice(dirs.home().length)
        : file;
      const reports = stdout.split('\n').filter((line) =>
        line.includes(`${targetName}: `) && line.endsWith(` ${shownPath}`),
      );
      expect(reports).toEqual([expect.stringContaining(`${targetName}: ${action} ${shownPath}`)]);
    }

    function expectFatalError(result: ReturnType<typeof run>, diagnostic: string) {
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toContain(diagnostic);
      expect(result.stdout).not.toMatch(/Done!|Installed for|Partially set up:|Left alone:/);
    }

    function runWithRenameHook(location: string, targets: string, beforeRename: string) {
      const preload = path.join(dirs.home(), 'fixture-rename-hook.cjs');
      fs.writeFileSync(preload, `
        const fs = require('node:fs');
        const rename = fs.renameSync;
        fs.renameSync = (from, to) => {
          ${beforeRename}
          rename(from, to);
        };
      `);
      return runWithNodeArgs([...WASM_RUNTIME_FLAGS, '--require', preload],
        ['install', '--yes', '--location', location, '--target', targets]);
    }

    it.each([
      ['codex', 'local'],
      ['opencode', 'local'],
      ['gemini', 'local'],
      ['droid', 'local'],
      ['qwen', 'local'],
      ['dsh', 'global'],
      ['grok', 'local'],
      ['kimi', 'local'],
      ['pi', 'local'],
    ] as const)('%s reports its MCP config when reading instructions fails', (id, location) => {
      const target = getTarget(id)!;
      const [config, instructions] = target.describePaths(location);
      fs.mkdirSync(instructions!, { recursive: true });

      const r = run('install', '--yes', '--location', location, '--target', `${id},cursor`);

      expect(target.detect(location).alreadyConfigured).toBe(true);
      expect(fs.statSync(instructions!).isDirectory()).toBe(true);
      expect(getTarget('cursor')!.detect(location).alreadyConfigured).toBe(false);
      expectFatalError(r, 'EISDIR');
      expectFileReport(r.stdout, target.displayName, 'Created', config!);
    });

    it('omits the unchanged MCP config when reading instructions fails on re-install', () => {
      const target = getTarget('qwen')!;
      const [config, instructions] = target.describePaths('local');
      const args = ['install', '--yes', '--location', 'local', '--target', 'qwen'];
      const initial = run(...args);
      expect(initial.status, initial.stdout + initial.stderr).toBe(0);
      const original = fs.readFileSync(config!, 'utf-8');
      fs.rmSync(instructions!);
      fs.mkdirSync(instructions!);

      const r = run(...args);

      expect(fs.readFileSync(config!, 'utf-8')).toBe(original);
      expectFatalError(r, 'EISDIR');
      expect(r.stdout).not.toContain('Qwen Code:');
    });

    it('refresh reports the Qwen config update completed before the instructions read error', () => {
      const target = getTarget('qwen')!;
      const [config, instructions] = target.describePaths('local');
      fs.mkdirSync(path.dirname(config!), { recursive: true });
      fs.writeFileSync(config!, '{"mcpServers":{"codegraph":{"command":"codegraph"}}}');
      fs.mkdirSync(instructions!);

      const r = run('install', '--refresh', '--location', 'local');

      expect(JSON.parse(fs.readFileSync(config!, 'utf-8')).mcpServers.codegraph.args).toEqual(['serve', '--mcp']);
      expect(fs.statSync(instructions!).isDirectory()).toBe(true);
      expect(r.status, r.stdout + r.stderr).toBe(1);
      expect(r.stderr).toContain('Qwen Code: could not refresh — EISDIR');
      expect(r.stdout).toContain(`Qwen Code: refreshed ${config}`);
      expect(r.stdout).not.toContain('All configured agent surfaces are already current.');
    });

    it.each(['cursor', 'antigravity'] as const)('%s reports its MCP config when a legacy cleanup write fails', (id) => {
      const target = getTarget(id)!;
      const location = id === 'cursor' ? 'local' : 'global';
      const legacy = id === 'cursor'
        ? path.join(dirs.cwd(), '.cursor', 'rules', 'codegraph.mdc')
        : path.join(dirs.home(), '.gemini', 'antigravity', 'mcp_config.json');
      const original = id === 'cursor'
        ? `${LEGACY_BLOCK}\n\nKeep the user's rules.\n`
        : JSON.stringify({ mcpServers: { codegraph: { command: 'codegraph' }, other: { command: 'other' } } });
      fs.mkdirSync(path.dirname(legacy), { recursive: true });
      fs.writeFileSync(legacy, original);
      if (id === 'antigravity') {
        const migrated = path.join(dirs.home(), '.gemini', 'config', '.migrated');
        fs.mkdirSync(path.dirname(migrated), { recursive: true });
        fs.writeFileSync(migrated, '');
      }
      const [config] = target.describePaths(location);

      const r = runWithRenameHook(location, id, `
        if (to === ${JSON.stringify(legacy)}) {
          throw Object.assign(new Error('Fixture denied legacy config write: ' + to), { code: 'EACCES' });
        }
      `);

      expect(JSON.parse(fs.readFileSync(config!, 'utf-8')).mcpServers.codegraph).toBeDefined();
      expect(fs.readFileSync(legacy, 'utf-8')).toBe(original);
      expectFatalError(r, `Fixture denied legacy config write: ${legacy}`);
      expectFileReport(r.stdout, target.displayName, 'Created', config!);
      expect(r.stdout).not.toContain('Removed ');
    });

    it('Codex reports the TOML and instructions files when the hook write fails', () => {
      const target = getTarget('codex')!;
      const [config, instructions, hooks] = target.describePaths('local');
      const original = '{"hooks":{"Stop":[]}}\n';
      fs.mkdirSync(path.dirname(hooks!), { recursive: true });
      fs.writeFileSync(hooks!, original);

      const r = runWithRenameHook('local', 'codex', `
        if (to === ${JSON.stringify(hooks)}) {
          throw Object.assign(new Error('Fixture denied hook config write: ' + to), { code: 'EIO' });
        }
      `);

      expect(fs.readFileSync(config!, 'utf-8')).toContain('[mcp_servers.codegraph]');
      expect(fs.readFileSync(instructions!, 'utf-8')).toContain(CODEGRAPH_INSTRUCTIONS_BLOCK);
      expect(fs.readFileSync(hooks!, 'utf-8')).toBe(original);
      expectFatalError(r, `Fixture denied hook config write: ${hooks}`);
      expectFileReport(r.stdout, target.displayName, 'Created', config!);
      expectFileReport(r.stdout, target.displayName, 'Created', instructions!);
      expect(r.stdout).not.toContain(hooks!);
    });

    it('OpenCode reports completed legacy cleanup and continues after a recoverable refusal', () => {
      const target = getTarget('opencode')!;
      process.env.APPDATA = path.join(dirs.home(), 'legacy-appdata');
      const legacyDir = path.join(process.env.APPDATA, 'opencode');
      const legacyJsonc = path.join(legacyDir, 'opencode.jsonc');
      const legacyJson = path.join(legacyDir, 'opencode.json');
      const sibling = { mcp: { other: { command: ['other'] } } };
      const oldServer = { type: 'local', command: ['codegraph', 'serve', '--mcp'], enabled: true };
      const changedByUser = JSON.stringify({ mcp: { codegraph: { ...oldServer, command: ['custom'] } } });
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.writeFileSync(legacyJsonc, JSON.stringify({ mcp: { ...sibling.mcp, codegraph: oldServer } }));
      fs.writeFileSync(legacyJson, JSON.stringify({ mcp: { codegraph: oldServer } }));
      const [config, instructions] = target.describePaths('global');

      const r = runWithRenameHook('global', 'opencode,cursor', `
        if (to === ${JSON.stringify(legacyJsonc)}) {
          // Simulate an edit between preflight and the second legacy cleanup.
          rename(from, to);
          fs.writeFileSync(${JSON.stringify(legacyJson)}, ${JSON.stringify(changedByUser)});
          return;
        }
      `);

      expect(target.detect('global').alreadyConfigured).toBe(true);
      expect(fs.readFileSync(instructions!, 'utf-8')).toContain(OPENCODE_INSTRUCTIONS_BLOCK);
      expect(parseJsonc(fs.readFileSync(legacyJsonc, 'utf-8'))).toEqual(sibling);
      expect(fs.readFileSync(legacyJson, 'utf-8')).toBe(changedByUser);
      expect(getTarget('cursor')!.detect('global').alreadyConfigured).toBe(true);
      expect(r.status, r.stdout + r.stderr).toBe(1);
      expect(r.stdout).toContain(`opencode: partially set up — ${legacyJson} may contain custom CodeGraph settings`);
      expect(r.stdout).toContain('Installed for Cursor.');
      expect(r.stdout).toContain('Partially set up: opencode.');
      expect(r.stdout).not.toMatch(/Done!|Left alone: opencode/);
      expectFileReport(r.stdout, target.displayName, 'Created', config!);
      expectFileReport(r.stdout, target.displayName, 'Created', instructions!);
      expect(r.stdout).not.toContain(`opencode: Removed ~${legacyJsonc.slice(dirs.home().length)}`);
      expectFileReport(r.stdout, target.displayName, 'Updated', legacyJsonc);
    });

    it('OpenCode reports both surviving legacy config files after a fatal cleanup write error', () => {
      const target = getTarget('opencode')!;
      process.env.APPDATA = path.join(dirs.home(), 'legacy-appdata');
      const legacyDir = path.join(process.env.APPDATA, 'opencode');
      const legacyFiles = ['opencode.jsonc', 'opencode.json'].map((name) => path.join(legacyDir, name));
      const legacyInstructions = path.join(legacyDir, 'AGENTS.md');
      const originalInstructions = `Keep the user's instructions.\n\n${LEGACY_BLOCK}\n`;
      const sibling = { mcp: { other: { command: ['other'] } } };
      const oldServer = { type: 'local', command: ['codegraph', 'serve', '--mcp'], enabled: true };
      fs.mkdirSync(legacyDir, { recursive: true });
      for (const legacyFile of legacyFiles) {
        fs.writeFileSync(legacyFile, JSON.stringify({ mcp: { ...sibling.mcp, codegraph: oldServer } }));
      }
      fs.writeFileSync(legacyInstructions, originalInstructions);
      const [config, instructions] = target.describePaths('global');

      const r = runWithRenameHook('global', 'opencode,cursor', `
        if (to === ${JSON.stringify(legacyInstructions)}) {
          throw Object.assign(new Error('Fixture denied legacy instructions write: ' + to), { code: 'EIO' });
        }
      `);

      expect(target.detect('global').alreadyConfigured).toBe(true);
      expect(fs.readFileSync(instructions!, 'utf-8')).toContain(OPENCODE_INSTRUCTIONS_BLOCK);
      expect(fs.readFileSync(legacyInstructions, 'utf-8')).toBe(originalInstructions);
      expect(getTarget('cursor')!.detect('global').alreadyConfigured).toBe(false);
      expectFatalError(r, `Fixture denied legacy instructions write: ${legacyInstructions}`);
      expectFileReport(r.stdout, target.displayName, 'Created', config!);
      expectFileReport(r.stdout, target.displayName, 'Created', instructions!);
      for (const legacyFile of legacyFiles) {
        expect(parseJsonc(fs.readFileSync(legacyFile, 'utf-8'))).toEqual(sibling);
      }
      for (const legacyFile of legacyFiles) {
        expect(r.stdout).not.toContain(`opencode: Removed ~${legacyFile.slice(dirs.home().length)}`);
        expectFileReport(r.stdout, target.displayName, 'Updated', legacyFile);
      }
    });
  });

  describe('Installer partial setup', () => {
    const brokenSettings = '{ "permissions": {';
    const backupText = 'previous backup';

    function blockSettingsBackup(): string {
      const settings = path.join(dirs.cwd(), '.claude', 'settings.json');
      fs.mkdirSync(path.dirname(settings), { recursive: true });
      fs.writeFileSync(settings, brokenSettings);
      // Exhaust the backup names with ordinary files so the refusal works
      // regardless of platform or the permissions of the test process.
      for (let i = 0; i < 1000; i++) {
        const suffix = i === 0 ? '.backup' : `.backup.${i}`;
        fs.writeFileSync(settings + suffix, backupText);
      }
      return settings;
    }

    function installWithRenameError(destination: string) {
      const preload = path.join(dirs.home(), 'fail-config-rename.cjs');
      fs.writeFileSync(preload, `
        const fs = require('node:fs');
        const rename = fs.renameSync;
        fs.renameSync = (source, destination) => {
          if (destination === ${JSON.stringify(destination)}) {
            throw Object.assign(new Error('Fixture config rename failed with EIO'), { code: 'EIO' });
          }
          return rename(source, destination);
        };
      `);

      const r = runWithNodeArgs([...WASM_RUNTIME_FLAGS, '--require', preload],
        ['install', '--yes', '--location', 'local', '--target', 'claude,cursor']);

      expect(r.status, r.stdout + r.stderr).toBe(1);
      expect(r.stderr).toContain('Fixture config rename failed with EIO');
      expect(fs.existsSync(path.join(dirs.cwd(), '.cursor'))).toBe(false);
      return r;
    }

    it('reports completed files before a fatal settings write error', () => {
      const mcp = path.join(dirs.cwd(), '.mcp.json');
      const settings = path.join(dirs.cwd(), '.claude', 'settings.json');
      const originalSettings = '{"theme":"fixture-theme"}\n';
      fs.mkdirSync(path.dirname(settings));
      fs.writeFileSync(settings, originalSettings);

      const r = installWithRenameError(settings);

      expect(JSON.parse(fs.readFileSync(mcp, 'utf-8')).mcpServers.codegraph).toBeDefined();
      expect(fs.readFileSync(settings, 'utf-8')).toBe(originalSettings);
      expect(fs.readdirSync(path.dirname(settings))).toEqual(['settings.json']);
      expect(r.stdout + r.stderr).not.toContain('fixture-theme');
      expect(r.stdout).not.toContain(`Claude Code: Updated ${settings}`);
      expect(r.stdout).toContain(`Claude Code: Created ${mcp}`);
    });

    it.each([
      ['create', 'Created'],
      ['update', 'Updated'],
      ['cleanup', 'Updated'],
    ] as const)('reports one settings action for %s on a fatal instructions write error', (mode, action) => {
      const settings = path.join(dirs.cwd(), '.claude', 'settings.json');
      const instructions = path.join(dirs.cwd(), '.claude', 'CLAUDE.md');
      const mcp = path.join(dirs.cwd(), '.mcp.json');
      const legacy = path.join(dirs.cwd(), '.claude.json');
      const originalInstructions = 'Private fixture instructions\n';
      fs.mkdirSync(path.dirname(settings));
      if (mode === 'update') {
        fs.writeFileSync(settings, JSON.stringify({ theme: 'fixture-theme' }));
        fs.writeFileSync(legacy, JSON.stringify({ mcpServers: { codegraph: { command: 'codegraph' } } }));
      } else if (mode === 'cleanup') {
        const initial = run('install', '--yes', '--location', 'local', '--target', 'claude');
        expect(initial.status, initial.stdout + initial.stderr).toBe(0);
        const installed = JSON.parse(fs.readFileSync(settings, 'utf-8'));
        installed.theme = 'fixture-theme';
        installed.hooks.Stop = [{ hooks: [{ type: 'command', command: 'codegraph sync-if-dirty' }] }];
        fs.writeFileSync(settings, JSON.stringify(installed));
      }
      fs.writeFileSync(instructions, originalInstructions);

      const r = installWithRenameError(instructions);

      expect(fs.readFileSync(instructions, 'utf-8')).toBe(originalInstructions);
      expect(fs.readdirSync(path.dirname(settings)).sort()).toEqual(['CLAUDE.md', 'settings.json']);
      expect(JSON.parse(fs.readFileSync(mcp, 'utf-8')).mcpServers.codegraph).toBeDefined();
      const installed = JSON.parse(fs.readFileSync(settings, 'utf-8'));
      expect(installed.permissions.allow).toContain('mcp__codegraph__*');
      expect(installed.hooks.UserPromptSubmit).toHaveLength(1);
      expect(installed.hooks.Stop).toBeUndefined();
      if (mode !== 'create') expect(installed.theme).toBe('fixture-theme');
      if (mode === 'update') {
        expect(fs.existsSync(legacy)).toBe(false);
        expect(r.stdout).toContain(`Claude Code: Removed ${legacy}`);
      }
      expect(r.stdout + r.stderr).not.toContain('Private fixture instructions');
      expect(r.stdout.split('\n').filter((line) => line.includes(settings))).toEqual([
        expect.stringContaining(`Claude Code: ${action} ${settings}`),
      ]);
    });

    it('reports a surviving legacy file as updated on a fatal instructions write error', () => {
      const legacy = path.join(dirs.cwd(), '.claude.json');
      const mcp = path.join(dirs.cwd(), '.mcp.json');
      const instructions = path.join(dirs.cwd(), '.claude', 'CLAUDE.md');
      const legacySibling = { fixture: 'private legacy value' };
      fs.writeFileSync(legacy, JSON.stringify({
        ...legacySibling,
        mcpServers: { codegraph: { command: 'codegraph' } },
      }));

      const r = installWithRenameError(instructions);

      expect(JSON.parse(fs.readFileSync(mcp, 'utf-8')).mcpServers.codegraph).toBeDefined();
      expect(JSON.parse(fs.readFileSync(legacy, 'utf-8'))).toEqual(legacySibling);
      expect(fs.existsSync(instructions)).toBe(false);
      expect(r.stdout + r.stderr).not.toContain(legacySibling.fixture);
      expect(r.stdout.split('\n').filter((line) => line.includes(legacy))).toEqual([
        expect.stringContaining(`Claude Code: Updated ${legacy}`),
      ]);
    });

    it.each([false, true])('reports Kiro steering cleanup failure (MCP already configured: %s)', (alreadyConfigured) => {
      const args = ['install', '--yes', '--location', 'local', '--target', 'kiro'];
      if (alreadyConfigured) {
        const initial = run(...args);
        expect(initial.status, initial.stdout + initial.stderr).toBe(0);
      }
      const mcp = path.join(dirs.cwd(), '.kiro', 'settings', 'mcp.json');
      const steering = path.join(dirs.cwd(), '.kiro', 'steering', 'codegraph.md');
      fs.mkdirSync(path.dirname(steering), { recursive: true });
      fs.writeFileSync(steering, LEGACY_BLOCK);

      const preload = path.join(dirs.home(), 'deny-steering-unlink.cjs');
      fs.writeFileSync(preload, `
        const fs = require('node:fs');
        const unlink = fs.unlinkSync;
        fs.unlinkSync = file => {
          if (file === ${JSON.stringify(steering)}) {
            throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
          }
          return unlink(file);
        };
      `);
      const result = runWithNodeArgs([...WASM_RUNTIME_FLAGS, '--require', preload], args);

      expect(fs.readFileSync(steering, 'utf-8')).toBe(LEGACY_BLOCK);
      expect(JSON.parse(fs.readFileSync(mcp, 'utf-8')).mcpServers.codegraph).toBeDefined();
      expect(result.stdout).not.toContain(`Kiro: Removed ${steering}`);
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stdout).toContain(steering);
      if (alreadyConfigured) {
        expect(result.stdout).toContain('Left alone: Kiro.');
        expect(result.stdout).not.toContain('Kiro: partially set up');
      } else {
        expect(result.stdout).toContain(`Kiro: Created ${mcp}`);
        expect(result.stdout).toContain('Kiro: partially set up');
      }
    });

    it('reports partial setup when the MCP entry was written before settings were refused', () => {
      const settings = blockSettingsBackup();

      const r = run('install', '--yes', '--location', 'local', '--target', 'claude');

      const mcp = JSON.parse(fs.readFileSync(path.join(dirs.cwd(), '.mcp.json'), 'utf-8'));
      expect(mcp.mcpServers.codegraph).toBeDefined();
      expect(fs.readFileSync(settings, 'utf-8')).toBe(brokenSettings);
      expect(fs.readFileSync(settings + '.backup', 'utf-8')).toBe(backupText);
      expect(r.status, r.stdout + r.stderr).toBe(1);
      expect(r.stdout).toContain('settings.json could not be backed up');
      expect(r.stdout).toContain(`Claude Code: Created ${path.join(dirs.cwd(), '.mcp.json')}`);
      expect(r.stdout).toContain('Claude Code: partially set up');
      expect(r.stdout).toContain('Partially set up: Claude Code.');
      expect(r.stdout).not.toContain('Left alone: Claude Code.');
      expect(r.stdout).not.toContain('No agent was set up.');
    });

    it('reports partial setup alongside a success and an untouched agent', () => {
      const settings = blockSettingsBackup();
      const vscode = plantBroken();

      const r = run('install', '--yes', '--location', 'local', '--target', 'claude,cursor,copilot-vscode');

      const cursor = JSON.parse(fs.readFileSync(path.join(dirs.cwd(), '.cursor', 'mcp.json'), 'utf-8'));
      expect(cursor.mcpServers.codegraph).toBeDefined();
      expect(fs.readFileSync(settings, 'utf-8')).toBe(brokenSettings);
      expect(fs.readFileSync(vscode, 'utf-8')).toBe(BROKEN);
      expect(r.status, r.stdout + r.stderr).toBe(1);
      expect(r.stdout).toContain('Installed for Cursor.');
      expect(r.stdout).toContain('Partially set up: Claude Code.');
      expect(r.stdout).toContain('Left alone: VS Code (Copilot Chat).');
    });

    it('reports Claude Code as left alone when its MCP entry was already current', () => {
      const args = ['install', '--yes', '--location', 'local', '--target', 'claude'];
      const initial = run(...args);
      expect(initial.status, initial.stdout + initial.stderr).toBe(0);
      const mcp = path.join(dirs.cwd(), '.mcp.json');
      const originalMcp = fs.readFileSync(mcp, 'utf-8');
      const settings = blockSettingsBackup();

      const r = run(...args);

      expect(fs.readFileSync(mcp, 'utf-8')).toBe(originalMcp);
      expect(fs.readFileSync(settings, 'utf-8')).toBe(brokenSettings);
      expect(r.status, r.stdout + r.stderr).toBe(1);
      expect(r.stdout).toContain('settings.json could not be backed up');
      expect(r.stdout).toContain('No agent was set up. Left alone: Claude Code.');
      expect(r.stdout).not.toContain('Partially set up: Claude Code.');
    });

    it.each([
      ['is denied', true],
      ['succeeds', false],
    ] as const)('reports actual changes when legacy config removal %s', (_result, denyUnlink) => {
      const args = ['install', '--yes', '--location', 'local', '--target', 'claude'];
      const initial = run(...args);
      expect(initial.status, initial.stdout + initial.stderr).toBe(0);
      const mcp = path.join(dirs.cwd(), '.mcp.json');
      const originalMcp = fs.readFileSync(mcp, 'utf-8');
      const legacy = path.join(dirs.cwd(), '.claude.json');
      fs.writeFileSync(legacy, originalMcp);
      const settings = blockSettingsBackup();

      let nodeArgs: string[] = [];
      if (denyUnlink) {
        const preload = path.join(dirs.home(), 'deny-legacy-unlink.cjs');
        fs.writeFileSync(preload, `
          const fs = require('node:fs');
          const unlink = fs.unlinkSync;
          fs.unlinkSync = file => {
            if (file === ${JSON.stringify(legacy)}) {
              console.error('Fixture denied legacy config removal');
              throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
            }
            return unlink(file);
          };
        `);
        nodeArgs = [...WASM_RUNTIME_FLAGS, '--require', preload];
      }

      const r = runWithNodeArgs(nodeArgs, args);

      expect(fs.readFileSync(mcp, 'utf-8')).toBe(originalMcp);
      expect(fs.readFileSync(settings, 'utf-8')).toBe(brokenSettings);
      expect(r.status, r.stdout + r.stderr).toBe(1);
      expect(r.stdout).toContain('settings.json could not be backed up');
      if (denyUnlink) {
        expect(r.stderr).toContain('Fixture denied legacy config removal');
        expect(fs.readFileSync(legacy, 'utf-8')).toBe(originalMcp);
        expect(r.stdout).toContain('No agent was set up. Left alone: Claude Code.');
        expect(r.stdout).not.toContain('Claude Code: Removed ');
        expect(r.stdout).not.toContain('Partially set up: Claude Code.');
      } else {
        expect(fs.existsSync(legacy)).toBe(false);
        expect(r.stdout).toContain(`Claude Code: Removed ${legacy}`);
        expect(r.stdout).toContain('Partially set up: Claude Code.');
      }
    });
  });

  it('install --refresh exits 1 on an out-of-date entry it left alone, and refreshes the others', () => {
    expect(run('install', '--yes', '--location', 'local', '--target', 'pi').status).toBe(0);
    const instructions = path.join(dirs.cwd(), 'AGENTS.md');
    fs.writeFileSync(instructions, `${LEGACY_BLOCK}\n`);
    const file = plantBroken();
    const stale = '{\n  "servers": {\n    "codegraph": {"command": "old"}\n    "other": {"command": "x"}\n  }\n}\n';
    fs.writeFileSync(file, stale);

    const r = run('install', '--refresh', '--location', 'local');

    expect(fs.readFileSync(file, 'utf-8')).toBe(stale);
    expect(fs.readFileSync(instructions, 'utf-8')).toContain(CODEGRAPH_INSTRUCTIONS_BLOCK);
    expect(r.stdout + r.stderr).toContain('VS Code (Copilot Chat): could not refresh');
    expect(r.status, r.stdout + r.stderr).toBe(1);
  });

  it('`codegraph` with no arguments exits 1 too', async () => {
    const file = getTarget('copilot-vscode')!.describePaths('global')[0]!;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, BROKEN);
    // An empty PATH: whatever is answered, no npm can be found and run.
    const empty = path.join(dirs.home(), 'no-programs');
    fs.mkdirSync(empty);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH'));
    const child = spawn(process.execPath, [path.resolve(__dirname, '../dist/bin/codegraph.js')], {
      cwd: dirs.cwd(),
      env: { ...env, PATH: empty, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1', CODEGRAPH_NO_UPDATE_CHECK: '1', NO_COLOR: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    // VS Code is the one agent found here, so it is the one already ticked.
    const answers: Array<[string, string]> = [
      ['Which agents should CodeGraph configure?', '\r'],
      ['Install the codegraph CLI on your PATH?', 'n'],
      ['Apply agent configs to all your projects', '\r'],
    ];
    let out = '';
    const status = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => child.kill(), 60_000);
      const read = (chunk: Buffer) => {
        out += chunk.toString();
        while (answers.length > 0 && out.includes(answers[0]![0])) child.stdin.write(answers.shift()![1]);
        // An open pipe keeps the process alive, as a terminal would not.
        if (out.includes('Left alone: ')) child.stdin.end();
      };
      child.stdout.on('data', read);
      child.stderr.on('data', read);
      child.on('close', (code) => { clearTimeout(timer); resolve(code); });
    });

    expect(fs.readFileSync(file, 'utf-8')).toBe(BROKEN);
    expect(out).toContain('No agent was set up. Left alone: VS Code (Copilot Chat).');
    expect(status, out).toBe(1);
  }, 90_000);

  it('an uninstall that took out only opencode\'s instructions does not say opencode was removed', () => {
    expect(run('install', '--yes', '--location', 'local', '--target', 'cursor,opencode').status).toBe(0);
    const file = path.join(dirs.cwd(), 'opencode.jsonc');
    const broken = fs.readFileSync(file, 'utf-8').replace(/\}\s*$/, '');
    fs.writeFileSync(file, broken);

    const r = run('uninstall', '--yes', '--location', 'local', '--target', 'cursor,opencode');

    expect(fs.readFileSync(file, 'utf-8')).toBe(broken);
    expect(fs.existsSync(path.join(dirs.cwd(), 'AGENTS.md'))).toBe(false);
    expect(r.stdout).toContain('Removed CodeGraph from 1 agent: Cursor. Restart it to apply. CodeGraph is still in the config of opencode, see above.');
  });

  it('with --init the index is still built, and the exit code is still 1', () => {
    const file = plantBroken();
    fs.writeFileSync(path.join(dirs.cwd(), 'a.ts'), 'export function a() { return 1; }\n');

    const r = run('install', '--yes', '--location', 'local', '--target', 'copilot-vscode', '--init');

    expect(fs.readFileSync(file, 'utf-8')).toBe(BROKEN);
    expect(fs.existsSync(path.join(dirs.cwd(), '.codegraph', 'codegraph.db'))).toBe(true);
    expect(r.status, r.stdout + r.stderr).toBe(1);
  });
});

describe('Installer targets — settings files that hold comments', () => {
  const dirs = useTmpDirs('jsonc');

  const SETTINGS = [
    '{',
    '  // my setup',
    '  "general": { "language": "zh" }, // keep Chinese replies',
    '  /* providers below */',
    '  "model": { "name": "qwen3-max" },',
    '}',
    '',
  ].join('\n');

  for (const [id, relative] of [['qwen', ['.qwen', 'settings.json']], ['qoder', ['.qoder', 'settings.json']]] as const) {
    it(`${id}: comments survive install, re-install and uninstall, and detect sees through them`, () => {
      const file = path.join(dirs.home(), ...relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, SETTINGS);
      const target = getTarget(id)!;
      expect(target.detect('global').alreadyConfigured).toBe(false);

      target.install('global', { autoAllow: false });

      const installed = fs.readFileSync(file, 'utf-8');
      for (const kept of ['// my setup', '// keep Chinese replies', '/* providers below */', '"qwen3-max"']) {
        expect(installed).toContain(kept);
      }
      expect(parseJsonc(installed).mcpServers.codegraph).toEqual(STDIO_ENTRY);
      expect(target.detect('global').alreadyConfigured).toBe(true);
      expect(fs.existsSync(`${file}.backup`)).toBe(false);

      for (const f of target.install('global', { autoAllow: false }).files) expect(f.action, f.path).toBe('unchanged');
      expect(fs.readFileSync(file, 'utf-8')).toBe(installed);

      target.uninstall('global');
      const after = fs.readFileSync(file, 'utf-8');
      expect(after).toContain('// my setup');
      expect(parseJsonc(after)).toEqual(parseJsonc(SETTINGS));
    });
  }
});

describe('Installer targets — Qwen Code auto-allow', () => {
  const dirs = useTmpDirs('qwen');
  const settings = () => path.join(dirs.home(), '.qwen', 'settings.json');
  const read = () => parseJsonc(fs.readFileSync(settings(), 'utf-8'));
  const seed = (content: string) => {
    fs.mkdirSync(path.dirname(settings()), { recursive: true });
    fs.writeFileSync(settings(), content);
  };

  it('autoAllow adds the rule for the whole server, in the one write of the settings file', () => {
    const result = getTarget('qwen')!.install('global', { autoAllow: true });

    expect(read().permissions).toEqual({ allow: ['mcp__codegraph'] });
    expect(result.files.filter((f) => f.path === settings())).toEqual([{ path: settings(), action: 'created' }]);
  });

  it('without autoAllow no permissions are written', () => {
    getTarget('qwen')!.install('global', { autoAllow: false });
    expect(read().permissions).toBeUndefined();
  });

  it('the rule joins the rules already there, with comments kept, and only once', () => {
    seed('{\n  "permissions": {\n    // team rules\n    "allow": ["Bash(git *)"],\n    "deny": ["Read(.env)"]\n  }\n}\n');
    const qwen = getTarget('qwen')!;

    qwen.install('global', { autoAllow: true });
    const installed = fs.readFileSync(settings(), 'utf-8');
    expect(read().permissions).toEqual({ allow: ['Bash(git *)', 'mcp__codegraph'], deny: ['Read(.env)'] });
    expect(installed).toContain('// team rules');

    for (const f of qwen.install('global', { autoAllow: true }).files) expect(f.action, f.path).toBe('unchanged');
    expect(fs.readFileSync(settings(), 'utf-8')).toBe(installed);
  });

  it('a permissions.allow that is not a list is left alone', () => {
    seed('{ "permissions": { "allow": "Bash" } }\n');
    getTarget('qwen')!.install('global', { autoAllow: true });
    expect(read().permissions).toEqual({ allow: 'Bash' });
  });

  it('a refresh never adds the rule back', () => {
    const qwen = getTarget('qwen')!;
    qwen.install('global', { autoAllow: true });
    const trimmed = read();
    trimmed.permissions.allow = [];
    fs.writeFileSync(settings(), `${JSON.stringify(trimmed, null, 2)}\n`);

    refreshTargets([qwen], 'global');

    expect(read().permissions.allow).toEqual([]);
  });

  it('uninstall takes out only the rule and the server', () => {
    seed(`${JSON.stringify({
      model: { name: 'qwen3-max' },
      mcpServers: { idea: { command: 'java' } },
      permissions: { allow: ['mcp__idea', 'Read'], deny: ['Read(.env)'] },
    }, null, 2)}\n`);
    const qwen = getTarget('qwen')!;

    qwen.install('global', { autoAllow: true });
    qwen.uninstall('global');

    expect(read()).toEqual({
      model: { name: 'qwen3-max' },
      mcpServers: { idea: { command: 'java' } },
      permissions: { allow: ['mcp__idea', 'Read'], deny: ['Read(.env)'] },
    });
  });

  it('uninstall removes a rule left without its server, and the wrappers that held only it', () => {
    seed(`${JSON.stringify({ theme: 'dark', permissions: { allow: ['mcp__codegraph'] } }, null, 2)}\n`);

    const result = getTarget('qwen')!.uninstall('global');

    expect(result.files[0]).toEqual({ path: settings(), action: 'removed' });
    expect(read()).toEqual({ theme: 'dark' });
  });
});

describe('Installer targets — Grok Build', () => {
  const dirs = useTmpDirs('grok');
  const tomlPath = () => path.join(dirs.home(), '.grok', 'config.toml');
  const rulesPath = () => path.join(dirs.home(), '.grok', 'rules', 'codegraph.md');
  const seed = (content: string) => {
    fs.mkdirSync(path.dirname(tomlPath()), { recursive: true });
    fs.writeFileSync(tomlPath(), content);
  };
  const TABLE = '[mcp_servers.codegraph]\ncommand = "codegraph"\nargs = ["serve", "--mcp"]\n';

  it('a global install writes the table and the rules file', () => {
    const grok = getTarget('grok')!;
    const result = grok.install('global', { autoAllow: true });

    expect(fs.readFileSync(tomlPath(), 'utf-8')).toBe(TABLE);
    expect(fs.readFileSync(rulesPath(), 'utf-8')).toBe(`${CODEGRAPH_INSTRUCTIONS_BLOCK}\n`);
    expect(result.files.map((f) => f.path)).toEqual([tomlPath(), rulesPath()]);
    expect(result.notes?.join(' ')).toMatch(/\/mcps/);
    expect(result.notes?.join(' ')).not.toMatch(/trusted/);

    for (const f of grok.install('global', { autoAllow: true }).files) expect(f.action, f.path).toBe('unchanged');
  });

  it('a local install writes under ./.grok, says it needs trust, and leaves the global entry', () => {
    const grok = getTarget('grok')!;
    grok.install('global', { autoAllow: false });

    const result = grok.install('local', { autoAllow: false });

    expect(fs.readFileSync(path.join(dirs.cwd(), '.grok', 'config.toml'), 'utf-8')).toBe(TABLE);
    expect(fs.existsSync(path.join(dirs.cwd(), '.grok', 'rules', 'codegraph.md'))).toBe(true);
    expect(result.notes?.join(' ')).toMatch(/trusted/);

    grok.uninstall('local');
    expect(grok.detect('local').alreadyConfigured).toBe(false);
    expect(grok.detect('global').alreadyConfigured).toBe(true);
  });

  it('siblings survive, and uninstall gives the file back', () => {
    const content = '[models]\ndefault = "grok-4"\n\n[mcp_servers.other]\ncommand = "other"\n';
    seed(content);
    const grok = getTarget('grok')!;

    grok.install('global', { autoAllow: false });
    expect(fs.readFileSync(tomlPath(), 'utf-8')).toBe(`${content}\n${TABLE}`);

    grok.uninstall('global');
    expect(fs.readFileSync(tomlPath(), 'utf-8')).toBe(content);
  });

  it('uninstall deletes a file holding only our table', () => {
    const grok = getTarget('grok')!;
    grok.install('global', { autoAllow: false });

    grok.uninstall('global');

    expect(fs.existsSync(tomlPath())).toBe(false);
    expect(fs.existsSync(rulesPath())).toBe(false);
  });

  it('a table the user changed stays as it is through a re-install and a refresh', () => {
    const content = '[mcp_servers.codegraph]\ncommand = "/opt/bin/codegraph"\nargs = ["serve", "--mcp"]\nenabled = false\nstartup_timeout_sec = 60\n';
    seed(content);
    const grok = getTarget('grok')!;

    expect(grok.install('global', { autoAllow: false }).files[0]).toEqual({ path: tomlPath(), action: 'unchanged' });
    refreshTargets([grok], 'global');

    expect(fs.readFileSync(tomlPath(), 'utf-8')).toBe(content);
  });

  it('a table written with an indent or quoted keys is found, and never defined twice', () => {
    const content = '  [ "mcp_servers" . codegraph ]\n  command = "codegraph"\n  args = ["serve", "--mcp"]\n';
    seed(content);
    const grok = getTarget('grok')!;

    expect(grok.detect('global').alreadyConfigured).toBe(true);
    grok.install('global', { autoAllow: false });

    expect(fs.readFileSync(tomlPath(), 'utf-8')).toBe(content);
  });

  it('dotted keys or an inline table are left as written, with a note', () => {
    for (const content of [
      'mcp_servers.codegraph.command = "codegraph"\n',
      '[mcp_servers]\ncodegraph = { command = "codegraph", args = ["serve", "--mcp"] }\n',
    ]) {
      seed(content);
      const grok = getTarget('grok')!;

      const result = grok.install('global', { autoAllow: false });

      expect(result.files[0]).toEqual({ path: tomlPath(), action: 'unchanged' });
      expect(result.notes?.join(' ')).toMatch(/Left the mcp_servers\.codegraph entry/);
      expect(fs.readFileSync(tomlPath(), 'utf-8')).toBe(content);
    }
  });

  it('an inline mcp_servers stops the install with nothing changed', () => {
    const content = 'mcp_servers = { other = { command = "x" } }\n';
    seed(content);

    expect(() => getTarget('grok')!.install('global', { autoAllow: false })).toThrow(/Nothing was changed/);
    expect(fs.readFileSync(tomlPath(), 'utf-8')).toBe(content);
  });

  it('uninstall reports an entry inside an inline mcp_servers instead of touching it', () => {
    const content = 'mcp_servers = { codegraph = { command = "codegraph" } }\n';
    seed(content);
    const grok = getTarget('grok')!;

    const result = grok.uninstall('global');

    expect(result.files[0]).toEqual({ path: tomlPath(), action: 'not-found' });
    expect(result.notes?.join(' ')).toMatch(/Remove it from there yourself/);
    expect(fs.readFileSync(tomlPath(), 'utf-8')).toBe(content);
  });

  it('the rules file keeps what the user wrote around the block', () => {
    fs.mkdirSync(path.dirname(rulesPath()), { recursive: true });
    fs.writeFileSync(rulesPath(), `# My notes\n\nBe terse.\n\n${LEGACY_BLOCK}\n`);
    const grok = getTarget('grok')!;

    grok.install('global', { autoAllow: false });
    expect(fs.readFileSync(rulesPath(), 'utf-8')).toBe(`# My notes\n\nBe terse.\n\n${CODEGRAPH_INSTRUCTIONS_BLOCK}\n`);

    grok.uninstall('global');
    expect(fs.readFileSync(rulesPath(), 'utf-8')).toBe('# My notes\n\nBe terse.\n');
  });
});

describe('Installer targets — DeepSeek Harness', () => {
  const dirs = useTmpDirs('dsh');
  const dsh = () => getTarget('dsh')!;
  const patchPath = () => path.join(dirs.home(), '.dsh', 'cordis.patch.yml');
  const agentsPath = () => path.join(dirs.home(), '.dsh', 'AGENTS.md');
  const seed = (content: string, file = patchPath()) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  const read = (file = patchPath()) => fs.readFileSync(file, 'utf-8');
  const ENTRY = [
    '- insert:',
    '    - id: mcp-codegraph',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: codegraph',
    '        transport: stdio',
    '        command: codegraph',
    '        args:',
    '          - serve',
    '          - --mcp',
    '',
  ].join('\n');
  const USER_ROW = [
    '    - id: mcp-github',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: github',
    '        transport: stdio',
    '        command: npx',
    "        args: ['-y', '@modelcontextprotocol/server-github']",
    '',
  ].join('\n');
  const profilePatch = (name: string) => path.join(dirs.home(), '.dsh', 'profiles', name, 'cordis.patch.yml');

  it('a fresh install writes the patch and the AGENTS.md block; uninstall removes both', () => {
    const result = dsh().install('global', { autoAllow: true });

    expect(read()).toBe(ENTRY);
    expect(read(agentsPath())).toBe(`${CODEGRAPH_INSTRUCTIONS_BLOCK}\n`);
    expect(result.files.map((f) => f.path)).toEqual([patchPath(), agentsPath()]);
    expect(dsh().detect('global').alreadyConfigured).toBe(true);
    for (const f of dsh().install('global', { autoAllow: true }).files) expect(f.action, f.path).toBe('unchanged');

    dsh().uninstall('global');
    expect(fs.existsSync(patchPath())).toBe(false);
    expect(fs.existsSync(agentsPath())).toBe(false);
  });

  it('the documented empty list is replaced, and comes back on uninstall', () => {
    const content = '# my patches\n[]\n# the end\n';
    seed(content);

    dsh().install('global', { autoAllow: false });
    expect(read()).toBe(`# my patches\n${ENTRY}# the end\n`);

    dsh().uninstall('global');
    expect(read()).toBe('# my patches\n# the end\n[]\n');
  });

  it('a comments-only file, which stops dsh from starting, is repaired, and uninstall keeps it valid', () => {
    seed('# nothing here yet\n');

    dsh().install('global', { autoAllow: false });
    expect(read()).toBe(`# nothing here yet\n${ENTRY}`);

    dsh().uninstall('global');
    expect(read()).toBe('# nothing here yet\n[]\n');
  });

  it('an empty file gets the patch, and goes away with it', () => {
    seed('');
    dsh().install('global', { autoAllow: false });
    expect(read()).toBe(ENTRY);
    dsh().uninstall('global');
    expect(fs.existsSync(patchPath())).toBe(false);
  });

  it('the patch goes after the user\'s own, and uninstall gives the file back byte for byte', () => {
    const content = `# overrides\n- id: tool-bash\n  disabled: true\n\n- insert:\n${USER_ROW}`;
    seed(content);

    dsh().install('global', { autoAllow: false });
    expect(read()).toBe(`${content}\n${ENTRY}`);

    dsh().uninstall('global');
    expect(read()).toBe(content);
  });

  it('a row the user wrote stays as it is through a re-install and a refresh: a pinned cwd is not reset', () => {
    const row = [
      '- insert:',
      '    - id: my-codegraph',
      '      name: "@deepseek-ai/dsh-mcp-client"',
      '      config:',
      '        serverName: "codegraph"',
      '        transport: stdio',
      '        command: /opt/bin/codegraph',
      '        args: [serve, --mcp, --path, /work]',
      '        cwd: /work',
      '',
    ].join('\n');
    seed(row);

    expect(dsh().detect('global').alreadyConfigured).toBe(true);
    expect(dsh().install('global', { autoAllow: false }).files[0]).toEqual({ path: patchPath(), action: 'unchanged' });
    refreshTargets([dsh()], 'global');

    expect(read()).toBe(row);
  });

  it('a row merged into the user\'s insert list is found, and uninstall takes out only that row', () => {
    const ours = [
      '    - id: mcp-codegraph',
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      '        serverName: codegraph',
      '        transport: stdio',
      '        command: codegraph',
      '        args: [serve, --mcp]',
      '',
    ].join('\n');
    seed(`- insert:\n${USER_ROW}${ours}${USER_ROW.replace(/github/g, 'gitlab')}`);

    dsh().install('global', { autoAllow: false });
    expect(read().match(/serverName: codegraph/g)).toHaveLength(1);

    dsh().uninstall('global');
    expect(read()).toBe(`- insert:\n${USER_ROW}${USER_ROW.replace(/github/g, 'gitlab')}`);
  });

  it('a row written on one line is a row like any other', () => {
    const flow = "    - { id: mcp-codegraph, name: '@deepseek-ai/dsh-mcp-client', config: { serverName: codegraph, transport: stdio, command: codegraph, args: [serve, --mcp] } }\n";
    seed(`- insert:\n${USER_ROW}${flow}`);

    expect(dsh().detect('global').alreadyConfigured).toBe(true);
    dsh().install('global', { autoAllow: false });
    expect(read()).toBe(`- insert:\n${USER_ROW}${flow}`);

    dsh().uninstall('global');
    expect(read()).toBe(`- insert:\n${USER_ROW}`);
  });

  it('a comment that mentions the server is not an entry', () => {
    const content = "# serverName: codegraph\n- id: tool-bash\n  disabled: true\n";
    seed(content);

    expect(dsh().detect('global').alreadyConfigured).toBe(false);
    dsh().install('global', { autoAllow: false });
    expect(read()).toBe(`${content}\n${ENTRY}`);
  });

  it('a file that is not a block list stops the install with nothing changed', () => {
    for (const content of ['[{ id: tool-bash, disabled: true }]\n', 'not: a list\n', '  - id: indented\n    disabled: true\n']) {
      seed(content);
      expect(() => dsh().install('global', { autoAllow: false }), content).toThrow(/Nothing was changed/);
      expect(read()).toBe(content);
    }
  });

  it('an entry in a form it can\'t edit is left alone, and uninstall says so', () => {
    const content = "[{ insert: [{ id: mcp-codegraph, name: '@deepseek-ai/dsh-mcp-client', config: { serverName: codegraph } }] }]\n";
    seed(content);

    expect(dsh().detect('global').alreadyConfigured).toBe(true);
    expect(dsh().install('global', { autoAllow: false }).files[0]).toEqual({ path: patchPath(), action: 'unchanged' });

    const result = dsh().uninstall('global');
    expect(result.files[0]).toEqual({ path: patchPath(), action: 'not-found' });
    expect(result.notes?.join(' ')).toMatch(/Remove it from there yourself/);
    expect(read()).toBe(content);
  });

  it('a row nested in a group is not mistaken for the group, and the group stays', () => {
    const content = [
      '- insert:',
      '    - id: my-group',
      '      name: group',
      '      config:',
      '        - id: mcp-codegraph',
      "          name: '@deepseek-ai/dsh-mcp-client'",
      '          config: { serverName: codegraph }',
      '',
    ].join('\n');
    seed(content);

    const result = dsh().uninstall('global');

    expect(result.notes?.join(' ')).toMatch(/Remove it from there yourself/);
    expect(read()).toBe(content);
  });

  it('an insert item with keys of its own stays when its only row is ours', () => {
    const content = `${ENTRY}  note: mine\n`;
    seed(content);

    const result = dsh().uninstall('global');

    expect(result.notes?.join(' ')).toMatch(/Remove it from there yourself/);
    expect(read()).toBe(content);
  });

  it('a profile\'s own entry counts: nothing is added beside it, and uninstall removes it, keeping the file', () => {
    const profile = profilePatch('web');
    seed(`# my profile\n${ENTRY}`, profile);

    expect(dsh().detect('global').alreadyConfigured).toBe(true);
    const result = dsh().install('global', { autoAllow: false });
    expect(result.files[0]).toEqual({ path: patchPath(), action: 'unchanged' });
    expect(result.notes?.join(' ')).toMatch(/Left the CodeGraph entry in .*web/);
    expect(fs.existsSync(patchPath())).toBe(false);

    const removed = dsh().uninstall('global');
    expect(removed.files.map((f) => f.path)).toContain(profile);
    expect(read(profile)).toBe('# my profile\n[]\n');
    expect(dsh().detect('global').alreadyConfigured).toBe(false);
  });

  it('a profile that was only emptied by uninstall keeps a valid file', () => {
    const profile = profilePatch('web');
    seed(ENTRY, profile);

    dsh().uninstall('global');

    expect(read(profile)).toBe('[]\n');
  });

  it('CRLF is kept', () => {
    const content = '# mine\r\n- id: tool-bash\r\n  disabled: true\r\n';
    seed(content);

    dsh().install('global', { autoAllow: false });
    expect(read()).toBe(`${content}\r\n${ENTRY.replace(/\n/g, '\r\n')}`);

    dsh().uninstall('global');
    expect(read()).toBe(content);
  });

  it('global only', () => {
    expect(dsh().supportsLocation('local')).toBe(false);
    expect(dsh().install('local', { autoAllow: false }).files).toEqual([]);
    expect(dsh().uninstall('local').files).toEqual([]);
    expect(dsh().describePaths('local')).toEqual([]);
  });

  it('printConfig prints the patch to paste', () => {
    expect(dsh().printConfig('global')).toBe(`# Add to ${patchPath()}\n\n${ENTRY}`);
  });
});

describe('Antigravity macOS command persistence (#1443)', () => {
  let tmpHome: string;
  let homeRestore: { restore: () => void };

  beforeEach(() => {
    tmpHome = fs.realpathSync(mkTmpDir('antigravity-command'));
    homeRestore = setHome(tmpHome);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    homeRestore.restore();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  function makeCommand(): string {
    const bin = path.join(tmpHome, 'node-versions', 'v22', 'installation', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    const shim = path.join(tmpHome, 'npm-shim.js');
    fs.writeFileSync(shim, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.symlinkSync(shim, path.join(bin, 'codegraph'));
    return bin;
  }

  function installCommand(): string {
    getTarget('antigravity')!.install('global', { autoAllow: true });
    const file = path.join(tmpHome, '.gemini', 'antigravity', 'mcp_config.json');
    return JSON.parse(fs.readFileSync(file, 'utf-8')).mcpServers.codegraph.command;
  }

  it.runIf(process.platform === 'darwin')('keeps the saved command usable after the fnm shell symlink is removed', () => {
    const bin = makeCommand();
    const shell = path.join(tmpHome, 'fnm_multishells', 'shell');
    fs.mkdirSync(path.dirname(shell), { recursive: true });
    fs.symlinkSync(path.dirname(bin), shell);
    vi.stubEnv('PATH', path.join(shell, 'bin'));

    const command = installCommand();
    fs.unlinkSync(shell);
    expect(fs.existsSync(command)).toBe(true);
    expect(command).toBe(path.join(bin, 'codegraph'));
    expect(path.basename(command)).toBe('codegraph');
    vi.stubEnv('PATH', bin);
    expect(getTarget('antigravity')!.install('global', { autoAllow: true }).files[0].action).toBe('unchanged');
    expect(getTarget('antigravity')!.printConfig('global')).toContain(JSON.stringify(command));
  });

  it.runIf(process.platform === 'darwin')('preserves a stable command path without resolving the npm shim filename', () => {
    const bin = makeCommand();
    vi.stubEnv('PATH', bin);
    expect(installCommand()).toBe(path.join(bin, 'codegraph'));
  });

  it.runIf(process.platform === 'darwin')('keeps the discovered path if directory canonicalization fails', () => {
    const bin = makeCommand();
    vi.stubEnv('PATH', bin);
    const realpath = fs.realpathSync;
    vi.spyOn(require('fs') as typeof fs, 'realpathSync').mockImplementation((...args) => {
      if (args[0] === bin) throw new Error('directory unavailable');
      return realpath(...args);
    });
    expect(installCommand()).toBe(path.join(bin, 'codegraph'));
  });

  it.runIf(process.platform === 'darwin')('falls back to the bare command when lookup fails', () => {
    vi.stubEnv('PATH', tmpHome);
    expect(installCommand()).toBe('codegraph');
  });
});

describe('Installer targets — Codex prompt hook (#3335)', () => {
  let tmpHome: string;
  let tmpCwd: string;
  let origCwd: string;
  let homeRestore: { restore: () => void };

  beforeEach(() => {
    tmpHome = mkTmpDir('home');
    tmpCwd = mkTmpDir('cwd');
    origCwd = process.cwd();
    process.chdir(tmpCwd);
    homeRestore = setHome(tmpHome);
  });

  afterEach(() => {
    homeRestore.restore();
    process.chdir(origCwd);
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  });

  const codex = () => getTarget('codex')!;
  const globalHooks = () => path.join(tmpHome, '.codex', 'hooks.json');
  const localHooks = () => path.join(process.cwd(), '.codex', 'hooks.json');
  const read = (file: string): any => JSON.parse(fs.readFileSync(file, 'utf-8'));
  const promptHandlers = (json: any): any[] =>
    (json.hooks?.UserPromptSubmit ?? []).flatMap((group: any) => group.hooks ?? []);
  const seed = (file: string, content: unknown): string => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const text = typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n';
    fs.writeFileSync(file, text);
    return text;
  };
  // The entry as Codex 0.157 lists it back from a hooks.json holding it.
  const ENTRY = {
    type: 'command',
    command: 'codegraph prompt-hook',
    commandWindows: 'codegraph.cmd prompt-hook',
    timeout: 60,
    statusMessage: 'Checking CodeGraph',
    additionalContextLimit: 10000,
  };

  it('install with promptHook:true writes one UserPromptSubmit entry to hooks.json and says to review it', () => {
    const result = codex().install('global', { autoAllow: false, promptHook: true });
    expect(result.files).toContainEqual({ path: globalHooks(), action: 'created' });
    // Nothing but what Codex reads: it refuses a hooks.json with a key it does not know.
    expect(read(globalHooks())).toEqual({ hooks: { UserPromptSubmit: [{ hooks: [ENTRY] }] } });
    expect(result.notes?.join('\n')).toMatch(/\/hooks/);
    expect(result.notes?.join('\n')).toMatch(/skips it/);
  });

  it('the same entry serves every system: one command for Windows, one for the rest', () => {
    codex().install('global', { autoAllow: false, promptHook: true });
    const [handler] = promptHandlers(read(globalHooks()));
    expect(handler.command).toBe('codegraph prompt-hook');
    expect(handler.commandWindows).toBe('codegraph.cmd prompt-hook');
  });

  it('install without promptHook writes no hooks.json', () => {
    codex().install('global', { autoAllow: false });
    expect(fs.existsSync(globalHooks())).toBe(false);
  });

  it('a second install leaves the file byte for byte and adds no second entry', () => {
    codex().install('global', { autoAllow: false, promptHook: true });
    const first = fs.readFileSync(globalHooks(), 'utf-8');
    const again = codex().install('global', { autoAllow: false, promptHook: true });
    expect(fs.readFileSync(globalHooks(), 'utf-8')).toBe(first);
    expect(again.files).toContainEqual({ path: globalHooks(), action: 'unchanged' });
    // The hook is already there, reviewed or not: no second reminder.
    expect(again.notes ?? []).toEqual([]);
    expect(promptHandlers(read(globalHooks()))).toHaveLength(1);
  });

  it('keeps the hooks that were there: the same event, other events, and the description', () => {
    seed(globalHooks(), {
      description: 'my hooks',
      hooks: {
        PreToolUse: [{ matcher: '^Bash$', hooks: [{ type: 'command', command: 'audit-tool' }] }],
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'my-own-hook', timeout: 5 }] }],
      },
    });
    const result = codex().install('global', { autoAllow: false, promptHook: true });
    expect(result.files).toContainEqual({ path: globalHooks(), action: 'updated' });
    expect(read(globalHooks())).toEqual({
      description: 'my hooks',
      hooks: {
        PreToolUse: [{ matcher: '^Bash$', hooks: [{ type: 'command', command: 'audit-tool' }] }],
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: 'my-own-hook', timeout: 5 }] },
          { hooks: [ENTRY] },
        ],
      },
    });
  });

  it('never rewrites an entry that is already there, whatever its spelling: Codex would stop trusting it', () => {
    // Codex trusts a hook by a hash of the whole entry, so one the user has
    // reviewed is switched off by any change to it.
    for (const theirs of [
      { type: 'command', command: 'codegraph prompt-hook' },
      { type: 'command', command: 'codegraph prompt-hook', commandWindows: 'codegraph.cmd prompt-hook', timeout: 5 },
      { type: 'command', command: 'npx @colbymchenry/codegraph prompt-hook', statusMessage: 'mine' },
      { type: 'command', command: 'true', commandWindows: 'codegraph.cmd prompt-hook' },
    ]) {
      const before = seed(globalHooks(), { hooks: { UserPromptSubmit: [{ hooks: [theirs] }] } });
      expect(writeCodexPromptHook('global')).toEqual({ file: { path: globalHooks(), action: 'unchanged' } });
      expect(fs.readFileSync(globalHooks(), 'utf-8')).toBe(before);
    }
  });

  it('install with promptHook:false takes out the hook an earlier install wrote, and the file with it', () => {
    codex().install('global', { autoAllow: false, promptHook: true });
    const result = codex().install('global', { autoAllow: false, promptHook: false });
    expect(result.files).toContainEqual({ path: globalHooks(), action: 'removed' });
    // Nothing of the user's was in it.
    expect(fs.existsSync(globalHooks())).toBe(false);
  });

  it('uninstall removes only the CodeGraph handler, from a group it shares too', () => {
    seed(globalHooks(), {
      description: 'my hooks',
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: 'notify-done' }] }],
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: 'my-own-hook' }, ENTRY] },
          { hooks: [{ type: 'command', command: 'codegraph.cmd prompt-hook' }] },
        ],
      },
    });
    codex().install('global', { autoAllow: false });
    const result = codex().uninstall('global');
    expect(result.files).toContainEqual({ path: globalHooks(), action: 'removed' });
    expect(read(globalHooks())).toEqual({
      description: 'my hooks',
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: 'notify-done' }] }],
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'my-own-hook' }] }],
      },
    });
  });

  it('uninstall leaves a hooks.json with no CodeGraph hook exactly as it was', () => {
    // Odd spacing on purpose: a rewrite would normalize it.
    const before = seed(globalHooks(), '{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"my-own-hook"}]},{"hooks":[]}]}}');
    codex().install('global', { autoAllow: false });
    const result = codex().uninstall('global');
    expect(result.files.some((f) => f.path === globalHooks())).toBe(false);
    expect(fs.readFileSync(globalHooks(), 'utf-8')).toBe(before);
    expect(removeCodexPromptHook('global')).toEqual({ path: globalHooks(), action: 'unchanged' });
  });

  it('removePromptHookEntry reports not-found when there is no hooks.json', () => {
    expect(removeCodexPromptHook('global')).toEqual({ path: globalHooks(), action: 'not-found' });
    expect(fs.existsSync(globalHooks())).toBe(false);
  });

  it('a hooks.json it cannot read is left alone, with no backup and a note saying so', () => {
    for (const unreadable of ['{ "hooks": { // mine\n } }', '[]', '{"hooks": []}', '{"hooks": {"UserPromptSubmit": {}}}']) {
      seed(globalHooks(), unreadable);
      const result = codex().install('global', { autoAllow: false, promptHook: true });
      expect(fs.readFileSync(globalHooks(), 'utf-8')).toBe(unreadable);
      expect(fs.existsSync(globalHooks() + '.backup')).toBe(false);
      expect(result.files.some((f) => f.path === globalHooks())).toBe(false);
      expect(result.notes?.join('\n')).toMatch(/was not added/);
      // And uninstall does not rewrite it either.
      codex().uninstall('global');
      expect(fs.readFileSync(globalHooks(), 'utf-8')).toBe(unreadable);
    }
  });

  it('an empty hooks.json is filled in', () => {
    seed(globalHooks(), '\n');
    expect(writeCodexPromptHook('global').file).toEqual({ path: globalHooks(), action: 'updated' });
    expect(promptHandlers(read(globalHooks()))).toEqual([ENTRY]);
  });

  it('local install writes ./.codex/hooks.json and says the project has to be trusted', () => {
    const result = codex().install('local', { autoAllow: false, promptHook: true });
    expect(result.files).toContainEqual({ path: localHooks(), action: 'created' });
    expect(promptHandlers(read(localHooks()))).toEqual([ENTRY]);
    expect(fs.existsSync(globalHooks())).toBe(false);
    expect(result.notes?.join('\n')).toMatch(/hooks\.json/);
    expect(result.notes?.join('\n')).toMatch(/marked trusted/);
    codex().uninstall('local');
    expect(fs.existsSync(localHooks())).toBe(false);
  });

  it('global install follows $CODEX_HOME', () => {
    const custom = path.join(tmpHome, 'codex-profile');
    process.env.CODEX_HOME = custom;
    codex().install('global', { autoAllow: false, promptHook: true });
    expect(promptHandlers(read(path.join(custom, 'hooks.json')))).toEqual([ENTRY]);
    expect(fs.existsSync(globalHooks())).toBe(false);
  });

  it('adds no hooks.json beside hooks declared in config.toml, which Codex would warn about', () => {
    const toml = path.join(tmpHome, '.codex', 'config.toml');
    for (const declared of [
      '[[hooks.PreToolUse]]\nmatcher = "^Bash$"\n\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "audit-tool"\n',
      '[hooks]\nStop = [{ hooks = [{ type = "command", command = "notify-done" }] }]\n',
      'hooks.Stop = [{ hooks = [{ type = "command", command = "notify-done" }] }]\n',
    ]) {
      seed(toml, declared);
      const result = codex().install('global', { autoAllow: false, promptHook: true });
      expect(fs.existsSync(globalHooks())).toBe(false);
      expect(result.notes?.join('\n')).toMatch(/was not added: .*config\.toml declares this layer's hooks/);
      fs.rmSync(toml);
    }
  });

  it('says nothing when the hook is already declared in config.toml', () => {
    seed(
      path.join(tmpHome, '.codex', 'config.toml'),
      '[[hooks.UserPromptSubmit]]\n\n[[hooks.UserPromptSubmit.hooks]]\ntype = "command"\ncommand = "codegraph prompt-hook"\n',
    );
    const result = codex().install('global', { autoAllow: false, promptHook: true });
    expect(fs.existsSync(globalHooks())).toBe(false);
    expect(result.notes ?? []).toEqual([]);
  });

  it('what Codex keeps in config.toml about reviewed hooks is not a declaration', () => {
    // After /hooks, Codex records the trust there, under [hooks.state].
    seed(
      path.join(tmpHome, '.codex', 'config.toml'),
      'model = "gpt-5"\n\n[hooks.state."/home/me/.codex/hooks.json:user_prompt_submit:0:0"]\ntrusted_hash = "sha256:abc"\n\n[projects."/home/me/hooks.d"]\ntrust_level = "trusted"\n',
    );
    const result = codex().install('global', { autoAllow: false, promptHook: true });
    expect(result.files).toContainEqual({ path: globalHooks(), action: 'created' });
    expect(promptHandlers(read(globalHooks()))).toEqual([ENTRY]);
  });

  it('a refresh, as `codegraph upgrade` runs it, neither adds the hook nor takes it away', () => {
    codex().install('global', { autoAllow: false });
    expect(refreshTargets([codex()], 'global')[0]!.status).toBe('unchanged');
    expect(fs.existsSync(globalHooks())).toBe(false);

    codex().install('global', { autoAllow: false, promptHook: true });
    const before = fs.readFileSync(globalHooks(), 'utf-8');
    expect(refreshTargets([codex()], 'global')[0]!.status).toBe('unchanged');
    expect(fs.readFileSync(globalHooks(), 'utf-8')).toBe(before);
  });

  it('printConfig shows the hook to paste, and describePaths names hooks.json', () => {
    const out = codex().printConfig('global');
    const json = JSON.parse(out.slice(out.indexOf('{\n')));
    expect(promptHandlers(json)).toEqual([ENTRY]);
    expect(out).toContain(globalHooks());
    expect(codex().describePaths('global')).toContain(globalHooks());
    expect(codex().describePaths('local')).toContain(localHooks());
  });

  it('the installer asks its front-load question for the agents that have a prompt hook, and names them', () => {
    const pick = (...ids: string[]) => ids.map((id) => getTarget(id)!);
    expect(promptHookQuestion(pick('cursor', 'gemini'))).toBeNull();
    expect(promptHookQuestion(pick('claude', 'cursor'))).toMatch(/\(adds a moment to those prompts; Claude Code only\)\.$/);
    expect(promptHookQuestion(pick('codex'))).toMatch(/; Codex CLI only\)\.$/);
    expect(promptHookQuestion(pick('claude', 'cursor', 'codex'))).toMatch(/; Claude Code and Codex CLI\)\.$/);
    // Every target that says it has the hook does something with the option.
    expect(ALL_TARGETS.filter((t) => t.supportsPromptHook).map((t) => t.id).sort()).toEqual(['claude', 'codex']);
  });
});

describe('Installer config read failures', () => {
  const dirs = useTmpDirs('config-read');
  const cursor = getTarget('cursor')!;
  const cursorConfig = () => path.join(dirs.home(), '.cursor', 'mcp.json');
  const backupBytes = 'An earlier backup\r\n';

  afterEach(() => vi.restoreAllMocks());

  function seedConfig(file: string, config: object): string {
    const bytes = JSON.stringify(config, null, 4) + '\r\n';
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    fs.writeFileSync(file + '.backup', backupBytes);
    return bytes;
  }

  function failFirstRead(file: string, code: string) {
    const readFile = fs.readFileSync;
    let failed = false;
    return vi.spyOn(fs, 'readFileSync').mockImplementation(((
      readPath: fs.PathOrFileDescriptor,
      options?: Parameters<typeof fs.readFileSync>[1],
    ) => {
      if (readPath === file && !failed) {
        failed = true;
        throw Object.assign(new Error('Simulated config read failure'), { code });
      }
      return readFile(readPath, options);
    }) as typeof fs.readFileSync);
  }

  function expectInstallToStop(file: string, bytes: string, code: string, install: () => void): void {
    const reads = failFirstRead(file, code);
    // Report both failures if an install silently replaces the config.
    expect.soft(install).toThrow(file);
    expect(reads.mock.calls.some(([readPath]) => readPath === file)).toBe(true);
    reads.mockRestore();
    expect(fs.readFileSync(file + '.backup', 'utf-8')).toBe(backupBytes);
    expect(fs.readFileSync(file, 'utf-8')).toBe(bytes);
    expect(fs.existsSync(file + '.backup.1')).toBe(false);
  }

  it.each(['EACCES', 'ENOENT'])('preserves Cursor config and backup when the first read fails with %s, then retries', (code) => {
    const file = cursorConfig();
    const original = { theme: 'dark', mcpServers: { other: { command: 'other-server' } } };
    const bytes = seedConfig(file, original);
    const install = () => cursor.install('global', { autoAllow: false });

    expectInstallToStop(file, bytes, code, install);

    expect(install().files).toContainEqual({ path: file, action: 'updated' });
    const config = JSON.parse(fs.readFileSync(file, 'utf-8'));
    expect(config).toMatchObject(original);
    expect(config.mcpServers.codegraph).toBeDefined();
    expect(fs.readFileSync(file + '.backup', 'utf-8')).toBe(backupBytes);
  });

  it('preserves Claude settings and backup when the first read fails with EIO, then retries', () => {
    const file = path.join(dirs.home(), '.claude', 'settings.json');
    const bytes = seedConfig(file, { theme: 'dark', permissions: { allow: ['Read'] } });
    const claude = getTarget('claude')!;
    const install = () => claude.install('global', { autoAllow: true });

    expectInstallToStop(file, bytes, 'EIO', install);

    expect(install().files).toContainEqual({ path: file, action: 'updated' });
    expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({
      theme: 'dark', permissions: { allow: ['Read', 'mcp__codegraph__*'] },
    });
    expect(fs.readFileSync(file + '.backup', 'utf-8')).toBe(backupBytes);
  });

  it('detects an unreadable config silently without touching it', () => {
    const file = cursorConfig();
    const bytes = seedConfig(file, { mcpServers: { codegraph: { command: 'codegraph' } } });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const reads = failFirstRead(file, 'EACCES');

    expect(cursor.detect('global')).toMatchObject({ configPath: file, alreadyConfigured: false });
    expect(warn).not.toHaveBeenCalled();
    expect(reads.mock.calls.some(([readPath]) => readPath === file)).toBe(true);
    reads.mockRestore();

    expect(fs.readFileSync(file, 'utf-8')).toBe(bytes);
    expect(fs.readFileSync(file + '.backup', 'utf-8')).toBe(backupBytes);
    expect(fs.existsSync(file + '.backup.1')).toBe(false);
    expect(cursor.detect('global').alreadyConfigured).toBe(true);
  });

  it('creates a missing config without a backup', () => {
    const file = cursorConfig();

    expect(cursor.install('global', { autoAllow: false }).files).toContainEqual({ path: file, action: 'created' });
    expect(JSON.parse(fs.readFileSync(file, 'utf-8')).mcpServers.codegraph).toBeDefined();
    expect(fs.existsSync(file + '.backup')).toBe(false);
  });

  it.runIf(FILE_SYMLINKS)('creates the target of a dangling config link only when its folder exists', () => {
    const file = cursorConfig();
    const linkedFile = path.join(dirs.home(), 'dotfiles', 'cursor.json');
    fs.mkdirSync(path.dirname(file));
    fs.symlinkSync(linkedFile, file, 'file');
    const install = () => cursor.install('global', { autoAllow: false });

    expect(install).toThrow(/mcp\.json is a symbolic link to .*its folder does not exist/);
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.dirname(linkedFile))).toBe(false);

    fs.mkdirSync(path.dirname(linkedFile));
    expect(install().files).toContainEqual({ path: file, action: 'created' });
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(linkedFile, 'utf-8')).mcpServers.codegraph).toBeDefined();
    expect(fs.existsSync(file + '.backup')).toBe(false);
  });
});

describe('Installer — a config that is JSON but not an object', () => {
  let tmpHome: string;
  let homeRestore: { restore: () => void };

  beforeEach(() => {
    tmpHome = mkTmpDir('json-home');
    homeRestore = setHome(tmpHome);
  });

  afterEach(() => {
    homeRestore.restore();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  const shapes = [
    { bytes: 'null', backup: true },
    { bytes: '[]', backup: true },
    { bytes: '[{ "mcpServers": {} }]', backup: true },
    { bytes: '"text"', backup: true },
    { bytes: '3', backup: true },
    { bytes: 'true', backup: true },
    { bytes: '{ "mcpServers": [] }\n', backup: true },
    { bytes: '{ "mcpServers": "text" }\n', backup: true },
    { bytes: '{ "mcpServers": 3 }\n', backup: true },
    { bytes: '{ "mcpServers": false }\n', backup: true },
    { bytes: '{ "mcpServers": 0 }\n', backup: true },
    { bytes: '{ "mcpServers": "" }\n', backup: true },
    { bytes: '{ "other": 1, "mcpServers": [] }\n', backup: true, other: 1 },
    { bytes: '{ "mcpServers": null }\n', backup: false },
    { bytes: '{ "other": 1 }\n', backup: false, other: 1 },
  ];

  for (const id of ['copilot-cli', 'claude', 'cursor', 'gemini', 'kiro', 'antigravity']) {
    const target = getTarget(id)!;
    let expectedEntry: unknown;

    function freshEntry() {
      if (expectedEntry !== undefined) return expectedEntry;
      const home = mkTmpDir('fresh');
      const previous = setHome(home);
      try {
        const file = target.detect('global').configPath!;
        target.install('global', { autoAllow: true });
        expectedEntry = JSON.parse(fs.readFileSync(file, 'utf-8')).mcpServers.codegraph;
        expect(expectedEntry).toMatchObject({ command: expect.any(String), args: expect.any(Array) });
        return expectedEntry;
      } finally {
        previous.restore();
        fs.rmSync(home, { recursive: true, force: true });
      }
    }

    function seedConfig(bytes: string): string {
      const file = target.detect('global').configPath!;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, bytes);
      return file;
    }

    function expectWorkingConfig(file: string) {
      const config = JSON.parse(fs.readFileSync(file, 'utf-8'));
      expect(config.mcpServers.codegraph).toEqual(freshEntry());
      expect(target.detect('global').alreadyConfigured).toBe(true);
      return config;
    }

    for (const { bytes, backup, other } of shapes) {
      it(`${id} handles ${bytes.trim()}`, () => {
        const file = seedConfig(bytes);

        expect(target.detect('global').alreadyConfigured).toBe(false);
        expect(target.uninstall('global').files).toContainEqual({ path: file, action: 'not-found' });
        expect(fs.readFileSync(file, 'utf-8')).toBe(bytes);
        expect(fs.existsSync(file + '.backup')).toBe(false);

        target.install('global', { autoAllow: true });
        const config = expectWorkingConfig(file);
        expect(config).toBeInstanceOf(Object);
        expect(Array.isArray(config)).toBe(false);
        if (backup) {
          expect(fs.readFileSync(file + '.backup', 'utf-8')).toBe(bytes);
        } else {
          expect(fs.existsSync(file + '.backup')).toBe(false);
        }
        if (other !== undefined) expect(config.other).toBe(other);

        const second = target.install('global', { autoAllow: true });
        expect(second.files).toContainEqual({ path: file, action: 'unchanged' });
        target.uninstall('global');
        if (fs.existsSync(file)) {
          expect(JSON.parse(fs.readFileSync(file, 'utf-8')).mcpServers?.codegraph).toBeUndefined();
        }
      });
    }

    if (id !== 'cursor' && id !== 'copilot-cli') continue;

    it(`${id} keeps an earlier backup`, () => {
      const file = seedConfig('["mine"]');
      fs.writeFileSync(file + '.backup', 'OLDER');
      target.install('global', { autoAllow: true });
      expect(fs.readFileSync(file + '.backup', 'utf-8')).toBe('OLDER');
      expect(fs.readFileSync(file + '.backup.1', 'utf-8')).toBe('["mine"]');
      expectWorkingConfig(file);
    });

    it(`${id} keeps both originals after two repairs`, () => {
      const file = seedConfig('{ half');
      target.install('global', { autoAllow: true });
      fs.writeFileSync(file, '["mine"]');
      target.install('global', { autoAllow: true });
      expect(fs.readFileSync(file + '.backup', 'utf-8')).toBe('{ half');
      expect(fs.readFileSync(file + '.backup.1', 'utf-8')).toBe('["mine"]');
      expectWorkingConfig(file);
    });

    it.runIf(process.platform !== 'win32')(`${id} never writes through a backup symlink`, () => {
      const file = seedConfig('null');
      const other = path.join(tmpHome, 'other');
      fs.writeFileSync(other, 'MY TEXT');
      fs.symlinkSync(other, file + '.backup');
      target.install('global', { autoAllow: true });
      expect(fs.readFileSync(other, 'utf-8')).toBe('MY TEXT');
      expect(fs.lstatSync(file + '.backup').isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(file + '.backup.1', 'utf-8')).toBe('null');
      expectWorkingConfig(file);
    });

    it(`${id} skips a directory at the backup path`, () => {
      const file = seedConfig('["mine"]');
      fs.mkdirSync(file + '.backup');
      target.install('global', { autoAllow: true });
      expect(fs.statSync(file + '.backup').isDirectory()).toBe(true);
      expect(fs.readFileSync(file + '.backup.1', 'utf-8')).toBe('["mine"]');
      expectWorkingConfig(file);
    });

    it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
      `${id} leaves the config alone when a backup cannot be made`, async () => {
        const { ConfigNotEditableError } = await import('../src/installer/targets/in-place-config');
        const file = seedConfig('["mine"]');
        const dir = path.dirname(file);
        let error: unknown;
        fs.chmodSync(dir, 0o555);
        try {
          target.install('global', { autoAllow: true });
        } catch (err) {
          error = err;
        } finally {
          fs.chmodSync(dir, 0o755);
        }
        expect(error).toBeInstanceOf(ConfigNotEditableError);
        expect(error).toMatchObject({ message: expect.stringContaining(file) });
        expect(fs.readFileSync(file, 'utf-8')).toBe('["mine"]');
        expect(fs.readdirSync(dir).filter(name => name.startsWith(path.basename(file) + '.backup'))).toEqual([]);
      },
    );
  }

  it('refresh skips copilot-cli with null and still refreshes claude', () => {
    const copilot = getTarget('copilot-cli')!;
    const file = copilot.detect('global').configPath!;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'null');

    const claude = getTarget('claude')!;
    claude.install('global', { autoAllow: true });
    const claudeMd = path.join(tmpHome, '.claude', 'CLAUDE.md');
    fs.writeFileSync(claudeMd, LEGACY_BLOCK + '\n');

    const reports = refreshTargets([copilot, claude], 'global');
    expect(reports[0].status).toBe('not-configured');
    expect(fs.readFileSync(file, 'utf-8')).toBe('null');
    expect(fs.existsSync(file + '.backup')).toBe(false);
    expect(reports[1].status).toBe('refreshed');
    expect(reports[1].changedPaths).toContain(claudeMd);
    expect(fs.readFileSync(claudeMd, 'utf-8')).toContain('codegraph_explore');
  });
});
