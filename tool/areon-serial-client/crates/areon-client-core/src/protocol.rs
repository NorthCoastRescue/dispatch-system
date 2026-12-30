//! 客户端 ↔ AREON 服务端协议模型。
//!
//! 与 `apps/device/lib/serialWs.js` / `serialClientRoutes.js` 精确对齐：
//! - HTTPS：注册 `POST /device/api/serial/register`；认证拉取配置 `GET /device/api/serial/client/config`；
//!   状态上报 `POST /device/api/serial/client/status`。
//! - WSS：`/device/serial/ws`，首条 `auth`，随后 `ping` / `status` / `data` / `config_request` / `config_ack`。
//! - 服务端不信任客户端上报的 `device_id` / `organization_id`，客户端也不得伪造成正式设备身份。

use serde::{Deserialize, Serialize};

use crate::config::SerialParams;
use crate::framing::FrameSpec;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct OrgRef {
    #[serde(default)]
    pub branch_id: Option<u32>,
    #[serde(default)]
    pub site_id: Option<u32>,
    #[serde(default)]
    pub agency_id: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ParserSpec {
    #[serde(default)]
    pub parser_id: Option<u32>,
    #[serde(default)]
    pub parser_key: String,
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub format: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub frame: Option<FrameSpec>,
    #[serde(default)]
    pub sentence_types: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerInstance {
    #[serde(default)]
    pub binding_id: Option<u32>,
    pub instance_id: String,
    pub port_name: String,
    #[serde(default)]
    pub device_no: String,
    #[serde(default)]
    pub org: OrgRef,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub ingest_ready: bool,
    #[serde(default)]
    pub scene: String,
    #[serde(default)]
    pub job_type: String,
    #[serde(default)]
    pub params: Option<SerialParams>,
    #[serde(default)]
    pub parser: Option<ParserSpec>,
    #[serde(default)]
    pub protocol_type: String,
}

impl ServerInstance {
    /// 服务端下发的数据格式（raw_data 的发送编码），与 decodeRawFrame 对应。
    pub fn data_format(&self) -> &'static str {
        match self.protocol_type.as_str() {
            "binary" => "hex",
            "json" => "json",
            _ => "text",
        }
    }

    pub fn frame_spec(&self) -> FrameSpec {
        if let Some(p) = &self.parser {
            if let Some(f) = &p.frame {
                return f.clone();
            }
            if p.format == "nmea" {
                return FrameSpec::Delimiter {
                    delimiter: Some("\n".into()),
                    delimiter_hex: None,
                    include_delimiter: None,
                    max_frame_bytes: Some(1024),
                };
            }
        }
        FrameSpec::JsonStream { max_frame_bytes: Some(4096) }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerConfig {
    pub client_no: String,
    #[serde(default)]
    pub generated_at: String,
    #[serde(default)]
    pub service_enabled: bool,
    #[serde(default)]
    pub config_version: String,
    #[serde(default)]
    pub serial_instances: Vec<ServerInstance>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RegisterRequest {
    pub name: String,
    pub os: String,
    #[serde(default)]
    pub client_version: String,
    #[serde(default)]
    pub hostname: String,
    #[serde(default)]
    pub machine_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RegisterResponse {
    pub success: bool,
    pub data: Option<RegisterData>,
    #[serde(default)]
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RegisterData {
    pub client_no: String,
    pub token: String,
    pub status: String,
    #[serde(default)]
    pub message: String,
}

/// 串口实例运行状态（状态上报用）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstanceReport {
    pub instance_id: String,
    pub port_name: String,
    pub params: SerialParams,
    pub enabled: bool,
    /// online / offline / error / reconnecting / stopped
    pub status: String,
    #[serde(default)]
    pub last_error: String,
    #[serde(default)]
    pub frames_received: u64,
    #[serde(default)]
    pub bytes_received: u64,
    #[serde(default)]
    pub reconnects: u64,
    #[serde(default)]
    pub buffer_count: u64,
    #[serde(default)]
    pub connected_at: Option<String>,
    #[serde(default)]
    pub last_data_at: Option<String>,
}

/// 数据帧上报（WSS data）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DataFrameMsg {
    pub r#type: String,
    pub instance_id: String,
    pub sequence_id: String,
    pub protocol_type: String,
    pub data_format: String,
    pub raw_data: String,
    #[serde(default)]
    pub measurement_timestamp: Option<String>,
    #[serde(default)]
    pub collection_timestamp: Option<String>,
    #[serde(default)]
    pub client_timestamp: Option<String>,
    #[serde(default)]
    pub serial_port: String,
    #[serde(default)]
    pub connection_status: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AckMsg {
    #[serde(default)]
    pub r#type: String,
    #[serde(default)]
    pub sequence_id: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub points_inserted: Option<u32>,
    #[serde(default)]
    pub position_saved: Option<u32>,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
}

/// 客户端核心与服务端交互的安全约束：
/// - base_url 的 http 仅允许本机回环（联调/测试）；
/// - 非回环地址必须 https/wss，且始终校验服务端证书。
pub fn ws_url_for(base: &str) -> Result<String, String> {
    let mut u = url::Url::parse(base).map_err(|_| "服务端地址无效".to_string())?;
    let host = u.host_str().unwrap_or("").to_string();
    match u.scheme() {
        "https" => { u.set_scheme("wss").ok(); }
        "http" => {
            if host != "127.0.0.1" && host != "localhost" {
                return Err("非回环地址禁止使用明文 ws/http".into());
            }
            u.set_scheme("ws").ok();
        }
        _ => return Err("服务端地址只支持 http/https".into()),
    }
    let base_path = u.path().trim_end_matches('/').to_string();
    u.set_path(&format!("{}/device/serial/ws", base_path));
    Ok(u.to_string())
}

pub fn api_url_for(base: &str, path: &str) -> String {
    format!("{}/{}", base.trim_end_matches('/'), path.trim_start_matches('/'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ws_url_rules() {
        assert_eq!(ws_url_for("https://areon.example.com").unwrap(), "wss://areon.example.com/device/serial/ws");
        assert_eq!(ws_url_for("http://127.0.0.1:12401").unwrap(), "ws://127.0.0.1:12401/device/serial/ws");
        assert!(ws_url_for("http://192.168.1.10:12401").is_err());
    }

    #[test]
    fn server_frame_config_parses() {
        let inst: ServerInstance = serde_json::from_value(serde_json::json!({
            "instance_id": "inst-1", "port_name": "COM3", "enabled": true, "protocol_type": "json",
            "parser": { "format": "json", "frame": { "mode": "json_stream", "max_frame_bytes": 4096 } }
        })).unwrap();
        assert!(matches!(inst.frame_spec(), FrameSpec::JsonStream { .. }));
        assert_eq!(inst.data_format(), "json");
    }
}
