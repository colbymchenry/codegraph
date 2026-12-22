# CodeGraph Hub (Docker + Remote MCP + Svelte UI + Tailscale)

Self-hosted CodeGraph stack for sharing SQLite-backed code intelligence across machines and worktrees:

- **`codegraph-mcp`**: Streamable HTTP MCP server on `:8000/mcp` via `supergateway` (supports all 8 `codegraph_*` tools; pass `projectPath: "/repos/<repo>"`).
- **`codegraph-indexer`**: Clones/pulls repositories from `repos.txt` and runs `codegraph init` / `codegraph sync`.
- **`codegraph-ui`**: Serves the built-in Svelte 5 CodeGraph reader (`CODEGRAPH_UI=1`) on `:7318`.
- **`codegraph-tailscale`**: Tailnet-only HTTPS reverse proxy (`/` -> UI, `/mcp` -> MCP).

## Quick Start

```bash
cp .env.example .env
cp repos.txt.example repos.txt
mkdir -p ts-state
docker compose up -d --build
```
