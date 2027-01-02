//! Incremental SSE / NDJSON / whole-JSON frame splitting for upstream bodies.

use serde_json::Value;

pub(super) struct StreamFrame {
    pub(super) event: Option<String>,
    pub(super) data: String,
    pub(super) whole_json: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SplitMode {
    Detect,
    Sse,
    Ndjson,
    WholeJson,
    WholeFallback,
}

pub(super) struct FrameSplitter {
    mode: SplitMode,
    buf: Vec<u8>,
    scan_from: usize,
    event: Option<String>,
    data: Vec<String>,
    whole: Vec<u8>,
}

impl FrameSplitter {
    pub(super) fn new(content_type: Option<&str>) -> Self {
        let lower = content_type.unwrap_or("").to_ascii_lowercase();
        let mode = if lower.contains("text/event-stream") {
            SplitMode::Sse
        } else if lower.contains("ndjson") || lower.contains("jsonl") || lower.contains("json-seq")
        {
            SplitMode::Ndjson
        } else if lower.contains("json") {
            SplitMode::WholeJson
        } else {
            SplitMode::Detect
        };
        Self {
            mode,
            buf: Vec::new(),
            scan_from: 0,
            event: None,
            data: Vec::new(),
            whole: Vec::new(),
        }
    }

    pub(super) fn push(&mut self, chunk: &[u8]) -> Result<Vec<StreamFrame>, String> {
        match self.mode {
            SplitMode::WholeJson | SplitMode::WholeFallback => {
                self.buf.extend_from_slice(chunk);
                Ok(Vec::new())
            }
            SplitMode::Detect => {
                self.buf.extend_from_slice(chunk);
                let Some(first) = self
                    .buf
                    .iter()
                    .copied()
                    .find(|byte| !byte.is_ascii_whitespace())
                else {
                    return Ok(Vec::new());
                };
                self.mode = match first {
                    b'{' | b'[' => SplitMode::Ndjson,
                    _ => SplitMode::Sse,
                };
                self.scan_from = 0;
                self.process_buffered()
            }
            SplitMode::Sse => {
                self.buf.extend_from_slice(chunk);
                self.process_sse()
            }
            SplitMode::Ndjson => {
                self.buf.extend_from_slice(chunk);
                self.process_ndjson()
            }
        }
    }

    fn process_buffered(&mut self) -> Result<Vec<StreamFrame>, String> {
        match self.mode {
            SplitMode::Sse => self.process_sse(),
            SplitMode::Ndjson => self.process_ndjson(),
            SplitMode::WholeJson | SplitMode::WholeFallback | SplitMode::Detect => Ok(Vec::new()),
        }
    }

    fn process_sse(&mut self) -> Result<Vec<StreamFrame>, String> {
        let mut frames = Vec::new();
        let mut start = self.scan_from.min(self.buf.len());
        let mut consumed = 0usize;
        while let Some(rel) = self.buf[start..].iter().position(|&byte| byte == b'\n') {
            let end = start + rel;
            let mut line = &self.buf[consumed..end];
            if line.last() == Some(&b'\r') {
                line = &line[..line.len() - 1];
            }
            let text = std::str::from_utf8(line)
                .map_err(|_| "upstream stream is not UTF-8".to_string())?
                .to_string();
            self.sse_line(&text, &mut frames);
            consumed = end + 1;
            start = consumed;
        }
        if consumed > 0 {
            self.buf.drain(..consumed);
        }
        self.scan_from = self.buf.len();
        Ok(frames)
    }

    fn sse_line(&mut self, line: &str, frames: &mut Vec<StreamFrame>) {
        if line.is_empty() {
            if !self.data.is_empty() {
                frames.push(StreamFrame {
                    event: self.event.take(),
                    data: std::mem::take(&mut self.data).join("\n"),
                    whole_json: false,
                });
            }
            self.event = None;
            return;
        }
        if line.starts_with(':') {
            return;
        }
        if let Some(name) = line.strip_prefix("event:") {
            self.event = Some(name.trim().to_string());
        } else if let Some(chunk) = line.strip_prefix("data:") {
            self.data.push(chunk.trim_start().to_string());
        }
    }

    fn process_ndjson(&mut self) -> Result<Vec<StreamFrame>, String> {
        let mut frames = Vec::new();
        let mut start = self.scan_from.min(self.buf.len());
        while let Some(rel) = self.buf[start..].iter().position(|&byte| byte == b'\n') {
            let pos = start + rel;
            let line: Vec<u8> = self.buf.drain(..=pos).collect();
            self.scan_from = 0;
            start = 0;
            let mut body = &line[..line.len().saturating_sub(1)];
            if body.last() == Some(&b'\r') {
                body = &body[..body.len() - 1];
            }
            let text = std::str::from_utf8(body)
                .map_err(|_| "upstream stream is not UTF-8".to_string())?
                .trim();
            if text.is_empty() {
                continue;
            }
            if serde_json::from_str::<Value>(text).is_ok() {
                frames.push(StreamFrame {
                    event: None,
                    data: text.to_string(),
                    whole_json: false,
                });
            } else {
                self.whole.extend_from_slice(&line);
                self.whole.extend_from_slice(&self.buf);
                self.buf.clear();
                self.mode = SplitMode::WholeFallback;
                break;
            }
        }
        self.scan_from = self.buf.len();
        Ok(frames)
    }

    pub(super) fn finish(&mut self) -> Result<Vec<StreamFrame>, String> {
        let mut frames = match self.mode {
            SplitMode::Detect => {
                if self.buf.iter().all(|byte| byte.is_ascii_whitespace()) {
                    self.buf.clear();
                    Vec::new()
                } else {
                    let first = self
                        .buf
                        .iter()
                        .copied()
                        .find(|byte| !byte.is_ascii_whitespace())
                        .unwrap_or(b'd');
                    self.mode = if first == b'{' || first == b'[' {
                        SplitMode::Ndjson
                    } else {
                        SplitMode::Sse
                    };
                    self.scan_from = 0;
                    self.process_buffered()?
                }
            }
            SplitMode::Sse => self.process_sse()?,
            SplitMode::Ndjson => self.process_ndjson()?,
            SplitMode::WholeJson | SplitMode::WholeFallback => Vec::new(),
        };
        match self.mode {
            SplitMode::Sse => {
                if !self.buf.is_empty() {
                    let line = std::str::from_utf8(&self.buf)
                        .map_err(|_| "upstream stream is not UTF-8".to_string())?
                        .trim_end_matches('\r')
                        .to_string();
                    self.buf.clear();
                    self.sse_line(&line, &mut frames);
                }
                if !self.data.is_empty() {
                    frames.push(StreamFrame {
                        event: self.event.take(),
                        data: std::mem::take(&mut self.data).join("\n"),
                        whole_json: false,
                    });
                }
            }
            SplitMode::Ndjson => {
                if !self.buf.is_empty() {
                    let text = std::str::from_utf8(&self.buf)
                        .map_err(|_| "upstream stream is not UTF-8".to_string())?
                        .trim()
                        .to_string();
                    self.buf.clear();
                    if !text.is_empty() {
                        if serde_json::from_str::<Value>(&text).is_ok() {
                            frames.push(StreamFrame {
                                event: None,
                                data: text,
                                whole_json: false,
                            });
                        } else {
                            self.whole.extend_from_slice(text.as_bytes());
                        }
                    }
                }
                if !self.whole.is_empty() {
                    let text = std::str::from_utf8(&self.whole)
                        .map_err(|_| "upstream stream is not UTF-8".to_string())?
                        .trim()
                        .to_string();
                    if !text.is_empty() {
                        frames.push(StreamFrame {
                            event: None,
                            data: text,
                            whole_json: true,
                        });
                    }
                    self.whole.clear();
                }
            }
            SplitMode::WholeJson | SplitMode::WholeFallback => {
                let raw = if self.mode == SplitMode::WholeFallback && !self.whole.is_empty() {
                    let mut all = std::mem::take(&mut self.whole);
                    all.extend_from_slice(&self.buf);
                    all
                } else {
                    std::mem::take(&mut self.buf)
                };
                self.buf.clear();
                let text = std::str::from_utf8(&raw)
                    .map_err(|_| "upstream stream is not UTF-8".to_string())?
                    .trim();
                if !text.is_empty() {
                    frames.push(StreamFrame {
                        event: None,
                        data: text.to_string(),
                        whole_json: true,
                    });
                }
            }
            SplitMode::Detect => {}
        }
        Ok(frames)
    }
}
