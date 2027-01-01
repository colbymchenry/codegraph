import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { getTarget } from '../src/installer/targets/registry';

vi.mock('os', async (importOriginal) => {
  const original = await importOriginal<typeof import('os')>();
  return { ...original, homedir: vi.fn(original.homedir) };
});

describe('Maki installer target (#3741)', () => {
  let root: string;
  let originalCwd: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-maki-')));
    originalCwd = process.cwd();
    process.chdir(root);
    vi.stubEnv('APPDATA', path.join(root, 'roaming'));
    vi.stubEnv('XDG_CONFIG_HOME', path.join(root, 'xdg'));
  });

  afterEach(() => {
    process.chdir(originalCwd);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('installs and uninstalls the project server without changing other entries', () => {
    const target = getTarget('maki');
    expect(target).toBeDefined();
    const config = path.join(root, '.maki', 'mcp.toml');
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, '# keep comment\n[mcp.other]\ncommand = ["other"]\n');

    const first = target!.install('local', { autoAllow: false });
    const content = fs.readFileSync(config, 'utf8');
    expect(content).toContain('# keep comment');
    expect(content).toContain('[mcp.other]');
    expect(content).toContain('[mcp.codegraph]');
    expect(content).toContain(process.platform === 'win32' ? '"codegraph.cmd"' : '"codegraph"');
    expect(content).toContain('"serve", "--mcp"');
    expect(first.notes?.join(' ')).toMatch(/trust/i);
    expect(target!.detect('local').alreadyConfigured).toBe(true);
    target!.install('local', { autoAllow: false });
    expect(fs.readFileSync(config, 'utf8')).toBe(content);
    target!.uninstall('local');
    expect(fs.readFileSync(config, 'utf8')).toContain('[mcp.other]');
    expect(fs.readFileSync(config, 'utf8')).not.toContain('[mcp.codegraph]');
  });

  it('writes global configuration to the platform directory', () => {
    const target = getTarget('maki');
    expect(target).toBeDefined();
    const base = process.platform === 'win32' ? path.join(root, 'roaming') : path.join(root, 'xdg');
    const config = path.join(base, 'maki', 'mcp.toml');
    target!.install('global', { autoAllow: false });
    expect(fs.readFileSync(config, 'utf8')).toContain('[mcp.codegraph]');
    expect(target!.describePaths('global')).toContain(path.join(base, 'maki', 'AGENTS.md'));
  });

  it.runIf(process.platform !== 'win32')('ignores a relative XDG config home', () => {
    vi.stubEnv('XDG_CONFIG_HOME', 'relative-config');
    const target = getTarget('maki');
    expect(target!.describePaths('global')).toContain(path.join(os.homedir(), '.config', 'maki', 'mcp.toml'));
  });

  it('keeps an existing custom server entry on refresh', () => {
    const config = path.join(root, '.maki', 'mcp.toml');
    fs.mkdirSync(path.dirname(config), { recursive: true });
    const original = '[mcp.codegraph]\ncommand = ["custom-codegraph"]\nenabled = false\n';
    fs.writeFileSync(config, original);
    getTarget('maki')!.install('local', { autoAllow: false });
    expect(fs.readFileSync(config, 'utf8')).toBe(original);
  });

  it('writes project configuration at the Git checkout root from a nested directory', () => {
    execFileSync('git', ['init', '-q'], { cwd: root, windowsHide: true });
    const nested = path.join(root, 'src', 'nested');
    fs.mkdirSync(nested, { recursive: true });
    process.chdir(nested);
    const target = getTarget('maki');
    expect(target).toBeDefined();
    target!.install('local', { autoAllow: false });
    expect(fs.existsSync(path.join(root, '.maki', 'mcp.toml'))).toBe(true);
    expect(fs.existsSync(path.join(nested, '.maki', 'mcp.toml'))).toBe(false);
  });

  it('finds a checkout marker without invoking Git', () => {
    fs.mkdirSync(path.join(root, '.git'));
    const nested = path.join(root, 'src');
    fs.mkdirSync(nested);
    process.chdir(nested);
    getTarget('maki')!.install('local', { autoAllow: false });
    expect(fs.existsSync(path.join(root, '.maki', 'mcp.toml'))).toBe(true);
    expect(fs.existsSync(path.join(nested, '.maki', 'mcp.toml'))).toBe(false);
  });

  it('refuses a project install in the home directory, which Maki does not treat as a project', () => {
    vi.mocked(os.homedir).mockReturnValue(root);
    expect(() => getTarget('maki')!.install('local', { autoAllow: false })).toThrow(/home directory/i);
    expect(fs.existsSync(path.join(root, '.maki'))).toBe(false);
    const config = path.join(root, '.maki', 'mcp.toml');
    fs.mkdirSync(path.dirname(config));
    fs.writeFileSync(config, '[mcp.codegraph]\ncommand = ["legacy"]\n');
    expect(getTarget('maki')!.detect('local').installed).toBe(false);
    getTarget('maki')!.uninstall('local');
    expect(fs.readFileSync(config, 'utf8')).toContain('"legacy"');
  });
});
