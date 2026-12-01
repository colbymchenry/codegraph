/**
 * MCP per-connection session — speaks the JSON-RPC protocol (initialize,
 * tools/list, tools/call) over a single {@link JsonRpcTransport}. It owns
 * per-client state only (which protocol version the client asked for, whether
 * it advertised `roots`, the one-shot roots/list latch); the heavyweight
 * resources (CodeGraph, watcher, ToolHandler) live in the shared
 * {@link MCPEngine} so daemon mode can collapse N inotify sets / DB handles
 * to one.
 *
 * The state-machine itself mirrors what `MCPServer` used to do inline before
 * issue #411 split it out — the same regression tests in
 * `__tests__/mcp-initialize.test.ts` still drive this code path.
 */

import * as path from 'path';
import { JsonRpcRequest, JsonRpcNotification, JsonRpcTransport, ErrorCodes, type JsonRpcError } from './transport';
import { MCPEngine } from './engine';
import { NOT_STARTED, getStaticTools, tools, type ToolDefinition } from './tools';
import { PROMPT_EXPLORE_BUSY, PROMPT_EXPLORE_METHOD } from './prompt-explore';
import { SERVER_INSTRUCTIONS, SERVER_INSTRUCTIONS_NO_ROOT_INDEX, openCodeInstructions } from './server-instructions';
import { isOpenCodeClient, withOpenCodeToolNames } from './opencode-tool-names';
import { CodeGraphPackageVersion } from './version';
import { resolveServerRoot } from '../directory';
import { getTelemetry, ClientInfo } from '../telemetry';
import { getUpdateNotice } from '../upgrade/update-check';
import { ExploreSessionState } from './explore-session-state';
import { IndexVersionWarningState } from './index-version-warning';

/**
 * The site's favicon on a light tile: the bare mark is dark ink on nothing,
 * which a dark UI loses. Written out rather than as base64 so a reader can see
 * it is two lines of shapes and nothing else.
 */
const SERVER_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none" stroke="#16150f" stroke-width="2">' +
  '<rect width="32" height="32" rx="6" fill="#f7f6f2" stroke="none"/>' +
  '<line x1="16" y1="8" x2="8" y2="23"/><line x1="16" y1="8" x2="24" y2="23"/><line x1="8" y1="23" x2="24" y2="23"/>' +
  '<circle cx="16" cy="8" r="3.4" fill="#16150f"/><circle cx="8" cy="23" r="3.4" fill="#f7f6f2"/><circle cx="24" cy="23" r="3.4" fill="#f7f6f2"/>' +
  '</svg>';

/**
 * MCP Server Info — kept on the session because some clients log it. The
 * version tracks the real package version (was a hard-coded '0.1.0').
 *
 * `title` and `icons` are what a host may show in place of `name`. They are
 * newer than the protocol version this server claims, so a host that doesn't
 * know them passes over them. The icon has no `sizes`: it is optional and says
 * nothing about an SVG, and a host on an SDK that typed it as a string, as 1.18
 * did, would fail the whole handshake on the array the spec settled on.
 */
// Exported so the proxy can answer `initialize` locally with the IDENTICAL
// payload the daemon would send — no drift between the two handshake paths.
export const SERVER_INFO = {
  name: 'codegraph',
  title: 'CodeGraph',
  version: CodeGraphPackageVersion,
  icons: [
    {
      src: `data:image/svg+xml;base64,${Buffer.from(SERVER_ICON_SVG).toString('base64')}`,
      mimeType: 'image/svg+xml',
    },
  ],
};

/**
 * Instructions for the `initialize` response, with the update-availability
 * notice appended when one is known (#1243). Exported so the proxy's local
 * handshake sends the IDENTICAL payload — same convention as SERVER_INFO.
 * `getUpdateNotice` is a memoized synchronous cache read, so the #172
 * respond-fast contract holds; when no notice exists the instructions are
 * byte-identical to the bare constants.
 *
 * Test-authoring note: on a machine whose real `~/.codegraph` cache knows a
 * newer release, spawned servers append the notice — a test asserting exact
 * instructions equality must set `CODEGRAPH_NO_UPDATE_CHECK=1` in the spawn
 * env or it will fail only in the weeks after a release ships.
 */
export function initializeInstructions(base: string, notice: string | null = getUpdateNotice()): string {
  if (!notice) return base;
  return (
    `${base}\n\n---\n${notice} This server keeps running the old version until ` +
    `the user upgrades — mention it when convenient; do not run the upgrade yourself.`
  );
}

/** Every tool this server defines, by name: the names a client's rewrite may touch. */
const TOOL_NAMES: readonly string[] = tools.map((t) => t.name);

/**
 * The instructions `initialize` answers a client with: {@link initializeInstructions}
 * of `base`, which an OpenCode client gets with our tool names the way OpenCode
 * lists them (#1267). Exported so the proxy's local handshake gives the same
 * client the IDENTICAL text; every other client gets today's bytes.
 */
export function instructionsForClient(base: string, clientName: string | undefined): string {
  return initializeInstructions(isOpenCodeClient(clientName) ? openCodeInstructions(base, TOOL_NAMES) : base);
}

/**
 * The `tools/list` answer for a client: `defs` as they are, except that an
 * OpenCode client gets every description naming our tools the way OpenCode
 * lists them (#1267). Each tool keeps its `name`, since OpenCode adds the
 * prefix itself. Copies, never edits: the daemon serves every client from one
 * tool handler, and `defs` may be the module's own definitions. Exported for
 * the proxy, like {@link instructionsForClient}.
 */
export function toolsForClient(defs: ToolDefinition[], clientName: string | undefined): ToolDefinition[] {
  if (!isOpenCodeClient(clientName)) return defs;
  const rename = (text: string): string => withOpenCodeToolNames(text, TOOL_NAMES);
  return defs.map((tool) => ({
    ...tool,
    description: rename(tool.description),
    inputSchema: {
      ...tool.inputSchema,
      properties: Object.fromEntries(
        Object.entries(tool.inputSchema.properties).map(([key, prop]) => [key, { ...prop, description: rename(prop.description) }]),
      ),
    },
  }));
}

/** Version negotiated by the legacy initialize handshake. */
export const LEGACY_PROTOCOL_VERSION = '2024-11-05';
const PROTOCOL_VERSION_2026_07_28 = '2026-07-28';
const SUPPORTED_VERSIONS = [PROTOCOL_VERSION_2026_07_28, LEGACY_PROTOCOL_VERSION];
const PROTOCOL_KEY = 'io.modelcontextprotocol/protocolVersion';
const CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities';
const CLIENT_KEY = 'io.modelcontextprotocol/clientInfo';

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

type RequestClassification =
  | { kind: 'legacy' }
  | { kind: 'modern'; clientInfo?: ClientInfo }
  | { kind: 'invalid-envelope'; error: JsonRpcError }
  | { kind: 'unsupported-revision'; error: JsonRpcError };

type ModernRequest = Extract<RequestClassification, { kind: 'modern' }>;

/** Classify each request by its MCP metadata, not by an earlier handshake. */
export function classifyRequest(params: unknown): RequestClassification {
  const meta = record(record(params)?._meta);
  if (!meta || !(PROTOCOL_KEY in meta || CAPABILITIES_KEY in meta || CLIENT_KEY in meta)) return { kind: 'legacy' };
  const revision = meta[PROTOCOL_KEY];
  const client = record(meta[CLIENT_KEY]);
  if (typeof revision !== 'string' || !record(meta[CAPABILITIES_KEY]) ||
      (CLIENT_KEY in meta && (typeof client?.name !== 'string' || typeof client?.version !== 'string'))) {
    return { kind: 'invalid-envelope', error: { code: ErrorCodes.InvalidParams, message: 'Invalid MCP request metadata' } };
  }
  if (revision !== PROTOCOL_VERSION_2026_07_28) {
    return {
      kind: 'unsupported-revision',
      error: { code: -32022, message: 'Unsupported protocol version', data: { requested: revision, supported: SUPPORTED_VERSIONS } },
    };
  }
  return { kind: 'modern', clientInfo: client ? { name: client.name as string, version: client.version as string } : undefined };
}

export function formatStatelessResult(result: object, cacheable = false) {
  return {
    ...result,
    resultType: 'complete',
    _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO },
    ...(cacheable ? { ttlMs: 0, cacheScope: 'private' } : {}),
  };
}

export function discoverResult(instructions: string) {
  return formatStatelessResult({ supportedVersions: SUPPORTED_VERSIONS, capabilities: { tools: {} }, instructions }, true);
}

/** The invalid-params message for {@link toolCallArguments}' null. */
export const TOOL_ARGUMENTS_NOT_OBJECT = 'Tool arguments must be an object';

/**
 * The arguments a `tools/call` passes, or null when they are not an object.
 * A string, number or array there is a malformed request, the client's to
 * fix, so it is answered with a JSON-RPC invalid-params error, as a call that
 * names no tool is, and never run: run, a string made the tool handler throw,
 * which came back as an internal codegraph error to retry (#2981). Exported so
 * the proxy, serving in process while the daemon is unavailable, answers it
 * the same way. No arguments (missing, null or another empty value) are none.
 */
export function toolCallArguments(params: { arguments?: unknown }): Record<string, unknown> | null {
  const args = params.arguments || {};
  return typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : null;
}

/**
 * How long to wait for the client's `roots/list` response before giving up
 * and falling back to the process cwd.
 */
const ROOTS_LIST_TIMEOUT_MS = 5000;

// The prompt hook's request (#3284); defined apart so the hook loads no server code.
export { PROMPT_EXPLORE_METHOD, PROMPT_EXPLORE_BUSY } from './prompt-explore';

/**
 * Convert a file:// URI to a filesystem path. Handles URL encoding and
 * Windows drive letter paths.
 */
function fileUriToPath(uri: string): string {
  try {
    const url = new URL(uri);
    let filePath = decodeURIComponent(url.pathname);
    if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(filePath)) {
      filePath = filePath.slice(1);
    }
    return path.resolve(filePath);
  } catch {
    return uri.replace(/^file:\/\/\/?/, '');
  }
}

/**
 * A client root takes precedence over --path. Only use an eligible project
 * for worktree warnings, including when the proxy serves calls in-process.
 */
export function resolveSessionProject(clientUri?: string, launchPath?: string | null) {
  const explicitPath = clientUri ? fileUriToPath(clientUri) : launchPath;
  const indexed = resolveServerRoot(explicitPath ?? process.cwd()).root !== null;
  // A supplied client root takes precedence even when it has no index.
  // In that case the launch directory cannot describe the client's worktree.
  const worktreeStart = indexed && explicitPath ? explicitPath : clientUri ? null : undefined;
  return { explicitPath, indexed, worktreeStart };
}

/** First usable filesystem path from a `roots/list` result, or null. */
function firstRootPath(result: unknown): string | null {
  if (!result || typeof result !== 'object') return null;
  const roots = (result as { roots?: unknown }).roots;
  if (!Array.isArray(roots) || roots.length === 0) return null;
  const first = roots[0] as { uri?: unknown };
  if (typeof first?.uri !== 'string') return null;
  return fileUriToPath(first.uri);
}

export interface MCPSessionOptions {
  /**
   * Explicit project path from the `--path` CLI flag. When set, the session
   * will not bother asking the client for `roots/list` — we already know
   * where the project lives.
   */
  explicitProjectPath?: string | null;
}

/**
 * One MCP client's view of the server. Created fresh per stdio launch
 * (direct mode) or per socket connection (daemon mode).
 */
export class MCPSession {
  private clientSupportsRoots = false;
  /** From the initialize handshake — attributes usage rollups to the agent host. */
  private clientInfo: ClientInfo | undefined;
  private rootsAttempted = false;
  private resolvePromise: Promise<void> | null = null;
  private explicitProjectPath: string | null;
  /** Kept on this session because other clients can share the same index. */
  private worktreeStart?: string | null;
  /**
   * What `codegraph_explore` has already returned to THIS client, per project
   * (CG-17). Owned by the session, not the engine: the daemon shares one engine
   * (and one ToolHandler, and a pool of worker threads) across every connected
   * client, so state kept over there would blend two agents' histories and let
   * one session's calls suppress source the other has never seen. It dies with
   * the session — a reconnecting client starts clean.
   */
  private readonly exploreSession = new ExploreSessionState();
  /** One-time stale-index warnings already delivered to this MCP client. */
  private readonly indexVersionWarnings = new IndexVersionWarningState();

  constructor(
    private transport: JsonRpcTransport,
    private engine: MCPEngine,
    opts: MCPSessionOptions = {},
  ) {
    this.explicitProjectPath = opts.explicitProjectPath ?? null;
  }

  /**
   * Start handling messages from the transport. Returns immediately — the
   * session lives for as long as the transport is open.
   */
  start(): void {
    this.transport.start(this.handleMessage.bind(this));
  }

  /**
   * Tear down the session. Does NOT touch the engine (the engine may serve
   * other sessions) or call `process.exit` (the daemon decides when to exit).
   */
  stop(): void {
    this.transport.stop();
  }

  /** Underlying transport — exposed for daemon-side close hooks. */
  getTransport(): JsonRpcTransport {
    return this.transport;
  }

  /**
   * This session's explore call history (CG-17). Exposed so tests can assert
   * that two sessions on one daemon keep separate state; nothing in the server
   * reaches for another session's copy.
   */
  getExploreSessionState(): ExploreSessionState {
    return this.exploreSession;
  }

  private async handleMessage(message: JsonRpcRequest | JsonRpcNotification): Promise<void> {
    const isRequest = 'id' in message;
    const classification = classifyRequest(isRequest ? message.params : undefined);
    if ('error' in classification) {
      const { code, message: reason, data } = classification.error;
      if (isRequest) this.transport.sendError(message.id, code, reason, data);
      return;
    }
    const modernRequest = classification.kind === 'modern' ? classification : null;
    const reply = (result: object, cacheable = false): void => {
      if (isRequest) this.transport.sendResult(message.id, modernRequest ? formatStatelessResult(result, cacheable) : result);
    };
    switch (message.method) {
      case 'server/discover':
        if (isRequest && modernRequest) {
          const indexed = resolveServerRoot(this.explicitProjectPath ?? process.cwd()).root !== null;
          this.transport.sendResult(message.id, discoverResult(instructionsForClient(
            indexed ? SERVER_INSTRUCTIONS : SERVER_INSTRUCTIONS_NO_ROOT_INDEX, modernRequest.clientInfo?.name,
          )));
        } else if (isRequest) {
          this.transport.sendError(message.id, ErrorCodes.MethodNotFound, 'Method not found: server/discover');
        }
        break;
      case 'initialize':
        if (isRequest && modernRequest) {
          this.transport.sendError(message.id, ErrorCodes.MethodNotFound, 'Method not found: initialize');
        } else if (isRequest) await this.handleInitialize(message);
        break;
      case 'initialized':
        // Notification that client has finished initialization — no action needed.
        break;
      case 'tools/list':
        if (isRequest) await this.handleToolsList(message, modernRequest);
        break;
      case 'tools/call':
        if (isRequest) await this.handleToolsCall(message, modernRequest);
        break;
      case PROMPT_EXPLORE_METHOD:
        if (isRequest) await this.handlePromptExplore(message as JsonRpcRequest);
        break;
      case 'ping':
        reply({});
        break;
      case 'resources/list':
        // We expose no MCP resources, but some clients (opencode, Codex) probe
        // for them on connect; reply with an empty list instead of a
        // MethodNotFound error that surfaces as a scary `-32601` log line. (#621)
        reply({ resources: [] }, true);
        break;
      case 'resources/templates/list':
        reply({ resourceTemplates: [] }, true);
        break;
      case 'prompts/list':
        // Likewise — no prompts exposed, but answer the probe cleanly. (#621)
        reply({ prompts: [] }, true);
        break;
      default:
        if (isRequest) {
          this.transport.sendError(
            (message as JsonRpcRequest).id,
            ErrorCodes.MethodNotFound,
            `Method not found: ${message.method}`,
          );
        }
    }
  }

  private async handleInitialize(request: JsonRpcRequest): Promise<void> {
    const params = request.params as {
      rootUri?: string;
      workspaceFolders?: Array<{ uri: string; name: string }>;
      capabilities?: { roots?: unknown };
      clientInfo?: { name?: unknown; version?: unknown };
    } | undefined;

    this.clientSupportsRoots = !!params?.capabilities?.roots;
    if (params?.clientInfo) {
      this.clientInfo = {
        name: typeof params.clientInfo.name === 'string' ? params.clientInfo.name : undefined,
        version: typeof params.clientInfo.version === 'string' ? params.clientInfo.version : undefined,
      };
    }

    // Pick the instructions variant by the root's index state — synchronous
    // and bounded (an existsSync walk-up plus, when that misses, the depth- and
    // count-bounded workspace down-scan; no DB open, so the #172 respond-fast
    // contract holds). This is the SAME resolution the engine's doInitialize
    // runs (#1606), so the variant matches what the engine will actually adopt
    // — a workspace whose single indexed sub-project becomes the default gets
    // the full single-project playbook, race-free by construction (both sides
    // compute it independently; no ordering between handshake and engine init
    // is assumed). When the root ISN'T indexed (and nothing was adopted), send
    // the per-project variant (tools are still exposed — see handleToolsList):
    // it tells the agent there is no default project and to pass `projectPath`
    // to any project that has a `.codegraph/`. Gating tool AVAILABILITY on
    // whether `./` is indexed was the #964 bug — it broke monorepos (only
    // sub-projects indexed) and never surfaced the tools after a mid-session
    // `codegraph init`. When no explicit path is known yet (roots/list dance
    // pending), cwd is the best predictor of where the default will resolve.
    // A root in a sensitive folder resolves to null here as in the engine, so
    // that session gets the no-default-project variant too.
    // Keep cwd out of explicitPath so a later roots/list can still win (#196).
    const { explicitPath, indexed, worktreeStart } = resolveSessionProject(
      params?.rootUri || params?.workspaceFolders?.[0]?.uri, this.explicitProjectPath,
    );
    this.worktreeStart = worktreeStart;

    // Respond to the handshake BEFORE doing any heavy init — see issue #172.
    this.transport.sendResult(request.id, {
      protocolVersion: LEGACY_PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
      instructions: instructionsForClient(indexed ? SERVER_INSTRUCTIONS : SERVER_INSTRUCTIONS_NO_ROOT_INDEX, this.clientInfo?.name),
    });

    if (explicitPath) {
      // Kick off engine init in the background. If another session in the
      // same daemon already opened the project, `ensureInitialized` is a
      // ~free no-op — N concurrent clients pay exactly one open.
      this.resolvePromise = this.engine.ensureInitialized(explicitPath);
    }
  }

  private async handleToolsList(request: JsonRpcRequest, modernRequest: ModernRequest | null): Promise<void> {
    if (!modernRequest) await this.retryInitIfNeeded();
    // Always expose the tools — even when the server root has no index. Gating
    // availability on whether `./` is indexed (the old behavior) breaks the
    // monorepo case where only sub-projects carry a `.codegraph/` (the agent
    // saw zero tools and couldn't even reach an indexed sub-project by
    // `projectPath`), and it hides the tools from a session that started before
    // the user ran `codegraph init` (most hosts request the list once, so the
    // freshly-built index never surfaces). #964. The not-indexed case is still
    // safe: a call against an un-indexed path returns SUCCESS-shaped guidance
    // ("pass projectPath / run codegraph init"), never `isError`, so it can't
    // teach the agent to abandon codegraph. `getTools()` returns the default
    // surface even before a project is open. The handler is shared by every
    // client of a daemon; `toolsForClient` copies what it changes (#1267).
    const definitions = modernRequest ? getStaticTools() : this.engine.getToolHandler().getTools();
    const result = { tools: toolsForClient(definitions, (modernRequest ? modernRequest.clientInfo : this.clientInfo)?.name) };
    this.transport.sendResult(request.id, modernRequest ? formatStatelessResult(result, true) : result);
  }

  private async handleToolsCall(request: JsonRpcRequest, modernRequest: ModernRequest | null): Promise<void> {
    const params = request.params as {
      name: string;
      arguments?: Record<string, unknown>;
    };

    if (!params || !params.name) {
      this.transport.sendError(request.id, ErrorCodes.InvalidParams, 'Missing tool name');
      return;
    }

    const toolName = params.name;
    const toolArgs = toolCallArguments(params);
    if (!toolArgs) {
      this.transport.sendError(request.id, ErrorCodes.InvalidParams, TOOL_ARGUMENTS_NOT_OBJECT);
      return;
    }

    const tool = tools.find((t) => t.name === toolName);
    if (!tool) {
      this.transport.sendError(
        request.id,
        ErrorCodes.InvalidParams,
        `Unknown tool: ${toolName}`,
      );
      return;
    }

    if (process.env.CODEGRAPH_MCP_DEBUG) process.stderr.write(`[mcp-debug] toolsCall ${toolName} id=${String(request.id)} pre-init\n`);
    // Before any init or dispatch, so a direct session's liveness watchdog
    // covers this call from its start (#3250). Optional: an engine stand-in
    // that predates the hook still serves calls.
    this.engine.noteToolCall?.();
    let dispatchArgs = toolArgs;
    if (modernRequest) {
      // An earlier legacy handshake can set the engine's default. Bind modern
      // calls to the launch workspace unless the request supplies a project.
      if (toolArgs.projectPath == null || toolArgs.projectPath === '') {
        const launchPath = this.explicitProjectPath ?? process.cwd();
        const projectPath = resolveServerRoot(launchPath).root ?? launchPath;
        await this.engine.ensureInitialized(projectPath);
        dispatchArgs = { ...toolArgs, projectPath };
      }
    } else {
      await this.retryInitIfNeeded();
    }

    if (process.env.CODEGRAPH_MCP_DEBUG) process.stderr.write(`[mcp-debug] toolsCall ${toolName} id=${String(request.id)} dispatch\n`);
    const result = await this.engine.getToolHandler().execute(
      toolName,
      dispatchArgs,
      modernRequest ? undefined : this.exploreSession,
      modernRequest ? undefined : this.indexVersionWarnings,
      { worktreeStart: modernRequest ? this.explicitProjectPath ?? undefined : this.worktreeStart },
    );
    if (process.env.CODEGRAPH_MCP_DEBUG) process.stderr.write(`[mcp-debug] toolsCall ${toolName} id=${String(request.id)} done\n`);
    this.transport.sendResult(request.id, modernRequest ? formatStatelessResult(result) : result);
    // After the reply is on the wire — telemetry must never delay a tool
    // response (in-memory increment only; see src/telemetry).
    getTelemetry().recordUsage('mcp_tool', toolName, !result.isError, modernRequest ? modernRequest.clientInfo : this.clientInfo);
  }

  private async handlePromptExplore(request: JsonRpcRequest): Promise<void> {
    const query = (request.params as { query?: unknown } | undefined)?.query;
    if (typeof query !== 'string') {
      this.transport.sendError(request.id, ErrorCodes.InvalidParams, 'Missing query');
      return;
    }
    await this.retryInitIfNeeded();
    // Start now or say busy: the hook has its own explore to fall back on, so
    // it should never wait behind the catch-up, a queue of agent calls or a
    // daemon on its way out, nor inject what such a wait answers with.
    const result = await this.engine.getToolHandler().execute('codegraph_explore', { query }, undefined, undefined, { startNow: true });
    this.transport.sendResult(request.id, result === NOT_STARTED ? PROMPT_EXPLORE_BUSY : result);
  }

  /**
   * Lazy default-project resolution. Three layers:
   *   1. await the in-flight init kicked off from `handleInitialize` (if any);
   *   2. if still uninitialized and we never asked the client for its roots,
   *      do so now (one-shot); fall back to cwd if the client lacks roots;
   *   3. last-resort: re-walk from the best candidate — picks up projects
   *      that were `codegraph init`'d *after* the server started.
   */
  private async retryInitIfNeeded(): Promise<void> {
    if (this.resolvePromise) {
      try { await this.resolvePromise; } catch { /* fall through to retry */ }
      this.resolvePromise = null;
    }

    if (this.engine.hasDefaultCodeGraph()) return;

    const hint = this.explicitProjectPath ?? this.engine.getProjectPath();
    if (!hint && !this.rootsAttempted) {
      this.rootsAttempted = true;
      this.resolvePromise = this.clientSupportsRoots
        ? this.initFromRoots()
        : this.engine.ensureInitialized(process.cwd());
      try { await this.resolvePromise; } catch { /* fall through */ }
      this.resolvePromise = null;
      if (this.engine.hasDefaultCodeGraph()) return;
    }

    // Last resort: walk from the best candidate (sync open). Picks up
    // projects that appeared after the server started.
    const candidate = hint ?? process.cwd();
    this.engine.retryInitializeSync(candidate);
  }

  /**
   * Ask the client for its workspace root via `roots/list` and open the
   * first one. Falls back to `process.cwd()` on timeout or empty answer.
   */
  private async initFromRoots(): Promise<void> {
    let target = process.cwd();
    try {
      const result = await this.transport.request('roots/list', undefined, ROOTS_LIST_TIMEOUT_MS);
      const rootPath = firstRootPath(result);
      if (rootPath) {
        target = rootPath;
      } else {
        process.stderr.write('[CodeGraph MCP] Client returned no workspace roots; falling back to process cwd.\n');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[CodeGraph MCP] roots/list request failed (${msg}); falling back to process cwd.\n`);
    }
    await this.engine.ensureInitialized(target);
  }
}
