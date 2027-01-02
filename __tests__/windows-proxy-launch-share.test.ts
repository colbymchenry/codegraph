import { once } from 'events';
import type { Socket } from 'net';
import { resolve, win32 } from 'path';
import { PassThrough } from 'stream';
import { pathToFileURL } from 'url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runLocalHandshakeProxy } from '../src/mcp/proxy';

vi.mock('url', { spy: true });

afterEach(() => { vi.unstubAllGlobals(); });

// Capture the proxy's initialize in memory. Neither the daemon nor a share is opened.
async function forwardedParams(launchPath: string, params = {}, platform = 'win32') {
  const stdin = new PassThrough();
  const daemon = new PassThrough();
  vi.stubGlobal('process', Object.create(process, {
    stdin: { value: stdin },
    stdout: { value: new PassThrough() },
    platform: { value: platform },
    env: { value: { ...process.env, CODEGRAPH_NO_WATCHDOG: '1', CODEGRAPH_PPID_POLL_MS: '0' } },
  }));
  const forwarded = once(daemon, 'data');
  void runLocalHandshakeProxy({
    root: win32.dirname(launchPath),
    explicitProjectPath: launchPath,
    getDaemonSocket: async () => daemon as unknown as Socket,
    makeEngine: () => { throw new Error('unexpected fallback'); },
  });
  stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params }) + '\n');
  const [line] = await forwarded;
  return JSON.parse(line).params;
}

describe('MCP proxy forwarding a Windows --path', () => {
  it.each([
    '//server/share/parent/trees/feature #5%',
    '//localhost/share/child',
    '//MixedCase/Homes/Folder +%23',
    '//dev-box.example/share/nested/équipe/',
  ])('keeps the whole share path in the pathname for %s', async input => {
    const launch = win32.normalize(input);
    const { rootUri } = await forwardedParams(launch);
    // The daemon session resolves the decoded pathname alone.
    const url = new URL(rootUri);
    expect(win32.resolve(decodeURIComponent(url.pathname))).toBe(win32.resolve(launch));
    expect(rootUri.startsWith('file:////')).toBe(true);
  });

  it('uses Node’s file URL for a local path', async () => {
    const launch = resolve('parent', 'feature #5%');
    const { rootUri } = await forwardedParams(launch, {}, process.platform);
    expect(rootUri).toBe(pathToFileURL(launch).href);
  });

  it.each(['//?/C:/parent/child', '//./pipe/child'])('leaves %s to Node', async input => {
    const launch = win32.normalize(input);
    vi.mocked(pathToFileURL).mockReturnValueOnce(new URL('file:///device'));
    expect(await forwardedParams(launch)).toEqual({ rootUri: 'file:///device' });
    expect(pathToFileURL).toHaveBeenCalledWith(launch);
  });

  it.each([
    { rootUri: 'file://client/share/project' },
    { workspaceFolders: [{ uri: 'file:///C:/client', name: 'client' }] },
  ])('preserves client-supplied roots unchanged', async params => {
    expect(await forwardedParams(win32.resolve('//server/share/child'), params)).toEqual(params);
  });
});
