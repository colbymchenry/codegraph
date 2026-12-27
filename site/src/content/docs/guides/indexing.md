---
title: Indexing a Project
description: Full index, incremental sync, and the file watcher.
---

## Initialize and index

```bash
cd your-project
codegraph init      # creates .codegraph/ and builds the full graph — one step
```

`codegraph init` creates the local `.codegraph/` directory and builds the full graph in the same step — one command, done. There's no separate index step to run afterward, and from here the graph [stays fresh automatically](#stay-fresh-automatically).

## Keep the index outside the project

By default the index lives in `.codegraph/` inside the project. You can keep it outside instead, for a tree that has to stay clean or is read-only.

```bash
codegraph init --external                # in your local data folder
codegraph init --index-dir ~/cg-indexes  # in a folder of its own under one you choose
```

| Platform | `--external` puts it under |
|----------|----------------------------|
| Linux | `~/.local/share/codegraph/indexes/` (or `$XDG_DATA_HOME/codegraph/indexes/`) |
| macOS | `~/Library/Application Support/codegraph/indexes/` |
| Windows | `%LOCALAPPDATA%\codegraph-data\indexes\` |

You say this once. Every command, the MCP server and the prompt hook find the index on their own, with no flag or environment variable, and `codegraph status` shows the folder. CodeGraph notes where each one is under `~/.codegraph/indexes/`, so a tool running as another user, or with another home folder, doesn't see it.

Where the file watcher is off (a WSL `/mnt` drive, `CODEGRAPH_NO_WATCH`), plain `init` offers git hooks that sync the index; `init --external`, `--index-dir`, and `init` on a project whose index is already outside don't install them unless you choose them, so `-y` writes nothing into the project.

### Move, relink and list

```bash
codegraph move --external            # or --index-dir <dir>; --internal brings it back
codegraph relink <old path or folder> # after you move or rename the project
codegraph indexes                    # every external index, its size and state
codegraph indexes --prune            # offer to remove those whose project is gone
```

- `move` doesn't index again. It asks first (`-y` skips the question) and stops the project's background server.
- `move` doesn't go from one external folder straight to another, also while an index inside the project hides the registered one. Move the index in, then out: `codegraph move --internal`, then `codegraph move --index-dir <dir>`. `codegraph uninit` instead removes the project's index.
- If a move is interrupted, CodeGraph still finds a working index. Run the same `move` again to finish: it copies again from the index in use, or clears the copy that is no longer in use. If it says the index is already there, the move was complete.
- On a WSL `/mnt` drive, `move --external` and `--index-dir` don't take an index out of `.codegraph`: it may be the one CodeGraph on Windows uses, and locks don't hold between the two. Run `codegraph init --external` (or `--index-dir <dir>`) instead, which builds an index for WSL outside the project and leaves `.codegraph/`, saved trails included, to Windows. An index in `.codegraph-wsl`, WSL's own folder, moves as on any other drive. With `CODEGRAPH_DIR=.codegraph` set there, every `move` is refused until you unset it.
- If the project has an index inside and an older external one registered, `move --external` (or `--index-dir` naming the same parent folder) replaces the older one and `move --internal` removes it. The question it asks says what happens to the older one.
- The older index's saved trails are added to the index you keep. If both have the same trail, the version of the index in use is kept and the other is dropped. The same holds when you finish an interrupted `move`, so a trail you delete between the interruption and the second run can come back.
- If the registered folder is missing, `move` refuses to run in any direction. Mount its drive. The message says what else you can do: with the index outside the project, `codegraph init` creates it again there and `codegraph uninit` removes the registration; with an index inside the project, it names the registration file to delete.
- `move` refuses an index that is still being built or whose last run did not finish. Run `codegraph index` first.
- Run `relink` in the project's new place, then `codegraph sync`. If the folder name is unchanged, CodeGraph's "not initialized" message gives you the command. A different project put at the old path picks up the old index, and its next sync brings it up to date with the new files. After a `relink`, the folder still carries the old path's name, so `init --external` in a new project at that path refuses it: choose another place with `--index-dir`.
- If you gave the project folder a new name, there is no such hint. Run `codegraph indexes` to find the old index, listed as `project missing`, then `codegraph relink` with the project path or index folder it shows.
- `--prune` asks about each index (`-y` answers yes), and nothing is ever removed on its own. It also offers registrations whose project and index folder are both gone. A project on a drive that isn't mounted looks gone, so read the path before you agree.

### What `codegraph indexes` shows

| State | Meaning |
|-------|---------|
| `ok` | The project and its index are both there |
| `project missing` | The project folder is gone, or its drive isn't mounted; `--prune` offers to remove the index |
| `folder missing` | The index folder is gone, or its drive isn't mounted |
| `project and folder missing` | Both are gone; `--prune` offers to remove the registration |
| `no database` | The folder is there, but holds no CodeGraph index |
| `shadowed` | An index inside the project is used instead; an interrupted `move` can leave this |
| `corrupt record` | The file that says where the index is can't be used |
| `unreadable` | The project or the index folder can't be read |

### Removing it

`codegraph uninit` deletes the files CodeGraph created in the index folder, saved trails included, then the folder if nothing else is in it. Anything else stays and is named, for an index inside the project too. While a server or command that writes to the index is running, `uninit` removes nothing: close it (a connected agent session, or the background server from `codegraph daemon`) and run it again.

- A project with both an index inside and a registered external one loses both. The question it asks first names both folders.
- If the external folder is gone for good, or holds neither this project's marker file nor an index, `uninit` offers to remove just its registration and touches nothing in the folder.
- If that folder holds an index but its marker file does not name this project, `uninit` and `move` leave both folder and registration and say how to resolve it: write the project's path into the marker file, or delete the registration file. If the registration file can't be read, they and `relink` stop and name it, even with an index inside the project.
- If `uninit` removes the index inside but has to keep the registration (the external folder can't be reached, or holds an index not marked as this project's), it says the project is still registered with that folder and how to end that. It exits 0, as when it keeps files CodeGraph didn't create.
- From a folder without a CodeGraph index of its own, `uninit` acts on the nearest indexed project above, and stops if an index may be being built in between. An external folder that still carries this project's marker file counts as its index: running `uninit` again finishes a removal that was interrupted.
- After an interrupted `move`, `uninit` removes CodeGraph's files both in the project and in the registered external folder, whichever index is in use.

`codegraph uninstall` removes CodeGraph from your agents and leaves every index in place.

### Good to know

- An index inside the project wins over an external one, except a `.codegraph/` on a WSL `/mnt` drive (below). Once an index that appeared inside has finished indexing, or was left partly indexed with nothing still building it, the background server exits (a server that is already running ignores one with nothing indexed yet; commands and new sessions use the index inside at once), and a connected session or the next one you open starts a new server that uses it.
- If the external folder is missing, CodeGraph says so instead of using another index; `codegraph init` creates it there again.
- If the external folder can't be looked into (no permission, a dead mount, a file in its place), or the registration file can't be read, commands and your agent's CodeGraph tools name it and say what to do. They don't answer from a project above. An unreadable folder of registration files doesn't stop the search: it says nothing about this project.
- `init --external` and `--index-dir` don't take over a folder that holds a database without CodeGraph's marker file.
- If the project folder holds no source files while its external index still lists some, `codegraph sync` and automatic syncs stop instead of emptying the index. The folder may not be mounted, or it may be a repository with only `.git` left. If you did delete all the sources, run `codegraph index`.
- An older CodeGraph doesn't see an external index. It reports the project as not initialized, and if you run `init` with it, the index it makes inside the project wins from then on.
- CodeGraph warns when the folder you chose is on a network or virtual file system (checked on Linux and Windows).
- Under WSL, an external index of a project on a Windows drive is used even if Windows CodeGraph has its own `.codegraph/` there, and `codegraph init --external` builds one beside it.

## Full vs. incremental

```bash
codegraph index   # full rebuild of the whole project
codegraph sync    # incremental — only changed files
```

`sync` is fast because it only reparses what changed — it's what the file watcher runs for you on every edit (see [Stay fresh automatically](#stay-fresh-automatically)). You rarely need to run it by hand.

## After an upgrade

A new CodeGraph release often reads code better than the last, and an index built by the older engine misses what the new one adds. `codegraph upgrade` reminds you to rebuild, and `codegraph status` tells you when an index predates the engine you're running, naming the version that built it. Your agent is told too: in each session, the first answer CodeGraph gives it for such a project opens with a one-time warning like this one:

```
⚠️ This project's CodeGraph index predates the running extraction engine. It was built
with CodeGraph v1.6.3 (extraction 28); the running engine is CodeGraph v1.6.4 (extraction 29).
Answers can miss symbols and relationships this engine adds. Indexing is the user's decision:
they can run `codegraph index` in the project to rebuild it.
```

Run `codegraph index` to rebuild. Only a full index picks up the new engine's improvements: `sync` leaves files that didn't change as the older engine read them, and says so when it finishes.

## Stay fresh automatically

**You don't need to run `codegraph sync` by hand during an agent session.** When your agent (Claude Code, Cursor, Codex, opencode, Hermes, Gemini, Antigravity, Kiro, GitHub Copilot, IBM Bob, Factory Droid, Windsurf, Qwen Code, DeepSeek Harness, Grok Build, Kimi Code, Qoder CLI, Pi) launches `codegraph serve --mcp`, three layers cooperate to keep the index in step with your code — and to never give the agent a quiet wrong answer in the small window between an edit and the next sync.

### 1. File watcher with debounced auto-sync (always on)

`serve --mcp` spins up a native file watcher (FSEvents on macOS, inotify on Linux, ReadDirectoryChangesW on Windows) over the project root. Every source-file create / modify / delete is captured. A lone save, or a pair like a file and its test, syncs after 300ms of quiet; a bigger burst waits the full debounce, 2000ms by default, so it lands as a single sync.

```
agent writes src/Widget.ts
  → watcher fires (event delivery: typically <100ms)
  → 300ms quiet window (a burst of more files waits the 2000ms debounce)
  → sync runs; Widget.ts's nodes + edges are in the index
  → next agent query sees it
```

**Tunable**: `CODEGRAPH_WATCH_DEBOUNCE_MS` overrides the default 2000ms, clamped to `[100ms, 60s]`. Useful when a build step or formatter writes many files in a tight burst — bump it to `5000` or `10000` so the watcher coalesces them into one sync.

**Tunable for large projects**: some of the graph's links are rebuilt across the whole project rather than file by file — the hops through callbacks, events and other dynamic dispatch that static parsing can't see. On a large TypeScript or Vue repository nearly every sync rebuilds them. `CODEGRAPH_SYNTH_MIN_INTERVAL_MS` sets the least time, in milliseconds, between two of those rebuilds in a running server: from `1000` (one second) to `86400000` (24 hours). A rebuild that comes due sooner is put off, not dropped: a later sync runs it once the interval is up, or a timer does if no edit follows. A full `codegraph index` is never held back. Unset, or outside that range, every sync rebuilds them as before. The cost: until a put-off rebuild runs, those callback and event links can be up to the interval behind your code, and tool output doesn't say so.

### 2. Per-file staleness banner — covers the debounce window

The watcher debounce introduces a small window (under a second for a lone save, about 2s for a burst) where a freshly-edited file is on disk but not yet in the index. CodeGraph closes that window with a per-file staleness banner: if any MCP tool response would reference a file that's currently pending re-index, the response prepends a `⚠️` banner naming the stale file:

```
⚠️ Some files referenced below were edited since the last index sync —
their codegraph entries may be stale:
  - src/Widget.ts (edited 800ms ago, pending sync)
For accurate content of those specific files, Read them directly.
The rest of this response is fresh.

## Code Context
…
```

Agents read this and follow up with a direct `Read` on the named file — validated end-to-end with Claude Code, where the agent literally says "Reading the file directly for the live content" before opening it. So even during the 2-second debounce window, the agent never gets a silent wrong answer.

Pending files **not** referenced by the response surface as a small footer instead (`(Note: N file(s) elsewhere in this project are pending index sync but were not referenced above: …)`). Either way, the signal is explicit.

### 3. Connect-time catch-up — covers gaps when the MCP server wasn't running

When your editor / agent (re)connects to the MCP server, codegraph runs a fast filesystem-based reconciliation (a `(size, mtime)` stat pre-filter, then a content hash on the rest) before answering the first query. So files changed while no MCP server was running — a `git pull` from the terminal, an edit from another editor, an agent that finished and exited — are caught up automatically on the next session's first tool call.

### Verify what the watcher sees

`codegraph_status` exposes the pending set first-class — useful for an agent asking "is the index caught up?" in one call. It also shows which CodeGraph built the index and which one is running, so the agent can see when an index predates the engine ([After an upgrade](#after-an-upgrade)):

```
codegraph_status →
  **CodeGraph Status**
  …
  **Index built with:** CodeGraph v1.6.4 (extraction 29)
  **Running CodeGraph:** v1.6.4 (extraction 29)
  **Re-index recommended:** no
  …
  **Pending sync:**
  - src/Widget.ts (edited 1200ms ago, pending sync)
```

If **Pending sync:** isn't in the response, nothing is in flight.

### When manual `codegraph sync` makes sense

Almost never. The edge cases:

- **The watcher is disabled.** Sandboxes that block local fs watchers, or you've set `CODEGRAPH_NO_DAEMON=1` to opt out of the shared daemon. In those cases `codegraph sync` is the manual fallback.
- **Pre-flight before a CI run.** If you're scripting against the index outside an agent session, a single `codegraph sync` at the start of the script guarantees the index reflects the current working tree.

Otherwise: just use it. The watcher + banner + connect-sync covers the AI-assisted workflow end-to-end. If you're seeing files genuinely missed after the debounce window has passed, that's a bug — please file an issue with a reproduction.

> See the v0.9.5 release notes for the [staleness banner (#403)](https://github.com/colbymchenry/codegraph/releases/tag/v0.9.5) and the connect-time catch-up (#414); both shipped together.

## Check status

```bash
codegraph status
```

Reports node/edge/file counts, the active SQLite backend, and the journal mode. It also says when something needs attention: indexed files that are missing their symbols, named with what to run; a language none of whose files yielded a symbol; a `codegraph index` rebuilding the project in another process, which makes the numbers a snapshot of the rebuild; or an index built by an older CodeGraph. See the [CLI reference](/codegraph/reference/cli/#status) for the details and `--strict`. In an agent session, the MCP-side `codegraph_status` additionally surfaces the **Pending sync:** block described above.

## What gets indexed

Every file whose extension maps to a [supported language](/codegraph/reference/languages/), minus dependency/build directories excluded by default (`node_modules`, `vendor`, `dist`, …), anything your `.gitignore` excludes, and files over 1 MB. See [Configuration](/codegraph/getting-started/configuration/).
