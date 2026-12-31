//! A small WebSocket client (RFC 6455), enough for live updates (LiveFrame in api/openapi.json): text
//! frames in and out, pings answered, nothing else. Written here rather than
//! taken from a crate because the TLS it needs (rustls, ring, webpki-roots) is
//! already here for ureq, and a WebSocket crate would bring its own.
//!
//! Reads wait at most READ_WAIT, so a caller can do other things between
//! messages; recv() returns Ok(None) when nothing complete has arrived yet.

use base64::Engine;
use std::io::{self, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::Arc;
use std::time::{Duration, Instant};

const READ_WAIT: Duration = Duration::from_secs(1);
/// Those messages are small; anything this big is not one of them.
const MAX_MESSAGE: usize = 1 << 20;
const GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

trait Stream: Read + Write + Send {
    /// Set on the socket that is read itself: on Windows a clone of it has a timeout of its own.
    fn set_read_wait(&self, wait: Duration) -> io::Result<()>;
}

impl Stream for TcpStream {
    fn set_read_wait(&self, wait: Duration) -> io::Result<()> {
        self.set_read_timeout(Some(wait))
    }
}

impl Stream for rustls::StreamOwned<rustls::ClientConnection, TcpStream> {
    fn set_read_wait(&self, wait: Duration) -> io::Result<()> {
        self.sock.set_read_timeout(Some(wait))
    }
}

pub struct Socket {
    stream: Box<dyn Stream>,
    buf: Vec<u8>,
    /// A message split over several frames, until its last one.
    partial: Vec<u8>,
}

fn bad(msg: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, msg.into())
}

fn waiting(e: &io::Error) -> bool {
    matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut)
}

/// Opens `url` (https://host/path?query, or http:// for loopback tests; the
/// caller has checked it with api::site) as a WebSocket.
pub fn connect(url: &str, timeout: Duration) -> io::Result<Socket> {
    let (scheme, rest) = url.split_once("://").ok_or_else(|| bad("not a URL"))?;
    let tls = match scheme {
        "https" | "wss" => true,
        "http" | "ws" => false,
        _ => return Err(bad("not an http(s) URL")),
    };
    let (authority, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) if !p.is_empty() && p.bytes().all(|c| c.is_ascii_digit()) => (h, p.parse().map_err(|_| bad("bad port"))?),
        _ => (authority, if tls { 443 } else { 80 }),
    };
    // Each address in turn: a network can have an IPv6 one that goes nowhere. They share the time.
    let addrs: Vec<_> = (host.trim_start_matches('[').trim_end_matches(']'), port).to_socket_addrs()?.collect();
    let each = timeout / addrs.len().clamp(1, 4) as u32;
    let mut failed = io::Error::new(io::ErrorKind::NotFound, "no address");
    let tcp = addrs.iter().find_map(|a| TcpStream::connect_timeout(a, each).map_err(|e| failed = e).ok());
    let Some(tcp) = tcp else { return Err(failed) };
    tcp.set_nodelay(true)?;
    tcp.set_write_timeout(Some(timeout))?;
    // The handshake gets the whole timeout; after it, reads wait READ_WAIT at most.
    tcp.set_read_timeout(Some(timeout))?;
    let mut stream: Box<dyn Stream> = if tls {
        let roots = rustls::RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() };
        // ring, as ureq uses it (rustls marks it deprecated only for lacking post-quantum key exchange).
        #[allow(deprecated)]
        let provider = rustls::crypto::ring::default_provider();
        let config = rustls::ClientConfig::builder_with_provider(Arc::new(provider))
            .with_safe_default_protocol_versions()
            .map_err(|e| bad(e.to_string()))?
            .with_root_certificates(roots)
            .with_no_client_auth();
        let name = rustls::pki_types::ServerName::try_from(host.to_string()).map_err(|e| bad(e.to_string()))?;
        let conn = rustls::ClientConnection::new(Arc::new(config), name).map_err(|e| bad(e.to_string()))?;
        Box::new(rustls::StreamOwned::new(conn, tcp))
    } else {
        Box::new(tcp)
    };
    let mut nonce = [0u8; 16];
    getrandom::getrandom(&mut nonce).map_err(|e| bad(e.to_string()))?;
    let key = base64::engine::general_purpose::STANDARD.encode(nonce);
    let request = format!("GET {path} HTTP/1.1\r\nHost: {authority}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\nUser-Agent: session-foundry\r\n\r\n");
    stream.write_all(request.as_bytes())?;
    stream.flush()?;
    // The response head, and whatever came after it in the same read.
    let deadline = Instant::now() + timeout;
    let mut head = Vec::new();
    let end = loop {
        if let Some(i) = head.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
        if head.len() > 16 * 1024 || Instant::now() > deadline {
            return Err(bad("no WebSocket handshake from the server"));
        }
        let mut chunk = [0u8; 4096];
        match stream.read(&mut chunk) {
            Ok(0) => return Err(bad("the server closed the connection during the handshake")),
            Ok(n) => head.extend_from_slice(&chunk[..n]),
            Err(e) if waiting(&e) => {}
            Err(e) => return Err(e),
        }
    };
    let text = String::from_utf8_lossy(&head[..end]).to_string();
    let status = text.lines().next().unwrap_or("");
    if status.split_whitespace().nth(1) != Some("101") {
        return Err(bad(format!("the server refused the WebSocket: {status}")));
    }
    let expected = base64::engine::general_purpose::STANDARD.encode(ring::digest::digest(&ring::digest::SHA1_FOR_LEGACY_USE_ONLY, format!("{key}{GUID}").as_bytes()));
    let accept = text.lines().find_map(|l| {
        let (k, v) = l.split_once(':')?;
        k.trim().eq_ignore_ascii_case("sec-websocket-accept").then(|| v.trim().to_string())
    });
    if accept.as_deref() != Some(expected.as_str()) {
        return Err(bad("the server's WebSocket handshake doesn't match"));
    }
    stream.set_read_wait(READ_WAIT)?;
    Ok(Socket { stream, buf: head[end..].to_vec(), partial: Vec::new() })
}

impl Socket {
    pub fn send_text(&mut self, text: &str) -> io::Result<()> {
        self.send(0x1, text.as_bytes())
    }

    /// A client's frames are always masked.
    fn send(&mut self, opcode: u8, data: &[u8]) -> io::Result<()> {
        let mut frame = vec![0x80 | opcode];
        match data.len() {
            n if n < 126 => frame.push(0x80 | n as u8),
            n if n < 65536 => {
                frame.push(0x80 | 126);
                frame.extend_from_slice(&(n as u16).to_be_bytes());
            }
            n => {
                frame.push(0x80 | 127);
                frame.extend_from_slice(&(n as u64).to_be_bytes());
            }
        }
        let mut mask = [0u8; 4];
        getrandom::getrandom(&mut mask).map_err(|e| bad(e.to_string()))?;
        frame.extend_from_slice(&mask);
        frame.extend(data.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
        self.stream.write_all(&frame)?;
        self.stream.flush()
    }

    /// The next whole text message, or None if none has arrived within about a second.
    /// An error means the connection is over (closed by the server, or broken).
    pub fn recv(&mut self) -> io::Result<Option<String>> {
        let mut read = false;
        loop {
            if let Some(msg) = self.frame()? {
                return Ok(Some(msg));
            }
            // One wait per call, so the caller gets its turn about once a second.
            if read {
                return Ok(None);
            }
            read = true;
            let mut chunk = [0u8; 16 * 1024];
            match self.stream.read(&mut chunk) {
                Ok(0) => return Err(io::Error::new(io::ErrorKind::ConnectionAborted, "the server closed the connection")),
                Ok(n) => self.buf.extend_from_slice(&chunk[..n]),
                Err(e) if waiting(&e) => return Ok(None),
                Err(e) => return Err(e),
            }
        }
    }

    /// Takes one frame off the buffer if it is all there: a text message, or
    /// None (not complete yet, or a control frame that was handled).
    fn frame(&mut self) -> io::Result<Option<String>> {
        loop {
            let b = &self.buf;
            if b.len() < 2 {
                return Ok(None);
            }
            let (fin, opcode, masked) = (b[0] & 0x80 != 0, b[0] & 0x0f, b[1] & 0x80 != 0);
            let (len, mut at) = match b[1] & 0x7f {
                126 if b.len() >= 4 => (u16::from_be_bytes([b[2], b[3]]) as usize, 4),
                127 if b.len() >= 10 => (u64::from_be_bytes(b[2..10].try_into().unwrap()) as usize, 10),
                126 | 127 => return Ok(None),
                n => (n as usize, 2),
            };
            if len > MAX_MESSAGE {
                return Err(bad("a WebSocket message is too large"));
            }
            let mask = if masked {
                if b.len() < at + 4 {
                    return Ok(None);
                }
                at += 4;
                Some([b[at - 4], b[at - 3], b[at - 2], b[at - 1]])
            } else {
                None
            };
            if b.len() < at + len {
                return Ok(None);
            }
            let mut data: Vec<u8> = self.buf.drain(..at + len).skip(at).collect();
            if let Some(m) = mask {
                data.iter_mut().enumerate().for_each(|(i, x)| *x ^= m[i % 4]);
            }
            match opcode {
                0x0..=0x2 => {
                    self.partial.extend_from_slice(&data);
                    if self.partial.len() > MAX_MESSAGE {
                        return Err(bad("a WebSocket message is too large"));
                    }
                    if fin {
                        let msg = std::mem::take(&mut self.partial);
                        return Ok(Some(String::from_utf8_lossy(&msg).into_owned()));
                    }
                }
                0x8 => {
                    let _ = self.send(0x8, data.get(..2).unwrap_or(&[]));
                    return Err(io::Error::new(io::ErrorKind::ConnectionAborted, "the server closed the connection"));
                }
                0x9 => self.send(0xA, &data)?,
                _ => {} // pong, or a kind of frame the contract doesn't have
            }
        }
    }

    pub fn close(mut self) {
        let _ = self.send(0x8, &1000u16.to_be_bytes());
    }
}
