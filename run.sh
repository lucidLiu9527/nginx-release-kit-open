#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
command="${1:-dev}"
case "$command" in
  dev|start|build|typecheck|verify|demo|test|test:e2e|package:plugins|verify:cli) ;;
  *)
    echo "用法: ./run.sh [dev|start|build|typecheck|verify|demo|test|test:e2e|package:plugins|verify:cli]" >&2
    exit 2
    ;;
esac

local_node="$root/.tools/node/bin/node"
if [ -x "$local_node" ]; then
  node_bin="$local_node"
else
  node_bin="$(command -v node || true)"
fi
if [ -z "$node_bin" ]; then
  echo "未找到 Node.js 24.22.1 或更新的 24.x LTS。" >&2
  exit 1
fi
"$node_bin" -e '
  const [major, minor, patch] = process.versions.node.split(".").map(Number);
  const ok = major === 24 && (minor > 22 || (minor === 22 && patch >= 1));
  process.exit(ok ? 0 : 1);
' || {
  echo "当前 Node.js 为 $("$node_bin" --version)，需要 24.22.1 或更新的 24.x LTS。" >&2
  exit 1
}

export PATH="$(dirname "$node_bin"):$root/.tools/bin:$PATH"
if [ -z "${NGRK_NGINX_BINARY:-}" ]; then
  for candidate in \
    "$root"/.tools/nginx-*/sbin/nginx \
    "$root"/.tools/nginx-*/usr/sbin/nginx \
    "$root"/.tools/nginx-*/nginx; do
    if [ -x "$candidate" ]; then
      export NGRK_NGINX_BINARY="$candidate"
      break
    fi
  done
fi
if [ -z "${NGRK_NGINX_BINARY:-}" ] && command -v nginx >/dev/null 2>&1; then
  export NGRK_NGINX_BINARY="$(command -v nginx)"
fi

pnpm_bin="$(command -v pnpm || true)"
if [ -z "$pnpm_bin" ]; then
  for candidate in "$root/.tools/bin/pnpm" "$root/.tools/node/bin/pnpm"; do
    if [ -x "$candidate" ]; then
      pnpm_bin="$candidate"
      break
    fi
  done
fi
if [ -z "$pnpm_bin" ]; then
  echo "未找到 pnpm 10.28。请先安装 pnpm。" >&2
  exit 1
fi

cd "$root"
echo "Node $("$node_bin" --version) / pnpm $("$pnpm_bin" --version) / $command"
if [ -n "${NGRK_NGINX_BINARY:-}" ]; then
  echo "Nginx $("$NGRK_NGINX_BINARY" -v 2>&1)"
fi
exec "$pnpm_bin" "$command"
