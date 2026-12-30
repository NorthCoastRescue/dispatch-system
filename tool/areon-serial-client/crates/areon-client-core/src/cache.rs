//! 有界本地缓存：断线补传、容量上限、过期清理与磁盘空间保护。
//!
//! 设计：
//! - 每个待上传帧一个 JSON 文件 `queue/<sanitized sequence_id>.json`，写入采用临时文件 + rename；
//! - 记录中保留原始 `measurement_timestamp`（设备测量时间），补传时不会用补传时间覆盖；
//! - 队列上限：条数、总字节、保留时长与最小剩余磁盘空间（低于阈值时拒绝继续缓存并记录告警）；
//! - 上传成功/重复/被服务端处理的帧立即删除；连接失败/服务端内部错误的帧保留等待补传。

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::config::CacheConfig;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CachedFrame {
    pub sequence_id: String,
    pub instance_id: String,
    pub device_no: String,
    pub protocol_type: String,
    pub data_format: String,
    pub raw_data: String,
    #[serde(default)]
    pub measurement_timestamp: Option<String>,
    pub collection_timestamp: String,
    pub client_timestamp: String,
    #[serde(default)]
    pub serial_port: String,
    #[serde(default)]
    pub connection_status: String,
    pub created_at_ms: u64,
    #[serde(default)]
    pub attempts: u32,
    #[serde(default)]
    pub last_error: String,
}

pub struct FrameCache {
    dir: PathBuf,
    cfg: CacheConfig,
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

impl FrameCache {
    pub fn new(dir: impl AsRef<Path>, cfg: CacheConfig) -> Result<Self, String> {
        let dir = dir.as_ref().to_path_buf();
        fs::create_dir_all(&dir).map_err(|e| format!("创建缓存目录失败: {e}"))?;
        let cache = Self { dir, cfg };
        cache.prune_expired();
        Ok(cache)
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn safe_name(seq: &str) -> String {
        let mut out = String::with_capacity(seq.len());
        for c in seq.chars() {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                out.push(c);
            } else {
                out.push('_');
            }
        }
        if out.is_empty() {
            out.push_str("frame");
        }
        out
    }

    fn frame_path(&self, seq: &str) -> PathBuf {
        self.dir.join(format!("{}.json", Self::safe_name(seq)))
    }

    fn entry_files(&self) -> Vec<PathBuf> {
        let mut out = Vec::new();
        if let Ok(rd) = fs::read_dir(&self.dir) {
            for ent in rd.flatten() {
                let p = ent.path();
                if p.extension().and_then(|e| e.to_str()) == Some("json") {
                    out.push(p);
                }
            }
        }
        out.sort();
        out
    }

    pub fn size(&self) -> (usize, u64) {
        let mut count = 0usize;
        let mut bytes = 0u64;
        for p in self.entry_files() {
            if let Ok(m) = fs::metadata(&p) {
                count += 1;
                bytes += m.len();
            }
        }
        (count, bytes)
    }

    fn free_disk_bytes(&self) -> Option<u64> {
        fs2::available_space(&self.dir).ok()
    }

    /// 入队一帧；超过容量/磁盘阈值时先淘汰最旧的已缓存帧，仍不足则拒绝并返回错误。
    pub fn enqueue(&self, frame: &CachedFrame) -> Result<(), String> {
        let body = serde_json::to_vec(frame).map_err(|e| e.to_string())?;
        let (mut count, mut bytes) = self.size();
        if count >= self.cfg.max_frames || bytes + body.len() as u64 > self.cfg.max_bytes {
            self.evict_oldest((count + 1).saturating_sub(self.cfg.max_frames),
                (bytes + body.len() as u64).saturating_sub(self.cfg.max_bytes));
            let after = self.size();
            count = after.0;
            bytes = after.1;
            if count >= self.cfg.max_frames || bytes + body.len() as u64 > self.cfg.max_bytes {
                return Err("cache_full".into());
            }
        }
        // 磁盘空间保护：低于阈值（如 128MB）时拒绝继续写入，避免耗尽磁盘
        if let Some(free) = self.free_disk_bytes() {
            if free < self.cfg.min_free_disk_mb.saturating_mul(1024 * 1024) {
                return Err("disk_space_low".into());
            }
        }
        let path = self.frame_path(&frame.sequence_id);
        let tmp = path.with_extension("json.tmp");
        let mut f = fs::File::create(&tmp).map_err(|e| format!("写入缓存失败: {e}"))?;
        f.write_all(&body).map_err(|e| format!("写入缓存失败: {e}"))?;
        f.sync_all().ok();
        fs::rename(&tmp, &path).map_err(|e| format!("提交缓存失败: {e}"))?;
        Ok(())
    }

    fn evict_oldest(&self, need_count: usize, need_bytes: u64) {
        let mut removed = 0usize;
        let mut freed = 0u64;
        let mut files = self.entry_files();
        files.sort_by_key(|p| fs::metadata(p).and_then(|m| m.modified()).ok());
        for p in files {
            if removed >= need_count && freed >= need_bytes {
                break;
            }
            let len = fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
            if fs::remove_file(&p).is_ok() {
                removed += 1;
                freed += len;
            }
        }
    }

    /// 按入队时间升序读取待补传帧（最多 limit 条）。
    pub fn list_pending(&self, limit: usize) -> Vec<CachedFrame> {
        let mut frames: Vec<CachedFrame> = Vec::new();
        for p in self.entry_files() {
            match fs::read_to_string(&p).ok().and_then(|t| serde_json::from_str::<CachedFrame>(&t).ok()) {
                Some(f) => frames.push(f),
                None => {
                    // 损坏的缓存文件不能阻塞补传，直接移除并记录
                    let _ = fs::remove_file(&p);
                }
            }
        }
        frames.sort_by_key(|f| (f.created_at_ms, f.sequence_id.clone()));
        frames.truncate(limit);
        frames
    }

    pub fn mark_failed(&self, seq: &str, err: &str) {
        let path = self.frame_path(seq);
        if let Some(mut f) = fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str::<CachedFrame>(&t).ok()) {
            f.attempts = f.attempts.saturating_add(1);
            f.last_error = err.chars().take(200).collect();
            if let Ok(body) = serde_json::to_vec(&f) {
                let tmp = path.with_extension("json.tmp");
                if fs::write(&tmp, body).is_ok() {
                    let _ = fs::rename(&tmp, &path);
                }
            }
        }
    }

    pub fn remove(&self, seq: &str) {
        let _ = fs::remove_file(self.frame_path(seq));
    }

    pub fn prune_expired(&self) -> usize {
        let max_age_ms = self.cfg.max_age_hours.saturating_mul(3600 * 1000);
        if max_age_ms == 0 {
            return 0;
        }
        let now = now_ms();
        let mut removed = 0;
        for p in self.entry_files() {
            let expired = fs::read_to_string(&p).ok()
                .and_then(|t| serde_json::from_str::<CachedFrame>(&t).ok())
                .map(|f| now.saturating_sub(f.created_at_ms) > max_age_ms)
                .unwrap_or(true);
            if expired && fs::remove_file(&p).is_ok() {
                removed += 1;
            }
        }
        removed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(seq: &str, created: u64) -> CachedFrame {
        CachedFrame {
            sequence_id: seq.into(),
            instance_id: "inst-1".into(),
            device_no: "DEV-1".into(),
            protocol_type: "json".into(),
            data_format: "json".into(),
            raw_data: "{}".into(),
            measurement_timestamp: Some("2026-12-28T10:00:00Z".into()),
            collection_timestamp: "2026-12-28T10:00:01Z".into(),
            client_timestamp: "2026-12-28T10:00:01Z".into(),
            serial_port: "COM3".into(),
            connection_status: "online".into(),
            created_at_ms: created,
            attempts: 0,
            last_error: String::new(),
        }
    }

    #[test]
    fn bounded_queue_evicts_oldest() {
        let dir = std::env::temp_dir().join(format!("areon-cache-test-{}", now_ms()));
        let mut cfg = CacheConfig::default();
        cfg.max_frames = 2;
        let cache = FrameCache::new(&dir, cfg).unwrap();
        cache.enqueue(&frame("a", 1)).unwrap();
        cache.enqueue(&frame("bb", 2)).unwrap();
        cache.enqueue(&frame("ccc", 3)).unwrap();
        let pending = cache.list_pending(10);
        assert_eq!(pending.len(), 2);
        assert_eq!(pending[0].sequence_id, "bb");
        assert_eq!(pending[1].sequence_id, "ccc");
        cache.remove("bb");
        assert_eq!(cache.size().0, 1);
        let _ = fs::remove_dir_all(&dir);
    }
}
