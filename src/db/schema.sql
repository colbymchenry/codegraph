-- CodeGraph SQLite Schema
-- Version 1

-- Schema version tracking
CREATE TABLE IF NOT EXISTS schema_versions (
    version INTEGER PRIMARY KEY,
    applied_at INTEGER NOT NULL,
    description TEXT
);

-- Keep the seed if an earlier init committed this row before the core tables.
INSERT INTO schema_versions (version, applied_at, description)
VALUES (1, strftime('%s', 'now') * 1000, 'Initial schema')
ON CONFLICT(version) DO NOTHING;

-- =============================================================================
-- Core Tables
-- =============================================================================

-- Nodes: Code symbols (functions, classes, variables, etc.)
-- `num` is the node's integer key, and so its row id, which nodes_fts is tied
-- to: an explicit key, because VACUUM may renumber implicit row ids. It is
-- given out by SQLite, which may give a removed node's number to another node
-- later, so nothing may keep one past the write that removes its node. Declared
-- last: statements cache the column positions of `SELECT *`.
CREATE TABLE IF NOT EXISTS nodes (
    id TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    qualified_name TEXT NOT NULL,
    file_path TEXT NOT NULL,
    language TEXT NOT NULL,
    start_line INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    start_column INTEGER NOT NULL,
    end_column INTEGER NOT NULL,
    docstring TEXT,
    signature TEXT,
    visibility TEXT,
    is_exported INTEGER DEFAULT 0,
    is_async INTEGER DEFAULT 0,
    is_static INTEGER DEFAULT 0,
    is_abstract INTEGER DEFAULT 0,
    decorators TEXT, -- JSON array
    type_parameters TEXT, -- JSON array
    return_type TEXT, -- normalized return/result type name (e.g. C++ method return, for receiver-type inference)
    updated_at INTEGER NOT NULL,
    num INTEGER PRIMARY KEY
);

-- Edges: Relationships between nodes. Stored with each end as its node's `num`;
-- the `edges` view below shows the text IDs, for reading.
CREATE TABLE IF NOT EXISTS edge_rows (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source INTEGER NOT NULL,
    target INTEGER NOT NULL,
    kind TEXT NOT NULL,
    metadata TEXT, -- JSON object
    line INTEGER,
    col INTEGER,
    provenance TEXT DEFAULT NULL,
    FOREIGN KEY (source) REFERENCES nodes(num) ON DELETE CASCADE,
    FOREIGN KEY (target) REFERENCES nodes(num) ON DELETE CASCADE
);

CREATE VIEW IF NOT EXISTS edges AS
    SELECT e.id AS id, s.id AS source, t.id AS target, e.kind AS kind, e.metadata AS metadata,
           e.line AS line, e.col AS col, e.provenance AS provenance
    FROM edge_rows e JOIN nodes s ON s.num = e.source JOIN nodes t ON t.num = e.target;

-- The view is for reading: the engine writes edge_rows. A version that knows
-- only the `edges` table inserts and updates by text id, and fails here with a
-- message its user can act on; `INSERT OR IGNORE` does not override a RAISE.
-- Its deletes fail on the writer guard (see the end of this file). Deletes
-- through this view count no changes.
CREATE TRIGGER IF NOT EXISTS edges_insert INSTEAD OF INSERT ON edges BEGIN
    SELECT RAISE(ABORT, 'This index was written by a newer version of CodeGraph: update CodeGraph, or rebuild the index with "codegraph index".');
END;

CREATE TRIGGER IF NOT EXISTS edges_delete INSTEAD OF DELETE ON edges BEGIN
    SELECT this_index_needs_a_newer_codegraph_update_or_run_codegraph_index() WHERE 0;
    DELETE FROM edge_rows WHERE id = OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS edges_update INSTEAD OF UPDATE ON edges BEGIN
    SELECT RAISE(ABORT, 'This index was written by a newer version of CodeGraph: update CodeGraph, or rebuild the index with "codegraph index".');
END;

-- Files: Tracked source files.
-- `generated` is the index-time verdict from extraction/generated-detection.ts:
-- the filename convention (*.pb.go, *.g.dart, …) OR a generation banner in the
-- file's header. Go's convention is a CONTENT marker, so a generated
-- `payroll.go` beside hand-written use-cases is invisible to the path check
-- alone (#1500) — deciding it here means ranking never reads file headers per
-- request. Migration v9 adds the column to existing databases; rows keep the
-- 0 default until the next full index, so readers treat it as a hint that
-- only ever ADDS to the path signal, never overrides it.
CREATE TABLE IF NOT EXISTS files (
    path TEXT PRIMARY KEY,
    content_hash TEXT NOT NULL,
    language TEXT NOT NULL,
    size INTEGER NOT NULL,
    modified_at INTEGER NOT NULL,
    indexed_at INTEGER NOT NULL,
    node_count INTEGER DEFAULT 0,
    errors TEXT, -- JSON array
    generated INTEGER NOT NULL DEFAULT 0
);

-- Unresolved References: References that need resolution after full indexing.
-- status lifecycle: rows are inserted 'pending' by extraction; a completed
-- resolution pass either deletes a row (resolved) or marks it 'failed'
-- (attempted, no match — kept so a later sync can retry it when a changed
-- file introduces a symbol that could satisfy it, #1240). name_tail is the
-- last segment of reference_name ('util.greet' → 'greet'), written when a
-- row is marked failed, so the retry lookup matches new node names against
-- dotted refs too. It depends on the reference's kind and on the resolver, not
-- on the name alone, so it stays with the row. Rows follow their node via ON
-- DELETE CASCADE, so re-extracting or deleting a file clears its stale rows in
-- any status.
--
-- Stored with the node's `num`, and each name and file path once; the
-- `unresolved_refs` view below shows them as text. A name or path no row
-- refers to any more is removed at the end of a sync or index.
CREATE TABLE IF NOT EXISTS ref_names (
    id INTEGER PRIMARY KEY,
    reference_name TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS ref_paths (
    id INTEGER PRIMARY KEY,
    path TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS unresolved_ref_rows (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_node INTEGER NOT NULL,
    name_id INTEGER NOT NULL,
    reference_kind TEXT NOT NULL,
    line INTEGER NOT NULL,
    col INTEGER NOT NULL,
    candidates TEXT, -- JSON array
    file_id INTEGER NOT NULL,
    language TEXT NOT NULL DEFAULT 'unknown',
    status TEXT NOT NULL DEFAULT 'pending',
    name_tail TEXT NOT NULL DEFAULT '',
    FOREIGN KEY (from_node) REFERENCES nodes(num) ON DELETE CASCADE
);

CREATE VIEW IF NOT EXISTS unresolved_refs AS
    SELECT r.id AS id, n.id AS from_node_id, rn.reference_name AS reference_name, r.reference_kind AS reference_kind,
           r.line AS line, r.col AS col, r.candidates AS candidates, rp.path AS file_path, r.language AS language,
           r.status AS status, r.name_tail AS name_tail
    FROM unresolved_ref_rows r JOIN nodes n ON n.num = r.from_node
    JOIN ref_names rn ON rn.id = r.name_id JOIN ref_paths rp ON rp.id = r.file_id;

-- The view is for reading, like `edges`: the engine writes unresolved_ref_rows.
-- A version that knows only the table of this name fails to prepare any write,
-- on the writer guard. Deletes through this view count no changes.
CREATE TRIGGER IF NOT EXISTS unresolved_refs_writer_insert INSTEAD OF INSERT ON unresolved_refs BEGIN
    SELECT this_index_needs_a_newer_codegraph_update_or_run_codegraph_index() WHERE 0;
    SELECT RAISE(ABORT, 'This index was written by a newer version of CodeGraph: update CodeGraph, or rebuild the index with "codegraph index".');
END;

CREATE TRIGGER IF NOT EXISTS unresolved_refs_writer_update INSTEAD OF UPDATE ON unresolved_refs BEGIN
    SELECT this_index_needs_a_newer_codegraph_update_or_run_codegraph_index() WHERE 0;
    SELECT RAISE(ABORT, 'This index was written by a newer version of CodeGraph: update CodeGraph, or rebuild the index with "codegraph index".');
END;

CREATE TRIGGER IF NOT EXISTS unresolved_refs_writer_delete INSTEAD OF DELETE ON unresolved_refs BEGIN
    SELECT this_index_needs_a_newer_codegraph_update_or_run_codegraph_index() WHERE 0;
    DELETE FROM unresolved_ref_rows WHERE id = OLD.id;
END;

-- Object members: the members of a named object literal that have no node of
-- their own, by name (#3408). One row for each declaration that lists any, in
-- the two strings search/object-member-names.ts describes; `owner` is that
-- declaration's node, and the row goes when the node does. A node for each
-- member was measured at seventeen times the index on a project of settings
-- files, and this is thirty bytes a member where that is a thousand.
-- Migration v17 adds it to existing databases, empty until the next full index.
CREATE TABLE IF NOT EXISTS object_members (
    id INTEGER PRIMARY KEY,
    owner TEXT NOT NULL UNIQUE,
    lines TEXT NOT NULL,
    names TEXT NOT NULL,
    FOREIGN KEY (owner) REFERENCES nodes(id) ON DELETE CASCADE
);

-- =============================================================================
-- Indexes for Query Performance
-- =============================================================================

-- Indexes. A version of the last release creates any index of its own names that
-- is missing, on the table it knows, and fails on a view: every name it had
-- stays on some table. One whose work another index does is kept as an index
-- of no rows (WHERE 0), which costs two pages. A bulk load leaves such an index under
-- each name it drops.

-- Node indexes
CREATE INDEX IF NOT EXISTS idx_nodes_kind ON nodes(kind, file_path, start_line, id);
CREATE INDEX IF NOT EXISTS idx_nodes_name ON nodes(name);
CREATE INDEX IF NOT EXISTS idx_nodes_qualified_name ON nodes(qualified_name);
CREATE INDEX IF NOT EXISTS idx_nodes_file_path ON nodes(file_path);
CREATE INDEX IF NOT EXISTS idx_nodes_language ON nodes(language);
-- A file's nodes are few enough to sort by line: idx_nodes_file_path finds them.
CREATE INDEX IF NOT EXISTS idx_nodes_file_line ON nodes(file_path, start_line) WHERE 0;
CREATE INDEX IF NOT EXISTS idx_nodes_lower_name ON nodes(lower(name));

-- Full-text search index on node names, docstrings, and signatures
CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(
    id,
    name,
    qualified_name,
    docstring,
    signature,
    content='nodes',
    content_rowid='rowid'
);

-- The words of the listed member names (object_members). Which rows hold a
-- word is all that is asked of it: the names of a row are then read for the
-- member, so no positions and no sizes are kept. A row is inserted and deleted,
-- never updated; the delete also runs when the owner's node is deleted or
-- replaced (the foreign key's cascade fires it).
CREATE VIRTUAL TABLE IF NOT EXISTS object_members_fts USING fts5(
    names,
    content='object_members',
    content_rowid='id',
    detail=none,
    columnsize=0
);

CREATE TRIGGER IF NOT EXISTS object_members_ai AFTER INSERT ON object_members BEGIN
    INSERT INTO object_members_fts(rowid, names) VALUES (NEW.id, NEW.names);
END;

CREATE TRIGGER IF NOT EXISTS object_members_ad AFTER DELETE ON object_members BEGIN
    INSERT INTO object_members_fts(object_members_fts, rowid, names) VALUES ('delete', OLD.id, OLD.names);
END;

-- Triggers to keep FTS index in sync
CREATE TRIGGER IF NOT EXISTS nodes_ai AFTER INSERT ON nodes BEGIN
    INSERT INTO nodes_fts(rowid, id, name, qualified_name, docstring, signature)
    VALUES (NEW.rowid, NEW.id, NEW.name, NEW.qualified_name, NEW.docstring, NEW.signature);
END;

CREATE TRIGGER IF NOT EXISTS nodes_ad AFTER DELETE ON nodes BEGIN
    INSERT INTO nodes_fts(nodes_fts, rowid, id, name, qualified_name, docstring, signature)
    VALUES ('delete', OLD.rowid, OLD.id, OLD.name, OLD.qualified_name, OLD.docstring, OLD.signature);
END;

CREATE TRIGGER IF NOT EXISTS nodes_au AFTER UPDATE ON nodes BEGIN
    INSERT INTO nodes_fts(nodes_fts, rowid, id, name, qualified_name, docstring, signature)
    VALUES ('delete', OLD.rowid, OLD.id, OLD.name, OLD.qualified_name, OLD.docstring, OLD.signature);
    INSERT INTO nodes_fts(rowid, id, name, qualified_name, docstring, signature)
    VALUES (NEW.rowid, NEW.id, NEW.name, NEW.qualified_name, NEW.docstring, NEW.signature);
END;

-- Prose-word → symbol-name lookup for the prompt hook's graph-derived gate.
-- One row per (segment, name): segment is a lowercased word of a symbol name
-- ("OrderStateMachine" → order, state, machine — see identifier-segments.ts),
-- which lets natural-language prompt words be verified against the graph in
-- any language whose technical nouns are Latin script. File nodes are
-- excluded — a file's basename duplicates the symbols inside it and skews the
-- singleton-vs-cluster rarity statistics. FTS can't serve this lookup (its
-- tokenizer keeps camelCase names as single tokens), so segments are
-- materialized on the node write path.
-- Deletions leave orphan rows ON PURPOSE: rows are PROPOSALS, always
-- re-verified against nodes before being surfaced (CodeGraph.getSegmentMatches),
-- and a full index prunes them once it completes (a fresh one starts the table
-- empty). Populated lazily on old databases (empty until the next index/sync
-- heals it).
CREATE TABLE IF NOT EXISTS name_segment_vocab (
    segment TEXT NOT NULL,
    name TEXT NOT NULL,
    PRIMARY KEY (segment, name)
) WITHOUT ROWID;

-- Edge indexes.
-- idx_edges_source / idx_edges_target are intentionally omitted —
-- the (source, kind) and (target, kind) composites below cover the
-- corresponding source-only / target-only lookups via SQLite's
-- left-prefix scan, so the narrow indexes are dead weight on writes.
-- Migration v4 drops them on existing databases.
CREATE INDEX IF NOT EXISTS idx_edges_kind ON edge_rows(kind);
CREATE INDEX IF NOT EXISTS idx_edges_source_kind ON edge_rows(source, kind);
CREATE INDEX IF NOT EXISTS idx_edges_target_kind ON edge_rows(target, kind);

-- Edge identity uniqueness. An edge IS uniquely (source, target, kind, line,
-- col); insertEdge uses `INSERT OR IGNORE`, but without something UNIQUE to
-- conflict on it behaved like a plain INSERT, so two passes emitting the same
-- edge produced byte-identical duplicate rows that inflated counts and flowed
-- into callers/impact (#1034). IFNULL folds the nullable line/col so
-- coordinate-less edges (synthesized / file-level) dedup too — SQLite treats
-- each NULL as distinct otherwise. Migration v6 dedups existing rows + adds
-- this on older databases.
CREATE UNIQUE INDEX IF NOT EXISTS idx_edges_identity
  ON edge_rows(source, target, kind, IFNULL(line, -1), IFNULL(col, -1));

-- File indexes.
-- idx_files_generated is PARTIAL: the generated set is a small minority of any
-- repo, so a lookup that intersects a bounded candidate list with it stays
-- proportional to the generated files, not to the repo.
CREATE INDEX IF NOT EXISTS idx_files_language ON files(language);
CREATE INDEX IF NOT EXISTS idx_files_modified_at ON files(modified_at);
CREATE INDEX IF NOT EXISTS idx_files_generated ON files(path) WHERE generated = 1;

-- Unresolved refs indexes
CREATE INDEX IF NOT EXISTS idx_unresolved_from_node ON unresolved_ref_rows(from_node);
CREATE INDEX IF NOT EXISTS idx_unresolved_name ON unresolved_ref_rows(name_id);
CREATE INDEX IF NOT EXISTS idx_unresolved_file_path ON unresolved_ref_rows(file_id);
-- One node holds few references: idx_unresolved_from_node finds them.
CREATE INDEX IF NOT EXISTS idx_unresolved_from_name ON unresolved_ref_rows(from_node, name_id) WHERE 0;
-- Only pending rows: after a resolution pass nearly every row is 'failed', and
-- an index of those finds nothing a scan does not. A query must spell
-- `status = 'pending'` to use it.
CREATE INDEX IF NOT EXISTS idx_unresolved_status ON unresolved_ref_rows(status) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_unresolved_failed_tail ON unresolved_ref_rows(name_tail) WHERE status = 'failed';
-- Sync's failed-import retry looks failed imports up by tail and by whole
-- name. The leading reference_kind is what makes the planner pick these over
-- idx_unresolved_failed_tail / idx_unresolved_name, whose per-key averages
-- hide how many failed calls a common tail (`index`, `types`) has.
CREATE INDEX IF NOT EXISTS idx_unresolved_failed_import_tail ON unresolved_ref_rows(reference_kind, name_tail) WHERE status = 'failed' AND reference_kind = 'imports';
CREATE INDEX IF NOT EXISTS idx_unresolved_failed_import_name ON unresolved_ref_rows(reference_kind, name_id) WHERE status = 'failed' AND reference_kind = 'imports';
-- A failed ref through an import binding is parked under its module
-- (`module:tag`) and looked up by its whole name as well. The leading status
-- is the equality term that keeps the planner on this small index.
CREATE INDEX IF NOT EXISTS idx_unresolved_failed_module_name ON unresolved_ref_rows(status, name_id) WHERE status = 'failed' AND name_tail GLOB 'module:*';
-- A member reference through an import binding (`store.get`) is parked under
-- its module too, and still looked up by its member: the tail its name gives,
-- what follows its last dot. The names are found by that, then their parked rows
-- through idx_unresolved_failed_module_name. Spell the expression exactly as
-- MEMBER_TAIL_SQL (reference-tail.ts) does, or SQLite will not use this index.
CREATE INDEX IF NOT EXISTS idx_unresolved_failed_module_member ON ref_names(substr(reference_name, length(rtrim(reference_name, replace(reference_name, '.', ''))) + 1));
CREATE INDEX IF NOT EXISTS idx_edges_provenance ON edge_rows(provenance) WHERE provenance IS NOT NULL;
-- Sync's third-file wiring lookup must not scan every synthesized edge.
-- CASE short-circuits malformed metadata; keep these expressions identical
-- in migrations and synthesis queries so SQLite can use the partial index.
CREATE INDEX IF NOT EXISTS idx_edges_synthesis_site ON edge_rows(CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.registeredAt') END)
    WHERE CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.synthesizedBy') END IS NOT NULL;

-- Retain the cheap source-gate verdict when a later sync deletes the source.
CREATE TABLE IF NOT EXISTS synthesis_inputs (
    file_path TEXT PRIMARY KEY REFERENCES files(path) ON DELETE CASCADE
);

-- Project metadata for version/provenance tracking
CREATE TABLE IF NOT EXISTS project_metadata (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

-- Writer guard. A version that does not register this function fails to prepare
-- any write to these tables, before it has changed anything; WHEN 0 keeps the
-- function from ever running. See WRITER_GUARD in sqlite-adapter.ts.
CREATE TRIGGER IF NOT EXISTS nodes_writer_insert BEFORE INSERT ON nodes WHEN 0 BEGIN SELECT this_index_needs_a_newer_codegraph_update_or_run_codegraph_index(); END;
CREATE TRIGGER IF NOT EXISTS nodes_writer_update BEFORE UPDATE ON nodes WHEN 0 BEGIN SELECT this_index_needs_a_newer_codegraph_update_or_run_codegraph_index(); END;
CREATE TRIGGER IF NOT EXISTS nodes_writer_delete BEFORE DELETE ON nodes WHEN 0 BEGIN SELECT this_index_needs_a_newer_codegraph_update_or_run_codegraph_index(); END;
CREATE TRIGGER IF NOT EXISTS files_writer_insert BEFORE INSERT ON files WHEN 0 BEGIN SELECT this_index_needs_a_newer_codegraph_update_or_run_codegraph_index(); END;
CREATE TRIGGER IF NOT EXISTS files_writer_update BEFORE UPDATE ON files WHEN 0 BEGIN SELECT this_index_needs_a_newer_codegraph_update_or_run_codegraph_index(); END;
CREATE TRIGGER IF NOT EXISTS files_writer_delete BEFORE DELETE ON files WHEN 0 BEGIN SELECT this_index_needs_a_newer_codegraph_update_or_run_codegraph_index(); END;
