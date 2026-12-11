// SPDX-License-Identifier: AGPL-3.0-only
//! Which strings of a request get cloaked, and putting real values back into a reply.

use serde_json::Value;

/// Request fields that carry what people wrote: OpenAI chat (`messages`), Anthropic (`messages`,
/// `system`), OpenAI Responses (`input`, `instructions`) and legacy completions (`prompt`).
pub const CLOAK_FIELDS: [&str; 5] = ["messages", "system", "input", "prompt", "instructions"];

/// Keys whose values are protocol, not content (ids, roles, image bytes)
const SKIP: [&str; 13] = [
    "role", "type", "id", "model", "tool_call_id", "tool_use_id", "media_type", "data", "image_url", "source",
    "signature", "cache_control", "file_id",
];

/// Cloak every content string of a request body
pub fn cloak_request(v: &mut Value, f: &mut dyn FnMut(&str) -> String) {
    if let Some(o) = v.as_object_mut() {
        for k in CLOAK_FIELDS {
            if let Some(x) = o.get_mut(k) {
                walk(x, f, true);
            }
        }
    }
}

/// Apply `f` to every string of a value (used to put real values back)
pub fn map_strings(v: &mut Value, f: &mut dyn FnMut(&str) -> String) {
    walk(v, f, false);
}

fn walk(v: &mut Value, f: &mut dyn FnMut(&str) -> String, skip_protocol: bool) {
    match v {
        Value::String(s) => {
            if !s.starts_with("data:") {
                *s = f(s);
            }
        }
        Value::Array(a) => a.iter_mut().for_each(|x| walk(x, f, skip_protocol)),
        Value::Object(o) => {
            for (k, x) in o.iter_mut() {
                if !(skip_protocol && SKIP.contains(&k.as_str())) {
                    walk(x, f, skip_protocol);
                }
            }
        }
        _ => {}
    }
}
