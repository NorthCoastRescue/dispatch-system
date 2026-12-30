//! 串口适配：参数校验、打开、读取循环、热插拔/断线自动重连。
//!
//! 每个串口实例由独立线程运行，单个串口异常（占用/拔出/超时/格式错误）不会影响
//! 其他串口或后台服务进程。参数平台不支持时返回明确错误，不伪造成功。

use std::io::{ErrorKind, Read};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serialport::{DataBits, FlowControl, Parity, SerialPort, StopBits};
use tokio::sync::mpsc::Sender;

use crate::config::SerialParams;
use crate::framing::{FrameEvent, FrameSpec, Framer};
use crate::platform;

#[derive(Debug, Clone)]
pub struct PortConfig {
    pub instance_id: String,
    pub port_name: String,
    pub params: SerialParams,
    pub frame: FrameSpec,
    pub os: String,
}

#[derive(Debug, Clone)]
pub enum PortEvent {
    Status {
        instance_id: String,
        status: String,
        error: String,
        reconnects: u64,
    },
    Frame {
        instance_id: String,
        bytes: Vec<u8>,
        collected_at_ms: u64,
        port_name: String,
    },
    FrameError {
        instance_id: String,
        reason: String,
        bytes: usize,
    },
}

pub fn list_ports() -> Vec<(String, String)> {
    serialport::available_ports()
        .map(|list| {
            list.into_iter()
                .map(|p| {
                    let kind = match p.port_type {
                        serialport::SerialPortType::UsbPort(_) => "usb",
                        serialport::SerialPortType::PciPort => "pci",
                        serialport::SerialPortType::BluetoothPort => "bluetooth",
                        serialport::SerialPortType::Unknown => "unknown",
                    };
                    (p.port_name, kind.to_string())
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 将参数映射为 serialport 选项；平台/驱动不支持的组合返回明确错误。
pub fn build_settings(params: &SerialParams, port_name: &str) -> Result<serialport::SerialPortBuilder, String> {
    params.validate()?;
    let data_bits = match params.data_bits {
        5 => DataBits::Five,
        6 => DataBits::Six,
        7 => DataBits::Seven,
        8 => DataBits::Eight,
        _ => return Err("数据位不支持".into()),
    };
    let stop_bits = match params.stop_bits {
        x if (x - 1.0).abs() < f32::EPSILON => StopBits::One,
        x if (x - 2.0).abs() < f32::EPSILON => StopBits::Two,
        x if (x - 1.5).abs() < f32::EPSILON => {
            return Err("unsupported_stop_bits: 当前平台驱动不支持 1.5 停止位，请改用 1 或 2".into());
        }
        _ => return Err("停止位不支持".into()),
    };
    let parity = match params.parity.as_str() {
        "none" => Parity::None,
        "even" => Parity::Even,
        "odd" => Parity::Odd,
        "mark" | "space" => {
            return Err(format!(
                "unsupported_parity: 当前平台驱动不支持 {} 校验位，请改用 none/even/odd",
                params.parity
            ));
        }
        _ => return Err("校验位不支持".into()),
    };
    let flow = match params.flow_control.as_str() {
        "none" => FlowControl::None,
        "rts_cts" => FlowControl::Hardware,
        "xon_xoff" => FlowControl::Software,
        _ => return Err("流控不支持".into()),
    };
    Ok(serialport::new(port_name, params.baud_rate)
        .data_bits(data_bits)
        .stop_bits(stop_bits)
        .parity(parity)
        .flow_control(flow)
        .timeout(Duration::from_millis(params.receive_timeout_ms.max(10))))
}

fn classify_open_error(msg: &str) -> String {
    let s = msg.to_lowercase();
    if s.contains("busy") || s.contains("access is denied") || s.contains("permission") || s.contains("占用") {
        "port_busy".into()
    } else if s.contains("not found") || s.contains("no such file") || s.contains("enoent") || s.contains("cannot find") {
        "port_missing".into()
    } else {
        "open_failed".into()
    }
}

/// 在独立线程中运行一个串口实例的采集循环（阻塞 IO），事件通过 channel 回传。
pub fn spawn_reader(cfg: PortConfig, tx: Sender<PortEvent>, stop: Arc<AtomicBool>) -> std::thread::JoinHandle<()> {
    std::thread::Builder::new()
        .name(format!("serial-{}", cfg.instance_id))
        .spawn(move || {
            let instance_id = cfg.instance_id.clone();
            let mut reconnects: u64 = 0;
            let mut backoff_ms = cfg.params.reconnect_interval_ms.max(500);
            let send_status = |status: &str, error: &str, re: u64| {
                let _ = tx.blocking_send(PortEvent::Status {
                    instance_id: instance_id.clone(),
                    status: status.into(),
                    error: error.chars().take(240).collect(),
                    reconnects: re,
                });
            };

            loop {
                if stop.load(Ordering::SeqCst) {
                    send_status("stopped", "", reconnects);
                    return;
                }
                let port_check = match platform::validate_port_name(&cfg.port_name, &cfg.os) {
                    Ok(p) => p,
                    Err(e) => {
                        send_status("invalid_port", &e, reconnects);
                        if !cfg.params.auto_reconnect {
                            return;
                        }
                        sleep_stop(&stop, Duration::from_millis(backoff_ms));
                        backoff_ms = (backoff_ms * 2).min(60_000);
                        continue;
                    }
                };
                let mut port = match build_settings(&cfg.params, &port_check)
                    .and_then(|b| b.open().map_err(|e| e.to_string()))
                {
                    Ok(p) => p,
                    Err(e) => {
                        let code = classify_open_error(&e);
                        send_status(&code, &e, reconnects);
                        if !cfg.params.auto_reconnect {
                            return;
                        }
                        sleep_stop(&stop, Duration::from_millis(backoff_ms));
                        backoff_ms = (backoff_ms * 2).min(60_000);
                        reconnects += 1;
                        continue;
                    }
                };

                backoff_ms = cfg.params.reconnect_interval_ms.max(500);
                send_status("connected", "", reconnects);
                let mut framer = match Framer::new(cfg.frame.clone()) {
                    Ok(f) => f,
                    Err(e) => {
                        send_status("error", &format!("帧配置无效: {e}"), reconnects);
                        return;
                    }
                };
                let mut buf = vec![0u8; 4096];
                let mut last_data = Instant::now();
                let timeout_ms = cfg.params.receive_timeout_ms.max(10);

                loop {
                    if stop.load(Ordering::SeqCst) {
                        send_status("stopped", "", reconnects);
                        return;
                    }
                    match port.read(&mut buf) {
                        Ok(n) if n > 0 => {
                            last_data = Instant::now();
                            for ev in framer.push_bytes(&buf[..n]) {
                                emit(&tx, &instance_id, &port_check, ev);
                            }
                        }
                        Ok(_) => {}
                        Err(e) if e.kind() == ErrorKind::TimedOut => {
                            // timeout 模式：空闲超过读取超时把缓冲冲刷为一帧
                            if framer.mode() == "timeout"
                                && framer.pending_bytes() > 0
                                && last_data.elapsed() >= Duration::from_millis(timeout_ms)
                            {
                                for ev in framer.flush_idle() {
                                    emit(&tx, &instance_id, &port_check, ev);
                                }
                            }
                        }
                        Err(e) => {
                            // 串口被拔出/断开/读取错误：冲刷残余并进入自动重连
                            for ev in framer.flush_idle() {
                                emit(&tx, &instance_id, &port_check, ev);
                            }
                            let msg = e.to_string();
                            let s = msg.to_lowercase();
                            let status = if s.contains("no such device") || s.contains("device not configured")
                                || s.contains("disconnected") || s.contains("eio") || s.contains("unplug")
                            {
                                "disconnected"
                            } else {
                                "error"
                            };
                            send_status(status, &msg, reconnects);
                            if !cfg.params.auto_reconnect {
                                return;
                            }
                            sleep_stop(&stop, Duration::from_millis(backoff_ms));
                            backoff_ms = (backoff_ms * 2).min(60_000);
                            reconnects += 1;
                            break;
                        }
                    }
                }
            }
        })
        .expect("spawn serial reader thread")
}

fn emit(tx: &Sender<PortEvent>, instance_id: &str, port_name: &str, ev: FrameEvent) {
    match ev {
        FrameEvent::Frame(bytes) => {
            let _ = tx.blocking_send(PortEvent::Frame {
                instance_id: instance_id.to_string(),
                bytes,
                collected_at_ms: crate::cache::now_ms(),
                port_name: port_name.to_string(),
            });
        }
        FrameEvent::Error { reason, bytes } => {
            let _ = tx.blocking_send(PortEvent::FrameError {
                instance_id: instance_id.to_string(),
                reason,
                bytes,
            });
        }
    }
}

fn sleep_stop(stop: &Arc<AtomicBool>, dur: Duration) {
    let step = Duration::from_millis(100);
    let mut left = dur;
    while left > Duration::ZERO && !stop.load(Ordering::SeqCst) {
        let s = left.min(step);
        std::thread::sleep(s);
        left = left.saturating_sub(s);
    }
}
