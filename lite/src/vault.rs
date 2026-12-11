// SPDX-License-Identifier: AGPL-3.0-only
//! Stand-ins and the map back to the real values.
//!
//! A stand-in is derived from HMAC-SHA256(secret, concept | value), so the same value always gets
//! the same stand-in within one secret, and the stand-in says nothing about the value without it.
//! It keeps the value's shape (digits stay digits, a card stays Luhn-valid, an email keeps a public
//! mail domain) so the model's answer still makes sense.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use aho_corasick::{AhoCorasick, AhoCorasickBuilder, MatchKind};
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

use crate::detect::Detector;

/// What a credential becomes. It is never put back.
pub const SUPPRESSED: &str = "[secret removed]";

const FIRST: &[&str] = &[
    "Aarav", "Vivaan", "Aditya", "Vihaan", "Arjun", "Reyansh", "Ayaan", "Krishna", "Ishaan", "Shaurya", "Atharv",
    "Dhruv", "Kabir", "Ritvik", "Ananya", "Saanvi", "Aadhya", "Kiara", "Myra", "Navya", "Meera", "Rohan", "Karan",
    "Nikhil", "Siddharth", "Tanvi", "Neha", "Pooja", "Priya", "Sneha", "Vikram", "Rahul", "Riya", "Tara", "Zoya",
    "Pranav", "Harsh", "Manav", "Nandini", "Kavya", "Shreya", "Gauri", "Kunal", "Varun", "Tushar", "Akash",
];
const LAST: &[&str] = &[
    "Sharma", "Verma", "Gupta", "Patel", "Reddy", "Nair", "Iyer", "Menon", "Kulkarni", "Joshi", "Deshmukh", "Bhat",
    "Chopra", "Kapoor", "Malhotra", "Mehta", "Shah", "Agarwal", "Singhal", "Jain", "Bansal", "Saxena", "Tiwari",
    "Mishra", "Pandey", "Dubey", "Choudhary", "Yadav", "Thakur", "Banerjee", "Chatterjee", "Mukherjee", "Dutta",
    "Bhatia", "Khanna", "Arora", "Sethi", "Bajaj", "Mittal", "Goyal", "Srinivasan",
];
/// Mailbox providers millions share: the domain says nothing about who someone is
const PUBLIC_MAIL: &[&str] = &[
    "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "yahoo.com", "yahoo.in", "yahoo.co.in",
    "icloud.com", "me.com", "aol.com", "proton.me", "protonmail.com", "zoho.com", "rediffmail.com", "gmx.com",
    "mail.com", "fastmail.com",
];
const RESERVED_MAIL: &[&str] = &["example.com", "example.in", "example.org"];

type Hm = Hmac<Sha256>;

struct Rng<'a> {
    key: &'a [u8; 32],
    seed: Vec<u8>,
    ctr: u32,
    buf: [u8; 32],
    pos: usize,
}

impl<'a> Rng<'a> {
    fn new(key: &'a [u8; 32], concept: &str, real: &str, attempt: u32) -> Self {
        let mut seed = Vec::with_capacity(concept.len() + real.len() + 6);
        seed.extend_from_slice(concept.as_bytes());
        seed.push(0);
        seed.extend_from_slice(real.as_bytes());
        seed.push(0);
        seed.extend_from_slice(&attempt.to_le_bytes());
        Rng { key, seed, ctr: 0, buf: [0; 32], pos: 32 }
    }
    fn next(&mut self) -> u32 {
        if self.pos + 4 > 32 {
            let mut m = Hm::new_from_slice(self.key).expect("hmac key");
            m.update(&self.seed);
            m.update(&self.ctr.to_le_bytes());
            self.buf.copy_from_slice(&m.finalize().into_bytes());
            self.ctr += 1;
            self.pos = 0;
        }
        let v = u32::from_le_bytes(self.buf[self.pos..self.pos + 4].try_into().unwrap());
        self.pos += 4;
        v
    }
    fn below(&mut self, n: u32) -> u32 {
        self.next() % n
    }
}

/// Same shape: digit → digit (no new leading zeros), A → A, a → a, everything else kept
fn shape(s: &str, r: &mut Rng) -> String {
    s.chars()
        .map(|c| match c {
            '0' => char::from(b'0' + r.below(10) as u8),
            '1'..='9' => char::from(b'1' + r.below(9) as u8),
            'A'..='Z' => char::from(b'A' + r.below(26) as u8),
            'a'..='z' => char::from(b'a' + r.below(26) as u8),
            _ => c,
        })
        .collect()
}

fn luhn_fix(s: &str) -> String {
    let mut chars: Vec<char> = s.chars().collect();
    let idx: Vec<usize> = chars.iter().enumerate().filter(|(_, c)| c.is_ascii_digit()).map(|(i, _)| i).collect();
    let Some((&last, rest)) = idx.split_last() else { return s.to_string() };
    let mut sum = 0;
    for (i, &p) in rest.iter().rev().enumerate() {
        let mut n = chars[p].to_digit(10).unwrap();
        if i % 2 == 0 {
            n *= 2;
            if n > 9 {
                n -= 9;
            }
        }
        sum += n;
    }
    chars[last] = char::from_digit((10 - sum % 10) % 10, 10).unwrap();
    chars.into_iter().collect()
}

fn pick<'s>(pool: &[&'s str], r: &mut Rng) -> &'s str {
    pool[r.below(pool.len() as u32) as usize]
}

fn make_fake(concept: &str, real: &str, r: &mut Rng) -> String {
    match concept {
        "Email" => {
            let (local, domain) = real.rsplit_once('@').unwrap_or((real, "example.com"));
            let d = domain.to_ascii_lowercase();
            let keep = PUBLIC_MAIL.contains(&d.as_str()) || d.ends_with(".test") || d.contains("example");
            let dom = if keep { domain.to_string() } else { pick(RESERVED_MAIL, r).to_string() };
            format!("{}@{}", shape(local, r), dom)
        }
        "CardNumber" => luhn_fix(&shape(real, r)),
        "IpAddress" => format!("10.{}.{}.{}", r.below(256), r.below(256), 1 + r.below(254)),
        "Url" => {
            let (scheme, rest) = real.split_once("://").unwrap_or(("https", real));
            let cut = rest.find(['/', '?', '#']).unwrap_or(rest.len());
            format!("{scheme}://site-{:06x}.example.com{}", r.next() & 0xff_ffff, shape(&rest[cut..], r))
        }
        "Phone" => {
            let body = real.strip_prefix("+91").unwrap_or(real);
            let prefix = &real[..real.len() - body.len()];
            let mut out: String = shape(body, r);
            if let Some(i) = out.find(|c: char| c.is_ascii_digit()) {
                let d = char::from(b'6' + r.below(4) as u8);
                out.replace_range(i..i + 1, &d.to_string());
            }
            format!("{prefix}{out}")
        }
        "Term" => {
            let words: Vec<&str> = real.split_whitespace().collect();
            let n = words.len();
            let lower = real.chars().all(|c| !c.is_uppercase());
            let out: Vec<String> = words
                .iter()
                .enumerate()
                .map(|(i, _)| {
                    let w = if n > 1 && i == n - 1 { pick(LAST, r) } else { pick(FIRST, r) };
                    if lower { w.to_lowercase() } else { w.to_string() }
                })
                .collect();
            out.join(" ")
        }
        _ => shape(real, r),
    }
}

/// The stand-ins currently known, ready to put real values back
pub struct Matcher {
    ac: Option<AhoCorasick>,
    reals: Vec<String>,
    fakes: Vec<String>,
    /// longest stand-in in bytes (0 = none)
    pub max_len: usize,
}

fn word(c: Option<char>) -> bool {
    c.is_some_and(|c| c.is_alphanumeric() || c == '_')
}

impl Matcher {
    pub fn empty() -> Self {
        Matcher { ac: None, reals: vec![], fakes: vec![], max_len: 0 }
    }

    /// Stand-ins in `s` as (start, end, real). A stand-in glued to a longer word is not one.
    /// `prev` is the character just before `s` when `s` continues earlier text.
    pub fn matches(&self, s: &str, prev: Option<char>) -> Vec<(usize, usize, &str)> {
        let Some(ac) = &self.ac else { return vec![] };
        let mut out = Vec::new();
        for m in ac.find_iter(s) {
            let fake = &self.fakes[m.pattern().as_usize()];
            let before = if m.start() == 0 { prev } else { s[..m.start()].chars().next_back() };
            let after = s[m.end()..].chars().next();
            let first_w = word(fake.chars().next());
            let last_w = word(fake.chars().next_back());
            if (first_w && word(before)) || (last_w && word(after)) {
                continue;
            }
            out.push((m.start(), m.end(), self.reals[m.pattern().as_usize()].as_str()));
        }
        out
    }

    pub fn reveal(&self, s: &str) -> String {
        let ms = self.matches(s, None);
        if ms.is_empty() {
            return s.to_string();
        }
        let mut out = String::with_capacity(s.len());
        let mut last = 0;
        for (a, b, real) in ms {
            out.push_str(&s[last..a]);
            out.push_str(real);
            last = b;
        }
        out.push_str(&s[last..]);
        out
    }
}

pub struct Vault {
    key: [u8; 32],
    /// concept \x01 real → stand-in
    fwd: HashMap<String, String>,
    /// stand-in → real
    back: HashMap<String, String>,
    /// every real value seen, so no stand-in is ever someone else's real value
    reals: HashSet<String>,
    matcher: Option<Arc<Matcher>>,
    /// forget everything past this many stand-ins (memory bound for long-running proxies)
    pub cap: usize,
}

impl Vault {
    pub fn new(key: [u8; 32]) -> Self {
        Vault { key, fwd: HashMap::new(), back: HashMap::new(), reals: HashSet::new(), matcher: None, cap: 200_000 }
    }

    /// From a secret phrase (same phrase → same stand-ins across runs), or a random key
    pub fn from_secret(secret: Option<&str>) -> Self {
        let key: [u8; 32] = match secret.filter(|s| !s.is_empty()) {
            Some(s) => Sha256::digest(s.as_bytes()).into(),
            None => {
                let mut k = [0u8; 32];
                getrandom::getrandom(&mut k).expect("OS random");
                k
            }
        };
        Vault::new(key)
    }

    pub fn len(&self) -> usize {
        self.back.len()
    }

    pub fn is_empty(&self) -> bool {
        self.back.is_empty()
    }

    /// Cloak one text. Returns the text and how many values were replaced.
    pub fn cloak(&mut self, det: &Detector, text: &str) -> (String, usize) {
        let hits = det.scan(text);
        if hits.is_empty() {
            return (text.to_string(), 0);
        }
        for h in &hits {
            self.reals.insert(text[h.start..h.end].to_string());
        }
        let mut out = String::with_capacity(text.len() + 16);
        let mut last = 0;
        for h in &hits {
            out.push_str(&text[last..h.start]);
            let f = self.fake(h.concept, &text[h.start..h.end]);
            out.push_str(&f);
            last = h.end;
        }
        out.push_str(&text[last..]);
        (out, hits.len())
    }

    fn fake(&mut self, concept: &str, real: &str) -> String {
        if concept == "Secret" {
            return SUPPRESSED.to_string();
        }
        let k = format!("{concept}\u{1}{real}");
        if let Some(f) = self.fwd.get(&k) {
            return f.clone();
        }
        if self.back.len() >= self.cap {
            self.fwd.clear();
            self.back.clear();
            self.reals.clear();
            self.reals.insert(real.to_string());
        }
        let mut f = String::new();
        for attempt in 0..32u32 {
            let mut r = Rng::new(&self.key, concept, real, attempt);
            f = make_fake(concept, real, &mut r);
            if !f.is_empty() && f != real && !self.reals.contains(&f) && !self.back.contains_key(&f) {
                break;
            }
            if attempt == 31 {
                f = format!("{f}{}", self.back.len());
            }
        }
        self.fwd.insert(k, f.clone());
        self.back.insert(f.clone(), real.to_string());
        self.matcher = None;
        f
    }

    pub fn matcher(&mut self) -> Arc<Matcher> {
        if let Some(m) = &self.matcher {
            return m.clone();
        }
        let m = if self.back.is_empty() {
            Matcher::empty()
        } else {
            let (fakes, reals): (Vec<String>, Vec<String>) = self.back.iter().map(|(f, r)| (f.clone(), r.clone())).unzip();
            let ac = AhoCorasickBuilder::new().match_kind(MatchKind::LeftmostLongest).build(&fakes).expect("automaton");
            let max_len = fakes.iter().map(|f| f.len()).max().unwrap_or(0);
            Matcher { ac: Some(ac), reals, fakes, max_len }
        };
        let m = Arc::new(m);
        self.matcher = Some(m.clone());
        m
    }

    pub fn reveal(&mut self, s: &str) -> String {
        self.matcher().reveal(s)
    }

    /// stand-in → real, for saving a map file
    pub fn mappings(&self) -> &HashMap<String, String> {
        &self.back
    }

    pub fn load_mappings(&mut self, map: HashMap<String, String>) {
        for (f, r) in map {
            self.reals.insert(r.clone());
            self.back.insert(f, r);
        }
        self.matcher = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::detect::{luhn, Detector};

    #[test]
    fn round_trip_and_consistent() {
        let d = Detector::new(&["Asha Verma".into()]);
        let mut v = Vault::from_secret(Some("test"));
        let t = "Asha Verma (asha@gmail.com, +91 98110 22334, 4111 1111 1111 1111) met Asha Verma. token sk-proj-abcdefghijklmnopqrst";
        let (c, n) = v.cloak(&d, t);
        assert_eq!(n, 6);
        for real in ["Asha Verma", "asha@gmail.com", "98110 22334", "4111 1111 1111 1111", "sk-proj-"] {
            assert!(!c.contains(real), "{real} leaked in {c}");
        }
        assert!(c.contains("@gmail.com"), "public mail domain kept: {c}");
        assert!(c.contains(SUPPRESSED));
        let back = v.reveal(&c);
        assert_eq!(back, t.replace("sk-proj-abcdefghijklmnopqrst", SUPPRESSED));
        // the same value gets the same stand-in
        let (c2, _) = v.cloak(&d, "Asha Verma");
        assert!(c.starts_with(&c2));
        // a card stand-in is still a valid card number
        let card = c.split(", ").nth(2).unwrap().split(')').next().unwrap();
        assert!(luhn(card), "{card}");
    }

    #[test]
    fn stand_in_inside_a_longer_word_is_left_alone() {
        let d = Detector::new(&["Ravi".into()]);
        let mut v = Vault::from_secret(Some("x"));
        let (c, _) = v.cloak(&d, "Ravi");
        let glued = format!("{c}xyz and {c}");
        assert_eq!(v.reveal(&glued), format!("{c}xyz and Ravi"));
    }
}
