use std::collections::HashMap;
use std::time::Instant;

// Minimal FIPS-180-4 SHA-256 + RFC 2104 HMAC-SHA256 in pure Rust std
const K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

pub fn sha256(data: &[u8]) -> [u8; 32] {
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];
    let bit_len = (data.len() as u64) * 8;
    let mut msg = data.to_vec();
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([chunk[i * 4], chunk[i * 4 + 1], chunk[i * 4 + 2], chunk[i * 4 + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh.wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        let vals = [a, b, c, d, e, f, g, hh];
        for i in 0..8 {
            h[i] = h[i].wrapping_add(vals[i]);
        }
    }
    let mut out = [0u8; 32];
    for i in 0..8 {
        out[i * 4..i * 4 + 4].copy_from_slice(&h[i].to_be_bytes());
    }
    out
}

pub fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut k_block = [0u8; 64];
    if key.len() > 64 {
        let h = sha256(key);
        k_block[..32].copy_from_slice(&h);
    } else {
        k_block[..key.len()].copy_from_slice(key);
    }
    let mut o_pad = [0x5cu8; 64];
    let mut i_pad = [0x36u8; 64];
    for i in 0..64 {
        o_pad[i] ^= k_block[i];
        i_pad[i] ^= k_block[i];
    }
    let mut inner = Vec::with_capacity(64 + data.len());
    inner.extend_from_slice(&i_pad);
    inner.extend_from_slice(data);
    let inner_hash = sha256(&inner);

    let mut outer = Vec::with_capacity(96);
    outer.extend_from_slice(&o_pad);
    outer.extend_from_slice(&inner_hash);
    sha256(&outer)
}

pub fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn luhn_check(raw: &str) -> bool {
    let digits: Vec<u32> = raw
        .bytes()
        .filter(|b| b.is_ascii_digit())
        .map(|b| (b - b'0') as u32)
        .collect();
    if digits.len() < 13 || digits.len() > 19 {
        return false;
    }
    let mut sum = 0u32;
    let mut alt = false;
    for &d in digits.iter().rev() {
        let mut n = d;
        if alt {
            n *= 2;
            if n > 9 {
                n -= 9;
            }
        }
        sum += n;
        alt = !alt;
    }
    sum % 10 == 0
}

pub fn iban_mod97_check(raw: &str) -> bool {
    let clean: Vec<u8> = raw
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .map(|b| b.to_ascii_uppercase())
        .collect();
    if clean.len() < 15 || clean.len() > 34 {
        return false;
    }
    if !clean[0].is_ascii_uppercase() || !clean[1].is_ascii_uppercase() || !clean[2].is_ascii_digit() || !clean[3].is_ascii_digit() {
        return false;
    }
    let mut rem = 0u32;
    for &b in clean[4..].iter().chain(clean[..4].iter()) {
        if b.is_ascii_uppercase() {
            let val = (b - b'A' + 10) as u32;
            rem = (rem * 10 + val / 10) % 97;
            rem = (rem * 10 + val % 10) % 97;
        } else if b.is_ascii_digit() {
            rem = (rem * 10 + (b - b'0') as u32) % 97;
        } else {
            return false;
        }
    }
    rem == 1
}

pub fn is_pan(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10
        && b[0..5].iter().all(|c| c.is_ascii_uppercase())
        && b[5..9].iter().all(|c| c.is_ascii_digit())
        && b[9].is_ascii_uppercase()
}

pub fn is_secret(s: &str) -> bool {
    s.starts_with("sk-proj-")
        || s.starts_with("sk-ant-")
        || s.starts_with("AKIA")
        || s.starts_with("ghp_")
        || s.starts_with("AIza")
}

const FIRST_NAMES: &[&str] = &[
    "Aarav", "Vivaan", "Aditya", "Vihaan", "Arjun", "Reyansh", "Krishna", "Ishaan",
    "Kabir", "Ananya", "Diya", "Saanvi", "Aadhya", "Kiara", "Myra", "Meera",
    "Rohan", "Karan", "Nikhil", "Tanvi", "Neha", "Vikram", "Tara", "Zoya",
];

const LAST_NAMES: &[&str] = &[
    "Sharma", "Verma", "Gupta", "Patel", "Reddy", "Nair", "Iyer", "Menon",
    "Kulkarni", "Joshi", "Deshmukh", "Bhat", "Rao", "Kapoor", "Mehta", "Shah",
    "Agarwal", "Jain", "Bansal", "Tiwari", "Das", "Bose", "Gill", "Khanna",
];

pub struct RustVault {
    salt: String,
    real_to_fake: HashMap<String, String>,
    fake_to_real: HashMap<String, String>,
}

impl RustVault {
    pub fn new(salt: &str) -> Self {
        Self {
            salt: salt.to_string(),
            real_to_fake: HashMap::new(),
            fake_to_real: HashMap::new(),
        }
    }

    pub fn len(&self) -> usize {
        self.real_to_fake.len()
    }

    pub fn encode(&mut self, real: &str, concept: &str) -> String {
        let trimmed = real.trim();
        if trimmed.is_empty() {
            return String::new();
        }
        if concept == "Secret" || is_secret(trimmed) {
            return "[SUPPRESSED]".to_string();
        }
        let rkey = hex_encode(&hmac_sha256(self.salt.as_bytes(), format!("{concept}::{trimmed}").as_bytes()));
        if let Some(existing) = self.real_to_fake.get(&rkey) {
            return existing.clone();
        }

        for attempt in 0u32..10 {
            let digest = hmac_sha256(
                self.salt.as_bytes(),
                format!("{concept}::{}::attempt={attempt}", trimmed.to_lowercase()).as_bytes(),
            );
            let candidate = self.format_fake(concept, trimmed, &digest, attempt);
            // No-leak check & no-collision check
            if candidate.to_lowercase().contains(&trimmed.to_lowercase()) && trimmed.len() >= 4 {
                continue;
            }
            if let Some(prev_real) = self.fake_to_real.get(&candidate) {
                if prev_real != trimmed {
                    continue;
                }
            }
            self.real_to_fake.insert(rkey, candidate.clone());
            self.fake_to_real.insert(candidate.clone(), trimmed.to_string());
            return candidate;
        }
        "[SUPPRESSED]".to_string()
    }

    pub fn decode(&self, token: &str) -> Option<&str> {
        self.fake_to_real.get(token.trim()).map(|s| s.as_str())
    }

    fn format_fake(&self, concept: &str, real: &str, d: &[u8; 32], attempt: u32) -> String {
        let first = FIRST_NAMES[(d[0] as usize) % FIRST_NAMES.len()];
        let last = LAST_NAMES[(d[1] as usize) % LAST_NAMES.len()];
        match concept {
            "PersonName" => {
                if attempt == 0 {
                    format!("{first} {last}")
                } else {
                    format!("{first} {}. {last}", (b'A' + (d[2] % 26)) as char)
                }
            }
            "Email" => {
                let doms = ["example.com", "example.in", "example.org"];
                let dom = doms[(d[3] as usize) % doms.len()];
                if attempt == 0 {
                    format!("{}.{}@{dom}", first.to_lowercase(), last.to_lowercase())
                } else {
                    format!("{}.{}.{}@{dom}", first.to_lowercase(), last.to_lowercase(), d[4])
                }
            }
            "Phone" => {
                let lead = [6, 7, 8, 9][(d[2] as usize) % 4];
                let mut s = format!("+91{lead}");
                for i in 0..9 {
                    s.push(char::from(b'0' + (d[3 + i] % 10)));
                }
                s
            }
            "PAN" => {
                let a = |i: usize| (b'A' + (d[i] % 26)) as char;
                let n = |i: usize| (b'0' + (d[i] % 10)) as char;
                format!("{}{}{}P{}{}{}{}{}{}", a(0), a(1), a(2), a(3), n(4), n(5), n(6), n(7), a(8))
            }
            "Salary" => {
                let digits: String = real.chars().filter(|c| c.is_ascii_digit()).collect();
                let val: u64 = digits.parse().unwrap_or(0);
                let low = (val / 50_000) * 50_000;
                format!("INR {}-{}", low, low + 50_000)
            }
            _ => format!("TOK-{}", &hex_encode(&d[..5]).to_uppercase()),
        }
    }
}

pub fn benchmark_rows(rows: usize, salt: &str) -> (usize, f64) {
    let mut vault = RustVault::new(salt);
    let t0 = Instant::now();
    for i in 0..rows {
        let name = format!("User_{i} Sharma");
        let email = format!("user{i}@acmecorp.in");
        let pan = format!("ABCDE{:04}F", i % 10000);
        let _ = vault.encode(&name, "PersonName");
        let _ = vault.encode(&email, "Email");
        let _ = vault.encode(&pan, "PAN");
    }
    let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
    (vault.len(), elapsed_ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_rust_vault_determinism_and_validators() {
        assert!(luhn_check("4111-1111-1111-1111"));
        assert!(!luhn_check("4111-1111-1111-1112"));
        assert!(iban_mod97_check("DE89370400440532013000"));
        assert!(is_pan("ABCDE1234F"));

        let mut v = RustVault::new("rust-test-salt");
        let f1 = v.encode("Aarav Sharma", "PersonName");
        let f2 = v.encode("Aarav Sharma", "PersonName");
        assert_eq!(f1, f2);
        assert_ne!(f1, "Aarav Sharma");
        assert_eq!(v.decode(&f1), Some("Aarav Sharma"));
        assert_eq!(v.encode("sk-proj-secret12345", "Secret"), "[SUPPRESSED]");
    }
}
