#!/usr/bin/env bash
set -e

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR"

echo "=== Đang khởi động GDrive Team Uploader & Cloudflare Tunnel ==="

# 1. Dọn dẹp tiến trình cũ nếu có
pkill -f "dist/server/main.js" 2>/dev/null || true
pkill -f "cloudflared tunnel" 2>/dev/null || true

# 2. Khởi động cloudflared và lấy URL công khai
LOG_FILE="/tmp/cloudflared-tunnel.log"
rm -f "$LOG_FILE"

cloudflared tunnel --url http://127.0.0.1:3000 > "$LOG_FILE" 2>&1 &
CF_PID=$!

echo "Đang kết nối đường hầm Cloudflare..."
TUNNEL_URL=""
for i in {1..30}; do
  TUNNEL_URL=$(grep -o 'https://[-a-z0-9]*\.trycloudflare\.com' "$LOG_FILE" | head -n 1 || true)
  if [ -n "$TUNNEL_URL" ]; then
    break
  fi
  sleep 0.5
done

if [ -z "$TUNNEL_URL" ]; then
  echo "❌ Không thể lấy đường link Cloudflare. Kiểm tra log tại $LOG_FILE"
  kill $CF_PID 2>/dev/null || true
  exit 1
fi

# 3. Tự động đồng bộ APP_ORIGIN trong .env
node -e "
const fs = require('fs');
let env = fs.readFileSync('.env', 'utf8');
env = env.replace(/^APP_ORIGIN=.*/m, 'APP_ORIGIN=${TUNNEL_URL}');
fs.writeFileSync('.env', env);
"

# 4. Khởi động backend Node.js
npm start &
APP_PID=$!

echo ""
echo "=========================================================="
echo "🎉 HỆ THỐNG ĐÃ ĐƯỢC BẬT THÀNH CÔNG!"
echo "🌐 Link Admin: $TUNNEL_URL/admin"
echo "🌐 Link Upload: $TUNNEL_URL"
echo "=========================================================="
echo "💡 Giữ cửa sổ terminal này để duy trì kết nối."
echo "💡 Nhấn Ctrl + C để TẮT hệ thống bất kỳ lúc nào."
echo ""

# Tự động tắt cả 2 process khi người dùng ấn Ctrl + C
trap 'echo -e "\nĐang tắt hệ thống..."; kill $CF_PID $APP_PID 2>/dev/null || true; exit 0' SIGINT SIGTERM

wait $CF_PID
