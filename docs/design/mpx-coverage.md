# Tracing Mpx events

CodeGraph indexes `.mpx` files by default. A symbol lookup takes you to the
JavaScript or TypeScript method in the original file. To find which page
handles an event from that method, include the file and method in
`codegraph explore`. Use `codegraph mpx` for a JSON result that distinguishes
build profiles and individual uses of a component.

## Follow a tap from a component to a page

Run this example in an empty directory with CodeGraph on your path. It only
needs source files. CodeGraph reads the registration and scripts without
running the app.

```sh
cat > tray.mpx <<'MPX'
<template><button bindtap="pick">Pick</button></template>
<script>
Component({ methods: { pick() { this.triggerEvent('choose') } } })
</script>
MPX

cat > garden.mpx <<'MPX'
<template><tray bind:choose="plant"/></template>
<script>Page({ plant() {} })</script>
<json>{ "usingComponents": { "tray": "./tray" } }</json>
MPX

codegraph init -y --local-only
codegraph explore "tray.mpx pick"
codegraph mpx 'tray.mpx#pick' --to 'garden.mpx#plant'
codegraph mpx 'garden.mpx#plant' --direction in
```

The button calls `pick`. Its `choose` event reaches `plant` through the
listener on the `tray` tag in `garden.mpx`. Look for the two methods in
the forward query's `path`. The reverse query starts at `plant` and walks
incoming edges. Each edge keeps its original `src`, `dst` and source site.

To try a different handler, change both occurrences of `plant` in
`garden.mpx`, run `codegraph sync` and repeat the lookup with the new name.

## Choose a build and a binding

```sh
codegraph mpx --diagnostics
codegraph mpx pick --search
codegraph mpx 'tray.mpx#pick' --scope 0 --direction both --depth 6
```

- `--diagnostics` lists profiles and reports unresolved inputs. Each
  `scope` is the zero-based number of a profile in this index.
- `--search` matches part of a name. An exact name can also return several
  candidates when multiple files, builds or component instances match.
  Pass one candidate's `traceKey` as the symbol to follow that binding.
  After a new index is published, select the key again.
- The default traversal follows `calls`, `binds`, `emits` and `listens`.
  Use `--kinds reads,writes,uses` for specific relations or `--kinds '*'`
  for production relations. To include candidate or test edges, request
  their kinds explicitly. Check `truncated` and `reasons` before drawing
  conclusions from a partial result.
- `--file` and `--language` restrict candidates and source excerpts. A
  path can still pass through another file. `--max-chars` limits only the
  excerpts.

CodeGraph can infer static build settings and falls back to `wx` and
`test`. To select an entry and its build conditions explicitly, put a
non-empty array in `.codegraph-mpx.json` at the project root. For example,
in an app whose entry is `src/app.mpx`, use the following profile and run
`codegraph sync`.

```json
[
  { "mode": "wx", "env": "test", "entry": "src/app.mpx", "defines": { "FEATURE": true } }
]
```

Every profile needs `mode` and `env`. An explicit `entry` limits the analysis
to statically discoverable paths from that entry. Use
`codegraph mpx --page src/home.mpx --scope 0` with an indexed page path to
inspect possible requests. Computed destinations, dynamic registrations
and missing build settings can leave gaps. A static path can show possible
execution. Confirm the branch taken on a device at runtime.

## Which query to use

- `codegraph callers` and `codegraph callees` use the
  [general graph](framework-coverage.md#5-mpx--static-page-entries-and-template-bindings).
  For an exact file and method, `explore`, `node` and `impact` can also show
  a short Mpx section. The section can be omitted when the source has
  changed, the selection is ambiguous or the answer has too little room.
  Use `codegraph mpx` for the underlying profile and binding data.
- In the library, use `cg.mpx({ symbol: 'tray.mpx#pick', direction: 'in' })`.
  For a local Git revision use `cg.mpxRevision(options)` or the CLI's
  `--revision <ref>`. Add `--compare <ref>` for a baseline and check
  `impact.comparable` before interpreting changes.
- The MCP server lists `codegraph_explore` by default. Set
  `CODEGRAPH_MCP_TOOLS=explore,mpx` when starting the server to also list
  `codegraph_mpx`. Its input uses the library's option names and it is
  read-only.
- **`--rename-to` edits source.** The CLI can rename a verified private
  JS or TS function given its current trace key. It then syncs the index.
  If the file changed but the refresh failed, fix the indexing problem
  and run `codegraph sync`.
