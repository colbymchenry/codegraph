/**
 * Anonymous usage telemetry — client side.
 *
 * The contract for what may be collected lives in docs/design/telemetry.md
 * (and user-facing TELEMETRY.md); the ingest endpoint that enforces it is
 * public at telemetry-worker/. This module honors four invariants:
 *
 * 1. Recording rechecks the small consent file, then increments in memory. Disk writes are
 *    a tiny synchronous append at process exit (works under `process.exit()`,
 *    where `beforeExit` never fires); network sends happen opportunistically
 *    (startup of long-running commands, daemon interval, bounded await at the
 *    end of install/init) and are fire-and-forget everywhere else.
 * 2. Zero stdout: stdio is the MCP protocol channel. Notices and debug output
 *    go to stderr only.
 * 3. Off is off: when disabled, nothing is recorded, nothing is sent, and no
 *    socket is opened — there is no "opted out" ping. Turning telemetry off
 *    also deletes any buffered, unsent data.
 * 4. Fail silent: offline, endpoint down, disk full — every failure mode is
 *    silence, never a retry loop, never an error surfaced to the user/agent.
 *
 * Usage counts aggregate locally into per-day rollups; only *completed* (UTC)
 * days are sent, so volume scales with active machines, not with tool calls.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

/** Loaded on use, not at the top: every CLI command loads this file (see mcp/daemon-paths.ts). */
const randomUUID = (): string => (require('crypto') as typeof import('crypto')).randomUUID();

export const TELEMETRY_ENDPOINT = 'https://telemetry.getcodegraph.com/v1/events';
export const TELEMETRY_DOCS = 'https://github.com/colbymchenry/codegraph/blob/main/TELEMETRY.md';

/**
 * The version of what is sent, bumped when TELEMETRY.md's list of fields changes.
 * v2 dropped the `sqlite_backend` field from the `index` event: node:sqlite is the
 * only backend, so the value was a constant carrying no signal. v3 added the
 * envelope's `container`.
 */
const SCHEMA_VERSION = 3;
/**
 * The version of a line in the on-disk queue. Its own number: a queue written by
 * the release before an upgrade is still read by the one after it, and a new
 * envelope field is no reason to drop a day of counts.
 */
const QUEUE_VERSION = 2;
const MAX_BUFFER_BYTES = 256 * 1024;
const MAX_EVENTS_PER_REQUEST = 100;
const DEFAULT_FLUSH_TIMEOUT_MS = 1500;
/** A crashed sender's claimed file is merged back after this long. */
const STALE_CLAIM_MS = 60 * 60_000;

export type UsageKind = 'mcp_tool' | 'cli_command';
export type LifecycleEvent = 'install' | 'index' | 'uninstall';

/** Coarse buckets — exact counts are deliberately not collected. */
export function bucketFileCount(n: number): '<100' | '100-1k' | '1k-10k' | '10k+' {
  if (n < 100) return '<100';
  if (n < 1000) return '100-1k';
  if (n < 10000) return '1k-10k';
  return '10k+';
}

export function bucketDuration(ms: number): '<10s' | '10-60s' | '1-5m' | '5m+' {
  if (ms < 10_000) return '<10s';
  if (ms < 60_000) return '10-60s';
  if (ms < 300_000) return '1-5m';
  return '5m+';
}

/**
 * Shared "a full index completed" event (CLI init/index + installer local
 * init): language names and coarse buckets only — never paths, file names,
 * or exact counts. Structurally typed so callers don't need engine imports.
 */
export function recordIndexEvent(
  cg: { getStats(): { filesByLanguage: Record<string, number> } },
  result: { filesIndexed: number; durationMs: number },
): void {
  try {
    const languages = Object.entries(cg.getStats().filesByLanguage)
      .filter(([, count]) => count > 0)
      .map(([lang]) => lang);
    getTelemetry().recordLifecycle('index', {
      languages,
      file_count_bucket: bucketFileCount(result.filesIndexed),
      duration_bucket: bucketDuration(result.durationMs),
    });
  } catch {
    /* telemetry must never break indexing */
  }
}

export interface ClientInfo {
  name?: string;
  version?: string;
}

interface ConfigFile {
  enabled: boolean;
  machine_id: string | null;
  consent_source: 'installer' | 'default-notice' | 'cli';
  first_run_notice_shown?: boolean;
  updated_at: string;
}

export interface TelemetryStatus {
  enabled: boolean;
  /** What decided the current state — mirrors the precedence order. */
  decidedBy: 'DO_NOT_TRACK' | 'CODEGRAPH_TELEMETRY' | 'dev-build' | 'config' | 'default';
  machineId: string | null;
  configPath: string;
}

/** One buffered line: either a usage-count delta or a lifecycle event. */
interface CountLine {
  v: number;
  d: string; // UTC day YYYY-MM-DD
  k: UsageKind;
  n: string;
  c: number; // calls
  e: number; // errors
  cn?: string; // client name (mcp_tool only)
  cv?: string; // client version
}
interface EventLine {
  v: number;
  ev: LifecycleEvent;
  ts: string;
  props: Record<string, unknown>;
}
type BufferLine = CountLine | EventLine;

const countKey = (l: CountLine): string => [l.d, l.k, l.n, l.cn ?? '', l.cv ?? ''].join('\u0000');

/**
 * One count line per (day, kind, name, client), calls and errors summed; lifecycle
 * events pass through in order. Each process aggregates in memory but appends its
 * own lines on exit, so without this a machine running a short-lived `codegraph`
 * process a thousand times a day queued — and uploaded — a thousand `count: 1`
 * lines for the one counter the server wanted.
 */
function coalesceLines(lines: BufferLine[]): BufferLine[] {
  const counts = new Map<string, CountLine>();
  const out: BufferLine[] = [];
  for (const line of lines) {
    if ('ev' in line) {
      out.push(line);
      continue;
    }
    const key = countKey(line);
    const seen = counts.get(key);
    if (seen) {
      seen.c += line.c;
      seen.e += line.e;
    } else {
      const copy = { ...line };
      counts.set(key, copy);
      out.push(copy);
    }
  }
  return out;
}

/** Parses JSONL buffer text, skipping blank, corrupt and other-schema lines. */
function parseLines(text: string): BufferLine[] {
  const lines: BufferLine[] = [];
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue;
    try {
      const parsed = JSON.parse(raw) as BufferLine;
      if (parsed && typeof parsed === 'object' && parsed.v === QUEUE_VERSION) lines.push(parsed);
    } catch {
      /* skip corrupt line */
    }
  }
  return lines;
}

/**
 * True when the code in `root` is a source checkout and not a release: the folder
 * above `dist/` holds the repository (`.git`, a file in a linked worktree), or the
 * sources it was built from. Neither is in the npm package (`dist`, `scripts`,
 * `README.md`) or in a release bundle (`dist` and its dependencies).
 *
 * A build someone is working on is not a user. Its runs were counted as usage,
 * and each one started in a fresh home folder (a test sandbox, an agent's scratch
 * directory) as a machine never seen before.
 */
export function isSourceCheckout(root: string = path.resolve(__dirname, '..', '..')): boolean {
  try {
    if (fs.existsSync(path.join(root, '.git'))) return true;
    return fs.existsSync(path.join(root, 'tsconfig.json')) && fs.existsSync(path.join(root, 'src'));
  } catch {
    return false;
  }
}

/** True for a variable that is set to something other than a spelling of "no". */
function isSet(value: string | undefined): boolean {
  return value !== undefined && value !== '' && value !== '0' && value.toLowerCase() !== 'false';
}

/**
 * Variables a CI system sets on its build machines. `CI` is the convention, and
 * several systems do not follow it (Jenkins, TeamCity, Azure Pipelines): their runs
 * were counted with people's machines.
 */
const CI_VARIABLES = [
  'CI',
  'CONTINUOUS_INTEGRATION',
  'GITHUB_ACTIONS',
  'GITLAB_CI',
  'BUILDKITE',
  'CIRCLECI',
  'TRAVIS',
  'APPVEYOR',
  'DRONE',
  'TF_BUILD',
  'TEAMCITY_VERSION',
  'JENKINS_URL',
  'CODEBUILD_BUILD_ID',
  'BITBUCKET_BUILD_NUMBER',
] as const;

/** True when the environment says this is a CI run. An explicit `CI=false` is taken at its word. */
export function inCi(env: NodeJS.ProcessEnv): boolean {
  if (env.CI !== undefined && env.CI !== '') return isSet(env.CI);
  return CI_VARIABLES.some((name) => isSet(env[name]));
}

/** What inContainer looks at, injectable so that the tests need no container. */
export interface ContainerProbes {
  platform: NodeJS.Platform;
  exists(file: string): boolean;
  read(file: string): string;
}

const HOST_PROBES: ContainerProbes = {
  platform: process.platform,
  exists: (file) => fs.existsSync(file),
  read: (file) => fs.readFileSync(file, 'utf8'),
};

/**
 * True when this process runs inside a container or a cloud workspace built on
 * one: a Docker or Podman container, a Kubernetes pod, a GitHub Codespace, a
 * Gitpod workspace, a VS Code dev container.
 *
 * Such a machine usually starts with an empty home folder, so it mints a new
 * machine id every time it is created, and the dashboard counted each as a
 * machine never seen before. Sent as one boolean so that they can be told apart;
 * nothing about the container is read beyond whether there is one, and no name,
 * id or path of it is sent.
 *
 * The signals are the ones the runtimes document, cheapest first:
 * - variables the platform sets: `CODESPACES`, `GITPOD_WORKSPACE_ID`,
 *   `REMOTE_CONTAINERS`, `KUBERNETES_SERVICE_HOST`;
 * - the marker files Docker (`/.dockerenv`) and Podman (`/run/.containerenv`) put
 *   at the root of every container;
 * - the runtime named in `/proc/1/cgroup` (cgroup v1), or `/etc/hostname` mounted
 *   from the runtime's own store (cgroup v2, where the first says nothing).
 * A virtual machine that is not a container (WSL, a cloud VM, a microVM sandbox)
 * shows none of them and is not one.
 */
export function inContainer(env: NodeJS.ProcessEnv, probes: ContainerProbes = HOST_PROBES): boolean {
  if (isSet(env.CODESPACES) || isSet(env.REMOTE_CONTAINERS)) return true;
  if (env.GITPOD_WORKSPACE_ID || env.KUBERNETES_SERVICE_HOST) return true;
  if (probes.platform !== 'linux') return false;
  try {
    if (probes.exists('/.dockerenv') || probes.exists('/run/.containerenv')) return true;
  } catch {
    /* fall through to the files below */
  }
  try {
    if (/docker|kubepods|containerd|podman|libpod|lxc/.test(probes.read('/proc/1/cgroup'))) return true;
  } catch {
    /* no /proc, or not readable */
  }
  try {
    // "<id> <parent> <dev> <root> <mount point> …": a container's /etc/hostname is a
    // single file mounted from where its runtime keeps it. On a host it is a file.
    for (const line of probes.read('/proc/self/mountinfo').split('\n')) {
      const fields = line.split(' ');
      if (fields[4] === '/etc/hostname' && /\/(containers|sandboxes|pods)\//.test(fields[3] ?? '')) return true;
    }
  } catch {
    /* no /proc, or not readable */
  }
  return false;
}

export interface TelemetryOptions {
  /** Global state dir; defaults to ~/.codegraph. Tests inject a temp dir. */
  dir?: string;
  /**
   * Whether this is a development build, which sends nothing. Looked up from where
   * the code sits when omitted (isSourceCheckout); tests of a release's behaviour
   * pass false, since they run from the repository.
   */
  devBuild?: boolean;
  fetchImpl?: typeof globalThis.fetch;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  stderr?: (line: string) => void;
  /** Tests opt out so short-lived instances don't pile onto process 'exit'. */
  installExitHook?: boolean;
  /** Whether this runs in a container. Looked up when first sent (inContainer) if omitted. */
  container?: boolean;
}

// One process-level 'exit' listener for ALL instances (in practice: the
// singleton) — N instances must not mean N listeners on process.
const exitInstances = new Set<Telemetry>();
let exitListenerRegistered = false;
function registerForExit(instance: Telemetry): void {
  exitInstances.add(instance);
  if (!exitListenerRegistered) {
    exitListenerRegistered = true;
    // 'exit' fires under process.exit() too (unlike beforeExit); handlers must
    // be synchronous — persistSync is a single small file write.
    process.on('exit', () => {
      for (const i of exitInstances) i.persistSync();
    });
  }
}

export class Telemetry {
  private readonly dir: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly now: () => Date;
  private readonly env: NodeJS.ProcessEnv;
  private readonly writeStderr: (line: string) => void;

  private counts = new Map<string, CountLine>();
  private events: EventLine[] = [];
  private readonly installExitHook: boolean;
  private exitHookInstalled = false;
  private configCache: ConfigFile | null | undefined; // last observed identity, not a lifetime cache
  private intervalHandle: NodeJS.Timeout | null = null;
  /** Looked up once, on the first status asked for that the environment does not settle. */
  private devBuild: boolean | undefined;
  /** Looked up once, by the first send: nothing on a command's start-up path reads /proc. */
  private container: boolean | undefined;

  constructor(opts: TelemetryOptions = {}) {
    this.devBuild = opts.devBuild;
    this.container = opts.container;
    this.dir = opts.dir ?? path.join(os.homedir(), '.codegraph');
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.now = opts.now ?? (() => new Date());
    this.env = opts.env ?? process.env;
    this.writeStderr = opts.stderr ?? ((line) => process.stderr.write(line));
    this.installExitHook = opts.installExitHook ?? true;
  }

  // ---------------------------------------------------------------- consent

  get configPath(): string {
    return path.join(this.dir, 'telemetry.json');
  }
  get queuePath(): string {
    return path.join(this.dir, 'telemetry-queue.jsonl');
  }

  /**
   * Resolution order (first match wins) — keep in sync with TELEMETRY.md:
   * DO_NOT_TRACK=1 > CODEGRAPH_TELEMETRY=0|1 > development build (off) >
   * stored config > default on.
   */
  getStatus(): TelemetryStatus {
    const config = this.readConfig();
    const machineId = config?.machine_id ?? null;
    const dnt = this.env.DO_NOT_TRACK;
    if (dnt !== undefined && dnt !== '' && dnt !== '0' && dnt.toLowerCase() !== 'false') {
      this.clearPending();
      return { enabled: false, decidedBy: 'DO_NOT_TRACK', machineId, configPath: this.configPath };
    }
    const forced = this.env.CODEGRAPH_TELEMETRY;
    if (forced !== undefined && forced !== '') {
      const on = forced !== '0' && forced.toLowerCase() !== 'false';
      if (!on) this.clearPending();
      return { enabled: on, decidedBy: 'CODEGRAPH_TELEMETRY', machineId, configPath: this.configPath };
    }
    // After the environment, so that CODEGRAPH_TELEMETRY=1 can still switch a
    // checkout on to test telemetry itself; before the stored choice, which was made
    // for the releases that share this home folder. Only what this process holds is
    // dropped: the queue on disk may be a release's, and is left for it to send.
    if (this.devBuild === undefined) this.devBuild = isSourceCheckout();
    if (this.devBuild) {
      this.clearPending();
      return { enabled: false, decidedBy: 'dev-build', machineId, configPath: this.configPath };
    }
    if (config) {
      if (!config.enabled) this.clearPending();
      return { enabled: config.enabled, decidedBy: 'config', machineId, configPath: this.configPath };
    }
    return { enabled: true, decidedBy: 'default', machineId, configPath: this.configPath };
  }

  isEnabled(): boolean {
    return this.getStatus().enabled;
  }

  /**
   * Persist an explicit user choice (installer toggle or `codegraph
   * telemetry on|off`). Turning telemetry off also deletes any buffered,
   * unsent data — off means off.
   */
  setEnabled(enabled: boolean, source: 'installer' | 'cli'): void {
    const existing = this.readConfig();
    this.writeConfig({
      enabled,
      machine_id: enabled ? (existing?.enabled && existing.machine_id ? existing.machine_id : randomUUID()) : null,
      consent_source: source,
      first_run_notice_shown: true,
      updated_at: this.now().toISOString(),
    });
    if (!enabled) {
      this.clearPending();
      try {
        // Claimed data must not reappear on a later opt-in/crash recovery.
        for (const name of fs.readdirSync(this.dir)) {
          if (name === 'telemetry-queue.jsonl' || /^telemetry-queue\.sending\.\d+\.jsonl$/.test(name)) {
            try { fs.rmSync(path.join(this.dir, name), { force: true }); } catch { /* fail silent */ }
          }
        }
      } catch { /* fail silent */ }
    }
  }

  /** True once any consent decision (or the first-run notice) is on disk. */
  hasStoredChoice(): boolean {
    return this.readConfig() !== null;
  }

  // -------------------------------------------------------------- recording

  /** Recheck shared consent, then increment in memory; no network or writes. */
  recordUsage(kind: UsageKind, name: string, ok: boolean, client?: ClientInfo): void {
    if (!this.isEnabled()) return;
    const fresh: CountLine = { v: QUEUE_VERSION, d: this.utcDay(), k: kind, n: name.slice(0, 64), c: 1, e: ok ? 0 : 1 };
    const cn = client?.name?.slice(0, 64);
    const cv = client?.version?.slice(0, 32);
    if (cn) fresh.cn = cn;
    if (cv) fresh.cv = cv;
    const key = countKey(fresh);
    const line = this.counts.get(key);
    if (line) {
      line.c += 1;
      if (!ok) line.e += 1;
    } else {
      this.counts.set(key, fresh);
    }
    this.ensureExitHook();
  }

  /** install / index / uninstall — buffered like everything else. */
  recordLifecycle(event: LifecycleEvent, props: Record<string, unknown>): void {
    if (!this.isEnabled()) return;
    this.events.push({ v: QUEUE_VERSION, ev: event, ts: this.now().toISOString(), props });
    this.ensureExitHook();
  }

  // ---------------------------------------------------------------- sending

  /**
   * Fire-and-forget send of everything sendable. Never throws, never logs
   * above debug. Safe to call at startup of long-running commands.
   */
  maybeFlush(): void {
    void this.flushNow().catch(() => { /* fail silent */ });
  }

  /**
   * Drain in-memory state to the buffer, then send completed-day rollups and
   * lifecycle events. Bounded by `timeoutMs`; leftovers stay buffered for the
   * next process. Awaited only where latency is invisible (install/init).
   */
  async flushNow(timeoutMs: number = DEFAULT_FLUSH_TIMEOUT_MS): Promise<void> {
    if (!this.isEnabled()) return;
    try {
      this.persistSync();
      this.recoverStaleClaims();
      let identity = this.getStatus().machineId;
      const claim = this.claimQueue();
      if (!claim) return;
      const { claimPath } = claim;
      // A queue written by an older version can hold many lines per counter.
      const lines = coalesceLines(claim.lines);
      const today = this.utcDay();
      const sendable: BufferLine[] = [];
      const keep: BufferLine[] = [];
      for (const line of lines) {
        if ('ev' in line) sendable.push(line);
        else if (line.d < today) sendable.push(line);
        else keep.push(line);
      }
      let failed: BufferLine[] = [];
      if (sendable.length > 0) {
        // Consent gate: the one-time notice precedes the FIRST bytes that
        // ever leave the machine (and mints the machine id). Recording only
        // buffers locally, so it stays silent — this lets the installer show
        // its explicit consent toggle before any notice can fire, instead of
        // the preAction usage count pre-empting it. An explicit installer/CLI
        // choice sets first_run_notice_shown and suppresses this permanently.
        if (!this.canUseIdentity(identity)) {
          try { fs.rmSync(claimPath, { force: true }); } catch { /* fail silent */ }
          return;
        }
        this.firstRunNotice();
        identity = this.getStatus().machineId;
        failed = await this.send(sendable, timeoutMs, identity);
      }
      // Whatever didn't go out returns to the queue (append — writers may
      // have created a fresh queue file while we held the claim).
      const back = [...failed, ...keep];
      if (back.length > 0) this.appendLines(back, identity);
      try { fs.rmSync(claimPath, { force: true }); } catch { /* fail silent */ }
    } catch {
      /* fail silent */
    }
  }

  /**
   * Periodic flush for long-lived processes (MCP daemon / serve). Unref'd so
   * it never keeps the process alive.
   */
  startInterval(everyMs: number = 6 * 60 * 60_000): void {
    if (this.intervalHandle || !this.isEnabled()) return;
    this.maybeFlush();
    this.intervalHandle = setInterval(() => this.maybeFlush(), everyMs);
    this.intervalHandle.unref();
  }

  stopInterval(): void {
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
  }

  // -------------------------------------------------------------- internals

  private utcDay(): string {
    return this.now().toISOString().slice(0, 10);
  }

  private clearPending(): void {
    this.counts.clear();
    this.events = [];
  }

  private canUseIdentity(identity: string | null): boolean {
    const status = this.getStatus();
    return status.enabled && status.machineId === identity;
  }

  private readConfig(): ConfigFile | null {
    // A process-lifetime cache misses another CLI's opt-out. Read the tiny file
    // before recording, persistence and sending, including between HTTP chunks.
    let config: ConfigFile | null = null;
    try {
      const raw = JSON.parse(fs.readFileSync(this.configPath, 'utf8')) as ConfigFile;
      if (typeof raw.enabled === 'boolean' && (typeof raw.machine_id === 'string' ||
        (!raw.enabled && raw.machine_id === null))) config = raw;
    } catch { /* absent config retains the documented default */ }
    if (this.configCache !== undefined &&
      (this.configCache?.machine_id !== config?.machine_id ||
        (this.configCache?.enabled && !config?.enabled))) this.clearPending();
    this.configCache = config;
    return config;
  }

  private writeConfig(config: ConfigFile): void {
    const temp = `${this.configPath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      // Readers must see either complete choice, never a truncated JSON file.
      fs.writeFileSync(temp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(temp, this.configPath);
      this.configCache = config;
    } catch {
      /* fail silent */
    } finally {
      try { fs.rmSync(temp, { force: true }); } catch { /* fail silent */ }
    }
  }

  /**
   * Default-on consent is gated by a one-time stderr notice (interactive
   * installs record their choice explicitly and never reach this).
   */
  private firstRunNotice(): void {
    if (!this.isEnabled()) return;
    const config = this.readConfig();
    if (config?.first_run_notice_shown && config.machine_id) return;
    this.writeConfig({
      enabled: config?.enabled ?? true,
      machine_id: config?.machine_id ?? randomUUID(),
      consent_source: config?.consent_source ?? 'default-notice',
      first_run_notice_shown: true,
      updated_at: this.now().toISOString(),
    });
    // An explicit env-on override can mint a new identity while the stored
    // choice stays off for every other process. It does not need a new notice.
    if (config?.first_run_notice_shown) return;
    this.writeStderr(
      `codegraph collects anonymous usage stats (no code, paths, or names) — ` +
      `"codegraph telemetry off" or CODEGRAPH_TELEMETRY=0 disables. Details: ${TELEMETRY_DOCS}\n`,
    );
  }

  /**
   * Synchronous, tiny, exit-safe: drain in-memory deltas to the JSONL queue.
   * Runs on `process.on('exit')`, so it must never be async or slow.
   */
  persistSync(): void {
    const status = this.getStatus();
    if (!status.enabled) return;
    if (this.counts.size === 0 && this.events.length === 0) return;
    const lines: BufferLine[] = [...this.counts.values(), ...this.events];
    this.clearPending();
    this.appendLines(lines, status.machineId);
  }

  private appendLines(lines: BufferLine[], identity: string | null): void {
    if (!this.canUseIdentity(identity)) return;
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      // Merge into what is already queued rather than appending beside it, so the
      // queue holds one line per counter however many processes wrote to it.
      let existing = '';
      try { existing = fs.readFileSync(this.queuePath, 'utf8'); } catch { /* no queue yet */ }
      const merged = coalesceLines([...parseLines(existing), ...lines]);
      // Cap the buffer: drop oldest lines first (telemetry is best-effort —
      // bounded disk use beats completeness).
      let combined = merged.map((l) => JSON.stringify(l)).join('\n') + '\n';
      if (combined.length > MAX_BUFFER_BYTES) {
        combined = combined.slice(combined.length - MAX_BUFFER_BYTES);
        combined = combined.slice(combined.indexOf('\n') + 1); // drop the partial first line
      }
      fs.writeFileSync(this.queuePath, combined);
    } catch {
      /* fail silent */
    }
  }

  /**
   * Atomically claim the queue for sending (rename). Concurrent processes
   * can't double-send; a crash mid-send leaves a claim file that
   * `recoverStaleClaims` merges back after an hour.
   */
  private claimQueue(): { claimPath: string; lines: BufferLine[] } | null {
    const claimPath = path.join(this.dir, `telemetry-queue.sending.${process.pid}.jsonl`);
    try {
      fs.renameSync(this.queuePath, claimPath);
    } catch {
      return null; // no queue, or another process just claimed it
    }
    let lines: BufferLine[] = [];
    try {
      lines = parseLines(fs.readFileSync(claimPath, 'utf8'));
    } catch {
      /* unreadable claim — treat as empty; file removed by caller */
    }
    return { claimPath, lines };
  }

  private recoverStaleClaims(): void {
    try {
      const identity = this.getStatus().machineId;
      if (!this.canUseIdentity(identity)) return;
      const cutoff = this.now().getTime() - STALE_CLAIM_MS;
      for (const name of fs.readdirSync(this.dir)) {
        if (!name.startsWith('telemetry-queue.sending.')) continue;
        const full = path.join(this.dir, name);
        try {
          if (fs.statSync(full).mtimeMs < cutoff) {
            const content = fs.readFileSync(full, 'utf8');
            fs.rmSync(full, { force: true });
            // Through appendLines, so recovered lines are merged and capped like any
            // other write — a raw append here once let the queue grow without bound.
            const recovered = parseLines(content);
            if (recovered.length > 0) this.appendLines(recovered, identity);
          }
        } catch {
          /* fail silent */
        }
      }
    } catch {
      /* fail silent */
    }
  }

  /** Returns the lines that did NOT make it out (to be re-queued). */
  private async send(lines: BufferLine[], timeoutMs: number, identity: string | null): Promise<BufferLine[]> {
    if (!identity || !this.canUseIdentity(identity)) return [];
    const events = lines.map((line) =>
      'ev' in line
        ? { event: line.ev, ts: line.ts, props: line.props }
        : {
            event: 'usage_rollup',
            ts: `${line.d}T12:00:00.000Z`,
            props: {
              kind: line.k,
              name: line.n,
              count: line.c,
              error_count: line.e,
              ...(line.cn ? { client_name: line.cn } : {}),
              ...(line.cv ? { client_version: line.cv } : {}),
            },
          },
    );
    const envelope = {
      machine_id: identity,
      codegraph_version: this.packageVersion(),
      os: process.platform,
      arch: process.arch,
      node_major: parseInt(process.versions.node.split('.')[0] ?? '0', 10),
      ci: inCi(this.env),
      container: (this.container ??= inContainer(this.env)),
      schema_version: SCHEMA_VERSION,
    };
    const endpoint = this.env.CODEGRAPH_TELEMETRY_ENDPOINT || TELEMETRY_ENDPOINT;
    for (let i = 0; i < events.length; i += MAX_EVENTS_PER_REQUEST) {
      if (!this.canUseIdentity(identity)) return [];
      const chunk = events.slice(i, i + MAX_EVENTS_PER_REQUEST);
      const body = JSON.stringify({ ...envelope, events: chunk });
      this.debug(`POST ${endpoint} (${chunk.length} events)`);
      try {
        // Any response — 204, 4xx, anything — is final. No retries.
        await this.fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        this.debug(`send failed: ${String(err)}`);
        return lines.slice(i); // network failure: re-queue this chunk + the rest
      }
    }
    return [];
  }

  private packageVersion(): string {
    try {
      // dist/telemetry/index.js → ../../package.json (same layout in src/ for tests via tsx)
      const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')) as { version?: string };
      return pkg.version ?? '0.0.0';
    } catch {
      return '0.0.0';
    }
  }

  private ensureExitHook(): void {
    if (this.exitHookInstalled || !this.installExitHook) return;
    this.exitHookInstalled = true;
    registerForExit(this);
  }

  private debug(msg: string): void {
    if (this.env.CODEGRAPH_TELEMETRY_DEBUG === '1') {
      this.writeStderr(`[codegraph telemetry] ${msg}\n`);
    }
  }
}

// Process-wide singleton — app code goes through this; tests construct their own.
let singleton: Telemetry | null = null;

export function getTelemetry(): Telemetry {
  if (!singleton) singleton = new Telemetry();
  return singleton;
}
