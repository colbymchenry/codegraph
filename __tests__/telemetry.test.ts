/**
 * Anonymous usage telemetry — client module.
 *
 * Pins the four invariants from docs/design/telemetry.md: zero stdout, off is
 * off (no socket, no files), fail silent, and local rollup aggregation with
 * completed-days-only sending. All seams (dir, fetch, clock, env, stderr) are
 * injected — no network, no real home directory.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  Telemetry,
  getTelemetry,
  inCi,
  inContainer,
  isSourceCheckout,
  TELEMETRY_ENDPOINT,
  type ContainerProbes,
} from '../src/telemetry';

type FetchCall = { url: string; body: Record<string, unknown> };

function mockFetch(calls: FetchCall[], opts: { fail?: boolean } = {}) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (opts.fail) throw new Error('network down');
    calls.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return new Response(null, { status: 204 });
  }) as unknown as typeof globalThis.fetch;
}

describe('Telemetry', () => {
  let dir: string;
  let calls: FetchCall[];
  let stderrLines: string[];
  let nowValue: Date;

  const make = (overrides: Partial<ConstructorParameters<typeof Telemetry>[0]> = {}) =>
    new Telemetry({
      dir,
      fetchImpl: mockFetch(calls),
      now: () => nowValue,
      env: {},
      stderr: (line) => stderrLines.push(line),
      installExitHook: false,
      // These pin a release's behaviour, and run from the repository.
      devBuild: false,
      ...overrides,
    });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-telemetry-'));
    calls = [];
    stderrLines = [];
    nowValue = new Date('2026-06-12T08:00:00.000Z');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('consent precedence', () => {
    it('defaults to enabled when nothing decides otherwise', () => {
      const t = make();
      expect(t.getStatus()).toMatchObject({ enabled: true, decidedBy: 'default', machineId: null });
    });

    it('DO_NOT_TRACK beats everything, including a forced-on env and config', () => {
      const t = make({ env: { DO_NOT_TRACK: '1', CODEGRAPH_TELEMETRY: '1' } });
      t.setEnabled(true, 'cli');
      expect(t.getStatus()).toMatchObject({ enabled: false, decidedBy: 'DO_NOT_TRACK' });
    });

    it('CODEGRAPH_TELEMETRY env beats the stored config in both directions', () => {
      const t = make({ env: { CODEGRAPH_TELEMETRY: '0' } });
      t.setEnabled(true, 'cli');
      expect(t.getStatus()).toMatchObject({ enabled: false, decidedBy: 'CODEGRAPH_TELEMETRY' });

      const t2 = make({ env: { CODEGRAPH_TELEMETRY: '1' } });
      t2.setEnabled(false, 'cli');
      expect(t2.getStatus()).toMatchObject({ enabled: true, decidedBy: 'CODEGRAPH_TELEMETRY' });
    });

    it('stored config decides when no env is set', () => {
      const t = make();
      t.setEnabled(false, 'installer');
      expect(t.getStatus()).toMatchObject({ enabled: false, decidedBy: 'config' });
    });
  });

  // A build someone is working on is not a user: its runs were counted as usage,
  // and each one started in a fresh home folder as a machine never seen before.
  describe('a development build', () => {
    it('is off by default, whatever choice is stored for the releases on the machine', () => {
      const t = make({ devBuild: true });
      expect(t.getStatus()).toMatchObject({ enabled: false, decidedBy: 'dev-build' });
      t.setEnabled(true, 'cli');
      expect(t.getStatus()).toMatchObject({ enabled: false, decidedBy: 'dev-build' });
    });

    it('records nothing, sends nothing, and mints no machine id', async () => {
      const fetchSpy = mockFetch(calls);
      const t = make({ devBuild: true, fetchImpl: fetchSpy });
      t.recordUsage('mcp_tool', 'codegraph_explore', true);
      t.recordLifecycle('index', { languages: ['typescript'] });
      t.persistSync();
      nowValue = new Date('2026-06-13T08:00:00.000Z');
      await t.flushNow();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(fs.existsSync(t.configPath)).toBe(false);
      expect(fs.existsSync(t.queuePath)).toBe(false);
      expect(stderrLines).toEqual([]);
    });

    it('leaves alone what a release on the same machine has queued', async () => {
      const release = make();
      release.recordUsage('cli_command', 'init', true);
      release.persistSync();
      const queued = fs.readFileSync(release.queuePath, 'utf8');
      expect(queued).not.toBe('');

      const dev = make({ devBuild: true });
      expect(dev.isEnabled()).toBe(false);
      dev.recordUsage('cli_command', 'index', true);
      dev.persistSync();
      nowValue = new Date('2026-06-13T08:00:00.000Z');
      await dev.flushNow();
      expect(fs.readFileSync(release.queuePath, 'utf8')).toBe(queued);
      expect(calls).toEqual([]);
    });

    it('can be switched on for a test of telemetry itself, and DO_NOT_TRACK still wins', () => {
      expect(make({ devBuild: true, env: { CODEGRAPH_TELEMETRY: '1' } }).getStatus()).toMatchObject({
        enabled: true,
        decidedBy: 'CODEGRAPH_TELEMETRY',
      });
      expect(make({ devBuild: true, env: { CODEGRAPH_TELEMETRY: '1', DO_NOT_TRACK: '1' } }).getStatus()).toMatchObject({
        enabled: false,
        decidedBy: 'DO_NOT_TRACK',
      });
    });

    it('is what this repository is, without being told', () => {
      const t = new Telemetry({ dir, env: {}, fetchImpl: mockFetch(calls), stderr: () => {}, installExitHook: false });
      expect(t.getStatus()).toMatchObject({ enabled: false, decidedBy: 'dev-build' });
    });

    describe('is told from a release by what sits beside dist/', () => {
      const layout = (entries: string[]): string => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-layout-'));
        for (const entry of entries) {
          if (entry.endsWith('/')) fs.mkdirSync(path.join(root, entry), { recursive: true });
          else fs.writeFileSync(path.join(root, entry), '');
        }
        return root;
      };
      const roots: string[] = [];
      const is = (entries: string[]): boolean => {
        const root = layout(entries);
        roots.push(root);
        return isSourceCheckout(root);
      };
      afterEach(() => {
        for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
      });

      it('a clone, a linked worktree and a copy of the sources are development builds', () => {
        expect(is(['.git/', 'dist/', 'src/', 'tsconfig.json', 'package.json'])).toBe(true);
        // A linked worktree's .git is a file.
        expect(is(['.git', 'dist/', 'package.json'])).toBe(true);
        // Sources copied without their history.
        expect(is(['dist/', 'src/', 'tsconfig.json', 'package.json'])).toBe(true);
      });

      it('the npm package and a release bundle are not', () => {
        // What `files` in package.json publishes, read from it so that a change there is seen here.
        const published = (JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8')) as { files: string[] }).files;
        expect(published).not.toContain('src');
        expect(published).not.toContain('tsconfig.json');
        expect(is([...published.map((name) => (name.includes('.') ? name : `${name}/`)), 'package.json'])).toBe(false);
        // scripts/build-bundle.sh: dist, its dependencies and the kernel.
        expect(is(['dist/', 'node_modules/', 'kernel/', 'package.json', 'package-lock.json'])).toBe(false);
        // A project that happens to have a tsconfig beside an installed copy, but no src.
        expect(is(['dist/', 'tsconfig.json', 'package.json'])).toBe(false);
        expect(isSourceCheckout(path.join(os.tmpdir(), 'codegraph-no-such-folder'))).toBe(false);
      });
    });
  });

  describe('off is off', () => {
    it('disabled: records nothing, sends nothing, creates no files', async () => {
      const fetchSpy = mockFetch(calls);
      const t = make({ env: { CODEGRAPH_TELEMETRY: '0' }, fetchImpl: fetchSpy });
      t.recordUsage('mcp_tool', 'codegraph_explore', true);
      t.recordLifecycle('install', { scope: 'local', kind: 'fresh' });
      t.persistSync();
      await t.flushNow();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(fs.existsSync(t.configPath)).toBe(false);
      expect(fs.existsSync(t.queuePath)).toBe(false);
      expect(stderrLines).toEqual([]);
    });

    it('turning telemetry off deletes buffered unsent data', () => {
      const t = make();
      t.recordUsage('cli_command', 'init', true);
      t.persistSync();
      expect(fs.existsSync(t.queuePath)).toBe(true);
      t.setEnabled(false, 'cli');
      expect(fs.existsSync(t.queuePath)).toBe(false);
    });
  });

  describe('first-run notice & machine id', () => {
    it('recording only buffers — no notice, no config until something is sent', async () => {
      const t = make();
      t.recordUsage('mcp_tool', 'codegraph_explore', true);
      t.recordUsage('mcp_tool', 'codegraph_node', true);
      expect(stderrLines).toEqual([]); // local buffering is silent
      expect(fs.existsSync(t.configPath)).toBe(false);
      // Same-day rollups aren't sendable yet — even a flush stays silent.
      await t.flushNow();
      expect(stderrLines).toEqual([]);
      expect(calls).toHaveLength(0);
    });

    it('prints the notice exactly once, before the first actual send', async () => {
      const t = make();
      t.recordLifecycle('index', { languages: ['go'] });
      await t.flushNow();
      t.recordLifecycle('index', { languages: ['rust'] });
      await t.flushNow();
      expect(calls).toHaveLength(2);
      expect(stderrLines).toHaveLength(1);
      expect(stderrLines[0]).toContain('codegraph telemetry off');
      expect(stderrLines[0]).toContain('CODEGRAPH_TELEMETRY=0');
      const config = JSON.parse(fs.readFileSync(t.configPath, 'utf8'));
      expect(config.machine_id).toMatch(/^[0-9a-f-]{36}$/);
      expect(config.consent_source).toBe('default-notice');
    });

    it('keeps the machine id stable across instances and explicit toggles', async () => {
      const t = make();
      t.recordLifecycle('install', { scope: 'local', kind: 'fresh' });
      await t.flushNow();
      const id1 = t.getStatus().machineId;
      expect(id1).toBeTruthy();
      const t2 = make();
      t2.setEnabled(true, 'cli');
      expect(t2.getStatus().machineId).toBe(id1);
    });

    it('an explicit installer choice suppresses the notice', async () => {
      const t = make();
      t.setEnabled(true, 'installer');
      t.recordLifecycle('install', { scope: 'local', kind: 'fresh' });
      await t.flushNow();
      expect(calls).toHaveLength(1); // sent…
      expect(stderrLines).toEqual([]); // …without ever showing the notice
    });
  });

  describe('rollups & sending', () => {
    it('aggregates per (day, kind, name, client) and sends only completed days', async () => {
      const t = make();
      const client = { name: 'Claude Code', version: '2.1' };
      t.recordUsage('mcp_tool', 'codegraph_explore', true, client);
      t.recordUsage('mcp_tool', 'codegraph_explore', false, client);
      t.recordUsage('mcp_tool', 'codegraph_explore', true, client);
      t.recordUsage('cli_command', 'query', true);

      // Same day: nothing is sendable yet.
      await t.flushNow();
      expect(calls).toHaveLength(0);

      // Next day: yesterday's rollups go out.
      nowValue = new Date('2026-06-13T08:00:00.000Z');
      t.recordUsage('cli_command', 'status', true); // today's — must stay queued
      await t.flushNow();
      expect(calls).toHaveLength(1);
      const body = calls[0]!.body;
      expect(body.machine_id).toBe(t.getStatus().machineId);
      expect(body.schema_version).toBe(3);
      const events = body.events as Array<{ event: string; ts: string; props: Record<string, unknown> }>;
      expect(events).toHaveLength(2);
      const explore = events.find((e) => e.props.name === 'codegraph_explore')!;
      expect(explore).toMatchObject({
        event: 'usage_rollup',
        ts: '2026-06-12T12:00:00.000Z',
        props: { kind: 'mcp_tool', count: 3, error_count: 1, client_name: 'Claude Code', client_version: '2.1' },
      });
      // Today's delta is still buffered for tomorrow.
      expect(fs.readFileSync(t.queuePath, 'utf8')).toContain('"status"');
    });

    // Each codegraph process aggregates in memory and appends on exit. The server
    // wants ONE counter per machine × day × tool, so lines for the same counter from
    // different processes must merge — not pile up one `count: 1` line per process.
    it('merges the same counter across processes into one queued line', async () => {
      const client = { name: 'Claude Code', version: '2.1' };
      for (let process = 0; process < 3; process++) {
        const t = make();
        t.recordUsage('mcp_tool', 'codegraph_explore', process !== 1, client);
        t.recordUsage('cli_command', 'serve', true);
        t.persistSync();
      }
      const queued = fs.readFileSync(make().queuePath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(queued).toHaveLength(2);
      expect(queued.find((l) => l.n === 'codegraph_explore')).toMatchObject({ c: 3, e: 1, cn: 'Claude Code' });
      expect(queued.find((l) => l.n === 'serve')).toMatchObject({ c: 3, e: 0 });

      nowValue = new Date('2026-06-13T08:00:00.000Z');
      await make().flushNow();
      const events = calls[0]!.body.events as Array<{ props: Record<string, unknown> }>;
      expect(events).toHaveLength(2);
      expect(events.find((e) => e.props.name === 'serve')!.props).toMatchObject({ count: 3, error_count: 0 });
    });

    it('a queue left by an older version still sends one event per counter', async () => {
      const t = make();
      fs.mkdirSync(dir, { recursive: true });
      const line = JSON.stringify({ v: 2, d: '2026-06-11', k: 'cli_command', n: 'serve', c: 1, e: 0 });
      fs.writeFileSync(t.queuePath, `${line}\n${line}\n${line}\n`);
      await t.flushNow();
      const events = calls[0]!.body.events as Array<{ props: Record<string, unknown> }>;
      expect(events).toHaveLength(1);
      expect(events[0]!.props).toMatchObject({ name: 'serve', count: 3 });
    });

    it('lifecycle events send on the next flush regardless of day', async () => {
      const t = make();
      t.recordLifecycle('install', { targets: ['claude'], scope: 'local', kind: 'fresh' });
      await t.flushNow();
      expect(calls).toHaveLength(1);
      const events = calls[0]!.body.events as Array<{ event: string; props: Record<string, unknown> }>;
      expect(events[0]).toMatchObject({ event: 'install', props: { scope: 'local', kind: 'fresh' } });
    });

    it('uses the production endpoint by default and honors the env override', async () => {
      const t = make();
      t.recordLifecycle('uninstall', {});
      await t.flushNow();
      expect(calls[0]!.url).toBe(TELEMETRY_ENDPOINT);

      const t2 = make({ env: { CODEGRAPH_TELEMETRY_ENDPOINT: 'http://localhost:9999/v1/events' } });
      t2.recordLifecycle('uninstall', {});
      await t2.flushNow();
      expect(calls[1]!.url).toBe('http://localhost:9999/v1/events');
    });

    it('re-queues on network failure and delivers on the next flush', async () => {
      const t = make({ fetchImpl: mockFetch(calls, { fail: true }) });
      t.recordLifecycle('install', { scope: 'global', kind: 'upgrade' });
      await expect(t.flushNow()).resolves.toBeUndefined(); // fail silent
      expect(calls).toHaveLength(0);
      expect(fs.readFileSync(t.queuePath, 'utf8')).toContain('"install"');
      // No claim files left behind.
      expect(fs.readdirSync(dir).filter((f) => f.includes('.sending.'))).toEqual([]);

      const t2 = make();
      await t2.flushNow();
      expect(calls).toHaveLength(1);
      expect(fs.existsSync(t2.queuePath)).toBe(false);
    });

    it('a hung endpoint is bounded by the flush timeout', async () => {
      const hangingFetch = ((_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        })) as unknown as typeof globalThis.fetch;
      const t = make({ fetchImpl: hangingFetch });
      t.recordLifecycle('install', { scope: 'local', kind: 'fresh' });
      const started = Date.now();
      await t.flushNow(100);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(fs.readFileSync(t.queuePath, 'utf8')).toContain('"install"'); // re-queued
    });
  });

  // A fresh container starts with an empty home folder, so it mints a new machine id
  // each time it is created: the dashboard counted every one as a machine never seen
  // before. The envelope says whether there is a container, and nothing about it.
  describe('where it runs', () => {
    /** A Linux machine with these files, for inContainer. */
    const linux = (files: Record<string, string> = {}): ContainerProbes => ({
      platform: 'linux',
      exists: (file) => file in files,
      read: (file) => {
        if (!(file in files)) throw new Error(`ENOENT: ${file}`);
        return files[file]!;
      },
    });
    // As read inside a Docker container on a cgroup v2 host, where /proc/1/cgroup says nothing.
    const DOCKER_MOUNTS = [
      '120 99 0:55 / / rw,relatime - overlay overlay rw,lowerdir=/var/lib/docker/overlay2/l/A:/var/lib/docker/overlay2/l/B',
      '133 124 254:1 /docker/containers/49e7c2cb4591a3737bcdc401cb57780f5efc1712f17a8f308e9eed70276671a9/hostname /etc/hostname rw,relatime - ext4 /dev/vda1 rw',
      '134 124 254:1 /docker/containers/49e7c2cb4591a3737bcdc401cb57780f5efc1712f17a8f308e9eed70276671a9/hosts /etc/hosts rw,relatime - ext4 /dev/vda1 rw',
    ].join('\n');
    // A Linux desktop that runs Docker: the containers' files are mount points on it, not mounted into it.
    const HOST_MOUNTS = [
      '26 1 259:2 / / rw,relatime shared:1 - ext4 /dev/nvme0n1p2 rw',
      '512 26 0:60 / /var/lib/docker/containers/49e7c2cb4591/mounts/shm rw,nosuid,nodev,noexec,relatime shared:280 - tmpfs shm rw',
      '520 26 0:61 / /var/lib/docker/overlay2/9f1c/merged rw,relatime shared:290 - overlay overlay rw',
    ].join('\n');

    it('knows a container by what its runtime leaves in it', () => {
      expect(inContainer({}, linux({ '/.dockerenv': '' }))).toBe(true);
      expect(inContainer({}, linux({ '/run/.containerenv': 'engine="podman-4.9.3"' }))).toBe(true);
      // cgroup v1 names the runtime.
      expect(inContainer({}, linux({ '/proc/1/cgroup': '12:pids:/docker/49e7c2cb4591\n11:cpu:/docker/49e7c2cb4591' }))).toBe(true);
      expect(inContainer({}, linux({ '/proc/1/cgroup': '1:name=systemd:/kubepods/besteffort/pod1234/abcd' }))).toBe(true);
      // cgroup v2 does not: the mounted /etc/hostname does.
      expect(inContainer({}, linux({ '/proc/1/cgroup': '0::/', '/proc/self/mountinfo': DOCKER_MOUNTS }))).toBe(true);
    });

    it('knows a cloud workspace and a pod by the variable the platform sets', () => {
      const mac: ContainerProbes = { platform: 'darwin', exists: () => false, read: () => '' };
      expect(inContainer({ CODESPACES: 'true' }, mac)).toBe(true);
      expect(inContainer({ GITPOD_WORKSPACE_ID: 'amber-swan-1234' }, mac)).toBe(true);
      expect(inContainer({ REMOTE_CONTAINERS: 'true' }, mac)).toBe(true);
      expect(inContainer({ KUBERNETES_SERVICE_HOST: '10.96.0.1' }, linux())).toBe(true);
      expect(inContainer({ CODESPACES: 'false' }, mac)).toBe(false);
    });

    it('does not take a desktop, a virtual machine or a Docker host for one', () => {
      // A plain Linux machine, and WSL: no marker, a cgroup that names no runtime.
      expect(inContainer({}, linux({ '/proc/1/cgroup': '0::/init.scope', '/proc/self/mountinfo': HOST_MOUNTS }))).toBe(false);
      expect(inContainer({}, linux({ '/proc/1/cgroup': '0::/' }))).toBe(false);
      // Nothing readable at all.
      expect(inContainer({}, linux())).toBe(false);
      // macOS and Windows have no such files, and are never asked for them.
      const asked: string[] = [];
      const windows: ContainerProbes = { platform: 'win32', exists: (f) => (asked.push(f), true), read: (f) => (asked.push(f), 'docker') };
      expect(inContainer({}, windows)).toBe(false);
      expect(asked).toEqual([]);
    });

    it('knows a CI run by the variables CI systems set, not only by CI', () => {
      expect(inCi({ CI: 'true' })).toBe(true);
      expect(inCi({ CI: '1' })).toBe(true);
      expect(inCi({})).toBe(false);
      // Systems that do not set CI.
      expect(inCi({ JENKINS_URL: 'https://ci.example.test/' })).toBe(true);
      expect(inCi({ TF_BUILD: 'True' })).toBe(true);
      expect(inCi({ TEAMCITY_VERSION: '2026.03' })).toBe(true);
      expect(inCi({ GITHUB_ACTIONS: 'true' })).toBe(true);
      // CI=false says it is not one, whatever else is set.
      expect(inCi({ CI: 'false', GITHUB_ACTIONS: 'true' })).toBe(false);
      expect(inCi({ CI: '0' })).toBe(false);
      expect(inCi({ GITHUB_ACTIONS: 'false' })).toBe(false);
    });

    it('sends both with every batch, as true or false and nothing more', async () => {
      const send = async (overrides: Parameters<typeof make>[0]): Promise<Record<string, unknown>> => {
        calls.length = 0;
        const t = make(overrides);
        t.recordLifecycle('index', { languages: ['typescript'] });
        await t.flushNow();
        return calls[0]!.body;
      };
      expect(await send({ container: true, env: { JENKINS_URL: 'https://ci.example.test/' } })).toMatchObject({
        container: true,
        ci: true,
        schema_version: 3,
      });
      expect(await send({ container: false })).toMatchObject({ container: false, ci: false });
      // Looked up from the machine when not given: a boolean either way.
      const found = await send({});
      expect(typeof found.container).toBe('boolean');
      expect(Object.keys(found).sort()).toEqual(
        ['arch', 'ci', 'codegraph_version', 'container', 'events', 'machine_id', 'node_major', 'os', 'schema_version'].sort(),
      );
    });

    it('still reads a queue the release before it wrote', async () => {
      // 1.6.5 queued this line; the envelope's version moved on, the queue's did not.
      fs.mkdirSync(dir, { recursive: true });
      const t = make();
      fs.writeFileSync(t.queuePath, JSON.stringify({ v: 2, d: '2026-06-11', k: 'cli_command', n: 'serve', c: 3, e: 0 }) + '\n');
      await t.flushNow();
      expect(calls).toHaveLength(1);
      expect(calls[0]!.body.events).toMatchObject([{ event: 'usage_rollup', props: { name: 'serve', count: 3 } }]);
    });
  });

  describe('buffer robustness', () => {
    it('caps the queue and drops oldest lines without leaving partial JSON', () => {
      const t = make();
      const bigProps = { targets: Array.from({ length: 50 }, (_, i) => `agent-${i}`) };
      for (let i = 0; i < 600; i++) {
        t.recordLifecycle('install', { ...bigProps, kind: `fresh`, scope: `local`, seq: i });
        t.persistSync();
      }
      const content = fs.readFileSync(t.queuePath, 'utf8');
      expect(content.length).toBeLessThanOrEqual(256 * 1024);
      const first = content.slice(0, content.indexOf('\n'));
      expect(() => JSON.parse(first)).not.toThrow(); // no partial first line
      expect(JSON.parse(first).props.seq).toBeGreaterThan(0); // oldest dropped
    });

    it('skips corrupt lines and still delivers the valid ones', async () => {
      const t = make();
      t.recordLifecycle('index', { languages: ['typescript'] });
      t.persistSync();
      fs.appendFileSync(t.queuePath, 'NOT JSON{{{\n');
      await t.flushNow();
      expect(calls).toHaveLength(1);
      expect((calls[0]!.body.events as unknown[])).toHaveLength(1);
    });

    it('merges back stale claim files from a crashed sender', async () => {
      const t = make();
      const stale = path.join(dir, 'telemetry-queue.sending.99999.jsonl');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(stale, JSON.stringify({ v: 2, ev: 'uninstall', ts: '2026-06-11T00:00:00.000Z', props: {} }) + '\n');
      const old = new Date(nowValue.getTime() - 2 * 60 * 60_000);
      fs.utimesSync(stale, old, old);
      t.setEnabled(true, 'cli'); // config so send() has a machine id
      await t.flushNow();
      expect(fs.existsSync(stale)).toBe(false);
      expect(calls).toHaveLength(1);
      expect((calls[0]!.body.events as Array<{ event: string }>)[0]!.event).toBe('uninstall');
    });

    it('merges a recovered claim into the queue instead of appending beside it', async () => {
      const t = make();
      t.setEnabled(true, 'cli');
      const line = JSON.stringify({ v: 2, d: '2026-06-11', k: 'cli_command', n: 'serve', c: 2, e: 0 });
      fs.writeFileSync(t.queuePath, `${line}\n`);
      const stale = path.join(dir, 'telemetry-queue.sending.99998.jsonl');
      fs.writeFileSync(stale, `${line}\n${line}\n`);
      const old = new Date(nowValue.getTime() - 2 * 60 * 60_000);
      fs.utimesSync(stale, old, old);
      await t.flushNow();
      const events = calls[0]!.body.events as Array<{ props: Record<string, unknown> }>;
      expect(events).toHaveLength(1);
      expect(events[0]!.props).toMatchObject({ name: 'serve', count: 6 });
    });
  });

  describe('protocol safety', () => {
    it('never writes to stdout', async () => {
      const stdoutSpy = vi.spyOn(process.stdout, 'write');
      const t = make({ env: { CODEGRAPH_TELEMETRY_DEBUG: '1' } });
      t.recordUsage('mcp_tool', 'codegraph_explore', true);
      t.recordLifecycle('install', { scope: 'local', kind: 'fresh' });
      await t.flushNow();
      expect(stdoutSpy).not.toHaveBeenCalled();
      stdoutSpy.mockRestore();
    });
  });

  it('getTelemetry returns a process-wide singleton', () => {
    expect(getTelemetry()).toBe(getTelemetry());
  });
});
