# CodeGraph Hub (Docker + Remote MCP + Multi-Repo Svelte UI)

Self-hosted CodeGraph stack for sharing SQLite-backed code intelligence across machines and worktrees:

- **`codegraph-mcp`**: Streamable HTTP MCP server on `:8000/mcp` via `supergateway` with `CODEGRAPH_REPOS_DIR=/repos`. Exposes `codegraph_list_repos` and `codegraph_explore` (pass `repo: "<name>"`, or any local/worktree `projectPath` — it maps automatically to `/repos/<name>`).
- **`codegraph-indexer`**: Clones/pulls repositories from `repos.txt` and runs `codegraph init` / `codegraph sync` on an interval.
- **`codegraph-ui`**: Serves the built-in Svelte 5 CodeGraph reader (`CODEGRAPH_UI=1`) on `:7318` with `--repos-dir /repos` and a repo switcher dropdown in the header.
- **`codegraph-gateway`**: Caddy reverse proxy bound to `127.0.0.1:8080` by default (Basic Auth for `/` UI, Bearer token for `/mcp`).
- **`codegraph-tailscale`** *(optional `tailscale` profile)*: Tailnet-only HTTPS / Funnel proxy (`/` -> UI, `/mcp` -> MCP).

## Quick Start

```bash
cp .env.example .env
cp repos.txt.example repos.txt
# Edit .env (set CODEGRAPH_MCP_TOKEN, CODEGRAPH_UI_USER, CODEGRAPH_UI_PASS_HASH) and repos.txt
docker compose up -d --build
```

To also enable the optional Tailscale container, create `ts-state/` and run with the `tailscale` profile (or set `COMPOSE_PROFILES=tailscale` in `.env`):

```bash
mkdir -p ts-state
docker compose --profile tailscale up -d --build
```
