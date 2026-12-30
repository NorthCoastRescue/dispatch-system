//! AREON Serial Client 统一核心库（Windows / Linux 共用）。
//!
//! 模块划分：
//! - `config`    本地配置模型与读写（串口实例、服务端地址、缓存上限、TLS 验证默认开启）
//! - `framing`   串口数据分帧（分隔符 / 固定长度 / 帧头帧尾 / 长度字段 / JSON 流）
//! - `serial`    串口参数映射、打开、读取循环、热插拔/断线重连
//! - `protocol`  与服务端的 HTTP/WSS 协议消息（与 apps/device/lib/serialWs.js 对齐）
//! - `cache`     有界本地缓存（断线补传、过期、容量/磁盘保护）
//! - `transport` HTTPS 注册/认证/配置 + WSS 数据上传/心跳/配置下发
//! - `service`   后台采集服务编排（多串口隔离、状态上报、调试环形缓冲）
//! - `ipc`       本地 IPC（Windows 命名管道 / Linux Unix Socket，共享令牌鉴权）
//! - `logging`   日志初始化与敏感信息脱敏

pub mod cache;
pub mod config;
pub mod framing;
pub mod ipc;
pub mod logging;
pub mod platform;
pub mod protocol;
pub mod serial;
pub mod service;
pub mod transport;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
