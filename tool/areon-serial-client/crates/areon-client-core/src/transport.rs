//! 客户端传输层：HTTPS（注册/认证/配置）与 WSS（数据/状态/配置下发）。
//!
//! - 直连 AREON 服务端，不经过 RabbitMQ / MQTT 网关；
//! - HTTPS/WSS 默认校验服务端证书（rustls + webpki 根证书），非回环地址禁止明文；
//! - WSS 单连接监督任务：断线/服务端关闭/认证失败后按退避重连，不重复创建消费者；
//! - 数据帧按 `sequence_id` 发送并等待 ACK，由 service 决定删除或保留补传。

use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

use crate::cache::CachedFrame;
use crate::protocol::{
    api_url_for, ws_url_for, AckMsg, DataFrameMsg, InstanceReport, RegisterData, RegisterRequest,
    RegisterResponse, ServerConfig, ServerInstance,
};

#[derive(Debug, Clone)]
pub enum ApiError {
    Unauthorized { code: String, message: String },
    Network(String),
    Http(u16, String),
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ApiError::Unauthorized { code, message } => write!(f, "认证失败({code}): {message}"),
            ApiError::Network(e) => write!(f, "网络错误: {e}"),
            ApiError::Http(s, m) => write!(f, "HTTP {s}: {m}"),
        }
    }
}

#[derive(Clone)]
pub struct ApiClient {
    pub base_url: String,
    pub client_no: String,
    pub token: String,
    pub client_version: String,
    pub hostname: String,
    pub os: String,
    http: reqwest::Client,
}

impl ApiClient {
    pub fn new(base_url: &str, client_no: &str, token: &str) -> Result<Self, String> {
        let http = reqwest::Client::builder()
            .https_only(false) // 非回环地址在 URL 校验阶段已禁止 http
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self {
            base_url: base_url.trim_end_matches('/').to_string(),
            client_no: client_no.to_string(),
            token: token.to_string(),
            client_version: crate::VERSION.to_string(),
            hostname: hostname(),
            os: if cfg!(windows) { "windows".into() } else { "linux".into() },
            http,
        })
    }

    /// 首次注册：返回 pending 状态与仅本次可见的令牌；管理员审核后客户端才可连接。
    pub async fn register(base_url: &str, req: &RegisterRequest) -> Result<RegisterData, String> {
        let http = reqwest::Client::builder().timeout(Duration::from_secs(10)).build().map_err(|e| e.to_string())?;
        let url = api_url_for(base_url, "/device/api/serial/register");
        let resp = http.post(url).json(req).send().await.map_err(|e| format!("注册请求失败: {e}"))?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if status.as_u16() == 429 {
            return Err("注册请求过于频繁，请稍后重试".into());
        }
        let parsed: RegisterResponse = serde_json::from_str(&text)
            .map_err(|_| format!("注册响应无效 (HTTP {})", status.as_u16()))?;
        if !parsed.success || parsed.data.is_none() {
            return Err(if parsed.message.is_empty() { "注册失败".into() } else { parsed.message });
        }
        Ok(parsed.data.unwrap())
    }

    pub async fn fetch_config(&self) -> Result<ServerConfig, ApiError> {
        let url = api_url_for(&self.base_url, "/device/api/serial/client/config");
        let resp = self
            .http
            .get(url)
            .query(&[
                ("client_version", self.client_version.as_str()),
                ("os", self.os.as_str()),
                ("hostname", self.hostname.as_str()),
            ])
            .header("x-client-no", &self.client_no)
            .header("authorization", format!("Bearer {}", self.token))
            .send()
            .await
            .map_err(|e| ApiError::Network(e.to_string()))?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if status.as_u16() == 401 {
            return Err(parse_auth_error(&text));
        }
        if !status.is_success() {
            return Err(ApiError::Http(status.as_u16(), text.chars().take(200).collect()));
        }
        let v: Value = serde_json::from_str(&text).map_err(|e| ApiError::Network(e.to_string()))?;
        let data = v.get("data").cloned().unwrap_or(Value::Null);
        serde_json::from_value::<ServerConfig>(data).map_err(|e| ApiError::Network(format!("配置格式无效: {e}")))
    }

    pub async fn post_status(
        &self,
        reports: &[InstanceReport],
        config_version: &str,
    ) -> Result<(u32, Vec<String>, Option<ServerConfig>), ApiError> {
        let url = api_url_for(&self.base_url, "/device/api/serial/client/status");
        let body = json!({
            "client_version": self.client_version,
            "os": self.os,
            "hostname": self.hostname,
            "config_version": config_version,
            "serial_instances": reports,
        });
        let resp = self
            .http
            .post(url)
            .header("x-client-no", &self.client_no)
            .header("authorization", format!("Bearer {}", self.token))
            .json(&body)
            .send()
            .await
            .map_err(|e| ApiError::Network(e.to_string()))?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if status.as_u16() == 401 {
            return Err(parse_auth_error(&text));
        }
        if !status.is_success() {
            return Err(ApiError::Http(status.as_u16(), text.chars().take(200).collect()));
        }
        let v: Value = serde_json::from_str(&text).map_err(|e| ApiError::Network(e.to_string()))?;
        let data = v.get("data").cloned().unwrap_or(Value::Null);
        let accepted = data.get("accepted").and_then(|x| x.as_u64()).unwrap_or(0) as u32;
        let errors = data
            .get("errors")
            .and_then(|x| x.as_array())
            .map(|arr| arr.iter().map(|e| e.to_string()).collect())
            .unwrap_or_default();
        let config = data
            .get("config")
            .filter(|c| !c.is_null())
            .cloned()
            .and_then(|c| serde_json::from_value::<ServerConfig>(c).ok());
        Ok((accepted, errors, config))
    }
}

fn parse_auth_error(text: &str) -> ApiError {
    let v: Value = serde_json::from_str(text).unwrap_or(Value::Null);
    ApiError::Unauthorized {
        code: v.get("code").and_then(|c| c.as_str()).unwrap_or("unauthorized").to_string(),
        message: v.get("message").and_then(|c| c.as_str()).unwrap_or("未授权").to_string(),
    }
}

pub fn hostname() -> String {
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .unwrap_or_else(|_| "areon-client".into())
        .chars().take(128).collect()
}

#[derive(Debug)]
pub enum WsControl {
    Data(CachedFrame),
    Status { reports: Vec<InstanceReport>, config_version: String },
    RequestConfig,
}

#[derive(Debug)]
pub enum WsEvent {
    AuthOk { config: ServerConfig, heartbeat_sec: u64 },
    Config(ServerConfig),
    Ack { sequence_id: String, status: String, reason: String, points: u32 },
    AuthError { code: String, message: String },
    Disconnected(String),
    Error(String),
}

/// 单个 WSS 监督任务：认证、心跳、发送、ACK 回传、配置下发与断线重连。
pub async fn run_ws_supervisor(
    api: ApiClient,
    mut control: mpsc::Receiver<WsControl>,
    events: mpsc::Sender<WsEvent>,
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
) {
    let mut backoff_ms: u64 = 1000;
    loop {
        if stop.load(std::sync::atomic::Ordering::SeqCst) {
            break;
        }
        let ws_url = match ws_url_for(&api.base_url) {
            Ok(u) => u,
            Err(e) => {
                let _ = events.send(WsEvent::Error(e)).await;
                break;
            }
        };
        match tokio::time::timeout(Duration::from_secs(10), tokio_tungstenite::connect_async(&ws_url)).await {
            Ok(Ok((stream, _))) => {
                backoff_ms = 1000;
                let (mut sink, mut stream) = stream.split();
                let auth = json!({
                    "type": "auth",
                    "client_no": api.client_no,
                    "token": api.token,
                    "client_version": api.client_version,
                    "os": api.os,
                    "hostname": api.hostname
                });
                if let Err(e) = sink.send(Message::Text(auth.to_string())).await {
                    let _ = events.send(WsEvent::Disconnected(format!("发送认证失败: {e}"))).await;
                    sleep_or_stop(backoff_ms, &stop).await;
                    continue;
                }
                // 等待 auth_ok / auth_error（服务端 10 秒内响应）
                let mut auth_ok = false;
                let mut heartbeat_sec = 15u64;
                loop {
                    match tokio::time::timeout(Duration::from_secs(12), stream.next()).await {
                        Ok(Some(Ok(Message::Text(text)))) => {
                            let Ok(v) = serde_json::from_str::<Value>(&text) else { continue; };
                            match v.get("type").and_then(|t| t.as_str()).unwrap_or("") {
                                "auth_ok" => {
                                    heartbeat_sec = v.get("heartbeat_sec").and_then(|x| x.as_u64()).unwrap_or(15).clamp(5, 60);
                                    let cfg: Option<ServerConfig> = v
                                        .get("config")
                                        .cloned()
                                        .and_then(|c| serde_json::from_value::<ServerConfig>(c).ok());
                                    if let Some(config) = cfg {
                                        let _ = events.send(WsEvent::AuthOk { config, heartbeat_sec }).await;
                                        auth_ok = true;
                                        break;
                                    }
                                }
                                "auth_error" => {
                                    let code = v.get("code").and_then(|x| x.as_str()).unwrap_or("auth_error").to_string();
                                    let message = v.get("message").and_then(|x| x.as_str()).unwrap_or("认证失败").to_string();
                                    let _ = events.send(WsEvent::AuthError { code, message }).await;
                                    break;
                                }
                                _ => {}
                            }
                        }
                        Ok(Some(Ok(_))) => {}
                        Ok(Some(Err(e))) => {
                            let _ = events.send(WsEvent::Disconnected(format!("连接错误: {e}"))).await;
                            break;
                        }
                        Ok(None) => {
                            let _ = events.send(WsEvent::Disconnected("服务端关闭连接".into())).await;
                            break;
                        }
                        Err(_) => {
                            let _ = events.send(WsEvent::Disconnected("认证超时".into())).await;
                            break;
                        }
                    }
                }
                if !auth_ok {
                    sleep_or_stop(backoff_ms.max(3000), &stop).await;
                    backoff_ms = (backoff_ms * 2).min(30_000);
                    continue;
                }
                let mut ping_timer = tokio::time::interval(Duration::from_secs(heartbeat_sec));
                ping_timer.tick().await;
                let mut connected = true;
                while connected && !stop.load(std::sync::atomic::Ordering::SeqCst) {
                    tokio::select! {
                        _ = ping_timer.tick() => {
                            let ping = json!({"type":"ping","ts": crate::cache::now_ms()});
                            if sink.send(Message::Text(ping.to_string())).await.is_err() {
                                let _ = events.send(WsEvent::Disconnected("心跳发送失败".into())).await;
                                break;
                            }
                        }
                        ctrl = control.recv() => {
                            match ctrl {
                                Some(WsControl::Data(frame)) => {
                                    let msg = DataFrameMsg {
                                        r#type: "data".into(),
                                        instance_id: frame.instance_id,
                                        sequence_id: frame.sequence_id,
                                        protocol_type: frame.protocol_type,
                                        data_format: frame.data_format,
                                        raw_data: frame.raw_data,
                                        measurement_timestamp: frame.measurement_timestamp,
                                        collection_timestamp: Some(frame.collection_timestamp),
                                        client_timestamp: Some(frame.client_timestamp),
                                        serial_port: frame.serial_port,
                                        connection_status: frame.connection_status,
                                    };
                                    let body = serde_json::to_string(&msg).unwrap_or_default();
                                    if sink.send(Message::Text(body)).await.is_err() {
                                        let _ = events.send(WsEvent::Disconnected("数据发送失败".into())).await;
                                        break;
                                    }
                                }
                                Some(WsControl::Status { reports, config_version }) => {
                                    let msg = json!({
                                        "type": "status",
                                        "config_version": config_version,
                                        "client_version": api.client_version,
                                        "serial_instances": reports,
                                    });
                                    if sink.send(Message::Text(msg.to_string())).await.is_err() {
                                        let _ = events.send(WsEvent::Disconnected("状态发送失败".into())).await;
                                        break;
                                    }
                                }
                                Some(WsControl::RequestConfig) => {
                                    let msg = json!({"type":"config_request"});
                                    let _ = sink.send(Message::Text(msg.to_string())).await;
                                }
                                None => {
                                    connected = false;
                                }
                            }
                        }
                        incoming = stream.next() => {
                            match incoming {
                                Some(Ok(Message::Text(text))) => {
                                    handle_server_message(&text, &events).await;
                                }
                                Some(Ok(Message::Ping(p))) => {
                                    let _ = sink.send(Message::Pong(p)).await;
                                }
                                Some(Ok(Message::Close(_))) => {
                                    let _ = events.send(WsEvent::Disconnected("连接已关闭".into())).await;
                                    break;
                                }
                                Some(Err(e)) => {
                                    let _ = events.send(WsEvent::Disconnected(format!("读取失败: {e}"))).await;
                                    break;
                                }
                                _ => {}
                            }
                        }
                    }
                }
            }
            Ok(Err(e)) => {
                let _ = events.send(WsEvent::Disconnected(format!("连接失败: {e}"))).await;
            }
            Err(_) => {
                let _ = events.send(WsEvent::Disconnected("连接超时".into())).await;
            }
        }
        sleep_or_stop(backoff_ms, &stop).await;
        backoff_ms = (backoff_ms * 2).min(30_000);
    }
}

async fn handle_server_message(text: &str, events: &mpsc::Sender<WsEvent>) {
    let Ok(v) = serde_json::from_str::<Value>(text) else { return; };
    let typ = v.get("type").and_then(|t| t.as_str()).unwrap_or("");
    match typ {
        "ack" | "nack" => {
            if let Ok(ack) = serde_json::from_value::<AckMsg>(v) {
                if let Some(seq) = ack.sequence_id {
                    let status = ack.status.unwrap_or_else(|| if ack.r#type == "nack" { "error".into() } else { "ok".into() });
                    let reason = ack.reason.unwrap_or_else(|| ack.code.unwrap_or_else(|| ack.message.unwrap_or_default()));
                    let _ = events.send(WsEvent::Ack {
                        sequence_id: seq,
                        status,
                        reason,
                        points: ack.points_inserted.unwrap_or(0),
                    }).await;
                }
            }
        }
        "config" => {
            if let Some(c) = v.get("config").cloned().and_then(|c| serde_json::from_value::<ServerConfig>(c).ok()) {
                let _ = events.send(WsEvent::Config(c)).await;
            }
        }
        "auth_error" => {
            let code = v.get("code").and_then(|x| x.as_str()).unwrap_or("auth_error").to_string();
            let message = v.get("message").and_then(|x| x.as_str()).unwrap_or("认证失败").to_string();
            let _ = events.send(WsEvent::AuthError { code, message }).await;
        }
        "error" => {
            let msg = v.get("message").and_then(|x| x.as_str()).unwrap_or("服务端错误").to_string();
            let _ = events.send(WsEvent::Error(msg)).await;
        }
        _ => {}
    }
}

async fn sleep_or_stop(ms: u64, stop: &std::sync::Arc<std::sync::atomic::AtomicBool>) {
    let mut left = ms;
    while left > 0 && !stop.load(std::sync::atomic::Ordering::SeqCst) {
        let step = left.min(200);
        tokio::time::sleep(Duration::from_millis(step)).await;
        left -= step;
    }
}

/// 从服务端配置中提取需要采集的实例（已绑定、可用、Ingest 就绪）。
pub fn active_instances(cfg: &ServerConfig) -> Vec<&ServerInstance> {
    cfg.serial_instances
        .iter()
        .filter(|i| i.enabled && i.ingest_ready)
        .collect()
}
