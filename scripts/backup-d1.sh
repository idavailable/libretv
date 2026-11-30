#!/usr/bin/env bash
# 导出 Cloudflare D1 数据库到本地 backups/ 目录（SQL 文本，可直接用于恢复）。
# 用法：
#   export CLOUDFLARE_API_TOKEN=...
#   export CLOUDFLARE_ACCOUNT_ID=...
#   npm run backup:d1
# 可选：D1_DB_NAME（默认 libretv-db）、BACKUP_DIR（默认 backups）
set -euo pipefail

: "${CLOUDFLARE_API_TOKEN:?请先设置 CLOUDFLARE_API_TOKEN}"
: "${CLOUDFLARE_ACCOUNT_ID:?请先设置 CLOUDFLARE_ACCOUNT_ID}"

DB_NAME="${D1_DB_NAME:-libretv-db}"
BACKUP_DIR="${BACKUP_DIR:-backups}"
STAMP="$(date +%Y%m%d-%H%M%S)"

mkdir -p "$BACKUP_DIR"
OUTPUT="$BACKUP_DIR/${DB_NAME}-${STAMP}.sql"

echo "正在导出 D1 数据库 ${DB_NAME} -> ${OUTPUT}"
npx --yes wrangler d1 export "$DB_NAME" --remote --output "$OUTPUT"

echo "完成：${OUTPUT} ($(wc -c < "$OUTPUT") 字节)"
