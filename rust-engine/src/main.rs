use swaparang_rust_engine::{benchmark_rows, RustVault};
use std::io::{Read, Write};
use std::net::TcpListener;

fn json_escape(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

fn extract_json_field<'a>(body: &'a str, key: &str) -> Option<&'a str> {
    let pat = format!("\"{key}\"");
    let idx = body.find(&pat)?;
    let rest = &body[idx + pat.len()..];
    let colon = rest.find(':')?;
    let after = rest[colon + 1..].trim_start();
    if let Some(stripped) = after.strip_prefix('"') {
        let end = stripped.find('"')?;
        return Some(&stripped[..end]);
    }
    None
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--bench") {
        let rows = 5000;
        let (keys, ms) = benchmark_rows(rows, "bench-salt");
        println!(
            "{{\"engine\":\"rust\",\"rows\":{rows},\"vaultKeys\":{keys},\"elapsedMs\":{ms:.2}}}"
        );
        return;
    }

    let addr = std::env::var("RUST_ENGINE_ADDR").unwrap_or_else(|_| "127.0.0.1:8788".to_string());
    let listener = TcpListener::bind(&addr).expect("failed to bind Rust engine port");
    println!("Swaparang Rust engine listening on http://{addr}");
    let mut vault = RustVault::new("cloak-rust-session");

    for stream in listener.incoming().flatten() {
        let mut s = stream;
        let mut buf = [0u8; 8192];
        let n = s.read(&mut buf).unwrap_or(0);
        if n == 0 {
            continue;
        }
        let req = String::from_utf8_lossy(&buf[..n]);
        let first_line = req.lines().next().unwrap_or("");
        let body = req.split("\r\n\r\n").nth(1).unwrap_or("");

        let resp_json = if first_line.starts_with("GET /health") {
            format!("{{\"ok\":true,\"engine\":\"rust\",\"vaultKeys\":{}}}", vault.len())
        } else if first_line.starts_with("POST /encode") {
            let value = extract_json_field(body, "value").unwrap_or("");
            let concept = extract_json_field(body, "concept").unwrap_or("PersonName");
            let token = vault.encode(value, concept);
            format!("{{\"token\":\"{}\",\"vaultKeys\":{}}}", json_escape(&token), vault.len())
        } else if first_line.starts_with("POST /decode") {
            let token = extract_json_field(body, "token").unwrap_or("");
            match vault.decode(token) {
                Some(real) => format!("{{\"ok\":true,\"value\":\"{}\"}}", json_escape(real)),
                None => "{\"ok\":false,\"error\":\"unknown token\"}".to_string(),
            }
        } else if first_line.starts_with("GET /benchmark") {
            let (keys, ms) = benchmark_rows(5000, "http-bench");
            format!("{{\"engine\":\"rust\",\"rows\":5000,\"vaultKeys\":{keys},\"elapsedMs\":{ms:.2}}}")
        } else {
            "{\"error\":\"not found\"}".to_string()
        };

        let http = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            resp_json.len(),
            resp_json
        );
        let _ = s.write_all(http.as_bytes());
    }
}
