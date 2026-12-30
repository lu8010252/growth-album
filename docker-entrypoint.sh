#!/bin/sh
# 以非 root（node 用户）运行。旧版本容器是 root，data 里文件属主是 root，
# 升级后 node 写不进去：只在检测到不可写时一次性 chown，之后每次启动直接跳过。
set -e
if [ "$(id -u)" = "0" ]; then
  DATA_DIR="${DATA_DIR:-/app/data}"
  mkdir -p "$DATA_DIR"
  if ! su node -s /bin/sh -c "test -w '$DATA_DIR'"; then
    echo "[entrypoint] 数据目录属主不是 node，正在一次性修正（文件多时需要等一会儿）…"
    chown -R node:node "$DATA_DIR"
  fi
  if [ -n "$BACKUP_DIR" ]; then
    mkdir -p "$BACKUP_DIR" 2>/dev/null || true
    if [ -d "$BACKUP_DIR" ] && ! su node -s /bin/sh -c "test -w '$BACKUP_DIR'"; then
      chown node:node "$BACKUP_DIR" 2>/dev/null || true
    fi
  fi
  exec su node -s /bin/sh -c 'exec "$@"' sh "$@"
fi
exec "$@"
