// SPDX-License-Identifier: AGPL-3.0-only
//! Local OpenAI / Anthropic compatible endpoint.
//!
//! `POST {local}/v1/...` → cloak the request → `{upstream}/...` → restore the reply.
//! The upstream is a provider (`https://api.openai.com/v1`, `https://api.anthropic.com/v1`) or a
//! Swaparang server (`https://swaparang.example.com/v1`), which then runs its own model checks on what the
//! rules here left. Real values never leave this machine for anything the rules catch.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use axum::body::{to_bytes, Body};
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use bytes::Bytes;
use futures_util::{Stream, StreamExt};
use serde_json::{json, Value};

use crate::detect::Detector;
use crate::json::{cloak_request, map_strings};
use crate::sse::{Restorer, SseState};
use crate::vault::Vault;

pub struct App {
    pub client: reqwest::Client,
    /// base URL the local `/v1` maps to, without a trailing slash
    pub upstream: String,
    /// key sent upstream instead of the caller's (Authorization: Bearer and x-api-key)
    pub key: Option<String>,
    pub vault: Mutex<Vault>,
    pub det: Detector,
    pub calls: AtomicU64,
    pub values: AtomicU64,
}

impl App {
    pub fn new(upstream: &str, key: Option<String>, det: Detector, vault: Vault) -> Self {
        App {
            client: reqwest::Client::builder().build().expect("http client"),
            upstream: upstream.trim_end_matches('/').to_string(),
            key,
            vault: Mutex::new(vault),
            det,
            calls: AtomicU64::new(0),
            values: AtomicU64::new(0),
        }
    }
}

pub fn router(app: Arc<App>) -> Router {
    Router::new().route("/health", get(health)).fallback(forward).with_state(app)
}

async fn health(State(a): State<Arc<App>>) -> Json<Value> {
    let stand_ins = a.vault.lock().unwrap().len();
    Json(json!({
        "ok": true,
        "upstream": a.upstream,
        "calls": a.calls.load(Ordering::Relaxed),
        "valuesCloaked": a.values.load(Ordering::Relaxed),
        "standIns": stand_ins,
    }))
}

fn fail(status: StatusCode, msg: &str) -> Response {
    (status, Json(json!({"error": {"message": format!("swaparang-lite: {msg}"), "type": "swaparang_lite"}}))).into_response()
}

const HOP: [&str; 6] = ["host", "content-length", "connection", "transfer-encoding", "accept-encoding", "keep-alive"];

async fn forward(State(a): State<Arc<App>>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let path = parts.uri.path();
    let Some(rest) = path.strip_prefix("/anthropic/v1").or_else(|| path.strip_prefix("/v1")) else {
        return fail(StatusCode::NOT_FOUND, "point your app at /v1 on this address");
    };
    let query = parts.uri.query().map(|q| format!("?{q}")).unwrap_or_default();
    let url = format!("{}{rest}{query}", a.upstream);

    let bytes = match to_bytes(body, 64 << 20).await {
        Ok(b) => b,
        Err(_) => return fail(StatusCode::PAYLOAD_TOO_LARGE, "request over 64 MB"),
    };
    let ct = parts.headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_ascii_lowercase();
    let mut values = 0usize;
    let out_body: Vec<u8> = if bytes.is_empty() {
        Vec::new()
    } else if ct.contains("json") {
        let Ok(mut v) = serde_json::from_slice::<Value>(&bytes) else {
            return fail(StatusCode::BAD_REQUEST, "the request body is not valid JSON, so it was not sent");
        };
        {
            let mut vault = a.vault.lock().unwrap();
            cloak_request(&mut v, &mut |s| {
                let (o, n) = vault.cloak(&a.det, s);
                values += n;
                o
            });
        }
        serde_json::to_vec(&v).unwrap()
    } else {
        // file uploads, audio...: the rules cannot read them, so nothing is sent (fail closed)
        return fail(StatusCode::UNSUPPORTED_MEDIA_TYPE, "only JSON requests are supported; nothing was sent");
    };
    a.calls.fetch_add(1, Ordering::Relaxed);
    a.values.fetch_add(values as u64, Ordering::Relaxed);
    let matcher = a.vault.lock().unwrap().matcher();

    let mut h = HeaderMap::new();
    for (k, v) in parts.headers.iter() {
        if HOP.contains(&k.as_str()) {
            continue;
        }
        if a.key.is_some() && (k == header::AUTHORIZATION || k.as_str() == "x-api-key") {
            continue;
        }
        h.append(k, v.clone());
    }
    if let Some(key) = &a.key {
        if let Ok(v) = HeaderValue::from_str(&format!("Bearer {key}")) {
            h.insert(header::AUTHORIZATION, v);
        }
        if let Ok(v) = HeaderValue::from_str(key) {
            h.insert("x-api-key", v);
        }
    }
    h.insert(header::ACCEPT_ENCODING, HeaderValue::from_static("identity"));

    let resp = match a.client.request(parts.method, &url).headers(h).body(out_body).send().await {
        Ok(r) => r,
        Err(e) => return fail(StatusCode::BAD_GATEWAY, &format!("upstream unreachable: {e}")),
    };
    let status = resp.status();
    let mut out = Response::builder().status(status);
    for (k, v) in resp.headers().iter() {
        if !["content-length", "transfer-encoding", "connection", "content-encoding"].contains(&k.as_str()) {
            out = out.header(k, v);
        }
    }
    out = out.header("x-swaparang-lite-values", values.to_string());
    let rct = resp.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_ascii_lowercase();

    if rct.contains("text/event-stream") {
        let stream = restore_stream(Box::pin(resp.bytes_stream()), SseState::new(Restorer::new(matcher)));
        return out.body(Body::from_stream(stream)).unwrap();
    }
    let body = match resp.bytes().await {
        Ok(b) => b,
        Err(e) => return fail(StatusCode::BAD_GATEWAY, &format!("upstream reply broke off: {e}")),
    };
    let body = if rct.contains("json") {
        match serde_json::from_slice::<Value>(&body) {
            Ok(mut v) => {
                map_strings(&mut v, &mut |s| matcher.reveal(s));
                Bytes::from(serde_json::to_vec(&v).unwrap())
            }
            Err(_) => Bytes::from(matcher.reveal(&String::from_utf8_lossy(&body)).into_bytes()),
        }
    } else if rct.starts_with("text/") {
        Bytes::from(matcher.reveal(&String::from_utf8_lossy(&body)).into_bytes())
    } else {
        body
    };
    out.body(Body::from(body)).unwrap()
}

type Up = std::pin::Pin<Box<dyn Stream<Item = reqwest::Result<Bytes>> + Send>>;

fn restore_stream(up: Up, st: SseState) -> impl Stream<Item = Result<Bytes, std::io::Error>> + Send {
    futures_util::stream::unfold((up, st, false), |(mut up, mut st, done)| async move {
        if done {
            return None;
        }
        loop {
            match up.next().await {
                Some(Ok(chunk)) => {
                    let out = st.feed(&chunk);
                    if !out.is_empty() {
                        return Some((Ok(Bytes::from(out)), (up, st, false)));
                    }
                }
                Some(Err(e)) => return Some((Err(std::io::Error::other(e)), (up, st, true))),
                None => {
                    let out = st.finish();
                    return Some((Ok(Bytes::from(out)), (up, st, true)));
                }
            }
        }
    })
}

pub async fn serve(addr: &str, app: Arc<App>) -> std::io::Result<()> {
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, router(app)).await
}
