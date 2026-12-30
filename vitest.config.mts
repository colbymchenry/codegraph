import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vitest/config';
import { WASM_RUNTIME_FLAGS } from './src/extraction/wasm-runtime-flags';

/**
 * The F# suites, by file name. They index generated solutions on every core,
 * so they run once the engine's suites are done: none of those is timed
 * beside them.
 */
const FSHARP_SUITES = 'fsharp-*|large-file-fsharp';

// A lazy `require` of a `.ts` file can't run under vitest's module
// transform: see src/lazy-engine.ts.
const EAGER_ENGINE = [
  {
    find: /^\.\/lazy-engine$/,
    replacement: fileURLToPath(new URL('./__tests__/lazy-engine-eager.ts', import.meta.url)),
  },
  {
    find: /^\.\/lazy-frameworks$/,
    replacement: fileURLToPath(new URL('./__tests__/lazy-frameworks-eager.ts', import.meta.url)),
  },
];

/**
 * One process, three Vitest projects. The engine stays in Node; the UI package
 * test alone gets Svelte compilation, jsdom and browser resolution conditions;
 * the F# suites are the engine's, run after the other two.
 */
export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['__tests__/**/*.test.ts'],
    // Suites that spawn the built CLI need a current dist/ (#1879), and the end
    // of the run removes any home sandbox its own test file could not.
    globalSetup: ['./__tests__/global-setup-dist.ts', './__tests__/global-setup-home-sandbox.ts'],
    // A throwaway home dir (and git global config) per test file, so nothing
    // the suite runs can write to the developer's real one (#2275).
    setupFiles: ['./__tests__/setup-home-sandbox.ts'],
    /**
     * Since Vitest 3 a synchronous test or hook fails when it outlasts its
     * timeout. Under Vitest 2 the timer could not fire until the body had
     * returned, so a body blocked in `spawnSync` never timed out at all. Hundreds
     * of tests here block on the built CLI, and on a loaded machine the 5 s and
     * 10 s defaults would turn them into flakes.
     */
    testTimeout: 30_000,
    hookTimeout: 60_000,
    /**
     * Several MCP integration tests (mcp-daemon, mcp-initialize, mcp-ppid-watchdog,
     * mcp-roots) spawn `dist/bin/codegraph.js serve --mcp` with `process.execPath`
     * and rely on the child inheriting `process.env`. On a Node >= 25 dev machine
     * the CLI's hard-block (src/bin/codegraph.ts) would otherwise exit the child
     * before it ever responds, so every spawn-based test times out — see #478.
     *
     * Setting the override here keeps the CLI's runtime guard intact for end
     * users (it's still enforced when `codegraph` is invoked directly) while
     * letting the test suite run on whatever Node the contributor happens to
     * have installed. CI on Node 22/23 is unaffected — the guard doesn't fire
     * there, so the variable is a no-op.
     */
    env: {
      CODEGRAPH_ALLOW_UNSAFE_NODE: '1',
      /**
       * The suite spawns real CLI/MCP processes; without this they would write
       * telemetry state into the contributor's real ~/.codegraph and count test
       * tool calls as real usage. The telemetry unit tests are unaffected —
       * they inject their own `env` via the Telemetry constructor.
       */
      CODEGRAPH_TELEMETRY: '0',
    },
    /**
     * The same V8 flags every real launch path passes (the bundled launcher,
     * the CLI's self re-exec, refresh-launcher): keep tree-sitter grammar
     * compilation on the Liftoff baseline tier. Without them a pool worker
     * runs the grammars on the turboshaft optimizing tier, and once enough
     * parses have warmed a grammar function up, its background tier-up job
     * exhausts a compiler Zone and aborts the worker — `Fatal process out of
     * memory: Zone`, surfaced by vitest only as "Worker exited unexpectedly"
     * with the rest of the file's tests silently unrun (#1779, #1883; the
     * product-side story is in wasm-runtime-flags.ts, #293/#298). V8 flags are
     * process-global, so the parse worker threads a test spawns are covered
     * too. Vitest 4 reads `test.execArgv`; the 2.x `poolOptions.forks.execArgv`
     * is silently ignored here. The engine project inherits it via `extends`.
     */
    execArgv: [...WASM_RUNTIME_FLAGS],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
    },
    projects: [
      {
        extends: true,
        test: {
          name: 'engine',
          include: ['__tests__/**/*.test.ts'],
          alias: EAGER_ENGINE,
          exclude: ['**/node_modules/**', '**/dist/**', '__tests__/ui-package.test.ts', `__tests__/@(${FSHARP_SUITES}).test.ts`],
        },
      },
      {
        // `extends` adds the base's `include` to a project's own, so this one
        // says what it leaves out: every suite that is not an F# one.
        extends: true,
        test: {
          name: 'fsharp',
          alias: EAGER_ENGINE,
          exclude: ['**/node_modules/**', '**/dist/**', '__tests__/*/**', `__tests__/!(${FSHARP_SUITES}).test.ts`],
          sequence: { groupOrder: 1 },
        },
      },
      {
        // Browser package resolution must not leak into the engine project:
        // web-tree-sitter and other dual packages would resolve differently.
        // And no `extends`: a project that extends takes the base's `include`
        // too, so every engine suite would run a second time inside jsdom.
        extends: false,
        plugins: [svelte({ configFile: 'ui/svelte.config.js' })],
        resolve: { conditions: ['browser'] },
        test: {
          name: 'ui',
          globals: true,
          include: ['__tests__/ui-package.test.ts'],
          environment: 'jsdom',
          server: {
            deps: {
              // @xyflow/svelte ships source .svelte files that Node cannot load.
              inline: [/@xyflow\/svelte/],
            },
          },
        },
      },
    ],
  },
});
