# Tracing Mpx events

CodeGraph indexes `.mpx` files by default. A symbol lookup takes you to the
JavaScript or TypeScript method in the original file. Use `callees` to find the page handler and `callers` to trace the event back.
The same graph powers `codegraph_explore` over MCP.
Existing indexes need a rebuild with `codegraph index` to include Mpx files.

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
codegraph query pick
codegraph callees pick
codegraph callers plant
codegraph explore "pick plant"
codegraph node pick --file tray.mpx
codegraph impact plant --json
```

The button calls `pick`. Its `choose` event reaches `plant` through the
listener on the `tray` tag in `garden.mpx`. Look for `plant` among the
callees of `pick`, and `pick` among the callers of `plant`. The flow in
`explore` identifies the event and its registration site. Changing `plant`
affects `pick` in `tray.mpx`.

To try a different handler, change both occurrences of `plant` in
`garden.mpx`, run `codegraph sync` and repeat the lookup with the new name.

## How to read the results

The [general graph](framework-coverage.md#5-mpx--static-page-entries-and-template-bindings)
uses source locations, including the JS or TS file for external scripts.
If multiple tags use a component, a call selecting a specific instance can
lead directly to that instance's listener. The shared method alone cannot
identify the instance. Links that disagree across builds or mounts of the
same declaration may be omitted. Run `codegraph sync` after changing inputs.

## Build profiles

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
to statically discoverable paths from that entry. Computed destinations, dynamic registrations and missing
build settings can leave gaps. A static path describes possible execution.
Confirm the branch taken on a device at runtime.
