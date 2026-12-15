// SPDX-License-Identifier: AGPL-3.0-only
//! Swaparang Lite: rules-only cloaking in one local binary.
//!
//! - `detect`: the same pattern rules as the Swaparang server (emails, phones, cards, IDs, secrets...)
//!   plus your own terms (names, projects) from a file.
//! - `vault`: consistent stand-ins (keyed HMAC, so one value always gets the same stand-in) and
//!   the reverse map that puts the real values back.
//! - `proxy`: a local OpenAI / Anthropic compatible endpoint. It cloaks requests, forwards them to
//!   a provider or to a Swaparang server, and restores the reply, streaming included.
//! - `mcp`: a stdio MCP server whose tools read and write local files, so the model never sees
//!   the raw file.

pub mod detect;
pub mod json;
pub mod mcp;
pub mod proxy;
pub mod sse;
pub mod vault;
