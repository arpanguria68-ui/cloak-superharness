// SPDX-License-Identifier: AGPL-3.0-only
//! End to end: app → swaparang-lite → mock provider (echoes what it got) → swaparang-lite → app.

use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::extract::State;
use axum::http::header;
use axum::response::Response;
use axum::routing::post;
use axum::{Json, Router};
use serde_json::{json, Value};

use swaparang_lite::detect::Detector;
use swaparang_lite::proxy::{router, App};
use swaparang_lite::vault::{Vault, SUPPRESSED};

const TEXT: &str = "Asha Verma (asha.v@corpmail.in, +91 98110 22334) paid with 4111 1111 1111 1111. key sk-proj-abcdefghijklmnopqrstu";
const REALS: [&str; 5] = ["Asha Verma", "asha.v@corpmail.in", "98110 22334", "4111 1111 1111 1111", "sk-proj-abcdefghijklmnopqrstu"];

type Seen = Arc<Mutex<Vec<String>>>;

fn last_user_text(v: &Value) -> String {
    let m = v["messages"].as_array().unwrap().last().unwrap();
    match &m["content"] {
        Value::String(s) => s.clone(),
        Value::Array(a) => a.iter().filter_map(|p| p["text"].as_str()).collect(),
        _ => String::new(),
    }
}

fn sse(events: Vec<(Option<&str>, Value)>, done: bool) -> Response {
    let mut s = String::new();
    for (e, v) in events {
        if let Some(e) = e {
            s.push_str(&format!("event: {e}\n"));
        }
        s.push_str(&format!("data: {v}\n\n"));
    }
    if done {
        s.push_str("data: [DONE]\n\n");
    }
    Response::builder().header(header::CONTENT_TYPE, "text/event-stream").body(Body::from(s)).unwrap()
}

fn pieces(s: &str, n: usize) -> Vec<String> {
    s.chars().collect::<Vec<_>>().chunks(n).map(|c| c.iter().collect()).collect()
}

async fn openai(State(seen): State<Seen>, Json(v): Json<Value>) -> Response {
    seen.lock().unwrap().push(v.to_string());
    let echo = format!("You said: {}", last_user_text(&v));
    if v["stream"].as_bool() == Some(true) {
        let mut ev: Vec<(Option<&str>, Value)> = pieces(&echo, 5)
            .into_iter()
            .map(|p| (None, json!({"object": "chat.completion.chunk", "choices": [{"index": 0, "delta": {"content": p}, "finish_reason": null}]})))
            .collect();
        ev.push((None, json!({"object": "chat.completion.chunk", "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]})));
        return sse(ev, true);
    }
    let body = json!({"object": "chat.completion", "choices": [{"index": 0, "message": {"role": "assistant", "content": echo}, "finish_reason": "stop"}]});
    Response::builder().header(header::CONTENT_TYPE, "application/json").body(Body::from(body.to_string())).unwrap()
}

async fn anthropic(State(seen): State<Seen>, Json(v): Json<Value>) -> Response {
    seen.lock().unwrap().push(v.to_string());
    let echo = format!("Echo: {}", last_user_text(&v));
    let mut ev = vec![(Some("message_start"), json!({"type": "message_start", "message": {"id": "m1", "content": []}}))];
    for p in pieces(&echo, 7) {
        ev.push((Some("content_block_delta"), json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": p}})));
        ev.push((Some("ping"), json!({"type": "ping"})));
    }
    ev.push((Some("content_block_stop"), json!({"type": "content_block_stop", "index": 0})));
    ev.push((Some("message_stop"), json!({"type": "message_stop"})));
    sse(ev, false)
}

async fn spawn(r: Router) -> String {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(l, r).await.unwrap() });
    format!("http://{addr}")
}

async fn setup() -> (String, Seen) {
    let seen: Seen = Arc::new(Mutex::new(Vec::new()));
    let up = Router::new()
        .route("/v1/chat/completions", post(openai))
        .route("/v1/messages", post(anthropic))
        .with_state(seen.clone());
    let up = spawn(up).await;
    let app = Arc::new(App::new(&format!("{up}/v1"), None, Detector::new(&["Asha Verma".into()]), Vault::from_secret(None)));
    (spawn(router(app)).await, seen)
}

fn assert_hidden(seen: &Seen) {
    let all = seen.lock().unwrap().join("\n");
    for r in REALS {
        assert!(!all.contains(r), "{r} reached the provider: {all}");
    }
}

fn expected() -> String {
    TEXT.replace("sk-proj-abcdefghijklmnopqrstu", SUPPRESSED)
}

fn joined_deltas(body: &str, pointer: &str) -> String {
    body.lines()
        .filter_map(|l| l.strip_prefix("data: "))
        .filter_map(|d| serde_json::from_str::<Value>(d).ok())
        .filter_map(|v| v.pointer(pointer).and_then(|c| c.as_str()).map(String::from))
        .collect()
}

#[tokio::test]
async fn openai_plain_and_streamed() {
    let (base, seen) = setup().await;
    let c = reqwest::Client::new();
    let r = c
        .post(format!("{base}/v1/chat/completions"))
        .json(&json!({"model": "m", "messages": [{"role": "system", "content": "be brief"}, {"role": "user", "content": TEXT}]}))
        .send()
        .await
        .unwrap();
    assert_eq!(r.headers()["x-swaparang-lite-values"], "5");
    let v: Value = r.json().await.unwrap();
    assert_eq!(v["choices"][0]["message"]["content"], format!("You said: {}", expected()));

    let r = c
        .post(format!("{base}/v1/chat/completions"))
        .json(&json!({"model": "m", "stream": true, "messages": [{"role": "user", "content": [{"type": "text", "text": TEXT}]}]}))
        .send()
        .await
        .unwrap();
    let body = r.text().await.unwrap();
    assert_eq!(joined_deltas(&body, "/choices/0/delta/content"), format!("You said: {}", expected()));
    assert!(body.trim_end().ends_with("data: [DONE]"));
    assert_hidden(&seen);
}

#[tokio::test]
async fn anthropic_streamed() {
    let (base, seen) = setup().await;
    let r = reqwest::Client::new()
        .post(format!("{base}/v1/messages"))
        .json(&json!({"model": "m", "system": "Asha Verma is the client", "stream": true, "messages": [{"role": "user", "content": TEXT}]}))
        .send()
        .await
        .unwrap();
    let body = r.text().await.unwrap();
    assert_eq!(joined_deltas(&body, "/delta/text"), format!("Echo: {}", expected()));
    assert_hidden(&seen);
}

#[tokio::test]
async fn refuses_what_it_cannot_read() {
    let (base, seen) = setup().await;
    let r = reqwest::Client::new()
        .post(format!("{base}/v1/chat/completions"))
        .header("content-type", "text/plain")
        .body(TEXT)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 415);
    assert!(seen.lock().unwrap().is_empty());
}
