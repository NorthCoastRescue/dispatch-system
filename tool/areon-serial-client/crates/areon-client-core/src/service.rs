//! 后台采集服务编排。
//!
//! 职责：
//! - 加载本地配置与凭据、维护有界本地缓存；
//! - 根据服务端下发的绑定配置启停各串口采集线程（一实例一线程，互不影响）；
//! - 通过单条 WSS 连接上传数据帧、状态与心跳，处理 ACK 与断线补传；
//! - 通过本地 IPC 向桌面界面提供状态、调试数据、串口测试与本地配置管理。

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;

use crate::cache::{now_ms, CachedFrame, FrameCache};
use crate::config::{load_config, save_config, secrets, ClientConfig, LocalSerialInstance, SerialParams};
use crate::framing::FrameSpec;
use crate::protocol::{InstanceReport, ServerConfig};
use crate::serial::{self, PortConfig, PortEvent};
use crate::transport::{run_ws_supervisor, ApiClient, WsControl, WsEvent};

const DEBUG_RING: usize = 200;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DebugEntry {
    pub at_ms: u64,
    pub instance_id: String,
    pub port_name: String,
    pub direction: String,
    /// rx_frame / rx_error / status / ack
    pub kind: String,
    pub raw_text: String,
    pub raw_hex: String,
    pub protocol_type: String,
    pub data_format: String,
    pub status: String,
    pub detail: String,
    pub measurement_timestamp: Option<String>,
    pub collection_timestamp: String,
    pub upload_status: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct InstanceRuntime {
    pub instance_id: String,
    pub port_name: String,
    pub device_no: String,
    pub protocol_type: String,
    pub data_format: String,
    pub local_status: String,
    pub last_error: String,
    pub frames_received: u64,
    pub bytes_received: u64,
    pub reconnects: u64,
    pub buffer_count: u64,
    pub connected_at: Option<String>,
    pub last_data_at: Option<String>,
    pub params: Option<SerialParams>,
    pub binding_enabled: bool,
    pub parser_key: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ServiceSnapshot {
    pub service_running: bool,
    pub client_no: String,
    pub client_name: String,
    pub server_url: String,
    pub ws_status: String,
    pub ws_last_error: String,
    pub authorized: bool,
    pub last_heartbeat_at: Option<String>,
    pub config_version: String,
    pub service_enabled: bool,
    pub cache_frames: usize,
    pub cache_bytes: u64,
    pub instances: Vec<InstanceRuntime>,
}

struct SerialTask {
    stop: Arc<AtomicBool>,
    handle: Option<std::thread::JoinHandle<()>>,
    spec_key: String,
}

pub struct ServiceState {
    pub config: RwLock<ClientConfig>,
    pub server_config: RwLock<Option<ServerConfig>>,
    pub snapshot: RwLock<ServiceSnapshot>,
    pub debug: RwLock<VecDeque<DebugEntry>>,
    pub cache: RwLock<Option<Arc<FrameCache>>>,
    pub data_dir: PathBuf,
}

pub fn iso_from_ms(ms: u64) -> String {
    let d = std::time::UNIX_EPOCH + std::time::Duration::from_millis(ms);
    let dt: chrono::DateTime<chrono::Utc> = d.into();
    dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn encode_frame(bytes: &[u8], protocol_type: &str, data_format: &str) -> String {
    if data_format == "hex" || protocol_type == "binary" {
        hex::encode_upper(bytes)
    } else {
        String::from_utf8_lossy(bytes).trim_end_matches(['\r', '\n']).to_string()
    }
}

impl ServiceState {
    pub fn new(data_dir: PathBuf, config: ClientConfig) -> Self {
        Self {
            snapshot: RwLock::new(ServiceSnapshot {
                service_running: true,
                client_no: config.client_no.clone(),
                client_name: config.client_name.clone(),
                server_url: config.server_url.clone(),
                ws_status: "starting".into(),
                ..Default::default()
            }),
            config: RwLock::new(config),
            server_config: RwLock::new(None),
            debug: RwLock::new(VecDeque::new()),
            cache: RwLock::new(None),
            data_dir,
        }
    }

    pub fn push_debug(&self, entry: DebugEntry) {
        let mut ring = self.debug.write();
        ring.push_back(entry);
        while ring.len() > DEBUG_RING {
            ring.pop_front();
        }
    }

    pub fn debug_recent(&self, limit: usize) -> Vec<DebugEntry> {
        let ring = self.debug.read();
        let skip = ring.len().saturating_sub(limit.min(DEBUG_RING));
        ring.iter().skip(skip).cloned().collect()
    }

    pub fn snapshot_json(&self) -> ServiceSnapshot {
        let mut snap = self.snapshot.read().clone();
        if let Some(cache) = self.cache.read().as_ref() {
            let (count, bytes) = cache.size();
            snap.cache_frames = count;
            snap.cache_bytes = bytes;
        }
        snap
    }
}

pub struct Service {
    pub state: Arc<ServiceState>,
    config_path: PathBuf,
    stop: Arc<AtomicBool>,
    serial_tasks: parking_lot::Mutex<HashMap<String, SerialTask>>,
}

impl Service {
    pub fn new(data_dir: impl Into<PathBuf>) -> Result<Self, String> {
        let data_dir = data_dir.into();
        let config_path = data_dir.join("config.json");
        let config = load_config(&config_path)?;
        let cache = Arc::new(FrameCache::new(data_dir.join("queue"), config.cache.clone())?);
        let state = Arc::new(ServiceState::new(data_dir.clone(), config));
        *state.cache.write() = Some(cache);
        Ok(Self {
            state,
            config_path,
            stop: Arc::new(AtomicBool::new(false)),
            serial_tasks: parking_lot::Mutex::new(HashMap::new()),
        })
    }

    pub fn config_path(&self) -> &std::path::Path {
        &self.config_path
    }

    /// 启动后台服务主循环（阻塞直到 shutdown 或 Ctrl+C）。
    pub async fn run(&self) {
        let (port_tx, mut port_rx) = mpsc::channel::<PortEvent>(4096);
        let (ws_tx, ws_rx) = mpsc::channel::<WsControl>(4096);
        let (ev_tx, mut ev_rx) = mpsc::channel::<WsEvent>(512);

        // IPC 服务（桌面界面通过带令牌的本地 IPC 访问，仅数据面/只读诊断方法）
        {
            let bridge = IpcBridge {
                state: self.state.clone(),
                ws_tx: ws_tx.clone(),
                config_path: self.config_path.clone(),
            };
            let data_dir = self.state.data_dir.clone();
            tokio::spawn(async move {
                if let Err(e) = crate::ipc::serve(data_dir, bridge).await {
                    tracing::warn!("[ipc] 服务停止: {e}");
                }
            });
        }

        // WSS 单连接监督任务：凭据缺失或未授权时给出明确状态并等待（不创建重复连接任务）
        {
            let cfg = self.state.config.read().clone();
            let token = secrets::load_token(&self.state.data_dir).unwrap_or_default();
            match ApiClient::new(&cfg.server_url, &cfg.client_no, &token) {
                Ok(api) => {
                    let stop = self.stop.clone();
                    tokio::spawn(async move {
                        run_ws_supervisor(api, ws_rx, ev_tx, stop).await;
                    });
                }
                Err(e) => {
                    let _ = ev_tx.send(WsEvent::Error(e)).await;
                }
            }
        }

        let mut status_tick = tokio::time::interval(std::time::Duration::from_secs(5));
        let mut sync_tick = tokio::time::interval(std::time::Duration::from_secs(1));
        let mut prune_tick = tokio::time::interval(std::time::Duration::from_secs(60));

        loop {
            tokio::select! {
                Some(pe) = port_rx.recv() => {
                    self.handle_port_event(pe, &ws_tx).await;
                }
                Some(ev) = ev_rx.recv() => {
                    self.handle_ws_event(ev, &ws_tx).await;
                }
                _ = sync_tick.tick() => {
                    self.sync_serial_tasks(&port_tx).await;
                }
                _ = status_tick.tick() => {
                    self.report_status(&ws_tx).await;
                }
                _ = prune_tick.tick() => {
                    if let Some(cache) = self.state.cache.read().clone() {
                        let n = cache.prune_expired();
                        if n > 0 { tracing::info!("[cache] 清理过期缓存 {n} 帧"); }
                    }
                }
            }
            if self.stop.load(Ordering::SeqCst) {
                break;
            }
        }
        self.stop_all_serial();
    }

    pub fn shutdown(&self) {
        self.stop.store(true, Ordering::SeqCst);
    }

    fn stop_all_serial(&self) {
        let mut tasks = self.serial_tasks.lock();
        for (_, t) in tasks.drain() {
            t.stop.store(true, Ordering::SeqCst);
            if let Some(h) = t.handle {
                let _ = h.join();
            }
        }
    }

    /// 按本地配置 + 服务端绑定配置同步串口采集线程（每实例独立线程，配置变更时重建）。
    async fn sync_serial_tasks(&self, port_tx: &mpsc::Sender<PortEvent>) {
        let cfg = self.state.config.read().clone();
        let server_cfg = self.state.server_config.read().clone();
        let mut desired: HashMap<String, (String, SerialParams, FrameSpec)> = HashMap::new();
        for li in &cfg.local_instances {
            if !li.enabled {
                continue;
            }
            let server_inst = server_cfg
                .as_ref()
                .and_then(|c| c.serial_instances.iter().find(|i| i.instance_id == li.instance_id));
            let port_name = server_inst
                .map(|s| s.port_name.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| li.port_name.clone());
            let params = server_inst
                .and_then(|s| s.params.clone())
                .unwrap_or_else(|| li.params.clone());
            let frame = server_inst
                .map(|s| s.frame_spec())
                .unwrap_or(FrameSpec::JsonStream { max_frame_bytes: Some(4096) });
            // 服务端明确停用绑定时不采集（避免无效上传）
            if let Some(s) = server_inst {
                if !s.enabled || !s.ingest_ready {
                    continue;
                }
            }
            desired.insert(li.instance_id.clone(), (port_name, params, frame));
        }

        let mut tasks = self.serial_tasks.lock();
        let remove_keys: Vec<String> = tasks.keys().filter(|k| !desired.contains_key(*k)).cloned().collect();
        for k in remove_keys {
            if let Some(t) = tasks.remove(&k) {
                t.stop.store(true, Ordering::SeqCst);
                if let Some(h) = t.handle { let _ = h.join(); }
            }
        }
        let os = if cfg!(windows) { "windows" } else { "linux" };
        for (id, (port_name, params, frame)) in desired {
            let spec_key = format!("{port_name}|{}|{}",
                serde_json::to_string(&params).unwrap_or_default(),
                serde_json::to_string(&frame).unwrap_or_default());
            if let Some(t) = tasks.get(&id) {
                if t.spec_key == spec_key {
                    continue;
                }
                t.stop.store(true, Ordering::SeqCst);
                if let Some(t) = tasks.remove(&id) {
                    if let Some(h) = t.handle { let _ = h.join(); }
                }
            }
            let stop_flag = Arc::new(AtomicBool::new(false));
            let cfg_port = PortConfig {
                instance_id: id.clone(),
                port_name: port_name.clone(),
                params: params.clone(),
                frame,
                os: os.to_string(),
            };
            let handle = serial::spawn_reader(cfg_port, port_tx.clone(), stop_flag.clone());
            tasks.insert(id.clone(), SerialTask {
                stop: stop_flag,
                handle: Some(handle),
                spec_key,
            });
            {
                let mut snap = self.state.snapshot.write();
                if let Some(cur) = snap.instances.iter_mut().find(|i| i.instance_id == id) {
                    cur.params = Some(params);
                    cur.port_name = port_name;
                }
            }
        }
    }

    pub async fn apply_server_config(&self, cfg: ServerConfig) {
        let mut local = self.state.config.read().clone();
        let mut seen = std::collections::HashSet::new();
        for si in &cfg.serial_instances {
            seen.insert(si.instance_id.clone());
            let params = si.params.clone().unwrap_or_default();
            if let Some(li) = local.local_instances.iter_mut().find(|i| i.instance_id == si.instance_id) {
                if !si.port_name.trim().is_empty() {
                    li.port_name = si.port_name.clone();
                }
                li.params = params.clone();
                li.enabled = si.enabled && si.ingest_ready;
            } else if si.enabled {
                local.local_instances.push(LocalSerialInstance {
                    instance_id: si.instance_id.clone(),
                    port_name: si.port_name.clone(),
                    label: si.device_no.clone(),
                    enabled: si.enabled && si.ingest_ready,
                    params: params.clone(),
                });
            }
        }
        for li in local.local_instances.iter_mut() {
            if !seen.contains(&li.instance_id) {
                // 服务端解绑/停止下发：停止采集但保留本地串口配置，不删除 AREON 档案
                li.enabled = false;
            }
        }
        let _ = save_config(&self.config_path, &local);
        *self.state.config.write() = local;
        {
            let mut snap = self.state.snapshot.write();
            snap.config_version = cfg.config_version.clone();
            snap.service_enabled = cfg.service_enabled;
            snap.instances.retain(|i| seen.contains(&i.instance_id));
            for si in &cfg.serial_instances {
                let params = si.params.clone().unwrap_or_default();
                match snap.instances.iter_mut().find(|i| i.instance_id == si.instance_id) {
                    Some(e) => {
                        e.port_name = si.port_name.clone();
                        e.device_no = si.device_no.clone();
                        e.protocol_type = si.protocol_type.clone();
                        e.data_format = si.data_format().to_string();
                        e.params = Some(params);
                        e.binding_enabled = si.enabled && si.ingest_ready;
                        e.parser_key = si.parser.as_ref().map(|p| p.parser_key.clone()).unwrap_or_default();
                    }
                    None => snap.instances.push(InstanceRuntime {
                        instance_id: si.instance_id.clone(),
                        port_name: si.port_name.clone(),
                        device_no: si.device_no.clone(),
                        protocol_type: si.protocol_type.clone(),
                        data_format: si.data_format().to_string(),
                        local_status: "stopped".into(),
                        params: Some(params),
                        binding_enabled: si.enabled && si.ingest_ready,
                        parser_key: si.parser.as_ref().map(|p| p.parser_key.clone()).unwrap_or_default(),
                        ..Default::default()
                    }),
                }
            }
        }
        *self.state.server_config.write() = Some(cfg);
    }

    async fn handle_port_event(&self, ev: PortEvent, ws_tx: &mpsc::Sender<WsControl>) {
        match ev {
            PortEvent::Status { instance_id, status, error, reconnects } => {
                {
                    let mut snap = self.state.snapshot.write();
                    if let Some(i) = snap.instances.iter_mut().find(|i| i.instance_id == instance_id) {
                        i.local_status = status.clone();
                        i.last_error = error.clone();
                        i.reconnects = reconnects;
                        if status == "connected" {
                            i.connected_at = Some(iso_from_ms(now_ms()));
                        }
                    }
                }
                self.state.push_debug(DebugEntry {
                    at_ms: now_ms(),
                    instance_id,
                    port_name: String::new(),
                    direction: "status".into(),
                    kind: "status".into(),
                    raw_text: String::new(),
                    raw_hex: String::new(),
                    protocol_type: String::new(),
                    data_format: String::new(),
                    status,
                    detail: error,
                    measurement_timestamp: None,
                    collection_timestamp: iso_from_ms(now_ms()),
                    upload_status: String::new(),
                });
            }
            PortEvent::FrameError { instance_id, reason, bytes } => {
                self.state.push_debug(DebugEntry {
                    at_ms: now_ms(),
                    instance_id,
                    port_name: String::new(),
                    direction: "rx".into(),
                    kind: "rx_error".into(),
                    raw_text: String::new(),
                    raw_hex: String::new(),
                    protocol_type: String::new(),
                    data_format: String::new(),
                    status: "error".into(),
                    detail: format!("{reason} ({bytes} bytes)"),
                    measurement_timestamp: None,
                    collection_timestamp: iso_from_ms(now_ms()),
                    upload_status: String::new(),
                });
            }
            PortEvent::Frame { instance_id, bytes, collected_at_ms, port_name } => {
                let (device_no, protocol_type, data_format) = {
                    let snap = self.state.snapshot.read();
                    match snap.instances.iter().find(|i| i.instance_id == instance_id) {
                        Some(i) => (
                            i.device_no.clone(),
                            if i.protocol_type.is_empty() { "text".to_string() } else { i.protocol_type.clone() },
                            if i.data_format.is_empty() { "text".to_string() } else { i.data_format.clone() },
                        ),
                        None => (String::new(), "text".into(), "text".into()),
                    }
                };
                let raw_data = encode_frame(&bytes, &protocol_type, &data_format);
                let sequence = format!("{}-{}-{}", instance_id, collected_at_ms, random_suffix());
                let now = now_ms();
                let frame = CachedFrame {
                    sequence_id: sequence.clone(),
                    instance_id: instance_id.clone(),
                    device_no: device_no.clone(),
                    protocol_type: protocol_type.clone(),
                    data_format: data_format.clone(),
                    raw_data: raw_data.clone(),
                    // 设备测量时间由服务端解析模板/协议解析确定；客户端不冒充设备时间
                    measurement_timestamp: None,
                    collection_timestamp: iso_from_ms(collected_at_ms),
                    client_timestamp: iso_from_ms(now),
                    serial_port: port_name.clone(),
                    connection_status: "online".into(),
                    created_at_ms: now,
                    attempts: 0,
                    last_error: String::new(),
                };
                let mut upload_status = "queued".to_string();
                if let Some(cache) = self.state.cache.read().clone() {
                    if let Err(e) = cache.enqueue(&frame) {
                        upload_status = format!("cache_error:{e}");
                        tracing::warn!("[cache] 入队失败: {e}");
                    }
                }
                {
                    let mut snap = self.state.snapshot.write();
                    if let Some(i) = snap.instances.iter_mut().find(|i| i.instance_id == instance_id) {
                        i.frames_received += 1;
                        i.bytes_received += bytes.len() as u64;
                        i.last_data_at = Some(iso_from_ms(collected_at_ms));
                    }
                }
                let raw_text = if data_format == "hex" { String::new() } else { raw_data.clone() };
                let raw_hex = if data_format == "hex" { raw_data.clone() } else { hex::encode(&bytes) };
                self.state.push_debug(DebugEntry {
                    at_ms: collected_at_ms,
                    instance_id,
                    port_name,
                    direction: "rx".into(),
                    kind: "rx_frame".into(),
                    raw_text,
                    raw_hex,
                    protocol_type,
                    data_format,
                    status: "framed".into(),
                    detail: String::new(),
                    measurement_timestamp: None,
                    collection_timestamp: iso_from_ms(collected_at_ms),
                    upload_status,
                });
                // 在线时立即上传；离线时保留在缓存中，重连认证后补传
                if let Err(_) = ws_tx.try_send(WsControl::Data(frame)) {
                    // WSS 通道繁忙时已保存在本地缓存，由补传机制发送
                }
            }
        }
    }

    async fn handle_ws_event(&self, ev: WsEvent, ws_tx: &mpsc::Sender<WsControl>) {
        match ev {
            WsEvent::AuthOk { config, .. } => {
                {
                    let mut snap = self.state.snapshot.write();
                    snap.authorized = true;
                    snap.ws_status = "connected".into();
                    snap.ws_last_error.clear();
                    snap.last_heartbeat_at = Some(iso_from_ms(now_ms()));
                }
                tracing::info!("[ws] 认证成功，配置版本 {}", config.config_version);
                self.apply_server_config(config).await;
                self.flush_cache(ws_tx).await;
            }
            WsEvent::Config(config) => {
                tracing::info!("[ws] 收到配置更新 {}", config.config_version);
                self.apply_server_config(config).await;
                self.flush_cache(ws_tx).await;
            }
            WsEvent::Ack { sequence_id, status, reason, points } => {
                if let Some(cache) = self.state.cache.read().clone() {
                    match status.as_str() {
                        "ok" | "duplicate" | "rejected" => cache.remove(&sequence_id),
                        _ => cache.mark_failed(&sequence_id, &format!("{status}:{reason}")),
                    }
                }
                self.state.push_debug(DebugEntry {
                    at_ms: now_ms(),
                    instance_id: String::new(),
                    port_name: String::new(),
                    direction: "tx".into(),
                    kind: "ack".into(),
                    raw_text: String::new(),
                    raw_hex: String::new(),
                    protocol_type: String::new(),
                    data_format: String::new(),
                    status: status.clone(),
                    detail: format!("sequence={sequence_id} points={points} reason={reason}"),
                    measurement_timestamp: None,
                    collection_timestamp: iso_from_ms(now_ms()),
                    upload_status: status,
                });
            }
            WsEvent::AuthError { code, message } => {
                let mut snap = self.state.snapshot.write();
                snap.authorized = false;
                snap.ws_status = if code == "client_pending" { "pending_approval".into() } else { "auth_failed".into() };
                snap.ws_last_error = format!("{code}: {message}");
                tracing::warn!("[ws] 认证失败 {code}: {message}");
            }
            WsEvent::Disconnected(reason) => {
                let mut snap = self.state.snapshot.write();
                snap.ws_status = "reconnecting".into();
                snap.ws_last_error = reason.clone();
                tracing::warn!("[ws] 连接断开，准备重连: {reason}");
            }
            WsEvent::Error(e) => {
                self.state.snapshot.write().ws_last_error = e;
            }
        }
    }

    async fn flush_cache(&self, ws_tx: &mpsc::Sender<WsControl>) {
        let Some(cache) = self.state.cache.read().clone() else { return; };
        for frame in cache.list_pending(200) {
            if ws_tx.send(WsControl::Data(frame)).await.is_err() {
                break;
            }
        }
    }

    async fn report_status(&self, ws_tx: &mpsc::Sender<WsControl>) {
        let (reports, version) = {
            let snap = self.state.snapshot.read();
            let reports: Vec<InstanceReport> = snap.instances.iter().map(|i| InstanceReport {
                instance_id: i.instance_id.clone(),
                port_name: i.port_name.clone(),
                params: i.params.clone().unwrap_or_default(),
                enabled: i.binding_enabled,
                status: i.local_status.clone(),
                last_error: i.last_error.clone(),
                frames_received: i.frames_received,
                bytes_received: i.bytes_received,
                reconnects: i.reconnects,
                buffer_count: snap.cache_frames as u64,
                connected_at: i.connected_at.clone(),
                last_data_at: i.last_data_at.clone(),
            }).collect();
            (reports, snap.config_version.clone())
        };
        let _ = ws_tx.send(WsControl::Status { reports, config_version: version }).await;
    }
}

fn random_suffix() -> String {
    use rand::Rng;
    let mut rng = rand::thread_rng();
    format!("{:06x}", rng.gen::<u32>() & 0xFFFFFF)
}

/// IPC 桥接：受控方法（只读诊断、串口测试、本地配置编辑、请求刷新）。
/// 不提供任意系统命令、不直接启停 Windows 服务/systemd 单元。
pub struct IpcBridge {
    pub state: Arc<ServiceState>,
    pub ws_tx: mpsc::Sender<WsControl>,
    pub config_path: PathBuf,
}

impl IpcBridge {
    pub async fn call(&self, method: &str, params: &serde_json::Value) -> Result<serde_json::Value, String> {
        match method {
            "ping" => Ok(serde_json::json!({"pong": true, "version": crate::VERSION})),
            "status" => Ok(serde_json::to_value(self.state.snapshot_json()).unwrap_or_default()),
            "debug_recent" => {
                let limit = params.get("limit").and_then(|v| v.as_u64()).unwrap_or(50).min(DEBUG_RING as u64) as usize;
                Ok(serde_json::json!({"items": self.state.debug_recent(limit)}))
            }
            "list_ports" => {
                let ports: Vec<_> = serial::list_ports()
                    .into_iter()
                    .map(|(name, kind)| serde_json::json!({"port_name": name, "kind": kind}))
                    .collect();
                Ok(serde_json::json!({"ports": ports}))
            }
            "test_port" => {
                let port_name = params.get("port_name").and_then(|v| v.as_str()).unwrap_or("");
                let p: SerialParams = params
                    .get("params")
                    .cloned()
                    .map(|v| serde_json::from_value(v).unwrap_or_default())
                    .unwrap_or_default();
                let os = if cfg!(windows) { "windows" } else { "linux" };
                let checked = crate::platform::validate_port_name(port_name, os)?;
                let builder = serial::build_settings(&p, &checked)?;
                tokio::task::spawn_blocking(move || match builder.open() {
                    Ok(mut port) => {
                        use std::io::Read;
                        let mut buf = [0u8; 64];
                        let _ = port.set_timeout(std::time::Duration::from_millis(300));
                        let sample = port.read(&mut buf).map(|n| n).unwrap_or(0);
                        Ok::<_, String>(serde_json::json!({
                            "ok": true,
                            "port_name": checked,
                            "message": "串口可正常打开",
                            "sample_bytes": sample,
                        }))
                    }
                    Err(e) => Err(format!("打开串口失败: {e}")),
                })
                .await
                .map_err(|e| e.to_string())?
            }
            "update_local_instance" => {
                let inst: LocalSerialInstance = params
                    .get("instance")
                    .cloned()
                    .ok_or_else(|| "缺少串口配置".to_string())
                    .and_then(|v| serde_json::from_value(v).map_err(|e| e.to_string()))?;
                let mut cfg = self.state.config.read().clone();
                let existing = cfg.local_instances.iter().position(|i| i.instance_id == inst.instance_id);
                if let Some(idx) = existing {
                    cfg.local_instances[idx] = inst;
                } else {
                    cfg.local_instances.push(inst);
                }
                save_config(&self.config_path, &cfg)?;
                *self.state.config.write() = cfg;
                let _ = self.ws_tx.send(WsControl::RequestConfig).await;
                Ok(serde_json::json!({"saved": true}))
            }
            "delete_local_instance" => {
                let id = params.get("instance_id").and_then(|v| v.as_str()).unwrap_or("");
                let mut cfg = self.state.config.read().clone();
                cfg.local_instances.retain(|i| i.instance_id != id);
                save_config(&self.config_path, &cfg)?;
                *self.state.config.write() = cfg;
                Ok(serde_json::json!({
                    "deleted": true,
                    "note": "仅删除本地串口配置，不删除 AREON 正式设备档案与历史数据"
                }))
            }
            "reload_config" => {
                let cfg = load_config(&self.config_path)?;
                *self.state.config.write() = cfg;
                let _ = self.ws_tx.send(WsControl::RequestConfig).await;
                Ok(serde_json::json!({"reloaded": true}))
            }
            "request_config" => {
                let _ = self.ws_tx.send(WsControl::RequestConfig).await;
                Ok(serde_json::json!({"requested": true}))
            }
            other => Err(format!("不支持的 IPC 方法: {other}")),
        }
    }
}
