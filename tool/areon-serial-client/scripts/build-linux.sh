#!/usr/bin/env bash
# AREON Serial Client for Linux 构建脚本（Debian/Ubuntu）
# 前置要求：rustc/cargo 1.77+、libwebkit2gtk-4.1-dev、libgtk-3-dev、libayatana-appindicator3-dev、
#           librsvg2-dev、build-essential、dpkg-deb、tauri-cli 2.x
set -euo pipefail
cd "$(dirname "$0")/.."

echo "== 1/4 单元测试 =="
cargo test --workspace --exclude areon-serial-client-ui

echo "== 2/4 构建后台服务（release）=="
cargo build --release -p areon-serial-service

echo "== 3/4 构建桌面客户端（Tauri，release）=="
(cd crates/areon-serial-client-ui && cargo tauri build --bundles deb)

echo "== 4/4 产物 =="
find target/release/bundle -name '*.deb' -print || true
echo "正式发布必须使用受控签名，不得使用开发配置。"
