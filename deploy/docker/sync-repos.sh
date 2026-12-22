#!/usr/bin/env bash
set -u

INTERVAL="${SYNC_INTERVAL_SECONDS:-900}"
REPOS_FILE="/etc/codegraph/repos.txt"

git_with_token() {
  if [ -n "${GITHUB_TOKEN:-}" ]; then
    git -c "url.https://x-access-token:${GITHUB_TOKEN}@github.com/.insteadOf=https://github.com/" "$@"
  else
    git "$@"
  fi
}

sync_dir() {
  local dir="$1"
  [ -d "$dir/.git" ] || return 0
  echo "[codegraph-indexer] Processing $dir ..."
  cd "$dir" || return 0
  if [ -n "${GITHUB_TOKEN:-}" ] && git remote get-url origin >/dev/null 2>&1; then
    git_with_token fetch --prune origin || echo "[codegraph-indexer] WARN: git fetch failed for $dir"
    local def_branch
    def_branch=$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed "s|^origin/||")
    if [ -n "$def_branch" ]; then
      git reset --hard "origin/$def_branch" >/dev/null 2>&1 || true
    fi
  fi
  if [ -d "$dir/.codegraph" ]; then
    codegraph sync </dev/null || echo "[codegraph-indexer] WARN: sync failed for $dir"
  else
    codegraph init </dev/null || echo "[codegraph-indexer] WARN: init failed for $dir"
  fi
}

while true; do
  if [ -f "$REPOS_FILE" ]; then
    while IFS= read -r raw_line || [ -n "$raw_line" ]; do
      url=$(printf "%s" "$raw_line" | sed "s/#.*//; s/^[[:space:]]*//; s/[[:space:]]*$//")
      [ -z "$url" ] && continue
      name=$(basename "$url" .git)
      target="/repos/$name"
      if [ ! -d "$target/.git" ]; then
        echo "[codegraph-indexer] Cloning $url -> $target ..."
        if ! git_with_token clone "$url" "$target"; then
          echo "[codegraph-indexer] WARN: clone failed for $url; skipping"
          rm -rf "$target"
          continue
        fi
      fi
    done < "$REPOS_FILE"
  fi

  for d in /repos/*; do
    [ -d "$d" ] && sync_dir "$d"
  done

  echo "[codegraph-indexer] Cycle complete. Sleeping ${INTERVAL}s..."
  sleep "$INTERVAL"
done
