# AREON Serial Client for Windows 构建脚本
# 前置要求：Rust 1.77+（MSVC 工具链）、Visual Studio Build Tools、WiX Toolset v3/v4、Tauri CLI 2.x、WebView2 Runtime
param(
    [switch]$SkipTests,
    [switch]$Msi
)
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path -Parent $PSScriptRoot)

Write-Host "== 1/4 单元测试 =="
if (-not $SkipTests) { cargo test --workspace --exclude areon-serial-client-ui }

Write-Host "== 2/4 构建后台服务（release）=="
cargo build --release -p areon-serial-service

Write-Host "== 3/4 构建桌面客户端（Tauri，release）=="
Push-Location crates\areon-serial-client-ui
cargo tauri build --bundles msi
Pop-Location

Write-Host "== 4/4 产物 =="
$msi = Get-ChildItem -Path target\release\bundle\msi -Filter *.msi -ErrorAction SilentlyContinue
if ($msi) { $msi | ForEach-Object { Write-Host "MSI: $($_.FullName)" } }
else { Write-Host "未生成 MSI（请检查 WiX 工具链）；可执行文件位于 target\release\areon-serial-service.exe 与 target\release\areon-serial-client-ui.exe" }
Write-Host "正式发布必须使用受控代码签名证书，不得使用 debug 签名或开发配置。"
