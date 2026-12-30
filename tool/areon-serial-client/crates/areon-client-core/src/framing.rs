//! 串口分帧器：处理半包、粘包、分片与多帧连续到达。
//!
//! 与服务端 `apps/device/lib/serialFraming.js` / `serialParse.js` 的帧配置完全一致：
//! - `delimiter`    自定义分隔符（`delimiter` 文本或 `delimiter_hex` HEX）
//! - `fixed`        固定长度（`length`）
//! - `header_footer` 帧头/帧尾（`header_hex` / `footer_hex`）
//! - `length_field` 长度字段（1/2/4 字节，`length_endian` = `big`/`little`，长度为整帧长度）
//! - `timeout`      无固定边界，由读取超时/空闲冲刷成帧
//! - `json_stream`  连续 JSON 流（对象/数组，按括号深度切分，噪声丢弃）
//!
//! 客户端只做边界提取，不做厂商字段解释；字段映射统一由 AREON 服务端解析模板负责。

use serde::{Deserialize, Serialize};

const MAX_BUFFER_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum FrameSpec {
    Delimiter {
        #[serde(default)]
        delimiter: Option<String>,
        #[serde(default)]
        delimiter_hex: Option<String>,
        #[serde(default)]
        include_delimiter: Option<bool>,
        #[serde(default)]
        max_frame_bytes: Option<usize>,
    },
    Fixed {
        #[serde(default)]
        length: usize,
        #[serde(default)]
        max_frame_bytes: Option<usize>,
    },
    HeaderFooter {
        #[serde(default)]
        header_hex: String,
        #[serde(default)]
        footer_hex: String,
        #[serde(default)]
        max_frame_bytes: Option<usize>,
    },
    Timeout {
        #[serde(default)]
        max_frame_bytes: Option<usize>,
    },
    LengthField {
        #[serde(default)]
        length_offset: usize,
        #[serde(default = "default_len_bytes")]
        length_bytes: u8,
        #[serde(default)]
        length_endian: Option<String>,
        #[serde(default)]
        max_frame_bytes: Option<usize>,
    },
    JsonStream {
        #[serde(default)]
        max_frame_bytes: Option<usize>,
    },
}

fn default_len_bytes() -> u8 {
    2
}

fn max_frame_or_default(v: Option<usize>) -> usize {
    match v {
        Some(n) if n > 0 && n <= MAX_BUFFER_BYTES => n,
        _ => 4096,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FrameEvent {
    Frame(Vec<u8>),
    Error { reason: String, bytes: usize },
}

/// 有界缓冲分帧器；单个串口一个实例，互不影响。
pub struct Framer {
    spec: FrameSpec,
    buf: Vec<u8>,
    delimiter: Vec<u8>,
    include_delimiter: bool,
    header: Vec<u8>,
    footer: Vec<u8>,
    max_frame: usize,
}

impl Framer {
    pub fn new(spec: FrameSpec) -> Result<Self, String> {
        let max_frame = match &spec {
            FrameSpec::Delimiter { max_frame_bytes, .. }
            | FrameSpec::Fixed { max_frame_bytes, .. }
            | FrameSpec::HeaderFooter { max_frame_bytes, .. }
            | FrameSpec::Timeout { max_frame_bytes }
            | FrameSpec::LengthField { max_frame_bytes, .. }
            | FrameSpec::JsonStream { max_frame_bytes } => max_frame_or_default(*max_frame_bytes),
        };
        let mut delimiter = Vec::new();
        if let FrameSpec::Delimiter { delimiter: d, delimiter_hex, .. } = &spec {
            if let Some(hex) = delimiter_hex.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                delimiter = hex::decode(hex).map_err(|_| "分隔符 HEX 格式无效".to_string())?;
            } else if let Some(text) = d.as_deref() {
                let unescaped = text.replace("\\r", "\r").replace("\\n", "\n").replace("\\t", "\t");
                delimiter = unescaped.into_bytes();
            }
            if delimiter.is_empty() {
                delimiter = b"\n".to_vec();
            }
        }
        let include_delimiter = matches!(
            &spec,
            FrameSpec::Delimiter { include_delimiter: Some(true), .. }
        );
        let (header, footer) = match &spec {
            FrameSpec::HeaderFooter { header_hex, footer_hex, .. } => {
                let h = hex::decode(header_hex.trim()).map_err(|_| "帧头 HEX 格式无效".to_string())?;
                let f = hex::decode(footer_hex.trim()).map_err(|_| "帧尾 HEX 格式无效".to_string())?;
                if h.is_empty() || f.is_empty() {
                    return Err("帧头与帧尾不能为空".into());
                }
                (h, f)
            }
            _ => (Vec::new(), Vec::new()),
        };
        Ok(Self {
            spec,
            buf: Vec::new(),
            delimiter,
            include_delimiter,
            header,
            footer,
            max_frame,
        })
    }

    pub fn mode(&self) -> &'static str {
        match self.spec {
            FrameSpec::Delimiter { .. } => "delimiter",
            FrameSpec::Fixed { .. } => "fixed",
            FrameSpec::HeaderFooter { .. } => "header_footer",
            FrameSpec::Timeout { .. } => "timeout",
            FrameSpec::LengthField { .. } => "length_field",
            FrameSpec::JsonStream { .. } => "json_stream",
        }
    }

    pub fn pending_bytes(&self) -> usize {
        self.buf.len()
    }

    pub fn push_bytes(&mut self, data: &[u8]) -> Vec<FrameEvent> {
        let mut out = Vec::new();
        if data.is_empty() {
            return out;
        }
        self.buf.extend_from_slice(data);
        if self.buf.len() > MAX_BUFFER_BYTES {
            let bytes = self.buf.len();
            out.push(FrameEvent::Error { reason: "buffer_exceeded".into(), bytes });
            self.buf.clear();
            return out;
        }
        match self.spec.clone() {
            FrameSpec::Timeout { .. } => {
                if self.buf.len() > self.max_frame {
                    out.push(FrameEvent::Error { reason: "frame_too_large".into(), bytes: self.buf.len() });
                    self.buf.clear();
                }
            }
            FrameSpec::JsonStream { .. } => self.drain_json_stream(&mut out),
            FrameSpec::LengthField { length_offset, length_bytes, length_endian, .. } => {
                self.drain_length_field(&mut out, length_offset, length_bytes, length_endian.as_deref())
            }
            FrameSpec::Fixed { length, .. } => {
                if length == 0 || length > self.max_frame {
                    out.push(FrameEvent::Error { reason: "invalid_frame_length".into(), bytes: length });
                    return out;
                }
                while self.buf.len() >= length {
                    let frame: Vec<u8> = self.buf.drain(..length).collect();
                    out.push(FrameEvent::Frame(frame));
                }
            }
            FrameSpec::Delimiter { .. } => self.drain_delimiter(&mut out),
            FrameSpec::HeaderFooter { .. } => self.drain_header_footer(&mut out),
        }
        out
    }

    /// 读取超时/空闲时调用：`timeout` 模式把缓冲作为一帧，其余模式残余按 incomplete_frame 报错。
    pub fn flush_idle(&mut self) -> Vec<FrameEvent> {
        let mut out = Vec::new();
        if self.buf.is_empty() {
            return out;
        }
        match self.spec {
            FrameSpec::Timeout { .. } => {
                let frame = std::mem::take(&mut self.buf);
                if frame.len() > self.max_frame {
                    out.push(FrameEvent::Error { reason: "frame_too_large".into(), bytes: frame.len() });
                } else {
                    out.push(FrameEvent::Frame(frame));
                }
            }
            _ => {
                out.push(FrameEvent::Error { reason: "incomplete_frame".into(), bytes: self.buf.len() });
                self.buf.clear();
            }
        }
        out
    }

    fn drain_delimiter(&mut self, out: &mut Vec<FrameEvent>) {
        let delim = self.delimiter.clone();
        while !self.buf.is_empty() {
            let Some(idx) = find_subslice(&self.buf, &delim) else { break; };
            let end = if self.include_delimiter { idx + delim.len() } else { idx };
            let frame: Vec<u8> = self.buf.drain(..end).collect();
            if !self.include_delimiter {
                self.buf.drain(..delim.len());
            }
            if frame.len() > self.max_frame {
                out.push(FrameEvent::Error { reason: "frame_too_large".into(), bytes: frame.len() });
            } else if !frame.is_empty() {
                out.push(FrameEvent::Frame(frame));
            }
        }
        if self.buf.len() > self.max_frame {
            out.push(FrameEvent::Error { reason: "frame_too_large".into(), bytes: self.buf.len() });
            let keep = delim.len().saturating_sub(1);
            if keep > 0 && self.buf.len() > keep {
                let drop_n = self.buf.len() - keep;
                self.buf.drain(..drop_n);
            } else {
                self.buf.clear();
            }
        }
    }

    fn drain_header_footer(&mut self, out: &mut Vec<FrameEvent>) {
        let header = self.header.clone();
        let footer = self.footer.clone();
        let overlap = header.len().saturating_sub(1);
        while !self.buf.is_empty() {
            let Some(start) = find_subslice(&self.buf, &header) else {
                if self.buf.len() > overlap {
                    let bytes = self.buf.len() - overlap;
                    out.push(FrameEvent::Error { reason: "noise_discarded".into(), bytes });
                    let drop_n = bytes;
                    self.buf.drain(..drop_n);
                }
                break;
            };
            if start > 0 {
                out.push(FrameEvent::Error { reason: "noise_discarded".into(), bytes: start });
                self.buf.drain(..start);
            }
            let Some(rel) = find_subslice(&self.buf[header.len()..], &footer) else {
                if self.buf.len() > self.max_frame + footer.len() {
                    out.push(FrameEvent::Error { reason: "frame_too_large".into(), bytes: self.buf.len() });
                    self.buf.drain(..header.len());
                    continue;
                }
                break;
            };
            let total = header.len() + rel + footer.len();
            let frame: Vec<u8> = self.buf.drain(..total).collect();
            if frame.len() > self.max_frame {
                out.push(FrameEvent::Error { reason: "frame_too_large".into(), bytes: frame.len() });
            } else {
                out.push(FrameEvent::Frame(frame));
            }
        }
    }

    fn drain_json_stream(&mut self, out: &mut Vec<FrameEvent>) {
        loop {
            while let Some(&b) = self.buf.first() {
                if !b.is_ascii_whitespace() {
                    break;
                }
                self.buf.drain(..1);
            }
            if self.buf.is_empty() {
                return;
            }
            let first = self.buf[0];
            if first != b'{' && first != b'[' {
                match self.buf.iter().position(|&b| b == b'{' || b == b'[') {
                    Some(next) => {
                        out.push(FrameEvent::Error { reason: "noise_discarded".into(), bytes: next });
                        self.buf.drain(..next);
                    }
                    None => {
                        out.push(FrameEvent::Error { reason: "invalid_frame".into(), bytes: self.buf.len() });
                        self.buf.clear();
                        return;
                    }
                }
                continue;
            }
            let mut depth = 0i32;
            let mut in_str = false;
            let mut esc = false;
            let mut end: Option<usize> = None;
            for (i, &b) in self.buf.iter().enumerate() {
                if in_str {
                    if esc {
                        esc = false;
                    } else if b == b'\\' {
                        esc = true;
                    } else if b == b'"' {
                        in_str = false;
                    }
                    continue;
                }
                match b {
                    b'"' => in_str = true,
                    b'{' | b'[' => depth += 1,
                    b'}' | b']' => {
                        depth -= 1;
                        if depth == 0 {
                            end = Some(i + 1);
                            break;
                        }
                    }
                    _ => {}
                }
            }
            match end {
                Some(n) => {
                    let frame: Vec<u8> = self.buf.drain(..n).collect();
                    if frame.len() > self.max_frame {
                        out.push(FrameEvent::Error { reason: "frame_too_large".into(), bytes: frame.len() });
                    } else {
                        out.push(FrameEvent::Frame(frame));
                    }
                }
                None => {
                    if self.buf.len() > self.max_frame {
                        out.push(FrameEvent::Error { reason: "frame_too_large".into(), bytes: self.buf.len() });
                        self.buf.clear();
                    }
                    return;
                }
            }
        }
    }

    fn drain_length_field(
        &mut self,
        out: &mut Vec<FrameEvent>,
        off: usize,
        len_bytes: u8,
        endian: Option<&str>,
    ) {
        let n = len_bytes as usize;
        if n != 1 && n != 2 && n != 4 {
            out.push(FrameEvent::Error { reason: "invalid_length_field".into(), bytes: n });
            self.buf.clear();
            return;
        }
        let need = off + n;
        while self.buf.len() >= need {
            let raw = &self.buf[off..off + n];
            let total = match n {
                1 => raw[0] as usize,
                2 => {
                    if endian == Some("big") {
                        u16::from_be_bytes([raw[0], raw[1]]) as usize
                    } else {
                        u16::from_le_bytes([raw[0], raw[1]]) as usize
                    }
                }
                _ => {
                    if endian == Some("big") {
                        u32::from_be_bytes([raw[0], raw[1], raw[2], raw[3]]) as usize
                    } else {
                        u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]) as usize
                    }
                }
            };
            if total < need || total > self.max_frame {
                out.push(FrameEvent::Error { reason: "invalid_frame".into(), bytes: self.buf.len() });
                self.buf.drain(..1);
                continue;
            }
            if self.buf.len() < total {
                return;
            }
            let frame: Vec<u8> = self.buf.drain(..total).collect();
            out.push(FrameEvent::Frame(frame));
        }
    }
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(v: serde_json::Value) -> FrameSpec {
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn json_stream_half_and_multi_frame() {
        let mut f = Framer::new(spec(serde_json::json!({"mode":"json_stream","max_frame_bytes":4096}))).unwrap();
        let ev = f.push_bytes(br#"{"a":1},{"b":"#);
        assert_eq!(ev, vec![FrameEvent::Frame(br#"{"a":1}"#.to_vec())]);
        let ev = f.push_bytes(b"2}]}\r\n");
        assert_eq!(ev, vec![FrameEvent::Frame(br#"{"a":2}"#.to_vec())]);
    }

    #[test]
    fn delimiter_lines() {
        let mut f = Framer::new(spec(serde_json::json!({"mode":"delimiter","delimiter":"\n","max_frame_bytes":1024}))).unwrap();
        let ev = f.push_bytes(b"line1\r\nline2\npartial");
        assert_eq!(ev.len(), 2);
        assert_eq!(ev[0], FrameEvent::Frame(b"line1\r".to_vec()));
        assert_eq!(ev[1], FrameEvent::Frame(b"line2".to_vec()));
        assert!(matches!(f.flush_idle().first(), Some(FrameEvent::Error { reason, .. }) if reason == "incomplete_frame"));
    }

    #[test]
    fn header_footer_hex_sticky() {
        let mut f = Framer::new(spec(serde_json::json!({
            "mode":"header_footer","header_hex":"02","footer_hex":"03","max_frame_bytes":256
        }))).unwrap();
        let ev = f.push_bytes(b"junk\x02hello\x03\x02world\x03");
        let frames: Vec<_> = ev.into_iter().filter(|e| matches!(e, FrameEvent::Frame(_))).collect();
        assert_eq!(frames, vec![
            FrameEvent::Frame(b"\x02hello\x03".to_vec()),
            FrameEvent::Frame(b"\x02world\x03".to_vec())
        ]);
    }

    #[test]
    fn length_field_big_endian() {
        let mut f = Framer::new(spec(serde_json::json!({
            "mode":"length_field","length_offset":0,"length_bytes":2,"length_endian":"big","max_frame_bytes":256
        }))).unwrap();
        let bytes = vec![0x00, 0x05, 0xAA, 0xBB, 0xCC];
        let ev = f.push_bytes(&bytes);
        assert_eq!(ev, vec![FrameEvent::Frame(bytes)]);
    }

    #[test]
    fn fixed_length() {
        let mut f = Framer::new(spec(serde_json::json!({"mode":"fixed","length":3,"max_frame_bytes":16}))).unwrap();
        let ev = f.push_bytes(b"abcdefg");
        assert_eq!(ev.len(), 2);
        assert_eq!(ev[0], FrameEvent::Frame(b"abc".to_vec()));
        assert_eq!(ev[1], FrameEvent::Frame(b"def".to_vec()));
    }

    #[test]
    fn timeout_mode_flushes_on_idle() {
        let mut f = Framer::new(spec(serde_json::json!({"mode":"timeout","max_frame_bytes":256}))).unwrap();
        assert!(f.push_bytes(b"abc").is_empty());
        assert_eq!(f.flush_idle(), vec![FrameEvent::Frame(b"abc".to_vec())]);
    }
}
