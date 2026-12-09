//! Browser gateway: connects browser clients (WebSocket) to the lobby and match servers (QUIC).
//!
//! Usage: web-gateway --cert srv.cert.der [--lobby 127.0.0.1:7777] [--listen 127.0.0.1:7781]
//!                    [--max-clients 64] [--web web]
//!
//! `--lobby` defaults to a server on the same machine; a host name is resolved at startup (IPv4
//! preferred). With `--web <dir>` the gateway also serves the browser client's files over plain
//! HTTP on the same port (local play; deployments put Caddy in front instead).
//!
//! Browsers can't speak QUIC; for every browser connection this process does on the server side
//! what native clients do themselves:
//!
//! - **Lobby:** keeps one `SocialClient` (guest account, friends, rooms) per connection. The
//!   browser sends text commands; the gateway sends back a JSON summary of the state whenever it
//!   changes. For quick match a `LobbyClient` is opened with the same identity.
//! - **Match:** when the lobby assigns a match, the gateway connects to it over QUIC and relays
//!   binary messages in both directions **unchanged**. Prediction and rollback live in the
//!   browser's WebAssembly core (`skirmish-web`); the gateway never looks inside packets and is
//!   game-agnostic.
//!
//! Text messages from the browser (the first word is the operation):
//! `hello <64 hex digits>` signs in with a guest key; `cmd <op> <argument>` is a social command
//! (see `SocialClient::text_command`); `quick` joins the quick-match queue; `cancel` leaves the
//! queue; `leave` closes the match relay.
//!
//! Text messages to the browser (the first character is the kind): `S<json>` social state,
//! `M<match> <slot> <ticket hex>` match assigned (binary messages now go to this match),
//! `Q<waiting>` queued, `R<reason>` lobby rejected, `E<text>` error.
//!
//! Encryption: the gateway listens for plain WebSocket; when exposing it to the internet, put a
//! TLS-terminating proxy (Caddy, nginx) in front and have the gateway listen only on the loopback
//! interface (`127.0.0.1`). Guest keys and tickets pass through this connection, so it must not be
//! served unencrypted.

use sim_platform::lobby::{LobbyClient, LobbyStatus};
use sim_platform::social::{SocialClient, SocialStatus};
use sim_platform::{Assignment, InputKind};
use sim_net::Transport;
use sim_quic::QuicClient;
use std::io::ErrorKind;
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tungstenite::{Message, WebSocket};

fn arg(name: &str) -> Option<String> {
    let args: Vec<String> = std::env::args().collect();
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned()
}

fn hex_secret(text: &str) -> Option<[u8; 32]> {
    let text = text.trim();
    if text.len() != 64 || !text.is_ascii() {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&text[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(out)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// State of one browser connection.
struct Session {
    lobby: SocketAddr,
    certificate: Arc<Vec<u8>>,
    secret: Option<[u8; 32]>,
    social: Option<SocialClient<QuicClient>>,
    queue: Option<LobbyClient<QuicClient>>,
    /// The open match relay and that match's id.
    relay: Option<(u64, QuicClient)>,
    /// The last announced match: each assignment is announced once.
    announced: Option<u64>,
    last_json: String,
    last_queue: Option<u16>,
}

impl Session {
    fn text(&mut self, text: &str, out: &mut Vec<Message>) {
        let (op, rest) = text.split_once(' ').unwrap_or((text, ""));
        match op {
            // `hello <key> [name]`: creates the account if missing; if a name is given, only with
            // that name (if taken, the status is rejected, `reject` 5). `login <key>`: only signs in
            // to an existing account.
            "hello" | "login" => {
                let (key, name) = rest.split_once(' ').unwrap_or((rest, ""));
                let Some(secret) = hex_secret(key) else {
                    out.push(Message::text("Einvalid key"));
                    return;
                };
                self.secret = Some(secret);
                self.last_json.clear();
                match SocialClient::quic(self.lobby, &self.certificate, secret, op == "hello") {
                    Ok(mut client) => {
                        client.set_signup_name(name);
                        self.social = Some(client);
                    }
                    Err(e) => out.push(Message::text(format!("Ecould not connect to lobby: {e}"))),
                }
            }
            // Drops the session (after the account is deleted, or when name selection is abandoned).
            "logout" => {
                self.social = None;
                self.queue = None;
                self.secret = None;
                self.last_json.clear();
            }
            "cmd" => {
                let (name, argument) = rest.split_once(' ').unwrap_or((rest, ""));
                if let Some(social) = &mut self.social {
                    if social.text_command(name, argument) < 0 {
                        out.push(Message::text("Einvalid command"));
                    }
                }
            }
            "quick" => {
                let Some(secret) = self.secret else { return };
                let mut credential = b"guest".to_vec();
                credential.extend_from_slice(&secret);
                self.last_queue = None;
                match LobbyClient::quic(self.lobby, &self.certificate, &credential, InputKind::KeyboardMouse) {
                    Ok(client) => self.queue = Some(client),
                    Err(e) => out.push(Message::text(format!("Ecould not connect to lobby: {e}"))),
                }
            }
            "cancel" => {
                if let Some(mut queue) = self.queue.take() {
                    queue.cancel();
                }
            }
            "leave" => self.relay = None,
            _ => out.push(Message::text("Eunknown message")),
        }
    }

    /// If a new match was assigned, connects to it and notifies the browser.
    fn assigned(&mut self, a: Assignment, out: &mut Vec<Message>) {
        if self.announced == Some(a.match_id) {
            return;
        }
        self.announced = Some(a.match_id);
        match QuicClient::connect(a.addr, &self.certificate) {
            Ok(client) => {
                self.relay = Some((a.match_id, client));
                out.push(Message::text(format!("M{} {} {}", a.match_id, a.slot, hex(&a.ticket))));
            }
            Err(e) => out.push(Message::text(format!("Ecould not connect to match: {e}"))),
        }
    }

    /// Advances the lobby clients; puts changed state and packets from the match into `out`.
    fn poll(&mut self, now_ms: u64, out: &mut Vec<Message>) {
        let mut assignment = None;
        if let Some(social) = &mut self.social {
            social.poll(now_ms);
            assignment = social.assignment;
            let json = social.json();
            if json != self.last_json {
                out.push(Message::text(format!("S{json}")));
                self.last_json = json;
            }
            if let SocialStatus::Rejected(reason) = social.status() {
                out.push(Message::text(format!("R{reason}")));
                self.social = None;
            }
        }
        if let Some(queue) = &mut self.queue {
            match queue.poll(now_ms) {
                LobbyStatus::Assigned(a) => {
                    assignment = Some(a);
                    self.queue = None;
                }
                LobbyStatus::Rejected(reason) => {
                    out.push(Message::text(format!("R{reason}")));
                    self.queue = None;
                }
                LobbyStatus::Queued { waiting } => {
                    if self.last_queue != Some(waiting) {
                        self.last_queue = Some(waiting);
                        out.push(Message::text(format!("Q{waiting}")));
                    }
                }
                LobbyStatus::Connecting => {}
            }
        }
        if let Some(a) = assignment {
            self.assigned(a, out);
        }
        if let Some((_, relay)) = &mut self.relay {
            while let Some((_, packet)) = relay.recv() {
                out.push(Message::binary(packet));
            }
        }
    }
}

/// Any error other than `WouldBlock` means the connection is over.
fn fatal(error: &tungstenite::Error) -> bool {
    !matches!(error, tungstenite::Error::Io(e) if e.kind() == ErrorKind::WouldBlock)
}

/// Reads the HTTP request head without consuming it (the WebSocket handshake reads it again).
fn peek_head(stream: &TcpStream) -> Option<String> {
    let mut buf = [0u8; 4096];
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let n = stream.peek(&mut buf).ok()?;
        if n == 0 {
            return None;
        }
        if let Some(end) = buf[..n].windows(4).position(|w| w == b"\r\n\r\n") {
            return Some(String::from_utf8_lossy(&buf[..end]).into_owned());
        }
        if n == buf.len() || Instant::now() > deadline {
            return None;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// Answers a plain HTTP GET with a file from `root` (`--web`). Only for local play and small
/// setups: there is no compression or caching; production deploys serve the files with Caddy.
fn serve_file(mut stream: TcpStream, head: &str, root: &Path) {
    use std::io::{Read, Write};
    let mut request = [0u8; 4096];
    let _ = stream.read(&mut request);
    let target = head.split_whitespace().nth(1).unwrap_or("/");
    let path = target.split(['?', '#']).next().unwrap_or("/");
    let relative = if path.ends_with('/') { format!("{path}index.html") } else { path.to_string() };
    let file = (!relative.split('/').any(|part| part == ".." || part.starts_with('.')))
        .then(|| root.join(relative.trim_start_matches('/')))
        .filter(|p| p.is_file());
    let response = match file.and_then(|p| std::fs::read(&p).ok().map(|body| (p, body))) {
        Some((p, body)) => {
            let kind = match p.extension().and_then(|e| e.to_str()).unwrap_or("") {
                "html" => "text/html; charset=utf-8",
                "js" | "mjs" => "text/javascript; charset=utf-8",
                "css" => "text/css; charset=utf-8",
                "json" => "application/json",
                "wasm" => "application/wasm",
                "png" => "image/png",
                "svg" => "image/svg+xml",
                _ => "application/octet-stream",
            };
            let mut r = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n",
                body.len()
            )
            .into_bytes();
            r.extend_from_slice(&body);
            r
        }
        None => b"HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\nConnection: close\r\n\r\nnot found".to_vec(),
    };
    let _ = stream.write_all(&response);
}

fn serve(stream: TcpStream, lobby: SocketAddr, certificate: Arc<Vec<u8>>, web: Option<Arc<PathBuf>>) {
    let _ = stream.set_nodelay(true);
    // The handshake runs in blocking mode with a timeout; everything after is non-blocking.
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    if let Some(root) = web {
        let Some(head) = peek_head(&stream) else { return };
        if !head.to_ascii_lowercase().contains("upgrade: websocket") {
            serve_file(stream, &head, &root);
            return;
        }
    }
    let Ok(mut socket) = tungstenite::accept(stream) else { return };
    if socket.get_ref().set_nonblocking(true).is_err() {
        return;
    }
    let started = Instant::now();
    let mut session = Session {
        lobby,
        certificate,
        secret: None,
        social: None,
        queue: None,
        relay: None,
        announced: None,
        last_json: String::new(),
        last_queue: None,
    };
    let mut out: Vec<Message> = Vec::new();
    loop {
        let mut busy = false;
        // From the browser: text is a command, binary is a match packet.
        loop {
            match socket.read() {
                Ok(Message::Text(text)) => {
                    busy = true;
                    session.text(text.as_str(), &mut out);
                }
                Ok(Message::Binary(data)) => {
                    busy = true;
                    if let Some((_, relay)) = &mut session.relay {
                        relay.send(sim_quic::Server, &data);
                    }
                }
                Ok(Message::Close(_)) => return,
                Ok(_) => {}
                Err(e) if fatal(&e) => return,
                Err(_) => break,
            }
        }
        session.poll(started.elapsed().as_millis() as u64, &mut out);
        if !send_all(&mut socket, &mut out) {
            return;
        }
        if !busy {
            std::thread::sleep(Duration::from_millis(2));
        }
    }
}

/// Sends pending messages; `false` if the connection is over. If the socket is full, messages
/// stay in tungstenite's buffer and are flushed on the next round.
fn send_all(socket: &mut WebSocket<TcpStream>, out: &mut Vec<Message>) -> bool {
    for message in out.drain(..) {
        busy_write(socket, message);
    }
    !matches!(socket.flush(), Err(e) if fatal(&e))
}

fn busy_write(socket: &mut WebSocket<TcpStream>, message: Message) {
    // `write` buffers the message; if the buffer is full (slow client) the match packet is
    // dropped and the protocol resends it.
    let _ = socket.write(message);
}

/// The lobby of a server on the same machine (`scripts/run-local.sh`, `deploy/deploy.sh`).
const DEFAULT_LOBBY: &str = "127.0.0.1:7777";

/// Resolves `address:port` or `host.name:port`; prefers IPv4 if available.
fn resolve(address: &str) -> Option<SocketAddr> {
    use std::net::ToSocketAddrs;
    let addrs: Vec<SocketAddr> = address.to_socket_addrs().ok()?.collect();
    addrs.iter().find(|a| a.is_ipv4()).or(addrs.first()).copied()
}

fn main() -> std::io::Result<()> {
    let lobby_text = arg("--lobby").unwrap_or_else(|| DEFAULT_LOBBY.into());
    let lobby = resolve(&lobby_text).ok_or_else(|| std::io::Error::other(format!("could not resolve lobby address: {lobby_text}")))?;
    let cert_path = arg("--cert").ok_or_else(|| std::io::Error::other("--cert <file> is required"))?;
    let certificate = Arc::new(std::fs::read(&cert_path)?);
    let listen = arg("--listen").unwrap_or_else(|| "127.0.0.1:7781".into());
    let max_clients: usize = arg("--max-clients").and_then(|v| v.parse().ok()).unwrap_or(64);
    let web = arg("--web").map(|dir| Arc::new(PathBuf::from(dir)));
    let listener = TcpListener::bind(&listen)?;
    println!("web-gateway listening for WebSocket on {listen}; lobby {lobby}; at most {max_clients} connections");
    let active = Arc::new(AtomicUsize::new(0));
    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        if active.load(Ordering::Relaxed) >= max_clients {
            continue;
        }
        let certificate = certificate.clone();
        let web = web.clone();
        let active = active.clone();
        active.fetch_add(1, Ordering::Relaxed);
        std::thread::spawn(move || {
            serve(stream, lobby, certificate, web);
            active.fetch_sub(1, Ordering::Relaxed);
        });
    }
    Ok(())
}
