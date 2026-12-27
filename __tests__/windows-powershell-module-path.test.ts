/**
 * Windows PowerShell 5.1 started by a CodeGraph that a PowerShell 7 session
 * started (#3436, #3502).
 *
 * PowerShell 7 puts its module folders at the front of `PSModulePath`, and a
 * child inherits the variable. CodeGraph runs `powershell.exe` (5.1) for the
 * bundle upgrade. Under that inherited path 5.1 loaded PowerShell 7's
 * `Microsoft.PowerShell.Archive` in place of its own, built for a .NET it
 * does not have: `Expand-Archive` failed with `Cannot find an overload for
 * "ExtractToDirectory" and the argument count: "3"`, so `codegraph upgrade`
 * downloaded the release and then rolled back, every time.
 *
 * Two things now hold. The child is started without `PSModulePath`, so it
 * builds its own. And the scripts load the Archive module of the PowerShell
 * running them before they unpack, which also covers `install.ps1` (started by
 * a person or an agent, not by CodeGraph) and a machine whose saved module
 * path lists PowerShell 7's folders.
 *
 * The first block runs everywhere and pins the shape. The second runs the real
 * scripts in Windows PowerShell, with a stand-in for PowerShell 7's module: a
 * newer `Microsoft.PowerShell.Archive` at the front of the module path whose
 * `Expand-Archive` fails as the real one does there. Run from a PowerShell 7
 * session, its last case uses the path that session really hands on.
 *
 * The process lookup behind stale lock detection also runs `powershell.exe`.
 * It was checked under a PowerShell 7.7 parent and is not affected: Windows
 * PowerShell loads PowerShell 7's `CimCmdlets` there, and it works.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { IMPORT_OWN_ARCHIVE_MODULE, windowsPowerShellEnv } from '../src/windows-powershell';
import { buildWindowsUpgradeScript, REPO, runUpgrade, type UpgradeDeps } from '../src/upgrade';

const INSTALL_PS1 = path.join(__dirname, '..', 'install.ps1');

describe('the environment and scripts Windows PowerShell is started with (#3436)', () => {
  it('drops PSModulePath in any letter case and nothing else', () => {
    const base = {
      Path: 'C:\\Windows',
      PSModulePath: 'C:\\Program Files\\PowerShell\\7\\Modules;C:\\Windows\\system32\\WindowsPowerShell\\v1.0\\Modules',
      PSMODULEPATH: 'x',
      psmodulepath: 'y',
      TEMP: 'C:\\Temp',
      PSModulePathNot: 'kept',
    };
    const before = { ...base };
    expect(windowsPowerShellEnv(base)).toEqual({ Path: 'C:\\Windows', TEMP: 'C:\\Temp', PSModulePathNot: 'kept' });
    // The caller's environment is its own.
    expect(base).toEqual(before);
  });

  it('reads this process when given nothing', () => {
    const had = process.env.PSModulePath;
    process.env.PSModulePath = 'C:\\Program Files\\PowerShell\\7\\Modules';
    process.env.CODEGRAPH_TEST_KEPT = '1';
    try {
      const env = windowsPowerShellEnv();
      expect(Object.keys(env).some((k) => k.toLowerCase() === 'psmodulepath')).toBe(false);
      expect(env.CODEGRAPH_TEST_KEPT).toBe('1');
    } finally {
      delete process.env.CODEGRAPH_TEST_KEPT;
      if (had === undefined) delete process.env.PSModulePath;
      else process.env.PSModulePath = had;
    }
  });

  it('starts the bundle upgrade without the inherited module path', async () => {
    const runs: Array<{ cmd: string; env?: NodeJS.ProcessEnv }> = [];
    const deps: UpgradeDeps = {
      currentVersion: '0.9.8',
      method: { kind: 'bundle', os: 'windows', bundleRoot: 'C:/x/codegraph/current', installDir: 'C:/x/codegraph' },
      resolveLatest: async () => 'v0.9.9',
      run: (cmd, _args, env) => {
        runs.push({ cmd, env });
        return 0;
      },
      capture: () => null,
      hasCommand: () => false,
      wirePromptHook: async () => false,
      log: () => {},
      warn: () => {},
      error: () => {},
      platform: 'win32',
    };
    const had = process.env.PSModulePath;
    process.env.PSModulePath = 'C:\\Program Files\\PowerShell\\7\\Modules';
    process.env.CODEGRAPH_TEST_KEPT = '1';
    try {
      expect(await runUpgrade({}, deps)).toBe(0);
    } finally {
      delete process.env.CODEGRAPH_TEST_KEPT;
      if (had === undefined) delete process.env.PSModulePath;
      else process.env.PSModulePath = had;
    }
    expect(runs).toHaveLength(1);
    expect(runs[0]!.cmd).toBe('powershell.exe');
    const env = runs[0]!.env;
    expect(env, 'the upgrade inherited the whole environment').toBeDefined();
    expect(Object.keys(env!).some((k) => k.toLowerCase() === 'psmodulepath')).toBe(false);
    // The rest of the environment still reaches the script: it reads TEMP.
    expect(env!.CODEGRAPH_TEST_KEPT).toBe('1');
  });

  it('loads the running PowerShell’s own Archive module before unpacking, in both scripts', () => {
    const upgrade = buildWindowsUpgradeScript('C:\\cg\\current', 'v1.2.3', 'x64');
    const install = fs.readFileSync(INSTALL_PS1, 'utf8').replace(/\r\n/g, '\n');
    for (const [name, text] of [['upgrade', upgrade], ['install.ps1', install]] as const) {
      const load = text.indexOf('Import-Module $archive -Force');
      expect(load, name).toBeGreaterThan(-1);
      expect(load, name).toBeLessThan(text.indexOf('Expand-Archive -Path $zip'));
      // By the folder of the PowerShell that runs the script, never a fixed
      // System32 path: install.ps1 also runs in PowerShell 7.
      expect(text, name).toMatch(/\$archive\s*=\s*Join-Path \$PSHOME 'Modules\\Microsoft\.PowerShell\.Archive\\Microsoft\.PowerShell\.Archive\.psd1'/);
      expect(text, name).toMatch(/if \(Test-Path -LiteralPath \$archive\) \{ Import-Module \$archive -Force \}/);
    }
    for (const line of IMPORT_OWN_ARCHIVE_MODULE) expect(upgrade).toContain(line);
  });

  it('writes no progress records when the upgrade has no console to draw on', () => {
    const upgrade = buildWindowsUpgradeScript('C:\\cg\\current', 'v1.2.3', 'x64');
    const quiet = upgrade.indexOf("if ([Console]::IsOutputRedirected -or [Console]::IsErrorRedirected) { $ProgressPreference='SilentlyContinue' }");
    expect(quiet).toBeGreaterThan(-1);
    expect(quiet).toBeLessThan(upgrade.indexOf('Invoke-WebRequest'));
    // A person at a console keeps the download's progress bar.
    expect(upgrade).not.toMatch(/^\$ProgressPreference\s*=/m);
    // Write-Host's text is written a second time, to stderr, as a record.
    expect(upgrade).not.toContain('Write-Host');
    expect(upgrade).toContain('[Console]::Out.WriteLine("Downloading $url")');
    expect(upgrade).toContain('[Console]::Out.WriteLine("Installed CodeGraph v1.2.3 to $dest")');
  });
});

/** A PowerShell single-quoted string literal. */
const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;

describe.runIf(process.platform === 'win32')('Windows PowerShell under a module path that shadows its modules (#3436)', () => {
  let dir = '';
  let shadow = '';
  let zip = '';
  let poisoned: NodeJS.ProcessEnv = {};
  let server: http.Server;
  let base = '';
  let bundleZip = '';
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';

  /** Run a script in Windows PowerShell with `env`. */
  function powershell(script: string, env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
    const encoded = Buffer.from(`$ErrorActionPreference='Stop'\n$ProgressPreference='SilentlyContinue'\n${script}`, 'utf16le').toString('base64');
    return new Promise((resolve) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
        { windowsHide: true, timeout: 120_000, env },
        (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: stdout.trim(), stderr }),
      );
    });
  }

  /** A module newer than Windows PowerShell's own, whose one command fails. */
  function standIn(name: string, command: string, message: string): void {
    const at = path.join(shadow, name, '99.0.0');
    fs.mkdirSync(at, { recursive: true });
    fs.writeFileSync(path.join(at, `${name}.psm1`), `function ${command} { throw ${psq(message)} }\nExport-ModuleMember -Function ${command}\n`);
    fs.writeFileSync(
      path.join(at, `${name}.psd1`),
      `@{ RootModule = '${name}.psm1'; ModuleVersion = '99.0.0'; GUID = 'b2f1c0de-0000-4000-8000-000000000002'; FunctionsToExport = @('${command}') }\n`,
    );
  }

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-psmodulepath-'));
    shadow = path.join(dir, 'PowerShell 7 Modules');
    standIn('Microsoft.PowerShell.Archive', 'Expand-Archive', 'Cannot find an overload for "ExtractToDirectory" and the argument count: "3".');
    // What a PowerShell 7 parent leaves behind: its folders ahead of Windows PowerShell's.
    const own = (await powershell('[Console]::Out.Write($env:PSModulePath)', windowsPowerShellEnv())).stdout;
    expect(own, 'Windows PowerShell built no module path of its own').toMatch(/WindowsPowerShell\\v1\.0\\Modules/i);
    poisoned = { ...windowsPowerShellEnv(), PSModulePath: `${shadow};${own}` };
    // A small archive to unpack, made with nothing in the way.
    const src = path.join(dir, 'src');
    fs.mkdirSync(path.join(src, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(src, 'bin', 'codegraph.cmd'), '@echo off\r\n');
    zip = path.join(dir, 'cg.zip');
    const made = await powershell(`Compress-Archive -Path ${psq(path.join(src, '*'))} -DestinationPath ${psq(zip)}`, windowsPowerShellEnv());
    expect(made.stderr).toBe('');
    expect(fs.existsSync(zip)).toBe(true);
    // A release bundle as the upgrade downloads it, and a stand-in for github.com to serve it.
    const bundle = path.join(dir, `codegraph-win32-${arch}`);
    fs.mkdirSync(path.join(bundle, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(bundle, 'node.exe'), 'new');
    fs.writeFileSync(path.join(bundle, 'bin', 'codegraph.cmd'), '@echo new\r\n');
    bundleZip = path.join(dir, 'bundle.zip');
    const bundled = await powershell(`Compress-Archive -Path ${psq(bundle)} -DestinationPath ${psq(bundleZip)}`, windowsPowerShellEnv());
    expect(bundled.stderr).toBe('');
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/zip' });
      res.end(fs.readFileSync(bundleZip));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 180_000);

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  /**
   * Run the upgrade script CodeGraph ships against the stand-in, into an
   * install that holds an older version. `edit` changes the script first.
   */
  async function upgrade(name: string, env: NodeJS.ProcessEnv, edit: (script: string) => string = (s) => s) {
    const current = path.join(dir, name, 'current');
    fs.mkdirSync(path.join(current, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(current, 'node.exe'), 'old');
    fs.writeFileSync(path.join(current, 'bin', 'codegraph.cmd'), '@echo old\r\n');
    const shipped = buildWindowsUpgradeScript(current, 'v9.9.9', arch);
    const url = `https://github.com/${REPO}/releases/download/v9.9.9/codegraph-win32-${arch}.zip`;
    expect(shipped).toContain(url);
    const script = edit(shipped.replace(url, `${base}/bundle.zip`));
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const ran = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
        { windowsHide: true, timeout: 120_000, env },
        (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr }),
      );
    });
    return { ...ran, installed: fs.readFileSync(path.join(current, 'node.exe'), 'utf8') };
  }

  /** The script as it was before: no line that loads the Archive module. */
  const withoutOwnModule = (script: string) => {
    const lines = script.split('\n').filter((line) => !IMPORT_OWN_ARCHIVE_MODULE.includes(line.trim()));
    expect(lines.join('\n')).not.toContain('Import-Module');
    return lines.join('\n');
  };

  it('the upgrade script as it was fails under the inherited path and leaves the install alone', async () => {
    const r = await upgrade('before', poisoned, withoutOwnModule);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('ExtractToDirectory');
    expect(r.installed).toBe('old');
  }, 120_000);

  it('the upgrade script installs the bundle when started as CodeGraph now starts it', async () => {
    // Even the script as it was: the environment alone is enough.
    const r = await upgrade('clean-env', windowsPowerShellEnv(poisoned), withoutOwnModule);
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    expect(r.installed).toBe('new');
  }, 120_000);

  /** Whether this process inherited PowerShell 7's own module folder (it was started from one). */
  const fromPowerShell7 = (process.env.PSModulePath ?? '')
    .split(';')
    .some((entry) => /[\\/]powershell[\\/]7[\\/]modules$|[\\/]microsoft\.powershell_[^\\/]*[\\/]modules$/i.test(entry.trim()));

  it.runIf(fromPowerShell7)('the upgrade script installs the bundle under a real PowerShell 7 session’s module path', async () => {
    const r = await upgrade('real-parent', process.env);
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    expect(r.installed).toBe('new');
  }, 120_000);

  it('the upgrade script installs the bundle under the inherited path too, and writes no progress records', async () => {
    const r = await upgrade('own-module', poisoned);
    expect(r.code).toBe(0);
    expect(r.installed).toBe('new');
    expect(r.stdout).toContain('Installed CodeGraph v9.9.9');
    // No console here, so nothing but an error may reach stderr (#3502).
    expect(r.stderr).not.toContain('CLIXML');
    expect(r.stderr).toBe('');
  }, 120_000);

  const unpack = (to: string, before: string[] = []) =>
    [...before, `Expand-Archive -Path ${psq(zip)} -DestinationPath ${psq(to)} -Force`, `[Console]::Out.Write((Get-Command Expand-Archive).Module.Version.ToString())`].join('\n');

  it('the stand-in fails as PowerShell 7’s module does: the inherited path alone breaks unpacking', async () => {
    const r = await powershell(unpack(path.join(dir, 'out-inherited')), poisoned);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('ExtractToDirectory');
    expect(fs.existsSync(path.join(dir, 'out-inherited', 'bin', 'codegraph.cmd'))).toBe(false);
  }, 120_000);

  it('unpacks with its own module when started without the inherited path', async () => {
    const r = await powershell(unpack(path.join(dir, 'out-clean')), windowsPowerShellEnv(poisoned));
    expect(r.stderr).toBe('');
    expect(r.stdout).toMatch(/^1\./);
    expect(fs.existsSync(path.join(dir, 'out-clean', 'bin', 'codegraph.cmd'))).toBe(true);
  }, 120_000);

  it('unpacks with its own module under the inherited path once the script loads it', async () => {
    const r = await powershell(unpack(path.join(dir, 'out-loaded'), IMPORT_OWN_ARCHIVE_MODULE), poisoned);
    expect(r.stderr).toBe('');
    expect(r.stdout).toMatch(/^1\./);
    expect(fs.existsSync(path.join(dir, 'out-loaded', 'bin', 'codegraph.cmd'))).toBe(true);
  }, 120_000);
});
