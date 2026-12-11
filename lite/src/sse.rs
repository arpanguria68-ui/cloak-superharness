// SPDX-License-Identifier: AGPL-3.0-only
//! Putting real values back into a streamed reply.
//!
//! A stand-in can be split across two chunks ("Kab" + "ir"), so each text slot keeps back the last
//! few characters until it knows they are not the start of a stand-in. Slots understood:
//! - OpenAI chat: `choices[i].delta.content` and `choices[i].delta.tool_calls[j].function.arguments`
//! - Anthropic: `content_block_delta` (`delta.text`, `delta.partial_json`, `delta.thinking`)
//! - OpenAI Responses and similar: any `*.delta` event with a string `delta`
//!
//! Any other event has its strings restored whole.

use std::collections::BTreeMap;
use std::sync::Arc;

use serde_json::{json, Value};

use crate::json::map_strings;
use crate::vault::Matcher;

/// Split a buffer into (text safe to send, now restored) and (tail still held back)
pub fn split_safe(m: &Matcher, buf: &str, prev: Option<char>) -> (String, String) {
    if m.max_len == 0 {
        return (buf.to_string(), String::new());
    }
    // keep max_len bytes: enough for a whole stand-in plus one character to check its right edge
    let mut p = buf.len().saturating_sub(m.max_len);
    while !buf.is_char_boundary(p) {
        p -= 1;
    }
    let mut out = String::with_capacity(buf.len());
    let mut last = 0;
    for (s, e, real) in m.matches(buf, prev) {
        if s >= p {
            break;
        }
        out.push_str(&buf[last..s]);
        out.push_str(real);
        last = e;
        p = p.max(e);
    }
    if last < p {
        out.push_str(&buf[last..p]);
        last = p;
    }
    (out, buf[last..].to_string())
}

#[derive(Default)]
struct Slot {
    buf: String,
    /// last character already sent (for the left edge of the next stand-in)
    prev: Option<char>,
    /// for typed events: the event name, a copy of the last event and where its text lives
    template: Option<(Option<String>, Value, Vec<String>)>,
}

pub struct Restorer {
    m: Arc<Matcher>,
    slots: BTreeMap<String, Slot>,
    openai_template: Option<Value>,
}

fn block(event: Option<&str>, data: &str) -> String {
    match event {
        Some(e) => format!("event: {e}\ndata: {data}\n\n"),
        None => format!("data: {data}\n\n"),
    }
}

fn get_path<'v>(v: &'v Value, path: &[String]) -> Option<&'v Value> {
    path.iter().try_fold(v, |v, k| v.get(k))
}

fn set_path(v: &mut Value, path: &[String], s: String) {
    let mut cur = v;
    for k in path {
        cur = &mut cur[k.as_str()];
    }
    *cur = Value::String(s);
}

impl Restorer {
    pub fn new(m: Arc<Matcher>) -> Self {
        Restorer { m, slots: BTreeMap::new(), openai_template: None }
    }

    fn push(&mut self, key: &str, text: &str) -> String {
        let slot = self.slots.entry(key.to_string()).or_default();
        slot.buf.push_str(text);
        let (out, rest) = split_safe(&self.m, &slot.buf, slot.prev);
        slot.buf = rest;
        if let Some(c) = out.chars().next_back() {
            slot.prev = Some(c);
        }
        out
    }

    fn flush(&mut self, key: &str) -> String {
        let Some(slot) = self.slots.get_mut(key) else { return String::new() };
        let buf = std::mem::take(&mut slot.buf);
        if buf.is_empty() {
            return buf;
        }
        let mut out = String::with_capacity(buf.len());
        let mut last = 0;
        for (s, e, real) in self.m.matches(&buf, slot.prev) {
            out.push_str(&buf[last..s]);
            out.push_str(real);
            last = e;
        }
        out.push_str(&buf[last..]);
        if let Some(c) = out.chars().next_back() {
            slot.prev = Some(c);
        }
        out
    }

    /// One SSE event in, the events to send out
    pub fn event(&mut self, event: Option<&str>, data: &str) -> Vec<String> {
        if data.trim() == "[DONE]" {
            let mut out = self.flush_openai();
            out.extend(self.flush_typed());
            out.push(block(event, data));
            return out;
        }
        let Ok(mut v) = serde_json::from_str::<Value>(data) else {
            return vec![block(event, &self.m.reveal(data))];
        };
        if v.get("choices").is_some_and(|c| c.is_array()) && v.get("type").is_none() {
            self.openai(&mut v);
            return vec![block(event, &v.to_string())];
        }
        if let Some((key, path)) = delta_slot(&v) {
            let text = get_path(&v, &path).and_then(|x| x.as_str()).unwrap_or("").to_string();
            let out = self.push(&key, &text);
            let tpl = v.clone();
            set_path(&mut v, &path, out);
            self.slots.get_mut(&key).unwrap().template = Some((event.map(String::from), tpl, path));
            return vec![block(event, &v.to_string())];
        }
        let ty = v.get("type").and_then(|t| t.as_str()).unwrap_or("");
        let mut out = if ty == "ping" { vec![] } else { self.flush_typed() };
        let m = self.m.clone();
        map_strings(&mut v, &mut |s| m.reveal(s));
        out.push(block(event, &v.to_string()));
        out
    }

    /// The upstream stream ended: send whatever is still held back
    pub fn finish(&mut self) -> Vec<String> {
        let mut out = self.flush_openai();
        out.extend(self.flush_typed());
        out
    }

    fn openai(&mut self, v: &mut Value) {
        if self.openai_template.is_none() {
            let mut t = v.clone();
            t["choices"] = json!([]);
            self.openai_template = Some(t);
        }
        let Some(choices) = v.get_mut("choices").and_then(|c| c.as_array_mut()) else { return };
        for ch in choices {
            let i = ch.get("index").and_then(|x| x.as_u64()).unwrap_or(0);
            let finished = ch.get("finish_reason").is_some_and(|f| !f.is_null());
            let ckey = format!("c{i}");
            if let Some(d) = ch.get_mut("delta").and_then(|d| d.as_object_mut()) {
                if let Some(c) = d.get("content").and_then(|c| c.as_str()).map(String::from) {
                    let mut o = self.push(&ckey, &c);
                    if finished {
                        o.push_str(&self.flush(&ckey));
                    }
                    d.insert("content".into(), Value::String(o));
                } else if finished {
                    let f = self.flush(&ckey);
                    if !f.is_empty() {
                        d.insert("content".into(), Value::String(f));
                    }
                }
                let mut touched = Vec::new();
                if let Some(tcs) = d.get_mut("tool_calls").and_then(|t| t.as_array_mut()) {
                    for tc in tcs.iter_mut() {
                        let j = tc.get("index").and_then(|x| x.as_u64()).unwrap_or(0);
                        let key = format!("t{i}.{j}");
                        if let Some(a) = tc.pointer("/function/arguments").and_then(|a| a.as_str()).map(String::from) {
                            let mut o = self.push(&key, &a);
                            if finished {
                                o.push_str(&self.flush(&key));
                            }
                            tc["function"]["arguments"] = Value::String(o);
                        }
                        touched.push(key);
                    }
                }
                if finished {
                    let prefix = format!("t{i}.");
                    let rest: Vec<String> =
                        self.slots.keys().filter(|k| k.starts_with(&prefix) && !touched.contains(k)).cloned().collect();
                    for key in rest {
                        let f = self.flush(&key);
                        if f.is_empty() {
                            continue;
                        }
                        let j: u64 = key[prefix.len()..].parse().unwrap_or(0);
                        let entry = json!({"index": j, "function": {"arguments": f}});
                        match d.get_mut("tool_calls").and_then(|t| t.as_array_mut()) {
                            Some(a) => a.push(entry),
                            None => {
                                d.insert("tool_calls".into(), json!([entry]));
                            }
                        }
                    }
                }
            } else {
                let m = self.m.clone();
                map_strings(ch, &mut |s| m.reveal(s));
            }
        }
    }

    fn flush_openai(&mut self) -> Vec<String> {
        let keys: Vec<String> = self.slots.keys().filter(|k| k.starts_with('c') || k.starts_with('t')).cloned().collect();
        let mut by_choice: BTreeMap<u64, Value> = BTreeMap::new();
        for key in keys {
            let f = self.flush(&key);
            if f.is_empty() {
                continue;
            }
            let (i, j) = match key.split_once('.') {
                Some((a, b)) => (a[1..].parse().unwrap_or(0), Some(b.parse::<u64>().unwrap_or(0))),
                None => (key[1..].parse().unwrap_or(0), None),
            };
            let ch = by_choice.entry(i).or_insert_with(|| json!({"index": i, "delta": {}, "finish_reason": null}));
            match j {
                None => ch["delta"]["content"] = Value::String(f),
                Some(j) => {
                    if !ch["delta"]["tool_calls"].is_array() {
                        ch["delta"]["tool_calls"] = json!([]);
                    }
                    ch["delta"]["tool_calls"].as_array_mut().unwrap().push(json!({"index": j, "function": {"arguments": f}}));
                }
            }
        }
        if by_choice.is_empty() {
            return vec![];
        }
        let mut t = self.openai_template.clone().unwrap_or_else(|| json!({"object": "chat.completion.chunk"}));
        t["choices"] = Value::Array(by_choice.into_values().collect());
        vec![block(None, &t.to_string())]
    }

    fn flush_typed(&mut self) -> Vec<String> {
        let keys: Vec<String> = self.slots.iter().filter(|(_, s)| s.template.is_some() && !s.buf.is_empty()).map(|(k, _)| k.clone()).collect();
        let mut out = Vec::new();
        for key in keys {
            let f = self.flush(&key);
            if f.is_empty() {
                continue;
            }
            let (event, mut tpl, path) = self.slots[&key].template.clone().unwrap();
            set_path(&mut tpl, &path, f);
            out.push(block(event.as_deref(), &tpl.to_string()));
        }
        out
    }
}

/// Where the streamed text of a typed delta event lives, and a key for its slot
fn delta_slot(v: &Value) -> Option<(String, Vec<String>)> {
    let ty = v.get("type")?.as_str()?;
    if ty == "content_block_delta" {
        let idx = v.get("index").and_then(|x| x.as_u64()).unwrap_or(0);
        let d = v.get("delta")?;
        for f in ["text", "partial_json", "thinking"] {
            if d.get(f).is_some_and(|x| x.is_string()) {
                return Some((format!("a{idx}.{f}"), vec!["delta".into(), f.into()]));
            }
        }
        return None;
    }
    if ty.ends_with(".delta") && v.get("delta").is_some_and(|d| d.is_string()) {
        let part = |k: &str| v.get(k).map(|x| x.to_string()).unwrap_or_default();
        return Some((format!("r{ty}|{}|{}|{}", part("item_id"), part("output_index"), part("content_index")), vec!["delta".into()]));
    }
    None
}

/// Byte-level SSE framing around a [`Restorer`]
pub struct SseState {
    buf: Vec<u8>,
    r: Restorer,
}

impl SseState {
    pub fn new(r: Restorer) -> Self {
        SseState { buf: Vec::new(), r }
    }

    pub fn feed(&mut self, chunk: &[u8]) -> String {
        self.buf.extend(chunk.iter().copied().filter(|b| *b != b'\r'));
        let mut out = String::new();
        while let Some(pos) = self.buf.windows(2).position(|w| w == b"\n\n") {
            let raw: Vec<u8> = self.buf.drain(..pos + 2).collect();
            out.push_str(&self.block(&String::from_utf8_lossy(&raw[..pos])));
        }
        out
    }

    pub fn finish(&mut self) -> String {
        let mut out = String::new();
        if !self.buf.is_empty() {
            let raw = std::mem::take(&mut self.buf);
            out.push_str(&self.block(&String::from_utf8_lossy(&raw)));
        }
        out.extend(self.r.finish());
        out
    }

    fn block(&mut self, text: &str) -> String {
        let mut event = None;
        let mut data: Vec<&str> = Vec::new();
        for line in text.lines() {
            if let Some(e) = line.strip_prefix("event:") {
                event = Some(e.trim());
            } else if let Some(d) = line.strip_prefix("data:") {
                data.push(d.strip_prefix(' ').unwrap_or(d));
            }
        }
        if data.is_empty() {
            return if text.trim().is_empty() { String::new() } else { format!("{text}\n\n") };
        }
        self.r.event(event, &data.join("\n")).concat()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::detect::Detector;
    use crate::vault::Vault;

    fn setup() -> (Vault, String) {
        let d = Detector::new(&["Asha Verma".into()]);
        let mut v = Vault::from_secret(Some("s"));
        let (c, _) = v.cloak(&d, "Asha Verma at asha@corp.in");
        (v, c)
    }

    fn deltas(sse: &str) -> String {
        let mut out = String::new();
        for line in sse.lines() {
            if let Some(d) = line.strip_prefix("data: ") {
                if let Ok(v) = serde_json::from_str::<Value>(d) {
                    if let Some(c) = v.pointer("/choices/0/delta/content").and_then(|c| c.as_str()) {
                        out.push_str(c);
                    }
                    if let Some(c) = v.pointer("/delta/text").and_then(|c| c.as_str()) {
                        out.push_str(c);
                    }
                }
            }
        }
        out
    }

    #[test]
    fn openai_stream_split_mid_stand_in() {
        let (mut v, cloaked) = setup();
        let mut st = SseState::new(Restorer::new(v.matcher()));
        let reply = format!("Hello {cloaked}!");
        let mut out = String::new();
        let chars: Vec<char> = reply.chars().collect();
        for piece in chars.chunks(3) {
            let s: String = piece.iter().collect();
            let ev = json!({"object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":s},"finish_reason":null}]});
            // split the bytes of each event in two as well
            let bytes = format!("data: {ev}\r\n\r\n").into_bytes();
            let (a, b) = bytes.split_at(bytes.len() / 2);
            out.push_str(&st.feed(a));
            out.push_str(&st.feed(b));
        }
        out.push_str(&st.feed(b"data: [DONE]\n\n"));
        out.push_str(&st.finish());
        assert_eq!(deltas(&out), "Hello Asha Verma at asha@corp.in!");
        assert!(out.trim_end().ends_with("data: [DONE]"));
    }

    #[test]
    fn anthropic_stream_flushes_before_block_stop() {
        let (mut v, cloaked) = setup();
        let mut st = SseState::new(Restorer::new(v.matcher()));
        let mut out = String::new();
        let chars: Vec<char> = format!("Re: {cloaked}").chars().collect();
        for piece in chars.chunks(4) {
            let s: String = piece.iter().collect();
            let ev = json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":s}});
            out.push_str(&st.feed(format!("event: content_block_delta\ndata: {ev}\n\n").as_bytes()));
            out.push_str(&st.feed(b"event: ping\ndata: {\"type\":\"ping\"}\n\n"));
        }
        out.push_str(&st.feed(b"event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n"));
        assert_eq!(deltas(&out), "Re: Asha Verma at asha@corp.in");
        let stop = out.find("content_block_stop").unwrap();
        assert!(out[..stop].contains("asha@corp.in"), "flushed before the block ends");
    }
}
