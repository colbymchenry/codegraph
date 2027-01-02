# Stable symbol keys

A node's id is a hash of its file, kind, name and **line**. That is what the graph needs inside one index, and it is no use to anything that remembers a symbol outside it. Add a line above a function and its id changes. Worse, the old id can become another symbol's: put one line above two one-line methods of the same name and the first takes the id the second had.

So each symbol also has:

- a **stable key**, which an edit elsewhere in the file leaves alone;
- a **source hash**, which tells a symbol that only moved from one that changed.

Ids are unchanged. The code is `src/db/symbol-keys.ts`.

## The key

```text
<file path>#<kind>:<name>          src/store.ts#method:Store::save
<file path>#<kind>:<name>~<n>      src/store.ts#method:Store::get~2
```

The name is the qualified name, with four differences:

| Case | Key | Why |
|---|---|---|
| A Rust method, type or constant in `impl Trait for Type` | `<Failure as From<Code>>::from` | Two blocks for one type give their methods one qualified name: `From<A>` and `From<B>`, or `Display` and `Debug`. The impl block's own parameters are written `_`, so renaming one changes nothing. |
| An anonymous class (`<Runnable$anon@12>`) | `<Runnable$anon>` | The `12` is its line. |
| A route or component qualified by its file | `GET:/users` | The path is already in front, so what follows `#` never depends on it. |
| A file | its base name | The same. |

It is readable on purpose. A saved key whose symbol is gone still says what the symbol was and where.

### Several symbols with one name

Overloads, the getter and setter of a property, same-named helpers in different test blocks, `#[cfg]` variants: nothing in the source names these apart, so they are numbered in source order. The first has no suffix, and the rest are `~2`, `~3` and so on. **When one is added or removed, the ones after it are renumbered.** Delete the first of three overloads and its key now names what was the second.

That can't be avoided without remembering the earlier index, and then a sync and a fresh index would disagree. It can be seen, though. Each of these symbols, the first included, carries a `keyOrdinal`. If a key was saved with one, compare the source hash before trusting it. A symbol without a `keyOrdinal` is the only one of its name.

### What changes a key

- Renaming the symbol, or something it is nested in, or changing its kind.
- Renaming or moving the file. Everything after the `#` stays, and so do the hashes, so the symbols can be matched up.
- Changing which trait an `impl` is for, its type arguments included. `impl Service<R>` becoming `impl Service<Request<R>>` is another trait.

An anonymous function has a node only when it is bound to a name, and has that name. A Rust `impl` for a type with no single name (a tuple, a slice) gives its methods no scope, so the trait isn't in their key and they are numbered. A field that search finds inside an object literal without a node of its own has no key.

## The source hash

The first 16 hex digits of the SHA-256 of the symbol's text, as UTF-8, with `\r\n` read as `\n`. The text runs from the node's start to its end as the index has them, so:

- a class's hash changes when one of its methods does;
- a comment, attribute or decorator outside the node's range is not in it;
- a route covers the call that registers it up to its path, or its whole line.

A key from a properties or YAML file has no hash. Its text is `key = value`, the value may be a secret, and the hash of a short secret can be guessed.

## Where they come from

`symbolKeyRows(nodes, content)` works both out of one file's nodes and its text. It uses nothing else: no edges, which depend on other files, and nothing the index held before. Everything that writes nodes calls it, whichever engine extracted them: the store worker of a fresh index, a sync's re-store of a changed file, and the pass that adds routes written across files. That is why a sync gives the keys a fresh index gives.

The trait of an `impl` is read from the text for the same reason. The graph has an `implements` edge only when the type is in the same file, and has no node for the block.

## In the database

`nodes` stores only what can't be derived: `key_name` (when it isn't the qualified name), `key_ordinal` and `source_hash`. The `symbol_keys` view puts the key together:

```sql
SELECT stable_key, key_ordinal, source_hash FROM symbol_keys WHERE node_id = ?;
SELECT node_id FROM symbol_keys WHERE file_path = ? AND stable_key = ?;
```

There is no index on `stable_key`, so give the file path as well, which is the part before the `#`. Without it, SQLite reads every node.

Migration v18 adds the columns, the view and a partial index of the symbols that have no key, and touches no row. Each sync gives those symbols theirs from the files on disk, without parsing them. Usually there are none. There are after an upgrade, and when a server that was not restarted since, and so still runs the older version, writes to the index. Until then the view leaves those symbols out, so a symbol has no key rather than a wrong one. A file whose text is no longer what was indexed waits for the sync that re-indexes it.

## Using them

- Library: `getSymbolKeys(ids)`, `getNodeByStableKey(key)`, and every method that takes a node id takes a key. `symbolKeysPending()` says that some symbols still wait for a sync to give them one.
- CLI: `--keys` with `--json` adds `stableKey`, `sourceHash` and `keyOrdinal` to each symbol in the answers of `query`, `callers`, `callees`, `impact` and `implementations`. Without it the answer is as it was: most readers don't need them, and they make it about a quarter longer. Those commands, except `query`, and `node` take a key in place of a name.
- The MCP tools take one too, but never print one. An agent pays for every character of an answer.
