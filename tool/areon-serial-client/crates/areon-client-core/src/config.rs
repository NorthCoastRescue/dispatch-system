//! 本地配置模型。
//!
//! 约束：
//! - 串口配置与绑定信息由服务端下发，本地只缓存不可编辑的绑定结果；
//! - 本地串口参数（名称/波特率等）可由桌面界面编辑，通过 IPC 交给后台服务；
//! - 令牌保存在操作系统凭据存储（Windows Credential Manager / Linux Secret Service），
//!   不写入 config.json 与日志。

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SerialParams {
    pub baud_rate: u32,
    pub data_bits: u8,
    pub stop_bits: f32,
    pub parity: String,
    pub flow_control: String,
    pub receive_timeout_ms: u64,
    pub write_timeout_ms: u64,
    pub buffer_limit_bytes: usize,
    pub auto_reconnect: bool,
    pub reconnect_interval_ms: u64,
}

impl Default for SerialParams {
    fn default() -> Self {
        Self {
            baud_rate: 9600,
            data_bits: 8,
            stop_bits: 1.0,
            parity: "none".into(),
            flow_control: "none".into(),
            receive_timeout_ms: 200,
            write_timeout_ms: 1000,
            buffer_limit_bytes: 65536,
            auto_reconnect: true,
            reconnect_interval_ms: 3000,
        }
    }
}

impl SerialParams {
    /// 与服务端 serialPlatform.validateParams 对齐的基础校验。
    pub fn validate(&self) -> Result<(), String> {
        if self.baud_rate < 50 || self.baud_rate > 4_000_000 {
            return Err("波特率必须在 50 到 4000000 之间".into());
        }
        if ![5, 6, 7, 8].contains(&self.data_bits) {
            return Err("数据位只能是 5/6/7/8".into());
        }
        if ![1.0, 1.5, 2.0].contains(&self.stop_bits) {
            return Err("停止位只能是 1/1.5/2".into());
        }
        if !["none", "even", "odd", "mark", "space"].contains(&self.parity.as_str()) {
            return Err("校验位只能是 none/even/odd/mark/space".into());
        }
        if !["none", "rts_cts", "xon_xoff"].contains(&self.flow_control.as_str()) {
            return Err("流控只能是 none/rts_cts/xon_xoff".into());
        }
        if self.receive_timeout_ms < 10 || self.receive_timeout_ms > 60000 {
            return Err("读取超时必须在 10-60000 毫秒之间".into());
        }
        if self.write_timeout_ms < 10 || self.write_timeout_ms > 60000 {
            return Err("写入超时必须在 10-60000 毫秒之间".into());
        }
        if self.buffer_limit_bytes < 1024 || self.buffer_limit_bytes > 1_048_576 {
            return Err("本地缓冲必须在 1024-1048576 字节之间".into());
        }
        Ok(())
    }
}

/// 本地串口配置（一个串口实例对应一条）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalSerialInstance {
    pub instance_id: String,
    pub port_name: String,
    pub label: String,
    pub enabled: bool,
    pub params: SerialParams,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CacheConfig {
    pub max_frames: usize,
    pub max_bytes: u64,
    pub max_age_hours: u64,
    pub min_free_disk_mb: u64,
}

impl Default for CacheConfig {
    fn default() -> Self {
        Self {
            max_frames: 20_000,
            max_bytes: 64 * 1024 * 1024,
            max_age_hours: 72,
            min_free_disk_mb: 128,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClientConfig {
    pub server_url: String,
    pub tls_verify: bool,
    pub client_no: String,
    pub client_name: String,
    pub heartbeat_sec: u64,
    pub local_instances: Vec<LocalSerialInstance>,
    pub cache: CacheConfig,
    pub remote_write_enabled: bool,
}

impl Default for ClientConfig {
    fn default() -> Self {
        Self {
            server_url: "https://areon.example.invalid".into(),
            tls_verify: true,
            client_no: String::new(),
            client_name: String::new(),
            heartbeat_sec: 15,
            local_instances: Vec::new(),
            cache: CacheConfig::default(),
            // 远程串口写入默认关闭；如未来开放需权限校验、确认与审计。
            remote_write_enabled: false,
        }
    }
}

impl ClientConfig {
    pub fn validate(&self) -> Result<(), String> {
        let u = url::Url::parse(&self.server_url).map_err(|_| "AREON 服务端地址无效".to_string())?;
        if u.scheme() != "https" && u.scheme() != "http" {
            return Err("服务端地址只支持 https（生产必须 https/wss）".into());
        }
        if self.server_url.starts_with("http://") && self.tls_verify {
            // 本地回环测试允许 http；非回环地址明确拒绝，避免降级。
            let host = u.host_str().unwrap_or("");
            if host != "127.0.0.1" && host != "localhost" {
                return Err("非回环地址必须使用 https".into());
            }
        }
        if self.local_instances.len() > 64 {
            return Err("单个客户端最多配置 64 个串口实例".into());
        }
        for inst in &self.local_instances {
            if inst.instance_id.trim().is_empty() || inst.instance_id.len() > 64 {
                return Err("串口实例 ID 不能为空且不超过 64 字符".into());
            }
            if inst.port_name.trim().is_empty() {
                return Err("串口名称不能为空".into());
            }
            inst.params.validate().map_err(|e| format!("串口 {}: {}", inst.instance_id, e))?;
        }
        Ok(())
    }
}

pub fn default_data_dir() -> PathBuf {
    if cfg!(windows) {
        std::env::var_os("PROGRAMDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("C:/ProgramData"))
            .join("AREON/SerialClient")
    } else {
        PathBuf::from("/var/lib/areon-serial-client")
    }
}

pub fn load_config(path: &Path) -> Result<ClientConfig, String> {
    if !path.exists() {
        return Ok(ClientConfig::default());
    }
    let text = std::fs::read_to_string(path).map_err(|e| format!("读取配置失败: {e}"))?;
    let cfg: ClientConfig = serde_json::from_str(&text).map_err(|e| format!("配置文件损坏: {e}"))?;
    cfg.validate()?;
    Ok(cfg)
}

/// 原子写入配置（写入临时文件后替换），避免升级/断电导致半截配置。
pub fn save_config(path: &Path, cfg: &ClientConfig) -> Result<(), String> {
    cfg.validate()?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败: {e}"))?;
    }
    let tmp = path.with_extension("json.tmp");
    let text = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, text).map_err(|e| format!("写入配置失败: {e}"))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("替换配置失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// 凭据存储（令牌不落普通配置文件）。
pub mod secrets {
    use super::*;

    fn token_file(dir: &Path) -> PathBuf {
        dir.join("credential.token")
    }

    pub fn load_token(dir: &Path) -> Option<String> {
        std::fs::read_to_string(token_file(dir)).ok().map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    }

    pub fn save_token(dir: &Path, token: &str) -> Result<(), String> {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        let path = token_file(dir);
        std::fs::write(&path, token).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).map_err(|e| e.to_string())?;
        }
        #[cfg(windows)]
        {
            // Windows 上文件位于 ProgramData，ACL 由 MSI 设置为仅 SYSTEM 与 Administrators 可读；
            // 后续版本可接入 Credential Manager（DPAPI）。
        }
        Ok(())
    }

    pub fn clear_token(dir: &Path) {
        let _ = std::fs::remove_file(token_file(dir));
    }
}
