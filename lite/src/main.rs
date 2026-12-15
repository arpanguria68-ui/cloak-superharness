// SPDX-License-Identifier: AGPL-3.0-only
use std::collections::HashMap;
use std::io::Read;
use std::path::Path;
use std::sync::Arc;

use swaparang_lite::detect::Detector;
use swaparang_lite::mcp::Mcp;
use swaparang_lite::proxy::{serve, App};
use swaparang_lite::vault::Vault;

/// A setting by its name, or by the name it had before the rename (CLOAK_LITE_*)
fn setting(name: &str) -> Option<String> {
    let old = name.replace("SWAPARANG_", "CLOAK_");
    std::env::var(name).ok().filter(|v| !v.is_empty()).or_else(|| std::env::var(old).ok())
}

const USAGE: &str = "swaparang-lite: swap personal data for stand-ins before it reaches an AI service

USAGE
  swaparang-lite serve [--port 8790] [--host 127.0.0.1] [--upstream URL | --server URL] [--key-env NAME]
      Local OpenAI / Anthropic compatible endpoint at http://HOST:PORT/v1.
      --upstream  provider base URL (default https://api.openai.com/v1, or SWAPARANG_LITE_UPSTREAM)
      --server    a Swaparang server, e.g. https://swaparang.example.com (its /v1 is used; use your Swaparang key)
      --key-env   name of an env variable holding the upstream key; otherwise the caller's key is passed on
  swaparang-lite cloak [FILE] [--map OUT.json]     cloak a text file (or stdin) to stdout
  swaparang-lite reveal [FILE] --map IN.json       put real values back
  swaparang-lite scan [FILE]                       list what the rules find (kind and position)
  swaparang-lite mcp [--root DIR]                  stdio MCP server: swaparang_file, reveal_to_file, swaparang_status

COMMON
  --terms FILE        your own words to always cloak, one per line (names, clients, projects);
                      also SWAPARANG_LITE_TERMS=\"Asha Verma,Project Falcon\"
  SWAPARANG_LITE_SECRET   same secret = same stand-ins across runs (default: new random secret per run)

The map file written by `cloak --map` holds the real values: keep it private.";

struct Args {
    cmd: String,
    pos: Vec<String>,
    opts: HashMap<String, String>,
}

fn parse() -> Args {
    let mut it = std::env::args().skip(1);
    let cmd = it.next().unwrap_or_default();
    let (mut pos, mut opts) = (Vec::new(), HashMap::new());
    while let Some(a) = it.next() {
        if let Some(k) = a.strip_prefix("--") {
            let v = it.next().unwrap_or_default();
            opts.insert(k.to_string(), v);
        } else {
            pos.push(a);
        }
    }
    Args { cmd, pos, opts }
}

fn die(msg: &str) -> ! {
    eprintln!("swaparang-lite: {msg}");
    std::process::exit(2)
}

fn terms(a: &Args) -> Vec<String> {
    let mut t: Vec<String> = setting("SWAPARANG_LITE_TERMS").unwrap_or_default().split(',').map(|s| s.trim().to_string()).collect();
    if let Some(f) = a.opts.get("terms") {
        let s = std::fs::read_to_string(f).unwrap_or_else(|e| die(&format!("cannot read {f}: {e}")));
        t.extend(s.lines().map(|l| l.trim().to_string()).filter(|l| !l.starts_with('#')));
    }
    t.retain(|s| !s.is_empty());
    t
}

fn vault() -> Vault {
    Vault::from_secret(setting("SWAPARANG_LITE_SECRET").as_deref())
}

fn input(a: &Args) -> String {
    match a.pos.first() {
        Some(f) => std::fs::read_to_string(f).unwrap_or_else(|e| die(&format!("cannot read {f}: {e}"))),
        None => {
            let mut s = String::new();
            std::io::stdin().read_to_string(&mut s).unwrap_or_else(|e| die(&e.to_string()));
            s
        }
    }
}

fn is_loopback_host(h: &str) -> bool {
    matches!(h, "127.0.0.1" | "localhost" | "::1")
}

#[tokio::main]
async fn main() {
    let a = parse();
    match a.cmd.as_str() {
        "serve" => {
            let host = a.opts.get("host").cloned().unwrap_or_else(|| "127.0.0.1".into());
            let port = a.opts.get("port").cloned().unwrap_or_else(|| "8790".into());
            let upstream = match (a.opts.get("server"), a.opts.get("upstream")) {
                (Some(s), _) => format!("{}/v1", s.trim_end_matches('/').trim_end_matches("/v1")),
                (None, Some(u)) => u.clone(),
                (None, None) => setting("SWAPARANG_LITE_UPSTREAM").unwrap_or_else(|| "https://api.openai.com/v1".into()),
            };
            if !upstream.starts_with("https://") && !upstream.contains("://localhost") && !upstream.contains("://127.0.0.1") {
                eprintln!("swaparang-lite: warning: upstream {upstream} is not https; keys would travel in clear text");
            }
            let key = a.opts.get("key-env").map(|n| std::env::var(n).unwrap_or_else(|_| die(&format!("env variable {n} is not set"))));
            if !is_loopback_host(&host) {
                eprintln!("swaparang-lite: warning: listening on {host}: other machines can use this endpoint (and its key)");
            }
            let t = terms(&a);
            let app = Arc::new(App::new(&upstream, key, Detector::new(&t), vault()));
            let addr = format!("{host}:{port}");
            eprintln!("swaparang-lite: http://{addr}/v1 -> {upstream} ({} own terms)", t.len());
            if let Err(e) = serve(&addr, app).await {
                die(&format!("cannot listen on {addr}: {e}"));
            }
        }
        "cloak" => {
            let det = Detector::new(&terms(&a));
            let mut v = vault();
            if let Some(m) = a.opts.get("map") {
                if let Ok(s) = std::fs::read_to_string(m) {
                    if let Ok(map) = serde_json::from_str::<HashMap<String, String>>(&s) {
                        v.load_mappings(map);
                    }
                }
            }
            let (out, n) = v.cloak(&det, &input(&a));
            print!("{out}");
            eprintln!("swaparang-lite: {n} values cloaked");
            match a.opts.get("map") {
                Some(m) => std::fs::write(m, serde_json::to_string_pretty(v.mappings()).unwrap())
                    .unwrap_or_else(|e| die(&format!("cannot write {m}: {e}"))),
                None if n > 0 => eprintln!("swaparang-lite: no --map given, so this output cannot be revealed later"),
                None => {}
            }
        }
        "reveal" => {
            let m = a.opts.get("map").unwrap_or_else(|| die("reveal needs --map"));
            let s = std::fs::read_to_string(m).unwrap_or_else(|e| die(&format!("cannot read {m}: {e}")));
            let map: HashMap<String, String> = serde_json::from_str(&s).unwrap_or_else(|e| die(&format!("bad map file: {e}")));
            let mut v = vault();
            v.load_mappings(map);
            print!("{}", v.reveal(&input(&a)));
        }
        "scan" => {
            let det = Detector::new(&terms(&a));
            let text = input(&a);
            for h in det.scan(&text) {
                println!("{:<14} {:>7}..{:<7} conf {:.2}", h.concept, h.start, h.end, h.confidence);
            }
        }
        "mcp" => {
            let root = a.opts.get("root").cloned().unwrap_or_else(|| ".".into());
            let mut m = Mcp::new(Detector::new(&terms(&a)), vault(), Path::new(&root)).unwrap_or_else(|e| die(&format!("{root}: {e}")));
            if let Err(e) = m.run() {
                die(&e.to_string());
            }
        }
        "" => {
            // started with no command, usually a double-click: keep the window open to read
            println!("{USAGE}\n\nThis is a command-line tool. Open PowerShell and run, for example:\n  swaparang-lite serve --upstream https://api.openai.com/v1\n\nPress Enter to close.");
            let _ = std::io::stdin().read_line(&mut String::new());
        }
        "help" | "-h" | "--help" => println!("{USAGE}"),
        other => die(&format!("unknown command {other}\n\n{USAGE}")),
    }
}
