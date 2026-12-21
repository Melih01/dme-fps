//! `server-monitor`: a small, read-only monitor for a host running DME games.
//!
//! Every 10 seconds it samples the host (CPU, memory, load, network, disk), the game server's
//! status page (`--status-port` of the lobby: matches, players in matches, tick times, its own CPU
//! and memory), the number of open browser connections on the gateway port, and the state of
//! selected systemd services. It keeps one hour of 10-second points and seven days of one-minute
//! points (the minutes are also appended to a file, so a restart keeps the history), and serves a
//! web panel with the current values and charts:
//!
//!   GET /                  the panel (HTML)
//!   GET /api/now           current values (JSON)
//!   GET /api/history?range=1h|24h|7d
//!   GET /api/security?range=1h|24h|7d   failed SSH logins, firewall drops, refused connections
//!   GET /genel             overview: every host's summary and the players online in each game
//!   GET /api/online        players online in each lobby of --lobbies (JSON)
//!   GET /api/capacity      the capacity file of --capacity, as is (JSON; `{}` if there is none)
//!   GET /analitik          player analytics: new and returning players, matches, usage events
//!   GET /api/analytics     the analytics file of --analytics, as is (JSON; `{}` if there is none)
//!
//! It listens on 127.0.0.1 only and has no login of its own: put it behind a reverse proxy that
//! asks for a password (deploy/install-monitor.sh sets that up in Caddy). It never changes
//! anything on the host.
//!
//! Options (all optional):
//!   --listen 127.0.0.1:7790
//!   --status http://127.0.0.1:8092/status   the game server's status page; several, separated by
//!                                           commas, are added up (one host running several match
//!                                           processes: players, matches, CPU and memory summed,
//!                                           tick time the worst of them)
//!   --gateway-port 7781                     count established TCP connections to this local port
//!                                           (several ports separated by commas are added up)
//!   --units "dme@*.service dme-gateway@*.service caddy.service"   systemd units (patterns) to show
//!   --state history.tsv                     file for the one-minute history ("" = memory only)
//!   --title "Skirmish"                      name shown on the panel
//!   --gateway-units "dme-gateway@skirmish.service"   units whose "refused ..." log lines count
//!   --no-journal                            do not read the systemd journal (security counters)
//!   --hosts "Genel=7790/genel,Lobi=7790,Maç=7791"   links to the panels of other hosts (and the
//!                                           overview), each opened on the same address as this
//!                                           page with its own port and path (one SSH forward per
//!                                           host, see docs/server-panel.md)
//!   --lobbies "Skirmish=http://127.0.0.1:8092,RTS=http://127.0.0.1:8096"   lobby status servers
//!                                           whose /online lists the players online and whose
//!                                           /status lists the match hosts (overview page)
//!   --capacity /etc/dme/capacity.json       limits and estimated capacity of each game, shown on the
//!                                           overview page (deploy/capacity.example.json)
//!   --analytics /var/lib/panel-analytics/analytics.json   player totals written by
//!                                           deploy/panel-analytics.sh, shown on /analitik
//!
//! The security counters need read access to the journal (group systemd-journal or adm).

mod security;

use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const SAMPLE_SECONDS: u64 = 10;
const RECENT_POINTS: usize = 360; // 1 hour of 10-second points
const MINUTE_POINTS: usize = 7 * 24 * 60; // 7 days of minutes
const PANEL: &str = include_str!("panel.html");
const OVERVIEW: &str = include_str!("genel.html");
const ANALYTICS: &str = include_str!("analitik.html");

/// Values kept in the history, in this order (also the column order of the state file).
const FIELDS: [&str; 11] =
    ["cpu", "mem", "load", "rx", "tx", "players", "matches", "conns", "tick_p99_ms", "overruns", "game_cpu"];
/// How one-minute points combine their samples: true = maximum, false = average.
const TAKE_MAX: [bool; 11] = [false, false, false, false, false, true, true, true, true, true, false];
const N: usize = FIELDS.len();

#[derive(Clone, Copy)]
struct Point {
    t: u64,
    v: [f64; N],
}

fn now_unix() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

// ---------------------------------------------------------------------------------------------
// Command line

struct Args {
    listen: String,
    status: Vec<String>,
    gateway_ports: Vec<u16>,
    units: Vec<String>,
    state: String,
    title: String,
    gateway_units: Vec<String>,
    journal: bool,
    hosts: Vec<(String, u16, String)>,
    lobbies: Vec<(String, String)>,
    capacity: String,
    analytics: String,
}

fn parse_args() -> Args {
    let mut a = Args {
        listen: "127.0.0.1:7790".into(),
        status: vec!["http://127.0.0.1:8092/status".into()],
        gateway_ports: vec![7781],
        units: vec!["dme@*.service".into(), "dme-gateway@*.service".into(), "caddy.service".into()],
        state: String::new(),
        title: "DME".into(),
        gateway_units: vec!["dme-gateway@*.service".into()],
        journal: true,
        hosts: Vec::new(),
        lobbies: Vec::new(),
        capacity: "/etc/dme/capacity.json".into(),
        analytics: String::new(),
    };
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let mut i = 0;
    while i < argv.len() {
        let value = argv.get(i + 1).cloned().unwrap_or_default();
        match argv[i].as_str() {
            "--listen" => a.listen = value,
            "--status" => {
                a.status = value.split(',').map(str::trim).filter(|u| !u.is_empty()).map(String::from).collect()
            }
            "--gateway-port" => {
                a.gateway_ports = value.split(',').filter_map(|p| p.trim().parse().ok()).filter(|&p| p != 0).collect()
            }
            "--units" => a.units = value.split_whitespace().map(String::from).collect(),
            "--state" => a.state = value,
            "--title" => a.title = value,
            "--hosts" => {
                a.hosts = value
                    .split(',')
                    .filter_map(|h| {
                        let (name, target) = h.trim().rsplit_once('=')?;
                        let (port, path) = target
                            .split_once('/')
                            .map_or((target, String::from("/")), |(p, rest)| (p, format!("/{rest}")));
                        Some((name.trim().to_string(), port.trim().parse().ok()?, path))
                    })
                    .collect()
            }
            "--lobbies" => {
                a.lobbies = value
                    .split(',')
                    .filter_map(|l| {
                        let (name, url) = l.trim().split_once('=')?;
                        Some((name.trim().to_string(), url.trim().trim_end_matches('/').to_string()))
                    })
                    .collect()
            }
            "--capacity" => a.capacity = value,
            "--analytics" => a.analytics = value,
            "--gateway-units" => a.gateway_units = value.split_whitespace().map(String::from).collect(),
            "--no-journal" => {
                a.journal = false;
                i += 1;
                continue;
            }
            "-h" | "--help" => {
                let doc: Vec<&str> = include_str!("main.rs").lines().take_while(|l| l.starts_with("//!")).collect();
                for l in doc {
                    println!("{}", l.trim_start_matches("//!").strip_prefix(' ').unwrap_or(""));
                }
                std::process::exit(0);
            }
            other => {
                eprintln!("unknown option {other} (see --help)");
                std::process::exit(2);
            }
        }
        i += 2;
    }
    a
}

// ---------------------------------------------------------------------------------------------
// Host readings (Linux /proc)

fn read(path: &str) -> String {
    std::fs::read_to_string(path).unwrap_or_default()
}

/// (busy, total) jiffies of all CPUs.
fn cpu_times() -> Option<(u64, u64)> {
    let stat = read("/proc/stat");
    let line = stat.lines().next()?.strip_prefix("cpu ")?;
    let v: Vec<u64> = line.split_whitespace().filter_map(|x| x.parse().ok()).collect();
    if v.len() < 5 {
        return None;
    }
    let total: u64 = v.iter().take(8).sum();
    let idle = v[3] + v[4]; // idle + iowait
    Some((total - idle, total))
}

fn meminfo() -> (f64, f64) {
    let text = read("/proc/meminfo");
    let kb = |key: &str| -> f64 {
        text.lines()
            .find(|l| l.starts_with(key))
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|v| v.parse::<f64>().ok())
            .unwrap_or(0.0)
    };
    (kb("MemTotal:") * 1024.0, kb("MemAvailable:") * 1024.0)
}

/// Received and sent bytes over all interfaces except loopback.
fn net_bytes() -> (u64, u64) {
    let (mut rx, mut tx) = (0, 0);
    for line in read("/proc/net/dev").lines().skip(2) {
        let Some((name, rest)) = line.split_once(':') else {
            continue;
        };
        if name.trim() == "lo" {
            continue;
        }
        let v: Vec<u64> = rest.split_whitespace().filter_map(|x| x.parse().ok()).collect();
        if v.len() >= 9 {
            rx += v[0];
            tx += v[8];
        }
    }
    (rx, tx)
}

/// Established TCP connections whose local port is `port` (IPv4 and IPv6).
fn established_on(port: u16) -> Option<f64> {
    if port == 0 {
        return None;
    }
    let want = format!("{port:04X}");
    let mut n = 0;
    let mut any = false;
    for path in ["/proc/net/tcp", "/proc/net/tcp6"] {
        let text = read(path);
        any |= !text.is_empty();
        for line in text.lines().skip(1) {
            let f: Vec<&str> = line.split_whitespace().collect();
            if f.len() > 3 && f[3] == "01" && f[1].rsplit(':').next() == Some(&want) {
                n += 1;
            }
        }
    }
    any.then_some(n as f64)
}

/// Disk usage of the root file system: (used %, free bytes).
fn disk_root() -> Option<(f64, f64)> {
    let out = std::process::Command::new("df").args(["-P", "-k", "/"]).output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let f: Vec<f64> = text.lines().nth(1)?.split_whitespace().skip(1).take(3).filter_map(|x| x.parse().ok()).collect();
    if f.len() < 3 || f[0] <= 0.0 {
        return None;
    }
    Some(((f[1] / (f[1] + f[2]).max(1.0)) * 100.0, f[2] * 1024.0))
}

// ---------------------------------------------------------------------------------------------
// Game server status page

/// GET over plain HTTP; returns the body.
fn http_get(url: &str) -> Option<String> {
    let rest = url.strip_prefix("http://")?;
    let (hostport, path) = rest.split_once('/').map_or((rest, "/".to_string()), |(h, p)| (h, format!("/{p}")));
    let addr = std::net::ToSocketAddrs::to_socket_addrs(hostport).ok()?.next()?;
    let mut s = TcpStream::connect_timeout(&addr, Duration::from_secs(2)).ok()?;
    s.set_read_timeout(Some(Duration::from_secs(2))).ok()?;
    // One write: the engine's status server reads the request once and closes the connection;
    // request bytes arriving after that read would make the connection reset.
    let request = format!("GET {path} HTTP/1.1\r\nHost: {hostport}\r\nConnection: close\r\n\r\n");
    s.write_all(request.as_bytes()).ok()?;
    let mut raw = Vec::new();
    // A reset after the whole response arrived still leaves a usable body.
    let _ = s.take(64 * 1024).read_to_end(&mut raw);
    let text = String::from_utf8_lossy(&raw);
    let (head, body) = text.split_once("\r\n\r\n")?;
    let len: usize = head
        .lines()
        .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().ok()))
        .flatten()
        .unwrap_or(body.len());
    if body.len() < len {
        return None;
    }
    head.starts_with("HTTP/1.1 200").then(|| body.to_string())
}

/// The status of one or more game server processes on this host, as one status object. With one
/// URL it is that page as it is. With several, the counters are added up, the tick times and the
/// memory share (of the whole host) are the worst one, and `processes` says how many answered.
/// None unless every one of them answered: a process that does not answer is a fault to show.
fn game_status(urls: &[String]) -> Option<String> {
    if urls.len() <= 1 {
        return http_get(urls.first()?);
    }
    let pages: Vec<String> = urls.iter().map(|u| http_get(u)).collect::<Option<_>>()?;
    let sum = |k: &str| pages.iter().filter_map(|j| json_number(j, k)).sum::<f64>();
    let max = |k: &str| pages.iter().filter_map(|j| json_number(j, k)).fold(0.0, f64::max);
    let mut fields = vec![format!("\"processes\":{}", pages.len())];
    for k in ["matches", "players", "matches_finished", "ticks", "tick_overruns", "cpu_pct", "rss_mb"] {
        fields.push(format!("\"{k}\":{}", num(sum(k))));
    }
    for k in ["mem_pct", "tick_p50_us", "tick_p99_us", "tick_max_us"] {
        fields.push(format!("\"{k}\":{}", num(max(k))));
    }
    for k in [
        "packets_in",
        "packets_bad",
        "rate_limited",
        "inputs_invalid",
        "missed_inputs",
        "desync_reports",
        "auth_rejected",
    ] {
        fields.push(format!("\"{k}\":{}", num(sum(k))));
    }
    Some(format!("{{{}}}", fields.join(",")))
}

/// The raw `"hosts":[...]` array of a lobby status page (flat objects, no nested arrays).
fn hosts_array(status: &str) -> Option<&str> {
    let at = status.find("\"hosts\":[")? + "\"hosts\":".len();
    let end = status[at..].find(']')? + at + 1;
    Some(&status[at..end])
}

/// A number from a flat JSON object (enough for the status page's format).
fn json_number(json: &str, key: &str) -> Option<f64> {
    let at = json.find(&format!("\"{key}\":"))? + key.len() + 3;
    let tail = &json[at..];
    let end = tail.find([',', '}']).unwrap_or(tail.len());
    tail[..end].trim().parse().ok()
}

// ---------------------------------------------------------------------------------------------
// systemd services

#[derive(Clone, Default)]
struct Unit {
    id: String,
    active: String,
    sub: String,
    since: String,
    restarts: Option<u64>,
    cpu_pct: Option<f64>,
    mem_bytes: Option<f64>,
    cpu_ns: Option<u64>,
}

fn systemctl(args: &[&str]) -> String {
    static REPORTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    match std::process::Command::new("systemctl").args(args).output() {
        Ok(o) => {
            if !o.status.success() && !REPORTED.swap(true, std::sync::atomic::Ordering::Relaxed) {
                // Reported once: e.g. under DynamicUser=yes systemctl cannot reach systemd.
                eprintln!("systemctl {} failed: {}", args[0], String::from_utf8_lossy(&o.stderr).trim());
            }
            String::from_utf8_lossy(&o.stdout).into_owned()
        }
        Err(e) => {
            if !REPORTED.swap(true, std::sync::atomic::Ordering::Relaxed) {
                eprintln!("cannot run systemctl: {e}");
            }
            String::new()
        }
    }
}

/// Reads the units matching `patterns`; CPU % from the difference to `prev` over `wall` seconds.
fn read_units(patterns: &[String], prev: &HashMap<String, u64>, wall: f64, cores: f64) -> Vec<Unit> {
    let mut args = vec!["list-units", "--all", "--plain", "--no-legend", "--no-pager"];
    args.extend(patterns.iter().map(String::as_str));
    let mut names: Vec<String> = systemctl(&args)
        .lines()
        // Failed units may carry a "●" in front of the name.
        .filter_map(|l| {
            l.trim_start_matches(|c: char| c == '●' || c == '*' || c.is_whitespace()).split_whitespace().next()
        })
        .map(String::from)
        .collect();
    names.sort();
    names.dedup();
    if names.is_empty() {
        return Vec::new();
    }
    let mut args = vec![
        "show",
        "--no-pager",
        "-p",
        "Id,ActiveState,SubState,ActiveEnterTimestamp,NRestarts,CPUUsageNSec,MemoryCurrent",
    ];
    args.extend(names.iter().map(String::as_str));
    let mut units = Vec::new();
    for block in systemctl(&args).split("\n\n") {
        let mut u = Unit::default();
        for line in block.lines() {
            let Some((k, v)) = line.split_once('=') else {
                continue;
            };
            let num = v.parse::<u64>().ok().filter(|&x| x != u64::MAX);
            match k {
                "Id" => u.id = v.to_string(),
                "ActiveState" => u.active = v.to_string(),
                "SubState" => u.sub = v.to_string(),
                "ActiveEnterTimestamp" => u.since = v.to_string(),
                "NRestarts" => u.restarts = num,
                "CPUUsageNSec" => u.cpu_ns = num,
                "MemoryCurrent" => u.mem_bytes = num.map(|x| x as f64),
                _ => {}
            }
        }
        if u.id.is_empty() {
            continue;
        }
        if let (Some(now), Some(&before)) = (u.cpu_ns, prev.get(&u.id)) {
            if now >= before && wall > 0.0 {
                u.cpu_pct = Some((now - before) as f64 / 1e9 / wall / cores * 100.0);
            }
        }
        units.push(u);
    }
    units
}

// ---------------------------------------------------------------------------------------------
// Sampling and history

#[derive(Default)]
struct Now {
    t: u64,
    v: [f64; N],
    mem_total: f64,
    mem_used: f64,
    cores: f64,
    load: [f64; 3],
    uptime_s: f64,
    disk_pct: Option<f64>,
    disk_free: Option<f64>,
    game_ok: bool,
    game_json: String,
    /// Packets the game server rejected since the previous sample (bad, rate limited, bad ticket).
    game_rejects: u64,
    units: Vec<Unit>,
}

struct History {
    recent: VecDeque<Point>,
    minutes: VecDeque<Point>,
    /// Samples of the minute being collected.
    open: Vec<Point>,
    state: Option<std::fs::File>,
    state_path: String,
    state_lines: usize,
}

fn combine(t: u64, samples: &[Point]) -> Point {
    let mut v = [f64::NAN; N];
    for (i, out) in v.iter_mut().enumerate() {
        let vals = samples.iter().map(|p| p.v[i]).filter(|x| x.is_finite());
        *out = if TAKE_MAX[i] {
            vals.fold(f64::NAN, f64::max)
        } else {
            let (sum, n) = vals.fold((0.0, 0), |(s, n), x| (s + x, n + 1));
            if n > 0 {
                sum / n as f64
            } else {
                f64::NAN
            }
        };
    }
    Point { t, v }
}

fn point_line(p: &Point) -> String {
    let mut s = p.t.to_string();
    for x in p.v {
        s.push('\t');
        if x.is_finite() {
            s.push_str(&format!("{x:.3}"));
        }
    }
    s
}

impl History {
    fn open(path: &str) -> History {
        let mut h = History {
            recent: VecDeque::new(),
            minutes: VecDeque::new(),
            open: Vec::new(),
            state: None,
            state_path: path.to_string(),
            state_lines: 0,
        };
        if path.is_empty() {
            return h;
        }
        let oldest = now_unix().saturating_sub(MINUTE_POINTS as u64 * 60);
        if let Ok(f) = std::fs::File::open(path) {
            for line in std::io::BufReader::new(f).lines().map_while(Result::ok) {
                let mut cols = line.split('\t');
                let Some(t) = cols.next().and_then(|x| x.parse::<u64>().ok()) else {
                    continue;
                };
                let mut v = [f64::NAN; N];
                for (i, c) in cols.take(N).enumerate() {
                    v[i] = c.parse().unwrap_or(f64::NAN);
                }
                if t >= oldest && h.minutes.back().is_none_or(|p| p.t < t) {
                    h.minutes.push_back(Point { t, v });
                }
            }
        }
        while h.minutes.len() > MINUTE_POINTS {
            h.minutes.pop_front();
        }
        h.rewrite_state();
        h
    }

    /// Rewrites the state file from memory (drops points older than seven days).
    fn rewrite_state(&mut self) {
        if self.state_path.is_empty() {
            return;
        }
        let tmp = format!("{}.tmp", self.state_path);
        let body: String = self.minutes.iter().map(|p| point_line(p) + "\n").collect();
        if std::fs::write(&tmp, body).is_ok() && std::fs::rename(&tmp, &self.state_path).is_ok() {
            self.state_lines = self.minutes.len();
        } else {
            eprintln!("cannot write {}; history is kept in memory only", self.state_path);
        }
        self.state = std::fs::OpenOptions::new().append(true).open(&self.state_path).ok();
    }

    fn add(&mut self, p: Point) {
        self.recent.push_back(p);
        while self.recent.len() > RECENT_POINTS {
            self.recent.pop_front();
        }
        let minute = p.t / 60 * 60;
        if let Some(first) = self.open.first() {
            if first.t / 60 * 60 != minute {
                let m = combine(first.t / 60 * 60, &self.open);
                self.open.clear();
                self.minutes.push_back(m);
                while self.minutes.len() > MINUTE_POINTS {
                    self.minutes.pop_front();
                }
                if let Some(f) = self.state.as_mut() {
                    let _ = writeln!(f, "{}", point_line(&m));
                    self.state_lines += 1;
                }
                if self.state_lines > MINUTE_POINTS * 2 {
                    self.rewrite_state();
                }
            }
        }
        self.open.push(p);
    }

    /// Points of the range, with at most about 1500 points (longer ranges are thinned out).
    fn range(&self, range: &str) -> Vec<Point> {
        let now = now_unix();
        let (src, span): (Vec<Point>, u64) = match range {
            "24h" => (self.minutes.iter().copied().collect(), 86_400),
            "7d" => (self.minutes.iter().copied().collect(), 7 * 86_400),
            _ => (self.recent.iter().copied().collect(), 3_600),
        };
        let pts: Vec<Point> = src.into_iter().filter(|p| p.t + span >= now).collect();
        let step = pts.len().div_ceil(1500).max(1);
        if step == 1 {
            return pts;
        }
        pts.chunks(step).map(|c| combine(c[0].t, c)).collect()
    }
}

struct Sampler {
    status_urls: Vec<String>,
    gateway_ports: Vec<u16>,
    units: Vec<String>,
    cores: f64,
    last: Instant,
    cpu: Option<(u64, u64)>,
    net: (u64, u64),
    unit_cpu: HashMap<String, u64>,
    disk: Option<(f64, f64)>,
    disk_at: Option<Instant>,
    game_rejected: Option<u64>,
}

impl Sampler {
    fn new(a: &Args) -> Sampler {
        Sampler {
            status_urls: a.status.clone(),
            gateway_ports: a.gateway_ports.clone(),
            units: a.units.clone(),
            cores: std::thread::available_parallelism().map_or(1, |n| n.get()) as f64,
            last: Instant::now(),
            cpu: cpu_times(),
            net: net_bytes(),
            unit_cpu: HashMap::new(),
            disk: None,
            disk_at: None,
            game_rejected: None,
        }
    }

    fn sample(&mut self) -> Now {
        let wall = self.last.elapsed().as_secs_f64().max(1e-3);
        self.last = Instant::now();
        let mut v = [f64::NAN; N];

        let cpu = cpu_times();
        if let (Some((b1, t1)), Some((b0, t0))) = (cpu, self.cpu) {
            if t1 > t0 {
                v[0] = (b1 - b0) as f64 / (t1 - t0) as f64 * 100.0;
            }
        }
        self.cpu = cpu;
        let (total, avail) = meminfo();
        if total > 0.0 {
            v[1] = (total - avail) / total * 100.0;
        }
        let load: Vec<f64> = read("/proc/loadavg").split_whitespace().take(3).filter_map(|x| x.parse().ok()).collect();
        let load = [0, 1, 2].map(|i| load.get(i).copied().unwrap_or(f64::NAN));
        v[2] = load[0];
        let net = net_bytes();
        v[3] = net.0.saturating_sub(self.net.0) as f64 / wall;
        v[4] = net.1.saturating_sub(self.net.1) as f64 / wall;
        self.net = net;

        let game = game_status(&self.status_urls);
        if let Some(j) = &game {
            v[5] = json_number(j, "players").unwrap_or(f64::NAN);
            v[6] = json_number(j, "matches").unwrap_or(f64::NAN);
            v[8] = json_number(j, "tick_p99_us").map_or(f64::NAN, |x| x / 1000.0);
            v[9] = json_number(j, "tick_overruns").unwrap_or(f64::NAN);
            v[10] = json_number(j, "cpu_pct").unwrap_or(f64::NAN);
        }
        v[7] = self.gateway_ports.iter().filter_map(|&p| established_on(p)).reduce(|a, b| a + b).unwrap_or(f64::NAN);
        let mut game_rejects = 0;
        if let Some(j) = &game {
            let total: u64 = ["packets_bad", "rate_limited", "auth_rejected"]
                .iter()
                .map(|k| json_number(j, k).unwrap_or(0.0) as u64)
                .sum();
            // The counters start at zero when the game server restarts.
            game_rejects = match self.game_rejected {
                Some(prev) if total >= prev => total - prev,
                Some(_) => total,
                None => 0,
            };
            self.game_rejected = Some(total);
        }

        if self.disk_at.is_none_or(|t| t.elapsed() >= Duration::from_secs(60)) {
            self.disk = disk_root();
            self.disk_at = Some(Instant::now());
        }

        let units = read_units(&self.units, &self.unit_cpu, wall, self.cores);
        self.unit_cpu = units.iter().filter_map(|u| Some((u.id.clone(), u.cpu_ns?))).collect();

        Now {
            t: now_unix(),
            v,
            mem_total: total,
            mem_used: total - avail,
            cores: self.cores,
            load,
            uptime_s: read("/proc/uptime").split_whitespace().next().and_then(|x| x.parse().ok()).unwrap_or(0.0),
            disk_pct: self.disk.map(|d| d.0),
            disk_free: self.disk.map(|d| d.1),
            game_ok: game.is_some(),
            game_rejects,
            game_json: game.unwrap_or_default(),
            units,
        }
    }
}

// ---------------------------------------------------------------------------------------------
// JSON output

fn esc(s: &str) -> String {
    let mut o = String::with_capacity(s.len() + 2);
    o.push('"');
    for c in s.chars() {
        match c {
            '"' => o.push_str("\\\""),
            '\\' => o.push_str("\\\\"),
            c if (c as u32) < 0x20 => o.push_str(&format!("\\u{:04x}", c as u32)),
            c => o.push(c),
        }
    }
    o.push('"');
    o
}

fn num(x: f64) -> String {
    if x.is_finite() {
        let s = format!("{x:.3}");
        let s = s.trim_end_matches('0').trim_end_matches('.');
        if s.is_empty() || s == "-" {
            "0".into()
        } else {
            s.to_string()
        }
    } else {
        "null".into()
    }
}

fn opt(x: Option<f64>) -> String {
    x.map_or("null".into(), num)
}

fn now_json(n: &Now, title: &str, hosts: &str) -> String {
    let fields: Vec<String> = FIELDS.iter().zip(n.v).map(|(k, x)| format!("{}:{}", esc(k), num(x))).collect();
    let units: Vec<String> = n
        .units
        .iter()
        .map(|u| {
            format!(
                "{{\"id\":{},\"active\":{},\"sub\":{},\"since\":{},\"restarts\":{},\"cpu\":{},\"mem\":{}}}",
                esc(&u.id),
                esc(&u.active),
                esc(&u.sub),
                esc(&u.since),
                opt(u.restarts.map(|x| x as f64)),
                opt(u.cpu_pct),
                opt(u.mem_bytes)
            )
        })
        .collect();
    let game = if n.game_json.trim_start().starts_with('{') { n.game_json.trim().to_string() } else { "null".into() };
    format!(
        "{{\"title\":{},\"hosts\":[{}],\"t\":{},\"v\":{{{}}},\"cores\":{},\"mem_total\":{},\"mem_used\":{},\"load\":[{},{},{}],\"uptime_s\":{},\"disk_pct\":{},\"disk_free\":{},\"game_ok\":{},\"game\":{},\"units\":[{}]}}",
        esc(title),
        hosts,
        n.t,
        fields.join(","),
        num(n.cores),
        num(n.mem_total),
        num(n.mem_used),
        num(n.load[0]),
        num(n.load[1]),
        num(n.load[2]),
        num(n.uptime_s),
        opt(n.disk_pct),
        opt(n.disk_free),
        n.game_ok,
        game,
        units.join(",")
    )
}

fn history_json(pts: &[Point]) -> String {
    let mut cols = vec![format!("\"t\":[{}]", pts.iter().map(|p| p.t.to_string()).collect::<Vec<_>>().join(","))];
    for (i, k) in FIELDS.iter().enumerate() {
        cols.push(format!("{}:[{}]", esc(k), pts.iter().map(|p| num(p.v[i])).collect::<Vec<_>>().join(",")));
    }
    format!("{{{}}}", cols.join(","))
}

// ---------------------------------------------------------------------------------------------
// HTTP

struct Shared {
    now: Mutex<String>,
    history: Mutex<History>,
    security: Mutex<security::Security>,
    lobbies: Vec<(String, String)>,
    capacity: String,
    analytics: String,
}

/// A JSON object file (capacity, analytics), read on every request so that a change needs no restart.
fn file_json(path: &str) -> String {
    let text = if path.is_empty() { String::new() } else { read(path) };
    let text = text.trim();
    if text.starts_with('{') && text.ends_with('}') && text.len() < 64 * 1024 {
        text.to_string()
    } else {
        "{}".into()
    }
}

/// Players online in each lobby, read live from the lobbies' `/online`.
fn online_json(lobbies: &[(String, String)]) -> String {
    let games: Vec<String> = lobbies
        .iter()
        .map(|(name, url)| {
            let players = http_get(&format!("{url}/online"))
                .and_then(|body| {
                    body.trim().strip_prefix("{\"online\":").and_then(|r| r.strip_suffix('}')).map(str::to_string)
                })
                .filter(|list| list.starts_with('['));
            let status = http_get(&format!("{url}/status"));
            let hosts = status.as_deref().and_then(hosts_array).unwrap_or("[]");
            match players {
                Some(list) => format!("{{\"name\":{},\"ok\":true,\"players\":{list},\"hosts\":{hosts}}}", esc(name)),
                None => format!("{{\"name\":{},\"ok\":false,\"players\":[],\"hosts\":{hosts}}}", esc(name)),
            }
        })
        .collect();
    format!("{{\"games\":[{}]}}", games.join(","))
}

fn respond(stream: &mut TcpStream, code: &str, kind: &str, body: &str) {
    let head = format!(
        "HTTP/1.1 {code}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nX-Frame-Options: DENY\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body.as_bytes());
}

fn handle(mut stream: TcpStream, shared: &Shared) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    let mut buf = [0u8; 2048];
    let n = stream.read(&mut buf).unwrap_or(0);
    let req = String::from_utf8_lossy(&buf[..n]);
    let mut parts = req.split_whitespace();
    let (method, target) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
    if method != "GET" && method != "HEAD" {
        return respond(&mut stream, "405 Method Not Allowed", "text/plain", "GET only\n");
    }
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    match path {
        "/" | "/index.html" => respond(&mut stream, "200 OK", "text/html; charset=utf-8", PANEL),
        "/genel" => respond(&mut stream, "200 OK", "text/html; charset=utf-8", OVERVIEW),
        "/api/now" => {
            // Readable from the overview page of another host's panel (same address, other port).
            let body = shared.now.lock().unwrap().clone();
            respond(&mut stream, "200 OK", "application/json\r\nAccess-Control-Allow-Origin: *", &body)
        }
        "/api/online" => respond(&mut stream, "200 OK", "application/json", &online_json(&shared.lobbies)),
        "/analitik" => respond(&mut stream, "200 OK", "text/html; charset=utf-8", ANALYTICS),
        "/api/capacity" => respond(&mut stream, "200 OK", "application/json", &file_json(&shared.capacity)),
        "/api/analytics" => respond(&mut stream, "200 OK", "application/json", &file_json(&shared.analytics)),
        "/api/security" => {
            let range = query.split('&').find_map(|kv| kv.strip_prefix("range=")).unwrap_or("1h");
            let body = shared.security.lock().unwrap().json(now_unix(), range, &esc);
            respond(&mut stream, "200 OK", "application/json", &body)
        }
        "/api/history" => {
            let range = query.split('&').find_map(|kv| kv.strip_prefix("range=")).unwrap_or("1h");
            let body = history_json(&shared.history.lock().unwrap().range(range));
            respond(&mut stream, "200 OK", "application/json", &body)
        }
        _ => respond(&mut stream, "404 Not Found", "text/plain", "not found\n"),
    }
}

fn main() -> std::io::Result<()> {
    let args = parse_args();
    let listener = TcpListener::bind(&args.listen)?;
    let history = History::open(&args.state);
    println!(
        "server-monitor on http://{} (status {}, gateway port {}, units {}, {} minutes of history loaded)",
        args.listen,
        if args.status.is_empty() { "-".to_string() } else { args.status.join(",") },
        args.gateway_ports.iter().map(u16::to_string).collect::<Vec<_>>().join(","),
        args.units.join(" "),
        history.minutes.len()
    );
    let shared = Arc::new(Shared {
        now: Mutex::new("{}".into()),
        history: Mutex::new(history),
        security: Mutex::new(security::Security::default()),
        lobbies: args.lobbies.clone(),
        capacity: args.capacity.clone(),
        analytics: args.analytics.clone(),
    });
    if args.journal {
        let s = shared.clone();
        let units = args.gateway_units.clone();
        std::thread::Builder::new().name("journal".into()).spawn(move || {
            // The first read covers seven days and may take a while: done without holding the lock.
            let mut first = security::Security::default();
            first.read_journal(now_unix(), &units);
            if !first.journal_ok {
                eprintln!("security counters: cannot read the journal ({})", first.journal_error);
            }
            {
                let mut shared = s.security.lock().unwrap();
                first.add_game(now_unix(), shared.take_game());
                *shared = first;
            }
            loop {
                std::thread::sleep(Duration::from_secs(SAMPLE_SECONDS));
                s.security.lock().unwrap().read_journal(now_unix(), &units);
            }
        })?;
    }

    let mut sampler = Sampler::new(&args);
    let title = args.title.clone();
    let hosts: String = args
        .hosts
        .iter()
        .map(|(name, port, path)| format!("{{\"name\":{},\"port\":{},\"path\":{}}}", esc(name), port, esc(path)))
        .collect::<Vec<_>>()
        .join(",");
    let s = shared.clone();
    std::thread::Builder::new().name("sampler".into()).spawn(move || {
        // A first reading soon after start (CPU needs two readings), then every SAMPLE_SECONDS.
        std::thread::sleep(Duration::from_secs(2));
        loop {
            let started = Instant::now();
            let now = sampler.sample();
            *s.now.lock().unwrap() = now_json(&now, &title, &hosts);
            s.history.lock().unwrap().add(Point { t: now.t, v: now.v });
            s.security.lock().unwrap().add_game(now.t, now.game_rejects);
            std::thread::sleep(Duration::from_secs(SAMPLE_SECONDS).saturating_sub(started.elapsed()));
        }
    })?;

    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        let s = shared.clone();
        // One short-lived thread per request: a slow client cannot hold up the others.
        let _ = std::thread::Builder::new().name("http".into()).spawn(move || handle(stream, &s));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn lobby_hosts_array() {
        let st =
            r#"{"matches":0,"hosts":[{"name":"a","ports":"8000-8049","running":1},{"name":"b","ports":"8050-8099"}]}"#;
        assert_eq!(
            super::hosts_array(st),
            Some(r#"[{"name":"a","ports":"8000-8049","running":1},{"name":"b","ports":"8050-8099"}]"#)
        );
        assert_eq!(super::hosts_array(r#"{"matches":0}"#), None);
    }

    use super::*;

    #[test]
    fn json_file_is_passed_through_or_empty() {
        assert_eq!(file_json(""), "{}");
        assert_eq!(file_json("/nonexistent/capacity.json"), "{}");
        let path = std::env::temp_dir().join(format!("capacity-{}.json", std::process::id()));
        std::fs::write(&path, " {\"games\":[]}\n").unwrap();
        assert_eq!(file_json(path.to_str().unwrap()), "{\"games\":[]}");
        std::fs::write(&path, "not json").unwrap();
        assert_eq!(file_json(path.to_str().unwrap()), "{}");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn minutes_average_or_take_the_maximum() {
        let mut a = [1.0; N];
        let mut b = [3.0; N];
        a[5] = 2.0;
        b[5] = 8.0;
        b[0] = f64::NAN; // a missing reading does not count
        let m = combine(60, &[Point { t: 60, v: a }, Point { t: 70, v: b }]);
        assert_eq!(m.v[0], 1.0);
        assert_eq!(m.v[1], 2.0);
        assert_eq!(m.v[5], 8.0);
    }

    #[test]
    fn history_rolls_minutes_and_survives_a_restart() {
        let path = std::env::temp_dir().join(format!("server-monitor-test-{}.tsv", std::process::id()));
        let path = path.to_str().unwrap().to_string();
        let _ = std::fs::remove_file(&path);
        let base = now_unix() / 60 * 60 - 600;
        let mut h = History::open(&path);
        for i in 0..30 {
            let mut v = [i as f64; N];
            v[6] = f64::NAN;
            h.add(Point { t: base + i * 10, v });
        }
        assert_eq!(h.minutes.len(), 4, "minutes 0..3 closed, minute 4 still open");
        assert_eq!(h.minutes[0].v[0], 2.5);
        assert_eq!(h.minutes[0].v[5], 5.0);
        drop(h);
        let h = History::open(&path);
        assert_eq!(h.minutes.len(), 4);
        assert_eq!(h.minutes[1].v[0], 8.5);
        assert!(h.minutes[1].v[6].is_nan());
        assert_eq!(h.range("24h").len(), 4);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn json_output() {
        assert_eq!(json_number("{\"matches\":3,\"players\":7}", "players"), Some(7.0));
        assert_eq!(num(1.5), "1.5");
        assert_eq!(num(2.0), "2");
        assert_eq!(num(f64::NAN), "null");
        assert_eq!(esc("a\"b\n"), "\"a\\\"b\\u000a\"");
        let pts = [Point { t: 5, v: [1.0; N] }];
        assert!(history_json(&pts).starts_with("{\"t\":[5],\"cpu\":[1]"));
    }

    #[test]
    fn reads_this_host() {
        // Smoke test on Linux: the readings parse.
        if cfg!(target_os = "linux") {
            assert!(cpu_times().is_some());
            assert!(meminfo().0 > 0.0);
        }
    }
}
