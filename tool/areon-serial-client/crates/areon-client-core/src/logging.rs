//! 日志初始化与敏感信息脱敏。
//!
//! - 同时输出到标准输出（Windows 事件/控制台、Linux journald）与按天滚动日志文件；
//! - 日志中禁止出现密码、Token、完整认证头；原始数据仅保留限长摘要。

use std::path::PathBuf;
use std::sync::OnceLock;

use tracing_appender::non_blocking::WorkerGuard;

static REDACT_TOKENS: OnceLock<parking_lot::RwLock<Vec<String>>> = OnceLock::new();
static LOG_GUARD: OnceLock<WorkerGuard> = OnceLock::new();

fn store() -> &'static parking_lot::RwLock<Vec<String>> {
    REDACT_TOKENS.get_or_init(|| parking_lot::RwLock::new(Vec::new()))
}

/// 注册需要脱敏的敏感字符串（客户端令牌、IPC 令牌等）。
pub fn register_secret(secret: &str) {
    let s = secret.trim();
    if s.len() < 6 {
        return;
    }
    let mut guard = store().write();
    if !guard.iter().any(|x| x == s) {
        guard.push(s.to_string());
    }
}

pub fn redact(input: &str) -> String {
    let mut out = input.to_string();
    for secret in store().read().iter() {
        if out.contains(secret.as_str()) {
            out = out.replace(secret.as_str(), "***REDACTED***");
        }
    }
    out = redact_prefix(&out, "sct_");
    out = redact_prefix(&out, "Bearer ");
    out
}

fn redact_prefix(input: &str, prefix: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(idx) = rest.find(prefix) {
        out.push_str(&rest[..idx]);
        out.push_str(prefix);
        out.push_str("***REDACTED***");
        let after = &rest[idx + prefix.len()..];
        let end = after
            .find(|c: char| c.is_whitespace() || c == '"' || c == '\'' || c == ',' || c == '}')
            .unwrap_or(after.len());
        rest = &after[end..];
    }
    out.push_str(rest);
    out
}

pub fn log_dir_file(log_dir: &std::path::Path) -> PathBuf {
    log_dir.join("client.log")
}

pub fn init(log_dir: &std::path::Path, level: &str) {
    let _ = std::fs::create_dir_all(log_dir);
    let env_filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new(level));
    let appender = tracing_appender::rolling::daily(log_dir, "client.log");
    let (non_blocking, guard) = tracing_appender::non_blocking(appender);
    let _ = LOG_GUARD.set(guard);
    let _ = tracing_subscriber::fmt()
        .with_env_filter(env_filter)
        .with_target(true)
        .with_ansi(false)
        .with_writer(non_blocking)
        .try_init();
}

/// 读取日志目录下最新日志文件的末尾若干行（桌面界面“服务管理 → 日志查看”）。
pub fn tail_recent(log_dir: &std::path::Path, max_lines: usize) -> Vec<String> {
    let mut files: Vec<PathBuf> = std::fs::read_dir(log_dir)
        .map(|rd| rd.flatten().map(|e| e.path()).filter(|p| p.is_file()).collect())
        .unwrap_or_default();
    files.sort_by_key(|p| std::fs::metadata(p).and_then(|m| m.modified()).ok());
    let Some(latest) = files.last() else { return Vec::new(); };
    let Ok(text) = std::fs::read_to_string(latest) else { return Vec::new(); };
    let lines: Vec<String> = text.lines().map(|l| redact(l)).collect();
    let skip = lines.len().saturating_sub(max_lines);
    lines.into_iter().skip(skip).collect()
}
