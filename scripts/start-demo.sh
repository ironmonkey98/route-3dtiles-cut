#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
PORT_VALUE="${PORT:-5173}"

cd "$PROJECT_DIR"

if ! command -v node >/dev/null 2>&1; then
  echo "错误: 未找到 Node.js。" >&2
  exit 1
fi

if [[ ! -d "$PROJECT_DIR/node_modules" ]]; then
  echo "错误: node_modules 不存在,请先执行 npm install。" >&2
  exit 1
fi

if ! [[ "$PORT_VALUE" =~ ^[0-9]+$ ]] || (( PORT_VALUE < 1 || PORT_VALUE > 65535 )); then
  echo "错误: PORT 必须是 1-65535 的端口号,当前为 ${PORT_VALUE}。" >&2
  exit 1
fi

if command -v lsof >/dev/null 2>&1 && lsof -nP -iTCP:"$PORT_VALUE" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "错误: 端口 ${PORT_VALUE} 已被占用,请设置其他端口,例如 PORT=5174 $0。" >&2
  exit 1
fi

echo "启动航线裁切演示服务: http://localhost:${PORT_VALUE}/"
echo "按 Ctrl+C 停止服务。"
exec env PORT="$PORT_VALUE" node --import tsx src/demo/serve.ts
