import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

// Exercise the shipped download step with local assets. Stop at extraction,
// before either installer can update a real installation or the user's PATH.
const sha = createHash('sha256').update('archive').digest('hex');
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

for (const shell of ['sh', 'powershell.exe']) {
  const ps = shell === 'powershell.exe';
  const file = ps ? 'install.ps1' : 'install.sh';
  const asset = ps ? 'codegraph-win32-x64.zip' : 'codegraph-linux-x64.tar.gz';
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
  const step = source.match(/^# 3\. Download[\s\S]*?(?=^# 4\.)/m)?.[0];
  if (!step) throw new Error(`Missing download step in ${file}`);

  const available = ps ? process.platform === 'win32' : spawnSync('sh', ['-c', 'exit 0']).status === 0;
  describe.runIf(available)(`${file} release verification`, () => {
    function run(manifest: string, mode = 'auto', pin = '', verifier = 'ok') {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-verify-'));
      dirs.push(cwd);
      fs.writeFileSync(path.join(cwd, 'bundle'), 'archive');
      fs.writeFileSync(path.join(cwd, 'SHA256SUMS'), manifest);
      const dest = path.join(cwd, ps ? 'current' : 'versions/v1.2.3');
      fs.mkdirSync(dest, { recursive: true });
      fs.writeFileSync(path.join(dest, 'old'), 'existing');
      const setup = ps ? `
        $ErrorActionPreference = 'Stop'
        $repo = 'colbymchenry/codegraph'
        $version = 'v1.2.3'
        $target = 'win32-x64'
        $installDir = $PWD.Path
        function Invoke-WebRequest($Uri, $OutFile) {
          if ($Uri.EndsWith('/SHA256SUMS')) { Copy-Item SHA256SUMS $OutFile }
          elseif ($Uri.EndsWith('/${asset}')) { Copy-Item bundle $OutFile }
          else { throw "Unexpected URL: $Uri" }
        }
        function gh {
          $global:LASTEXITCODE = 0
          if ($env:VERIFIER -eq 'missing') { $global:LASTEXITCODE = 1 }
          elseif ($args[0] -eq 'attestation' -and $args -notcontains '--help') {
            Set-Content verified ($args -join ' ') -Encoding ascii
            if ($env:VERIFIER -eq 'reject') { $global:LASTEXITCODE = 1 }
          }
        }
        function Mark-Extraction { Set-Content extracted yes; exit 0 }
        Set-Alias Expand-Archive Mark-Extraction
      ` : `
        set -eu
        REPO=colbymchenry/codegraph
        version=v1.2.3
        target=linux-x64
        INSTALL_DIR=$PWD
        curl() {
          case "$2" in
            */SHA256SUMS) cp SHA256SUMS "$4" ;;
            */${asset}) cp bundle "$4" ;;
            *) exit 2 ;;
          esac
        }
        gh() {
          [ "$VERIFIER" != missing ] || return 1
          case "$*" in
            *--help*|auth*) return 0 ;;
            *) echo "$*" >verified; [ "$VERIFIER" = ok ] ;;
          esac
        }
        tar() { touch extracted; }
      `;
      const script = setup + '\n' + step;
      const args = ps
        ? ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]
        : ['-c', script];
      const result = spawnSync(shell, args, {
        cwd,
        encoding: 'utf8',
        timeout: 15000,
        env: {
          ...process.env,
          TEMP: cwd,
          CODEGRAPH_SHA256: pin,
          CODEGRAPH_VERIFY_ATTESTATION: mode,
          VERIFIER: verifier,
        },
      });
      if (result.error) throw result.error;
      const extracted = fs.existsSync(path.join(cwd, 'extracted'));
      if (result.status !== 0) {
        expect(extracted).toBe(false);
        expect(fs.existsSync(path.join(dest, 'old'))).toBe(true);
      }
      const log = path.join(cwd, 'verified');
      return {
        status: result.status,
        stderr: result.stderr,
        extracted,
        verified: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '',
      };
    }

    const valid = `${sha}  ${asset}\n`;
    it('checks the selected archive and release workflow before extraction', () => {
      const result = run(`bad  unrelated\n${valid}`, 'auto', sha.toUpperCase());
      expect(result.status, result.stderr).toBe(0);
      expect(result.extracted).toBe(true);
      expect(result.verified).toContain('--repo colbymchenry/codegraph');
      expect(result.verified).toContain('--signer-workflow colbymchenry/codegraph/.github/workflows/release.yml');
    });
    it('rejects a different digest even when attestation is skipped', () => {
      expect(run(`${'0'.repeat(64)}  ${asset}\n`, 'skip').status).not.toBe(0);
    });
    it('requires an exact, unique filename', () => {
      expect(run(`${sha}  ${asset}.other\n`).status).not.toBe(0);
      expect(run(valid + valid).status).not.toBe(0);
    });
    it('honors a pinned digest as an additional constraint', () => {
      expect(run(valid, 'auto', '0'.repeat(64)).status).not.toBe(0);
    });
    it('never ignores a failed verification', () => {
      const result = run(valid, 'auto', '', 'reject');
      expect(result.verified).toContain(asset);
      expect(result.status).not.toBe(0);
    });
    it('checks provenance in strict mode', () => {
      const result = run(valid, 'require');
      expect(result.status, result.stderr).toBe(0);
      expect(result.verified).toContain(asset);
    });
    it('requires a verifier only in strict mode', () => {
      expect(run(valid, 'require', '', 'missing').status).not.toBe(0);
      expect(run(valid, 'auto', '', 'missing').extracted).toBe(true);
    });
    it('only skips verification when explicitly requested or unavailable', () => {
      expect(run(valid, 'skip', '', 'reject')).toMatchObject({ status: 0, extracted: true, verified: '' });
      expect(run(valid, 'typo').status).not.toBe(0);
    });
  });
}
