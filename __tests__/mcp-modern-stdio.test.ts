import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CodeGraph } from '../src';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';
import { isProcessAlive, stopDaemonAt } from '../src/mcp/daemon-registry';
import { recordedPids, recordSpawns, removeSpawnLog } from './daemon-candidates';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
const VERSION = '2026-07-28';
const modern = {
  _meta: {
    'io.modelcontextprotocol/protocolVersion': VERSION,
    'io.modelcontextprotocol/clientCapabilities': {},
    'io.modelcontextprotocol/clientInfo': { name: 'stdio-test', version: '1.0.0' },
  },
};
const exploreCall = { name: 'codegraph_explore', arguments: { query: 'protocolFixture' } };

interface Response {
  jsonrpc: string;
  id: number;
  result?: Record<string, unknown>;
  error?: unknown;
}

function expectComplete(result: Record<string, unknown>) {
  expect(result).toMatchObject({
    resultType: 'complete',
    _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'codegraph', version: expect.any(String) } },
  });
}

function expectCacheable(result: Record<string, unknown>) {
  expectComplete(result);
  expect(result.ttlMs).toEqual(expect.any(Number));
  expect(result.ttlMs).toBeGreaterThanOrEqual(0);
  expect(['public', 'private']).toContain(result.cacheScope);
}

function expectToolList(result: Record<string, unknown>) {
  expect(result.tools).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: exploreCall.name, inputSchema: expect.objectContaining({ type: 'object' }) }),
  ]));
}

function expectExplore(result: Record<string, unknown>) {
  expect(result.isError).not.toBe(true);
  expect(result.content).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'text', text: expect.stringContaining('export function protocolFixture') }),
  ]));
}

describe.each(['direct', 'daemon proxy'] as const)('MCP stdio (%s)', (mode) => {
  let root: string;
  let child: ChildProcessWithoutNullStreams | undefined;

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-mcp-modern-')));
    fs.writeFileSync(path.join(root, 'fixture.ts'), 'export function protocolFixture() { return 42; }\n');
    const graph = await CodeGraph.init(root);
    try { await graph.indexAll(); } finally { graph.close(); }
  });

  afterEach(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'close');
      child.kill('SIGKILL');
      await exited;
    }
    child = undefined;

    // A failed assertion may leave a detached candidate still starting.
    const deadline = Date.now() + 10_000;
    const running = () => recordedPids(root).filter(isProcessAlive);
    while (running().length && Date.now() < deadline) {
      await stopDaemonAt(root, { preserveUnverified: true });
      await delay(25);
    }
    expect(running(), 'detached daemon processes left after teardown').toEqual([]);
    removeSpawnLog(root);
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function start() {
    const recorder = recordSpawns(root);
    const launcher = child = spawn(process.execPath, [...WASM_RUNTIME_FLAGS, ...recorder.args, BIN, 'serve', '--mcp'], {
      cwd: root,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ...recorder.env,
        CODEGRAPH_NO_DAEMON: mode === 'direct' ? '1' : '',
        CODEGRAPH_MCP_LOG_ATTACH: '1',
      },
    });
    const responses = new Map<number, Response>();
    let stderr = '';
    let failure: Error | undefined;
    let id = 0;
    launcher.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    launcher.on('error', (err) => { failure = err; });
    launcher.stdin.on('error', (err) => { failure = err; });
    createInterface({ input: launcher.stdout }).on('line', (line) => {
      try {
        const message = JSON.parse(line) as Response;
        if (message.id !== undefined) responses.set(message.id, message);
      } catch {
        failure = new Error(`Non-JSON line on MCP stdout: ${line}`);
      }
    });

    return {
      async request(method: string, params?: Record<string, unknown>, expectedError?: object) {
        const requestId = ++id;
        launcher.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n');
        const deadline = Date.now() + 8_000;
        while (!responses.has(requestId)) {
          if (failure || launcher.exitCode !== null || launcher.signalCode !== null || Date.now() >= deadline) {
            throw new Error(`No stdio response to ${method}: ${failure ?? `exit ${launcher.exitCode}/${launcher.signalCode}`}\n${stderr}`);
          }
          await delay(10);
        }
        const response = responses.get(requestId)!;
        expect(response.jsonrpc).toBe('2.0');
        if (expectedError) {
          expect(response.error, method).toMatchObject(expectedError);
          expect(response.result, method).toBeUndefined();
          return {};
        }
        expect(response.error, method).toBeUndefined();
        expect(response.result, method).toBeDefined();
        return response.result!;
      },
      async expectPathway() {
        if (mode === 'daemon proxy') {
          // A launcher can silently fall back to direct mode; require a real attach.
          await expect.poll(() => stderr, { timeout: 5_000 }).toContain('Attached to shared daemon');
        } else {
          expect(recordedPids(root)).toEqual([]);
        }
      },
    };
  }

  it('discovers, lists and calls using per-request 2026-07-28 metadata without initialize', async () => {
    const client = start();
    const list = await client.request('tools/list', modern);
    expectCacheable(list);
    expectToolList(list);

    const discovery = await client.request('server/discover', modern);
    expectCacheable(discovery);
    expect(discovery).toMatchObject({
      supportedVersions: expect.arrayContaining([VERSION]),
      capabilities: { tools: expect.any(Object) },
    });

    await client.request('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': VERSION } }, { code: -32602 });
    await client.request('server/discover', {
      _meta: { 'io.modelcontextprotocol/protocolVersion': '2099-01-01' },
    }, { code: -32602 });
    await client.request('server/discover', {
      _meta: { ...modern._meta, 'io.modelcontextprotocol/protocolVersion': '2099-01-01' },
    }, { code: -32022, data: { requested: '2099-01-01', supported: expect.arrayContaining([VERSION]) } });

    await client.expectPathway();
    const call = await client.request('tools/call', { ...exploreCall, ...modern });
    expectComplete(call);
    expectExplore(call);
    // Request metadata is not connection state.
    expect(await client.request('ping')).toEqual({});
    await client.expectPathway();
  });

  it.runIf(mode === 'direct')('does not use a legacy workspace for modern calls without a project path', async () => {
    const legacyRoot = path.join(root, 'legacy');
    fs.mkdirSync(legacyRoot);
    fs.writeFileSync(path.join(legacyRoot, 'legacy.ts'), 'export function legacyFixture() { return 21; }\n');
    const graph = await CodeGraph.init(legacyRoot);
    try { await graph.indexAll(); } finally { graph.close(); }

    const client = start();
    await client.request('initialize', { protocolVersion: '2024-11-05', rootUri: pathToFileURL(legacyRoot).href });
    const legacyCall = { name: 'codegraph_explore', arguments: { query: 'legacyFixture' } };
    const expectedLegacySource = expect.arrayContaining([
      expect.objectContaining({ text: expect.stringContaining('export function legacyFixture') }),
    ]);
    expect((await client.request('tools/call', legacyCall)).content).toEqual(expectedLegacySource);

    for (const projectPath of [undefined, null, '']) {
      const call = await client.request('tools/call', {
        ...exploreCall, ...modern, arguments: { ...exploreCall.arguments, projectPath },
      });
      expectComplete(call);
      expectExplore(call);
    }
    expect((await client.request('tools/call', {
      ...legacyCall, ...modern, arguments: { ...legacyCall.arguments, projectPath: legacyRoot },
    })).content).toEqual(expectedLegacySource);
  });

  it('preserves metadata-free legacy probes and tool responses', async () => {
    const client = start();
    expect(await client.request('ping')).toEqual({});
    expect(await client.request('resources/list')).toEqual({ resources: [] });
    expect(await client.request('resources/templates/list')).toEqual({ resourceTemplates: [] });
    expect(await client.request('prompts/list')).toEqual({ prompts: [] });

    const list = await client.request('tools/list');
    expectToolList(list);
    expect(Object.keys(list)).toEqual(['tools']);

    const call = await client.request('tools/call', exploreCall);
    expectExplore(call);
    expect(call).not.toHaveProperty('resultType');
    expect(call).not.toHaveProperty('_meta');
    await client.expectPathway();
  });
});
