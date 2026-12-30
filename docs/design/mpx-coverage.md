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
Call sites in external templates point to the template file. Two templates
can have a handler at the same line and column and still appear separately.
Repeated lifecycle registrations keep the hook name and their own locations.
A watcher that might run after a state change and a component placeholder
appear as references. Neither establishes a direct call.
If multiple tags use a component, a call selecting a specific instance can
lead directly to that instance's listener. The shared method alone cannot
identify the instance. Links that disagree across builds or mounts of the
same declaration may be omitted. Run `codegraph sync` after changing inputs.

## Build conditions

CodeGraph reads static settings from the project's Mpx, Vue or webpack
configuration without executing it. It does not assume a platform or an
environment. For example, when both `card.mpx` and `card.ios.mpx` exist,
an unknown platform can leave the component target unresolved. You can
still look up declarations in the individual files.

For framework calls in inline scripts, CodeGraph can also use static build
conditions to rule out inactive branches. Ordinary JavaScript and TypeScript
calls, including those in external scripts, follow normal script resolution.
An explicit project exclusion takes precedence over automatic discovery of
build settings. Changes to external templates show up in `codegraph status`
and are picked up by `codegraph sync`.

A local `file:` directory dependency can resolve when its package manifest
is visible in the project and the package name matches the dependency.

Computed destinations and dynamic registrations may also leave gaps.
A static path describes possible execution. Confirm the branch taken on a
device at runtime. An outgoing request links to a matching route in the
index only when CodeGraph can identify a local target.
