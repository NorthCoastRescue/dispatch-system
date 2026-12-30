//! AREON Serial Client 后台采集服务入口。
//!
//! - Windows：由 Windows Service (SCM) 启动（`areon-serial-service run`），默认开机自启；
//! - Linux：由 systemd 单元 `areon-serial-client.service` 启动；
//! - 桌面界面关闭不会停止本服务；串口采集、缓存补传、WSS 上传均在后台独立运行。

use std::path::PathBuf;
use std::sync::Arc;

use areon_client_core::config::default_data_dir;
use areon_client_core::logging;
use areon_client_core::service::Service;

fn parse_data_dir() -> PathBuf {
    let mut args = std::env::args().skip(1);
    let mut data_dir = default_data_dir();
    while let Some(a) = args.next() {
        if a == "--data-dir" {
            if let Some(v) = args.next() {
                data_dir = PathBuf::from(v);
            }
        } else if a == "--version" || a == "-V" {
            println!("areon-serial-service {}", areon_client_core::VERSION);
            std::process::exit(0);
        }
    }
    data_dir
}

async fn run_daemon(data_dir: PathBuf) -> anyhow::Result<()> {
    let log_dir = data_dir.join("logs");
    logging::init(&log_dir, "info");
    let service = Arc::new(Service::new(data_dir)?);
    let shutdown_service = service.clone();
    tokio::spawn(async move {
        #[cfg(unix)]
        {
            use tokio::signal::unix::{signal, SignalKind};
            let mut term = signal(SignalKind::terminate()).ok();
            let mut intr = signal(SignalKind::interrupt()).ok();
            tokio::select! {
                _ = async { if let Some(t) = term.as_mut() { t.recv().await; } else { std::future::pending::<()>().await; } } => {}
                _ = async { if let Some(i) = intr.as_mut() { i.recv().await; } else { std::future::pending::<()>().await; } } => {}
            }
        }
        #[cfg(windows)]
        {
            let _ = tokio::signal::ctrl_c().await;
        }
        tracing::info!("收到停止信号，正在关闭后台采集服务");
        shutdown_service.shutdown();
    });
    service.run().await;
    tracing::info!("后台采集服务已停止");
    Ok(())
}

#[cfg(windows)]
mod win_service {
    use std::ffi::OsString;
    use std::sync::{Arc, Mutex, OnceLock};
    use std::time::Duration;

    use windows_service::service::{
        ServiceControl, ServiceControlAccept, ServiceExitCode, ServiceState, ServiceStatus, ServiceType,
    };
    use windows_service::service_control_handler::{self, ServiceControlHandlerResult};
    use windows_service::{define_windows_service, service_dispatcher};

    use super::*;

    define_windows_service!(ffi_service_main, service_main);

    static SHUTDOWN: OnceLock<Arc<tokio::sync::Notify>> = OnceLock::new();

    pub fn run_as_service() -> anyhow::Result<()> {
        service_dispatcher::start("AREONSerialClient", ffi_service_main)?;
        Ok(())
    }

    fn service_main(_args: Vec<OsString>) {
        if let Err(e) = run_in_service() {
            logging::init(&default_data_dir().join("logs"), "warn");
            tracing::error!("Windows 服务运行失败: {e}");
        }
    }

    fn run_in_service() -> anyhow::Result<()> {
        let notify = SHUTDOWN.get_or_init(|| Arc::new(tokio::sync::Notify::new())).clone();
        let notify_for_handler = notify.clone();
        let event_handler = move |control: ServiceControl| -> ServiceControlHandlerResult {
            match control {
                ServiceControl::Stop | ServiceControl::Shutdown => {
                    notify_for_handler.notify_waiters();
                    ServiceControlHandlerResult::NoError
                }
                ServiceControl::Interrogate => ServiceControlHandlerResult::NoError,
                _ => ServiceControlHandlerResult::NotImplemented,
            }
        };
        let status_handle = service_control_handler::register("AREONSerialClient", event_handler)?;
        let running = ServiceStatus {
            service_type: ServiceType::OWN_PROCESS,
            current_state: ServiceState::Running,
            controls_accepted: ServiceControlAccept::STOP | ServiceControlAccept::SHUTDOWN,
            exit_code: ServiceExitCode::Win32(0),
            checkpoint: 0,
            wait_hint: Duration::default(),
            process_id: None,
        };
        status_handle.set_service_status(running.clone())?;

        let data_dir = default_data_dir();
        logging::init(&data_dir.join("logs"), "info");
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build()?;
        let service = Arc::new(Service::new(data_dir)?);
        let stop_service = service.clone();
        rt.spawn(async move {
            notify.notified().await;
            stop_service.shutdown();
        });
        let run_result = rt.block_on(async move { service.run().await });
        let mut stopped = running;
        stopped.current_state = ServiceState::Stopped;
        let _ = status_handle.set_service_status(stopped);
        let _ = run_result;
        Ok(())
    }
}

fn main() -> anyhow::Result<()> {
    #[cfg(windows)]
    {
        if std::env::args().any(|a| a == "run") {
            return win_service::run_as_service();
        }
    }
    let data_dir = parse_data_dir();
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build()?;
    rt.block_on(run_daemon(data_dir))
}
