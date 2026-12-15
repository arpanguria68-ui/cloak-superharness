// SPDX-License-Identifier: AGPL-3.0-only
//! Pattern rules, ported from the Swaparang server's `regex.ts`, plus user terms.

use aho_corasick::{AhoCorasick, AhoCorasickBuilder, MatchKind};
use regex::Regex;

#[derive(Debug, Clone, PartialEq)]
pub struct Hit {
    pub concept: &'static str,
    pub start: usize,
    pub end: usize,
    pub confidence: f32,
}

struct Spec {
    concept: &'static str,
    re: Regex,
    conf: f32,
    /// capture group holding the sensitive part (0 = whole match)
    group: usize,
    check: Option<fn(&str) -> bool>,
}

fn spec(concept: &'static str, conf: f32, pat: &str) -> Spec {
    Spec { concept, re: Regex::new(pat).expect("valid pattern"), conf, group: 0, check: None }
}

impl Spec {
    fn group(mut self, g: usize) -> Self {
        self.group = g;
        self
    }
    fn check(mut self, f: fn(&str) -> bool) -> Self {
        self.check = Some(f);
        self
    }
}

pub fn luhn(raw: &str) -> bool {
    let d: Vec<u32> = raw.chars().filter_map(|c| c.to_digit(10)).collect();
    if raw.chars().any(|c| !(c.is_ascii_digit() || c == ' ' || c == '-')) || !(13..=19).contains(&d.len()) {
        return false;
    }
    let mut sum = 0;
    for (i, n) in d.iter().rev().enumerate() {
        let mut n = *n;
        if i % 2 == 1 {
            n *= 2;
            if n > 9 {
                n -= 9;
            }
        }
        sum += n;
    }
    sum % 10 == 0
}

pub fn iban_ok(raw: &str) -> bool {
    let s: String = raw.chars().filter(|c| !c.is_whitespace()).collect::<String>().to_uppercase();
    if s.len() < 15 || s.len() > 34 || !s.chars().all(|c| c.is_ascii_alphanumeric()) {
        return false;
    }
    let (head, tail) = s.split_at(4);
    let mut rem: u32 = 0;
    for c in tail.chars().chain(head.chars()) {
        let v = if c.is_ascii_digit() { c as u32 - 48 } else { c as u32 - 55 };
        rem = if v >= 10 { (rem * 100 + v) % 97 } else { (rem * 10 + v) % 97 };
    }
    rem == 1
}

/// localhost, 127.x or [::1], bare or as a URL: the same on every machine, nothing to hide
pub fn is_loopback(s: &str) -> bool {
    let h = s.strip_prefix("https://").or_else(|| s.strip_prefix("http://")).unwrap_or(s).to_ascii_lowercase();
    let ends = |rest: &str| rest.is_empty() || rest.starts_with([':', '/', '?', '#']);
    if let Some(r) = h.strip_prefix("localhost") {
        return ends(r);
    }
    if let Some(r) = h.strip_prefix("[::1]") {
        return ends(r);
    }
    h.starts_with("127.")
}

const SECRET: &str = "Secret";

fn specs() -> Vec<Spec> {
    vec![
        // credentials: suppressed, never restored
        spec(SECRET, 0.995, r"-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----[\s\S]{16,}?-----END (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----"),
        spec(SECRET, 0.98, r"\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"),
        spec(SECRET, 0.99, r"\b(?:github_pat_[A-Za-z0-9_]{22,}|gh[ousr]_[A-Za-z0-9]{30,}|glpat-[A-Za-z0-9_-]{20,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{30,}|npm_[A-Za-z0-9]{36}|GOCSPX-[A-Za-z0-9_-]{20,}|xapp-[A-Za-z0-9-]{20,})\b"),
        spec(SECRET, 0.99, r"https://hooks\.slack\.com/services/[A-Za-z0-9/]{20,}"),
        spec(SECRET, 0.99, r"\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?|mssql|sqlserver)://[^\s:@/]+:([^\s@/]{3,})@").group(1),
        spec(SECRET, 0.99, r"\b(?:AccountKey|SharedAccessKey|sig)=([A-Za-z0-9+/%]{30,}={0,2})").group(1),
        spec(SECRET, 0.97, r"\bBearer\s+([A-Za-z0-9._~+/-]{20,}=*)").group(1),
        spec(SECRET, 0.96, r#"(?i)\b(?:password|passwd|pwd|passphrase|secret|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key)\b["']?\s*[:=]\s*["']?([^\s"',;]{6,})"#).group(1),
        spec(SECRET, 0.99, r"\b(?:sk-(?:proj-|live-|test-|ant-api\d+-)?[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{12,})\b"),
        // personal data: replaced by stand-ins, restored in the reply
        spec("Email", 0.97, r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b"),
        spec("Url", 0.95, r#"\bhttps?://[^\s"'<>]+"#),
        spec("GSTIN", 0.96, r"\b[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b"),
        spec("PAN", 0.94, r"\b[A-Z]{5}[0-9]{4}[A-Z]\b"),
        spec("IFSC", 0.93, r"\b[A-Z]{4}0[A-Z0-9]{6}\b"),
        spec("IBAN", 0.96, r"\b[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}\b").check(iban_ok),
        spec("CardNumber", 0.95, r"\b(?:[0-9][ -]?){13,19}\b").check(luhn),
        spec("Aadhaar", 0.88, r"\b[2-9][0-9]{3}[\s-]?[0-9]{4}[\s-]?[0-9]{4}\b"),
        spec("Phone", 0.91, r"(?:\+91[\s-]?|\b)[6-9][0-9]{4}[\s-]?[0-9]{5}\b"),
        spec("UPI", 0.95, r"(?i)\b[A-Za-z0-9._-]{2,}@(?:okicici|okaxis|oksbi|okhdfcbank|ybl|paytm|upi|ibl|axl)\b"),
        spec("VehicleNumber", 0.85, r"\b[A-Z]{2}[\s-]?[0-9]{1,2}[\s-]?[A-Z]{1,3}[\s-]?[0-9]{4}\b"),
        spec("IpAddress", 0.92, r"\b(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\b"),
        spec("Passport", 0.72, r"\b[A-Z][1-9][0-9]{6,7}\b"),
        spec("Postcode", 0.55, r"\b[1-9][0-9]{5}\b"),
    ]
}

pub struct Detector {
    specs: Vec<Spec>,
    terms: Option<AhoCorasick>,
    /// hits below this confidence are ignored
    pub min_confidence: f32,
}

fn is_word(c: Option<char>) -> bool {
    c.is_some_and(|c| c.is_alphanumeric() || c == '_')
}

impl Detector {
    /// `terms`: your own words to always cloak (people, clients, projects). Case is ignored.
    pub fn new(terms: &[String]) -> Self {
        let terms: Vec<&str> = terms.iter().map(|t| t.trim()).filter(|t| t.chars().count() >= 2).collect();
        let ac = if terms.is_empty() {
            None
        } else {
            Some(
                AhoCorasickBuilder::new()
                    .ascii_case_insensitive(true)
                    .match_kind(MatchKind::LeftmostLongest)
                    .build(&terms)
                    .expect("terms automaton"),
            )
        };
        Detector { specs: specs(), terms: ac, min_confidence: 0.5 }
    }

    pub fn scan(&self, text: &str) -> Vec<Hit> {
        let mut raw = Vec::new();
        for s in &self.specs {
            for caps in s.re.captures_iter(text) {
                let Some(m) = caps.get(s.group) else { continue };
                let (mut a, mut b) = (m.start(), m.end());
                let slice = &text[a..b];
                a += slice.len() - slice.trim_start().len();
                b -= slice.len() - slice.trim_end().len();
                if s.concept == "Url" {
                    while b > a && matches!(text.as_bytes()[b - 1], b'.' | b',' | b';' | b':' | b'!' | b'?' | b')' | b']' | b'}' | b'\'' | b'"') {
                        b -= 1;
                    }
                }
                if a >= b {
                    continue;
                }
                let v = &text[a..b];
                if (s.concept == "Url" || s.concept == "IpAddress") && is_loopback(v) {
                    continue;
                }
                if let Some(check) = s.check {
                    if !check(v) {
                        continue;
                    }
                }
                raw.push(Hit { concept: s.concept, start: a, end: b, confidence: s.conf });
            }
        }
        if let Some(ac) = &self.terms {
            for m in ac.find_iter(text) {
                let before = text[..m.start()].chars().next_back();
                let after = text[m.end()..].chars().next();
                if !is_word(before) && !is_word(after) {
                    raw.push(Hit { concept: "Term", start: m.start(), end: m.end(), confidence: 0.99 });
                }
            }
        }
        raw.retain(|h| h.confidence >= self.min_confidence);
        // overlaps: higher confidence wins, then the longer match
        raw.sort_by(|x, y| y.confidence.total_cmp(&x.confidence).then((y.end - y.start).cmp(&(x.end - x.start))));
        let mut kept: Vec<Hit> = Vec::new();
        for h in raw {
            if kept.iter().all(|k| h.end <= k.start || h.start >= k.end) {
                kept.push(h);
            }
        }
        kept.sort_by_key(|h| h.start);
        kept
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn concepts(d: &Detector, t: &str) -> Vec<(&'static str, String)> {
        d.scan(t).into_iter().map(|h| (h.concept, t[h.start..h.end].to_string())).collect()
    }

    #[test]
    fn finds_the_usual() {
        let d = Detector::new(&["Asha Verma".into()]);
        let got = concepts(
            &d,
            "Mail ana.k@corpmail.in or +91 98110 22334; card 4111 1111 1111 1111; PAN ABCPE1234F; \
             see https://intranet.corp.in/u/77). asha verma signed. password=hunter2xyz",
        );
        let want = [
            ("Email", "ana.k@corpmail.in"),
            ("Phone", "+91 98110 22334"),
            ("CardNumber", "4111 1111 1111 1111"),
            ("PAN", "ABCPE1234F"),
            ("Url", "https://intranet.corp.in/u/77"),
            ("Term", "asha verma"),
            ("Secret", "hunter2xyz"),
        ];
        assert_eq!(got.iter().map(|(c, v)| (*c, v.as_str())).collect::<Vec<_>>(), want);
    }

    #[test]
    fn skips_bad_checksums_and_loopback() {
        let d = Detector::new(&[]);
        assert!(concepts(&d, "card 4111111111111112 at http://localhost:8080/x and 127.0.0.1").is_empty());
        assert!(luhn("4111-1111-1111-1111"));
        assert!(iban_ok("GB82 WEST 1234 5698 7654 32"));
        assert!(!iban_ok("GB82 WEST 1234 5698 7654 33"));
    }

    #[test]
    fn terms_need_word_edges() {
        let d = Detector::new(&["Ravi".into()]);
        assert_eq!(concepts(&d, "Ravi and Ravindra"), vec![("Term", "Ravi".to_string())]);
    }
}
