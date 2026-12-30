//! 平台适配层：串口名称校验、平台信息与运行环境差异。
//!
//! Windows 与 Linux 共享核心采集/分帧/协议逻辑，仅平台相关能力在此判断，
//! 不支持的串口参数明确返回错误，不伪造成功。

pub struct PlatformInfo {
    pub os: &'static str,
    pub supported: bool,
    pub reason: &'static str,
}

pub fn current() -> PlatformInfo {
    if cfg!(windows) {
        PlatformInfo { os: "windows", supported: true, reason: "" }
    } else if cfg!(target_os = "linux") {
        PlatformInfo { os: "linux", supported: true, reason: "" }
    } else {
        PlatformInfo { os: std::env::consts::OS, supported: false, reason: "当前操作系统不支持串口采集" }
    }
}

pub fn validate_port_name(name: &str, os: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err("串口名称无效".into());
    }
    if os == "windows" {
        let upper = trimmed.to_ascii_uppercase();
        if upper.starts_with("COM") && upper.len() >= 4 && upper[3..].chars().all(|c| c.is_ascii_digit()) {
            return Ok(upper);
        }
        // Windows 扩展前缀（\\.\COM10 等）与 USB CDC 通用名称
        if upper.starts_with("\\\\.\\COM") {
            return Ok(upper);
        }
        return Err("Windows 串口名称必须形如 COM1/COM3".into());
    }
    if os == "linux" {
        if trimmed.starts_with("/dev/ttyS")
            || trimmed.starts_with("/dev/ttyUSB")
            || trimmed.starts_with("/dev/ttyACM")
        {
            return Ok(trimmed.to_string());
        }
        return Err("Linux 串口名称只允许 /dev/ttyS*、/dev/ttyUSB*、/dev/ttyACM*".into());
    }
    Err("未知操作系统".into())
}
