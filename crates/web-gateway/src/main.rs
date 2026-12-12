//! Browser gateway: connects browser clients (WebSocket) to the lobby and match servers (QUIC).
//!
//! Usage: web-gateway --cert srv.cert.der [--lobby 127.0.0.1:7777] [--listen 127.0.0.1:7781]
//!                    [--max-clients 64] [--max-per-ip 8] [--allow-origin https://a.example]
//!                    [--web web]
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
//! queue; `leave` closes the match relay; `rejoin <match>` takes over the match relay of an
//! earlier connection with the same guest key (see below); `ping` does nothing (keeps the
//! connection from timing out while the browser sits in the menu).
//!
//! Text messages to the browser (the first character is the kind): `S<json>` social state,
//! `M<match> <slot> <ticket hex>` match assigned (binary messages now go to this match),
//! `Q<waiting>` queued, `R<reason>` lobby rejected, `E<text>` error, `J1`/`J0` rejoin succeeded or
//! failed.
//!
//! Reconnecting: a WebSocket can drop in the middle of a match (Wi-Fi hiccup, laptop sleep, a
//! proxy restart). The match relay does not belong to the WebSocket: it is kept per guest key
//! for a while (`PARK`), so the browser reconnects, signs in and sends `rejoin <match>`; packets
//! then flow over the same QUIC connection again and the match server sees no change of address.
//! A connection that sends nothing for `IDLE_TIMEOUT` is closed (half-open TCP connections).
//!
//! Admission: at most `--max-clients` connections in total and `--max-per-ip` per client address
//! (0 turns the per-address limit off). IPv6 clients are counted per /64, the block a single
//! home or phone usually gets. Behind a proxy on the same machine (the peer is a loopback
//! address) the client address is the last entry of `X-Forwarded-For`, which Caddy sets. A
//! browser connecting from a page on another site is refused: the `Origin` header, when present,
//! must name the host the request was sent to (`Host`) or one of the `--allow-origin` values
//! (comma-separated, for a client served from elsewhere, e.g. `?gateway=`). Refused handshakes
//! get HTTP 429 (address limit) or 403 (origin); the browser retries with its usual backoff.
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
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tungstenite::handshake::server::{ErrorResponse, Request, Response};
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
/// How long a match relay outlives the WebSocket that opened it, waiting for a `rejoin`.
const PARK: Duration = Duration::from_secs(90);
/// A browser connection that sends nothing for this long is closed. Browsers send `ping`
/// regularly; a match sends input many times a second.
const IDLE_TIMEOUT: Duration = Duration::from_secs(120);

/// A match relay (QUIC connection to the match server), kept per guest key so that a browser
/// that reconnects can take it over.
struct Relay {
    match_id: u64,
    client: QuicClient,
    /// The connection (session id) that currently forwards this relay's packets.
    owner: u64,
    /// Set when the owning connection closed; the relay is dropped after `PARK`.
    orphaned: Option<Instant>,
}

type Relays = Arc<Mutex<BTreeMap<[u8; 32], Relay>>>;

/// Drops relays nobody took over in time.
fn prune(relays: &mut BTreeMap<[u8; 32], Relay>) {
    relays.retain(|_, r| r.orphaned.is_none_or(|t| t.elapsed() < PARK));
}

struct Session {
    /// Unique per WebSocket connection.
    id: u64,
    relays: Relays,
    lobby: SocketAddr,
    certificate: Arc<Vec<u8>>,
    secret: Option<[u8; 32]>,
    social: Option<SocialClient<QuicClient>>,
    queue: Option<LobbyClient<QuicClient>>,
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
                if self.secret != Some(secret) {
                    self.close();
                }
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
                self.close();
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
            "leave" => {
                if let Some(secret) = self.secret {
                    let mut relays = self.relays.lock().unwrap();
                    if relays.get(&secret).is_some_and(|r| r.owner == self.id) {
                        relays.remove(&secret);
                    }
                }
                self.announced = None;
            }
            "rejoin" => {
                let wanted: Option<u64> = rest.trim().parse().ok();
                let taken = match (self.secret, wanted) {
                    (Some(secret), Some(id)) => self.take_relay(secret, id),
                    _ => false,
                };
                if taken {
                    self.announced = wanted;
                }
                out.push(Message::text(if taken { "J1" } else { "J0" }));
            }
            "ping" => {}
            _ => out.push(Message::text("Eunknown message")),
        }
    }

    /// If a new match was assigned, connects to it and notifies the browser.
    /// Makes this connection the owner of the relay to match `id` kept for `secret` (opened by
    /// an earlier connection). Packets that arrived in between are stale and are dropped.
    fn take_relay(&mut self, secret: [u8; 32], id: u64) -> bool {
        let mut relays = self.relays.lock().unwrap();
        prune(&mut relays);
        let Some(relay) = relays.get_mut(&secret).filter(|r| r.match_id == id) else { return false };
        relay.owner = self.id;
        relay.orphaned = None;
        while relay.client.recv().is_some() {}
        true
    }

    fn assigned(&mut self, a: Assignment, out: &mut Vec<Message>) {
        if self.announced == Some(a.match_id) {
            return;
        }
        let Some(secret) = self.secret else { return };
        self.announced = Some(a.match_id);
        // The same match announced again after a reconnect: keep its relay, so the match
        // server sees the same connection.
        if !self.take_relay(secret, a.match_id) {
            match QuicClient::connect(a.addr, &self.certificate) {
                Ok(client) => {
                    let relay = Relay { match_id: a.match_id, client, owner: self.id, orphaned: None };
                    self.relays.lock().unwrap().insert(secret, relay);
                }
                Err(e) => {
                    out.push(Message::text(format!("Ecould not connect to match: {e}")));
                    return;
                }
            }
        }
        out.push(Message::text(format!("M{} {} {}", a.match_id, a.slot, hex(&a.ticket))));
    }

    /// Forwards a match packet from the browser.
    fn send_match(&mut self, data: &[u8]) {
        let Some(secret) = self.secret else { return };
        if let Some(relay) = self.relays.lock().unwrap().get_mut(&secret).filter(|r| r.owner == self.id) {
            relay.client.send(sim_quic::Server, data);
        }
    }

    /// The WebSocket closed: the relay waits for a `rejoin` from a new connection.
    fn close(&mut self) {
        let Some(secret) = self.secret else { return };
        let mut relays = self.relays.lock().unwrap();
        if let Some(relay) = relays.get_mut(&secret).filter(|r| r.owner == self.id) {
            relay.orphaned = Some(Instant::now());
        }
        prune(&mut relays);
    }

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
        if let Some(secret) = self.secret {
            if let Some(relay) = self.relays.lock().unwrap().get_mut(&secret).filter(|r| r.owner == self.id) {
                while let Some((_, packet)) = relay.client.recv() {
                    out.push(Message::binary(packet));
                }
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

/// Who may open a WebSocket: the per-address limit and the allowed page origins.
struct Gate {
    max_per_ip: usize,
    /// Extra allowed origins (`--allow-origin`), lowercase, without a trailing slash.
    origins: Vec<String>,
    per_ip: Mutex<BTreeMap<IpAddr, usize>>,
}

/// One admitted connection; frees its address's place when dropped.
struct Slot {
    gate: Arc<Gate>,
    key: IpAddr,
}

impl Drop for Slot {
    fn drop(&mut self) {
        let mut per_ip = self.gate.per_ip.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(n) = per_ip.get_mut(&self.key) {
            *n -= 1;
            if *n == 0 {
                per_ip.remove(&self.key);
            }
        }
    }
}

/// The address the limit counts: IPv4 as is, IPv6 cut to its /64 (IPv4-mapped IPv6 as IPv4).
fn address_key(ip: IpAddr) -> IpAddr {
    match ip.to_canonical() {
        IpAddr::V6(v6) => {
            let s = v6.segments();
            IpAddr::from([s[0], s[1], s[2], s[3], 0, 0, 0, 0])
        }
        v4 => v4,
    }
}

/// The client's address: the peer, or, when the peer is a proxy on this machine, the last
/// `X-Forwarded-For` entry (the one that proxy added itself).
fn client_address(peer: IpAddr, request: &Request) -> IpAddr {
    if !peer.is_loopback() {
        return peer;
    }
    request
        .headers()
        .get_all("x-forwarded-for")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .last()
        .and_then(|v| v.trim().parse().ok())
        .unwrap_or(peer)
}

impl Gate {
    /// No `Origin` (not a browser) is let through; a browser page must come from this site.
    fn origin_allowed(&self, request: &Request) -> bool {
        let Some(origin) = request.headers().get("origin") else { return true };
        let origin = origin.to_str().unwrap_or("").trim_end_matches('/').to_ascii_lowercase();
        if self.origins.contains(&origin) {
            return true;
        }
        let host = request.headers().get("host").and_then(|h| h.to_str().ok()).map(str::to_ascii_lowercase);
        match (origin.split_once("://"), host) {
            (Some((_, origin_host)), Some(host)) => origin_host == host,
            _ => false,
        }
    }

    fn admit(self: &Arc<Self>, address: IpAddr) -> Option<Slot> {
        let key = address_key(address);
        let mut per_ip = self.per_ip.lock().unwrap_or_else(|e| e.into_inner());
        let n = per_ip.entry(key).or_insert(0);
        if self.max_per_ip > 0 && *n >= self.max_per_ip {
            return None;
        }
        *n += 1;
        Some(Slot { gate: self.clone(), key })
    }
}

/// Logs a refused connection as "refused <status> <address> (<reason>)" (the server panel counts
/// these lines). At most 30 lines a minute; the rest is summed up as "refused <n> more ...".
fn log_refusal(status: u16, address: IpAddr, reason: &str) {
    static LOG: Mutex<(u64, u32, u64)> = Mutex::new((0, 0, 0)); // (minute, lines, suppressed)
    let minute = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() / 60);
    let mut log = LOG.lock().unwrap_or_else(|e| e.into_inner());
    if log.0 != minute {
        if log.2 > 0 {
            println!("refused {} more in the last minute", log.2);
        }
        *log = (minute, 0, 0);
    }
    if log.1 < 30 {
        log.1 += 1;
        println!("refused {status} {address} ({reason})");
    } else {
        log.2 += 1;
    }
}

fn refuse(status: u16, text: &str) -> ErrorResponse {
    let mut response = ErrorResponse::new(Some(text.to_string()));
    *response.status_mut() = tungstenite::http::StatusCode::from_u16(status).unwrap_or_default();
    response
}

/// Session ids (one per WebSocket connection).
static NEXT_SESSION: AtomicU64 = AtomicU64::new(1);

fn serve(stream: TcpStream, lobby: SocketAddr, certificate: Arc<Vec<u8>>, web: Option<Arc<PathBuf>>, relays: Relays, gate: Arc<Gate>) {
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
    let Ok(peer) = stream.peer_addr() else { return };
    // Held until this function returns: the connection counts against its address meanwhile.
    let mut slot = None;
    let check = |request: &Request, response: Response| -> Result<Response, ErrorResponse> {
        let address = client_address(peer.ip(), request);
        if !gate.origin_allowed(request) {
            log_refusal(403, address, "origin not allowed");
            return Err(refuse(403, "origin not allowed"));
        }
        slot = Some(gate.admit(address).ok_or_else(|| {
            log_refusal(429, address, "too many connections from this address");
            refuse(429, "too many connections from this address")
        })?);
        Ok(response)
    };
    let Ok(mut socket) = tungstenite::accept_hdr(stream, check) else { return };
    let _slot = slot;
    if socket.get_ref().set_nonblocking(true).is_err() {
        return;
    }
    let mut session = Session {
        id: NEXT_SESSION.fetch_add(1, Ordering::Relaxed),
        relays,
        lobby,
        certificate,
        secret: None,
        social: None,
        queue: None,
        announced: None,
        last_json: String::new(),
        last_queue: None,
    };
    run(&mut socket, &mut session);
    session.close();
}

/// Serves one browser connection until it closes or goes silent.
fn run(socket: &mut WebSocket<TcpStream>, session: &mut Session) {
    let started = Instant::now();
    let mut heard = Instant::now();
    let mut out: Vec<Message> = Vec::new();
    loop {
        let mut busy = false;
        // From the browser: text is a command, binary is a match packet.
        loop {
            match socket.read() {
                Ok(Message::Text(text)) => {
                    busy = true;
                    heard = Instant::now();
                    session.text(text.as_str(), &mut out);
                }
                Ok(Message::Binary(data)) => {
                    busy = true;
                    heard = Instant::now();
                    session.send_match(&data);
                }
                Ok(Message::Close(_)) => return,
                Ok(_) => {}
                Err(e) if fatal(&e) => return,
                Err(_) => break,
            }
        }
        if heard.elapsed() > IDLE_TIMEOUT {
            return;
        }
        session.poll(started.elapsed().as_millis() as u64, &mut out);
        if !send_all(socket, &mut out) {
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
    let max_per_ip: usize = arg("--max-per-ip").and_then(|v| v.parse().ok()).unwrap_or(8);
    let origins = arg("--allow-origin")
        .map(|list| list.split(',').map(|o| o.trim().trim_end_matches('/').to_ascii_lowercase()).filter(|o| !o.is_empty()).collect())
        .unwrap_or_default();
    let gate = Arc::new(Gate { max_per_ip, origins, per_ip: Mutex::default() });
    let web = arg("--web").map(|dir| Arc::new(PathBuf::from(dir)));
    let listener = TcpListener::bind(&listen)?;
    println!("web-gateway listening for WebSocket on {listen}; lobby {lobby}; at most {max_clients} connections, {max_per_ip} per address");
    let active = Arc::new(AtomicUsize::new(0));
    let relays: Relays = Arc::default();
    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        if active.load(Ordering::Relaxed) >= max_clients {
            continue;
        }
        let certificate = certificate.clone();
        let web = web.clone();
        let active = active.clone();
        let relays = relays.clone();
        let gate = gate.clone();
        active.fetch_add(1, Ordering::Relaxed);
        std::thread::spawn(move || {
            serve(stream, lobby, certificate, web, relays, gate);
            active.fetch_sub(1, Ordering::Relaxed);
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(headers: &[(&str, &str)]) -> Request {
        let mut builder = Request::builder().uri("/ws");
        for (name, value) in headers {
            builder = builder.header(*name, *value);
        }
        builder.body(()).unwrap()
    }

    fn gate(max_per_ip: usize, origins: &[&str]) -> Arc<Gate> {
        Arc::new(Gate { max_per_ip, origins: origins.iter().map(|o| o.to_string()).collect(), per_ip: Mutex::default() })
    }

    #[test]
    fn origin_must_match_host_or_list() {
        let g = gate(8, &["https://other.example"]);
        assert!(g.origin_allowed(&request(&[("host", "play.example")])));
        assert!(g.origin_allowed(&request(&[("host", "play.example"), ("origin", "https://play.example")])));
        assert!(g.origin_allowed(&request(&[("host", "127.0.0.1:8080"), ("origin", "http://127.0.0.1:8080")])));
        assert!(g.origin_allowed(&request(&[("host", "play.example"), ("origin", "https://Other.example/")])));
        assert!(!g.origin_allowed(&request(&[("host", "play.example"), ("origin", "https://evil.example")])));
        assert!(!g.origin_allowed(&request(&[("host", "play.example"), ("origin", "null")])));
        assert!(!g.origin_allowed(&request(&[("origin", "https://play.example")])));
    }

    #[test]
    fn forwarded_address_only_from_local_proxy() {
        let r = request(&[("x-forwarded-for", "10.0.0.1, 203.0.113.7")]);
        let local: IpAddr = "127.0.0.1".parse().unwrap();
        let remote: IpAddr = "198.51.100.2".parse().unwrap();
        assert_eq!(client_address(local, &r), "203.0.113.7".parse::<IpAddr>().unwrap());
        assert_eq!(client_address(remote, &r), remote);
        assert_eq!(client_address(local, &request(&[])), local);
    }

    #[test]
    fn per_address_limit_and_release() {
        let g = gate(2, &[]);
        let a: IpAddr = "203.0.113.7".parse().unwrap();
        let first = g.admit(a).unwrap();
        let _second = g.admit(a).unwrap();
        assert!(g.admit(a).is_none());
        assert!(g.admit("203.0.113.8".parse().unwrap()).is_some());
        // The same IPv6 /64 counts as one address.
        let _v6 = g.admit("2001:db8::1".parse().unwrap()).unwrap();
        let _v6b = g.admit("2001:db8::2".parse().unwrap()).unwrap();
        assert!(g.admit("2001:db8::3".parse().unwrap()).is_none());
        drop(first);
        assert!(g.admit(a).is_some());
        assert!(gate(0, &[]).admit(a).is_some());
    }
}
