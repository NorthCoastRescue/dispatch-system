//! AREON Serial Client 桌面管理界面（Tauri 2）。
//!
//! 桌面程序只通过带令牌的本地 IPC 与后台采集服务通信：
//! - 不能绕过 IPC 直接访问串口（避免与后台服务争抢物理端口）；
//! - 不提供任意命令执行/服务启停接口；服务启停通过操作系统服务管理器
//!   （Windows 服务管理器 / systemctl）并遵循系统权限；
//! - 关闭桌面窗口默认不停止后台服务（不调用 shutdown 命令）。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::PathBuf;

use areon_client_core::config::{default_data_dir, load_config, save_config, secrets, ClientConfig};
use areon_client_core::protocol::RegisterRequest;
use areon_client_core::transport::ApiClient;
use areon_client_core::{ipc, logging};

fn data_dir() -> PathBuf {
    if let Ok(p) = std::env::var("AREON_SERIAL_CLIENT_DATA_DIR") {
        return PathBuf::from(p);
    }
    default_data_dir()
}

fn platform_os() -> String {
    if cfg!(windows) { "windows".into() } else { "linux".into() }
}

/// 本地配置（脱敏：不向前端返回令牌）。
#[tauri::command]
async fn get_local_config() -> Result<serde_json::Value, String> {
    let dir = data_dir();
    let cfg = load_config(&dir.join("config.json"))?;
    Ok(serde_json::json!({
        "server_url": cfg.server_url,
        "tls_verify": cfg.tls_verify,
        "client_no": cfg.client_no,
        "client_name": cfg.client_name,
        "heartbeat_sec": cfg.heartbeat_sec,
        "local_instances": cfg.local_instances,
        "cache": cfg.cache,
        "has_token": secrets::load_token(&dir).is_some(),
        "data_dir": dir.to_string_lossy(),
        "version": areon_client_core::VERSION,
        "os": platform_os(),
    }))
}

/// 保存基础配置（服务端地址/客户端名称/心跳），不涉及令牌。
#[tauri::command]
async fn save_local_config(server_url: String, client_name: String, heartbeat_sec: Option<u64>) -> Result<(), String> {
    let dir = data_dir();
    let mut cfg: ClientConfig = load_config(&dir.join("config.json"))?;
    cfg.server_url = server_url.trim().to_string();
    if !client_name.trim().is_empty() {
        cfg.client_name = client_name.trim().chars().take(128).collect();
    }
    if let Some(h) = heartbeat_sec {
        cfg.heartbeat_sec = h.clamp(5, 60);
    }
    save_config(&dir.join("config.json"), &cfg)
}

/// 首次注册客户端：调用 AREON 公开注册接口，保存 client_no 与一次性令牌（不写入日志）。
#[tauri::command]
async fn register_client(server_url: String, name: String, hostname: String) -> Result<serde_json::Value, String> {
    let base = server_url.trim().trim_end_matches('/').to_string();
    let dir = data_dir();
    let mut cfg = load_config(&dir.join("config.json"))?;
    cfg.server_url = base.clone();
    cfg.client_name = name.trim().chars().take(128).collect();
    save_config(&dir.join("config.json"), &cfg)?;
    let req = RegisterRequest {
        name: cfg.client_name.clone(),
        os: platform_os(),
        client_version: areon_client_core::VERSION.to_string(),
        hostname,
        machine_id: String::new(),
    };
    let data = ApiClient::register(&base, &req).await?;
    logging::register_secret(&data.token);
    cfg.client_no = data.client_no.clone();
    save_config(&dir.join("config.json"), &cfg)?;
    secrets::save_token(&dir, &data.token)?;
    Ok(serde_json::json!({
        "client_no": data.client_no,
        "status": data.status,
        "message": data.message,
        "note": "令牌已安全保存到本机，待 AREON 管理员审核授权后自动连接"
    }))
}

/// 调用后台服务 IPC（状态/调试/端口/本地串口配置/刷新配置）。
#[tauri::command]
async fn ipc_call(method: String, params: serde_json::Value) -> Result<serde_json::Value, String> {
    let allowed = [
        "ping", "status", "debug_recent", "list_ports", "test_port",
        "update_local_instance", "delete_local_instance", "reload_config", "request_config",
    ];
    if !allowed.contains(&method.as_str()) {
        return Err("不允许的本地操作".into());
    }
    ipc::call(&data_dir(), &method, params).await
}

#[tauri::command]
async fn ipc_available() -> bool {
    ipc::is_available(&data_dir()).await
}

/// 日志查看：读取日志文件末尾若干行（已脱敏）。
#[tauri::command]
async fn read_logs(max_lines: Option<usize>) -> Result<Vec<String>, String> {
    let dir = data_dir().join("logs");
    Ok(logging::tail_recent(&dir, max_lines.unwrap_or(200).min(1000)))
}

/// 网络诊断：DNS 解析 + TCP 连接耗时 + AREON 客户端配置接口探测（不泄露令牌）。
#[tauri::command]
async fn network_diag(server_url: String) -> Result<serde_json::Value, String> {
    let base = server_url.trim().trim_end_matches('/').to_string();
    let url = url::Url::parse(&base).map_err(|_| "服务端地址无效".to_string())?;
    let host = url.host_str().unwrap_or("").to_string();
    if host.is_empty() {
        return Err("服务端地址缺少主机名".into());
    }
    let port = url.port_or_known_default().unwrap_or(443);
    let resolve_started = std::time::Instant::now();
    let addrs = tokio::net::lookup_host(format!("{host}:{port}"))
        .await
        .map_err(|e| format!("DNS 解析失败: {e}"))?
        .collect::<Vec<_>>();
    let dns_ms = resolve_started.elapsed().as_millis();
    if addrs.is_empty() {
        return Err("DNS 解析无结果".into());
    }
    let tcp_started = std::time::Instant::now();
    let tcp_ok = matches!(
        tokio::time::timeout(std::time::Duration::from_secs(5), tokio::net::TcpStream::connect(addrs[0])).await,
        Ok(Ok(_))
    );
    let tcp_ms = tcp_started.elapsed().as_millis();
    let http_started = std::time::Instant::now();
    let http_status = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(8))
        .build()
        .ok()
        .and_then(|c| Some(c))
        .map(|c| async move {
            match c.get(format!("{base}/login.php")).send().await {
                Ok(r) => r.status().as_u16(),
                Err(_) => 0,
            }
        });
    let http_code = match http_status {
        Some(f) => f.await,
        None => 0,
    };
    let http_ms = http_started.elapsed().as_millis();
    Ok(serde_json::json!({
        "host": host,
        "port": port,
        "addresses": addrs.iter().map(|a| a.to_string()).collect::<Vec<_>>(),
        "dns_ms": dns_ms,
        "tcp_ok": tcp_ok,
        "tcp_ms": tcp_ms,
        "http_status": http_code,
        "http_ms": http_ms,
    }))
}

fn main() {
    let dir = data_dir();
    logging::init(&dir.join("logs"), "info");
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            get_local_config,
            save_local_config,
            register_client,
            ipc_call,
            ipc_available,
            read_logs,
            network_diag
        ])
        .run(tauri::generate_context!())
        .expect("error while running AREON Serial Client UI");
}
