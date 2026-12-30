//! 本地 IPC：桌面管理界面 ↔ 后台采集服务。
//!
//! 安全约束：
//! - Linux 使用 Unix Domain Socket，文件权限 0600（仅服务运行用户/管理员可连接）；
//! - Windows 使用命名管道 `\\.\pipe\areon-serial-client`，访问控制由系统管道 ACL/服务账户约束；
//! - 所有请求必须携带本地 IPC 令牌（由服务生成并写在数据目录 0600 文件中）；
//! - 仅暴露受控的数据面与只读诊断方法，不提供任意命令执行。

use std::path::{Path, PathBuf};
use std::sync::Arc;

use rand::RngCore;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use crate::service::IpcBridge;

#[derive(Debug, Serialize, Deserialize)]
pub struct IpcRequest {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub token: String,
    pub method: String,
    #[serde(default)]
    pub params: serde_json::Value,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct IpcResponse {
    pub id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub fn ipc_endpoint(data_dir: &Path) -> PathBuf {
    if cfg!(windows) {
        PathBuf::from(r"\\.\pipe\areon-serial-client")
    } else {
        data_dir.join("ipc.sock")
    }
}

pub fn ensure_token(data_dir: &Path) -> Result<String, String> {
    let path = data_dir.join("ipc.token");
    if let Ok(text) = std::fs::read_to_string(&path) {
        let t = text.trim().to_string();
        if t.len() >= 32 {
            return Ok(t);
        }
    }
    std::fs::create_dir_all(data_dir).map_err(|e| format!("创建数据目录失败: {e}"))?;
    let mut raw = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut raw);
    let token = hex::encode(raw);
    std::fs::write(&path, &token).map_err(|e| format!("写入 IPC 令牌失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(token)
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let x = a.as_bytes();
    let y = b.as_bytes();
    if x.len() != y.len() {
        return false;
    }
    let mut diff = 0u8;
    for i in 0..x.len() {
        diff |= x[i] ^ y[i];
    }
    diff == 0
}

async fn handle_line(line: &str, token: &str, bridge: &Arc<IpcBridge>) -> IpcResponse {
    let req: IpcRequest = match serde_json::from_str(line) {
        Ok(r) => r,
        Err(_) => {
            return IpcResponse { id: String::new(), ok: false, data: None, error: Some("请求格式无效".into()) };
        }
    };
    if !constant_time_eq(&req.token, token) {
        return IpcResponse { id: req.id, ok: false, data: None, error: Some("IPC 认证失败".into()) };
    }
    match bridge.call(&req.method, &req.params).await {
        Ok(data) => IpcResponse { id: req.id, ok: true, data: Some(data), error: None },
        Err(e) => IpcResponse { id: req.id, ok: false, data: None, error: Some(e) },
    }
}

#[cfg(unix)]
pub async fn serve(data_dir: PathBuf, bridge: IpcBridge) -> Result<(), String> {
    use tokio::net::UnixListener;

    let token = ensure_token(&data_dir)?;
    let path = ipc_endpoint(&data_dir);
    let _ = std::fs::remove_file(&path);
    let listener = UnixListener::bind(&path).map_err(|e| format!("绑定 IPC 套接字失败: {e}"))?;
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    let bridge = Arc::new(bridge);
    let token = Arc::new(token);
    loop {
        let (stream, _) = match listener.accept().await {
            Ok(v) => v,
            Err(_) => continue,
        };
        let bridge = bridge.clone();
        let token = token.clone();
        tokio::spawn(async move {
            let (rd, mut wr) = stream.into_split();
            let mut reader = BufReader::new(rd);
            let mut line = String::new();
            if reader.read_line(&mut line).await.unwrap_or(0) > 0 {
                let resp = handle_line(&line, &token, &bridge).await;
                if let Ok(mut body) = serde_json::to_string(&resp) {
                    body.push('\n');
                    let _ = wr.write_all(body.as_bytes()).await;
                    let _ = wr.flush().await;
                }
            }
        });
    }
}

#[cfg(unix)]
pub async fn call(data_dir: &Path, method: &str, params: serde_json::Value) -> Result<serde_json::Value, String> {
    use tokio::net::UnixStream;

    let token = std::fs::read_to_string(data_dir.join("ipc.token"))
        .map_err(|_| "后台服务未运行（缺少 IPC 令牌）".to_string())?;
    let path = ipc_endpoint(data_dir);
    let stream = UnixStream::connect(&path).await.map_err(|_| "无法连接后台服务".to_string())?;
    let (rd, mut wr) = stream.into_split();
    let req = IpcRequest { id: "1".into(), token: token.trim().to_string(), method: method.to_string(), params };
    let mut body = serde_json::to_string(&req).map_err(|e| e.to_string())?;
    body.push('\n');
    wr.write_all(body.as_bytes()).await.map_err(|e| e.to_string())?;
    wr.flush().await.ok();
    let mut reader = BufReader::new(rd);
    let mut line = String::new();
    reader.read_line(&mut line).await.map_err(|e| e.to_string())?;
    let resp: IpcResponse = serde_json::from_str(&line).map_err(|_| "后台服务响应无效".to_string())?;
    if resp.ok {
        Ok(resp.data.unwrap_or(serde_json::Value::Null))
    } else {
        Err(resp.error.unwrap_or_else(|| "操作失败".into()))
    }
}

#[cfg(windows)]
pub async fn serve(data_dir: PathBuf, bridge: IpcBridge) -> Result<(), String> {
    use tokio::net::windows::named_pipe::ServerOptions;

    let token = ensure_token(&data_dir)?;
    let path = ipc_endpoint(&data_dir);
    let bridge = Arc::new(bridge);
    let token = Arc::new(token);
    let mut first = true;
    loop {
        let server = if first {
            first = false;
            ServerOptions::new()
                .first_pipe_instance(true)
                .max_instances(8)
                .create(&path)
                .map_err(|e| format!("创建 IPC 命名管道失败: {e}"))?
        } else {
            ServerOptions::new()
                .max_instances(8)
                .create(&path)
                .map_err(|e| format!("创建 IPC 命名管道失败: {e}"))?
        };
        if server.connect().await.is_err() {
            continue;
        }
        let bridge = bridge.clone();
        let token = token.clone();
        tokio::spawn(async move {
            let (rd, mut wr) = tokio::io::split(server);
            let mut reader = BufReader::new(rd);
            let mut line = String::new();
            if reader.read_line(&mut line).await.unwrap_or(0) > 0 {
                let resp = handle_line::<()>(&line, &token, &bridge).await;
                if let Ok(mut body) = serde_json::to_string(&resp) {
                    body.push('\n');
                    let _ = wr.write_all(body.as_bytes()).await;
                    let _ = wr.flush().await;
                }
            }
        });
    }
}

#[cfg(windows)]
pub async fn call(data_dir: &Path, method: &str, params: serde_json::Value) -> Result<serde_json::Value, String> {
    use tokio::net::windows::named_pipe::ClientOptions;

    let token = std::fs::read_to_string(data_dir.join("ipc.token"))
        .map_err(|_| "后台服务未运行（缺少 IPC 令牌）".to_string())?;
    let path = ipc_endpoint(data_dir);
    let client = ClientOptions::new().open(&path).map_err(|_| "无法连接后台服务".to_string())?;
    let (rd, mut wr) = tokio::io::split(client);
    let req = IpcRequest { id: "1".into(), token: token.trim().to_string(), method: method.to_string(), params };
    let mut body = serde_json::to_string(&req).map_err(|e| e.to_string())?;
    body.push('\n');
    wr.write_all(body.as_bytes()).await.map_err(|e| e.to_string())?;
    wr.flush().await.ok();
    let mut reader = BufReader::new(rd);
    let mut line = String::new();
    reader.read_line(&mut line).await.map_err(|e| e.to_string())?;
    let resp: IpcResponse = serde_json::from_str(&line).map_err(|_| "后台服务响应无效".to_string())?;
    if resp.ok {
        Ok(resp.data.unwrap_or(serde_json::Value::Null))
    } else {
        Err(resp.error.unwrap_or_else(|| "操作失败".into()))
    }
}

/// 测试/诊断辅助：仅当 service 的 IPC 服务端在监听时返回可用状态。
pub async fn is_available(data_dir: &Path) -> bool {
    matches!(call(data_dir, "ping", serde_json::json!({})).await, Ok(v) if v.get("pong").is_some())
}
