// SPDX-License-Identifier: AGPL-3.0-only
//! Stdio MCP server. The tools read and write files on this machine, so the model only ever sees
//! the cloaked text, never the original file.

use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::detect::Detector;
use crate::vault::Vault;

const MAX_FILE: u64 = 4 << 20;

pub struct Mcp {
    det: Detector,
    vault: Vault,
    root: PathBuf,
}

fn text(s: impl Into<String>) -> Value {
    json!({"content": [{"type": "text", "text": s.into()}]})
}

fn tool_error(s: impl Into<String>) -> Value {
    json!({"content": [{"type": "text", "text": s.into()}], "isError": true})
}

impl Mcp {
    /// `root`: the only folder the tools may read from or write to
    pub fn new(det: Detector, vault: Vault, root: &Path) -> io::Result<Self> {
        Ok(Mcp { det, vault, root: root.canonicalize()? })
    }

    fn inside(&self, p: &str, must_exist: bool) -> Result<PathBuf, String> {
        let p = Path::new(p);
        let full = if p.is_absolute() { p.to_path_buf() } else { self.root.join(p) };
        let check = if must_exist {
            full.canonicalize().map_err(|e| format!("cannot open {}: {e}", full.display()))?
        } else {
            let parent = full.parent().ok_or("no folder")?.canonicalize().map_err(|e| format!("no such folder: {e}"))?;
            parent.join(full.file_name().ok_or("no file name")?)
        };
        if !check.starts_with(&self.root) {
            return Err(format!("{} is outside the shared folder {}", check.display(), self.root.display()));
        }
        Ok(check)
    }

    fn tools() -> Value {
        json!({"tools": [
            {
                "name": "swaparang_file",
                "description": "Read a text file from the shared folder and return it with personal data (emails, phones, card and ID numbers, your listed names) swapped for consistent stand-ins. Credentials are removed. Use this instead of reading the file directly.",
                "inputSchema": {"type": "object", "properties": {"path": {"type": "string", "description": "file path, relative to the shared folder"}}, "required": ["path"]}
            },
            {
                "name": "reveal_to_file",
                "description": "Write text to a file in the shared folder with the stand-ins put back to the real values. The real values are written to disk only; they are not returned.",
                "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}, "path": {"type": "string"}}, "required": ["text", "path"]}
            },
            {
                "name": "swaparang_status",
                "description": "How many stand-ins this session holds, and the shared folder.",
                "inputSchema": {"type": "object", "properties": {}}
            }
        ]})
    }

    fn call(&mut self, name: &str, args: &Value) -> Value {
        let arg = |k: &str| args.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
        match name {
            "swaparang_file" | "cloak_file" => {
                let p = match self.inside(&arg("path"), true) {
                    Ok(p) => p,
                    Err(e) => return tool_error(e),
                };
                match std::fs::metadata(&p) {
                    Ok(m) if m.len() > MAX_FILE => return tool_error("file over 4 MB"),
                    Err(e) => return tool_error(e.to_string()),
                    _ => {}
                }
                match std::fs::read(&p).map(String::from_utf8) {
                    Ok(Ok(s)) => {
                        let (c, n) = self.vault.cloak(&self.det, &s);
                        text(format!("[{n} values cloaked]\n{c}"))
                    }
                    Ok(Err(_)) => tool_error("not a UTF-8 text file"),
                    Err(e) => tool_error(e.to_string()),
                }
            }
            "reveal_to_file" => {
                let p = match self.inside(&arg("path"), false) {
                    Ok(p) => p,
                    Err(e) => return tool_error(e),
                };
                let out = self.vault.reveal(&arg("text"));
                match std::fs::write(&p, out.as_bytes()) {
                    Ok(()) => text(format!("Wrote {} bytes to {}", out.len(), p.display())),
                    Err(e) => tool_error(e.to_string()),
                }
            }
            "swaparang_status" | "cloak_status" => text(format!("{} stand-ins in this session; shared folder {}", self.vault.len(), self.root.display())),
            _ => tool_error(format!("unknown tool {name}")),
        }
    }

    /// One JSON-RPC message in, the reply out (None for notifications)
    pub fn handle(&mut self, req: &Value) -> Option<Value> {
        let id = req.get("id")?.clone();
        let method = req.get("method").and_then(|m| m.as_str()).unwrap_or("");
        let params = req.get("params").cloned().unwrap_or(Value::Null);
        let result = match method {
            "initialize" => Ok(json!({
                "protocolVersion": params.get("protocolVersion").and_then(|v| v.as_str()).unwrap_or("2025-06-18"),
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "swaparang-lite", "version": env!("CARGO_PKG_VERSION")}
            })),
            "ping" => Ok(json!({})),
            "tools/list" => Ok(Self::tools()),
            "tools/call" => {
                let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let args = params.get("arguments").cloned().unwrap_or(json!({}));
                Ok(self.call(&name, &args))
            }
            _ => Err(json!({"code": -32601, "message": format!("method not found: {method}")})),
        };
        Some(match result {
            Ok(r) => json!({"jsonrpc": "2.0", "id": id, "result": r}),
            Err(e) => json!({"jsonrpc": "2.0", "id": id, "error": e}),
        })
    }

    pub fn run(&mut self) -> io::Result<()> {
        let stdin = io::stdin();
        let mut out = io::stdout().lock();
        for line in stdin.lock().lines() {
            let line = line?;
            if line.trim().is_empty() {
                continue;
            }
            let reply = match serde_json::from_str::<Value>(&line) {
                Ok(req) => self.handle(&req),
                Err(_) => Some(json!({"jsonrpc": "2.0", "id": null, "error": {"code": -32700, "message": "parse error"}})),
            };
            if let Some(r) = reply {
                writeln!(out, "{r}")?;
                out.flush()?;
            }
        }
        Ok(())
    }
}
