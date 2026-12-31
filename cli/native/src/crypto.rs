//! The same formats as cli/src/sync/crypto.ts, so either side reads what the other wrote.
//! Only session content is uploaded here, which is stored readable; the encryption of
//! remote control stays in Node.

use sha2::Sha256;
use std::io::Write;

pub fn random<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    getrandom::getrandom(&mut b).expect("the system has a random source");
    b
}

/// One database record, stored readable ("p1."). Session
/// content is not encrypted, so the provider can search it; redaction is what
/// keeps secrets out.
pub fn plain_text(text: &str) -> String {
    format!("p1.{text}")
}

/// A Storage file: brotli (quality 5, 16 MB window), "c0." in front (crypto.ts readBlob reads it).
/// Takes the text so it can be freed once compressed: a file is held about once.
pub fn plain_blob(text: Vec<u8>) -> Vec<u8> {
    let mut out = Vec::with_capacity(3 + text.len() / 4);
    out.extend_from_slice(b"c0.");
    {
        let params = brotli::enc::BrotliEncoderParams { quality: 5, lgwin: 24, size_hint: text.len(), ..Default::default() };
        let mut w = brotli::CompressorWriter::with_params(&mut out, 1 << 16, &params);
        w.write_all(&text).expect("in memory");
    }
    out
}

pub fn sha256_hex(data: &[u8]) -> String {
    use sha2::Digest;
    hex(&Sha256::digest(data))
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
