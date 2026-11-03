#!/usr/bin/env bash
echo "=== Đang tắt Cloudflare Tunnel và Web Uploader ==="
pkill -f "cloudflared tunnel" 2>/dev/null || true
pkill -f "dist/server/main.js" 2>/dev/null || true
echo "✅ Đã tắt hoàn toàn! Người ngoài sẽ không còn truy cập được nữa."
