//! Attack and probe counters: failed SSH logins, packets the firewall (ufw) dropped, WebSocket
//! connections the browser gateway refused (403 foreign origin, 429 too many per address) and
//! packets the game server rejected. Read from the systemd journal (and the game's status page),
//! kept per minute and per hour for seven days; rebuilt from the journal on start, so nothing is
//! stored on disk.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::io::BufRead;
use std::process::{Command, Stdio};

/// Kinds of events, in this order in every array.
pub const KINDS: [&str; 5] = ["ssh", "firewall", "gateway_429", "gateway_403", "game"];
const SSH: usize = 0;
const FIREWALL: usize = 1;
const GW_429: usize = 2;
const GW_403: usize = 3;
pub const GAME: usize = 4;
const K: usize = KINDS.len();
const KEEP_SECONDS: u64 = 7 * 86_400;

#[derive(Default)]
struct Hour {
    /// (kind, address) -> count.
    sources: HashMap<(usize, String), u32>,
    users: HashMap<String, u32>,
    ports: HashMap<String, u32>,
}

pub struct Login {
    pub t: u64,
    pub user: String,
    pub ip: String,
    pub method: String,
}

#[derive(Default)]
pub struct Security {
    minutes: BTreeMap<u64, [u64; K]>,
    hours: BTreeMap<u64, Hour>,
    logins: VecDeque<Login>,
    /// SSH connections already counted ("ip port"): one failed connection logs several lines.
    seen: HashSet<String>,
    seen_order: VecDeque<String>,
    cursor: String,
    pub journal_ok: bool,
    pub journal_error: String,
}

/// One parsed journal line: unix time, identifier, message.
fn split_line(line: &str) -> Option<(u64, &str, &str)> {
    // short-unix: "1734000000.123456 host ident[pid]: message"
    let (ts, rest) = line.split_once(' ')?;
    let t = ts.split('.').next()?.parse().ok()?;
    let (_host, rest) = rest.split_once(' ')?;
    let (ident, msg) = rest.split_once(": ")?;
    let ident = ident.split('[').next().unwrap_or(ident);
    Some((t, ident, msg))
}

/// The word after `key` in `msg`.
fn word_after<'a>(msg: &'a str, key: &str) -> Option<&'a str> {
    let at = msg.find(key)? + key.len();
    msg[at..].split_whitespace().next()
}

fn is_address(s: &str) -> bool {
    !s.is_empty() && s.len() <= 45 && s.chars().all(|c| c.is_ascii_hexdigit() || c == '.' || c == ':')
}

/// Link-local source addresses (IPv6 fe80::/10, IPv4 169.254.0.0/16).
fn local_noise(src: &str) -> bool {
    let s = src.to_ascii_lowercase();
    s.starts_with("fe8") || s.starts_with("fe9") || s.starts_with("fea") || s.starts_with("feb") || s.starts_with("169.254.")
}

/// A short printable version of untrusted text (user names tried by attackers).
fn clean(s: &str) -> String {
    s.chars().filter(|c| !c.is_control()).take(32).collect()
}

impl Security {
    fn bump(&mut self, t: u64, kind: usize, n: u64) {
        self.minutes.entry(t / 60 * 60).or_insert([0; K])[kind] += n;
    }

    fn hour(&mut self, t: u64) -> &mut Hour {
        self.hours.entry(t / 3600 * 3600).or_default()
    }

    fn source(&mut self, t: u64, kind: usize, ip: &str, n: u32) {
        if is_address(ip) {
            *self.hour(t).sources.entry((kind, ip.to_string())).or_insert(0) += n;
        }
    }

    /// Adds the game server's rejected packets (difference of its counters since the last sample).
    pub fn add_game(&mut self, t: u64, n: u64) {
        if n > 0 {
            self.bump(t, GAME, n);
        }
    }

    /// Game rejections counted so far (moved into the store that replaces this one).
    pub fn take_game(&mut self) -> u64 {
        self.minutes.values().map(|m| m[GAME]).sum()
    }

    pub fn parse(&mut self, line: &str) {
        let Some((t, ident, msg)) = split_line(line) else { return };
        if ident == "kernel" {
            if let Some(at) = msg.find("[UFW BLOCK]") {
                let msg = &msg[at..];
                // Link-local and multicast traffic (router announcements, neighbour discovery on
                // the provider's network) is not an attack and can be half of all drops.
                if word_after(msg, " SRC=").is_some_and(local_noise) || word_after(msg, " DST=").is_some_and(|d| d.starts_with("ff") || d.starts_with("224.") || d == "255.255.255.255") {
                    return;
                }
                self.bump(t, FIREWALL, 1);
                if let Some(src) = word_after(msg, " SRC=") {
                    self.source(t, FIREWALL, src, 1);
                }
                if let (Some(proto), Some(port)) = (word_after(msg, " PROTO="), word_after(msg, " DPT=")) {
                    *self.hour(t).ports.entry(format!("{port}/{}", proto.to_ascii_lowercase())).or_insert(0) += 1;
                }
            }
        } else if ident.starts_with("sshd") {
            self.parse_ssh(t, msg);
        } else if let Some(rest) = msg.strip_prefix("refused ") {
            // Browser gateway: "refused 429 203.0.113.7 (...)" or "refused 12 more in the last minute".
            let mut words = rest.split_whitespace();
            match (words.next(), words.next()) {
                (Some("429"), Some(ip)) => {
                    self.bump(t, GW_429, 1);
                    self.source(t, GW_429, ip, 1);
                }
                (Some("403"), Some(ip)) => {
                    self.bump(t, GW_403, 1);
                    self.source(t, GW_403, ip, 1);
                }
                (Some(n), Some("more")) => {
                    if let Ok(n) = n.parse::<u64>() {
                        self.bump(t, GW_429, n);
                    }
                }
                _ => {}
            }
        }
    }

    fn parse_ssh(&mut self, t: u64, msg: &str) {
        if let Some(rest) = msg.strip_prefix("Accepted ") {
            // "Accepted publickey for root from 203.0.113.7 port 50000 ssh2: ..."
            let method = rest.split_whitespace().next().unwrap_or("").to_string();
            if let (Some(user), Some(ip)) = (word_after(rest, " for "), word_after(rest, " from ")) {
                self.logins.push_back(Login { t, user: clean(user), ip: clean(ip), method: clean(&method) });
                while self.logins.len() > 20 {
                    self.logins.pop_front();
                }
            }
            return;
        }
        // A failed or abandoned login. User and address, by message:
        //   Invalid user admin from 203.0.113.7 port 4242
        //   Failed password for [invalid user] root from 203.0.113.7 port 4242 ssh2
        //   Connection closed by [invalid|authenticating] user root 203.0.113.7 port 4242 [preauth]
        //   Disconnected from [invalid|authenticating] user root 203.0.113.7 port 4242 [preauth]
        //   error: maximum authentication attempts exceeded for root from 203.0.113.7 port 4242 ssh2 [preauth]
        let (user, ip, port) = if let Some(r) = msg.strip_prefix("Invalid user ") {
            let user = r.split(" from ").next().unwrap_or("");
            (user, word_after(r, " from "), word_after(r, " port "))
        } else if let Some(r) = msg.strip_prefix("Failed ").and_then(|r| r.split_once(" for ").map(|x| x.1)) {
            let r = r.strip_prefix("invalid user ").unwrap_or(r);
            (r.split(" from ").next().unwrap_or(""), word_after(r, " from "), word_after(r, " port "))
        } else if let Some(r) = ["Connection closed by ", "Disconnected from "].iter().find_map(|p| msg.strip_prefix(p)) {
            let Some(r) = ["invalid user ", "authenticating user "].iter().find_map(|p| r.strip_prefix(p)) else { return };
            // "<user> <ip> port <n> [preauth]": the user name may be empty or contain spaces.
            let Some(before_port) = r.split(" port ").next() else { return };
            let (user, ip) = before_port.rsplit_once(' ').unwrap_or(("", before_port));
            (user, Some(ip), word_after(r, " port "))
        } else if let Some(r) = msg.strip_prefix("error: maximum authentication attempts exceeded for ") {
            let r = r.strip_prefix("invalid user ").unwrap_or(r);
            (r.split(" from ").next().unwrap_or(""), word_after(r, " from "), word_after(r, " port "))
        } else {
            return;
        };
        let Some(ip) = ip.filter(|ip| is_address(ip)) else { return };
        let key = format!("{ip} {}", port.unwrap_or("?"));
        if port.is_some() {
            if !self.seen.insert(key.clone()) {
                return;
            }
            self.seen_order.push_back(key);
            while self.seen_order.len() > 20_000 {
                if let Some(old) = self.seen_order.pop_front() {
                    self.seen.remove(&old);
                }
            }
        }
        self.bump(t, SSH, 1);
        self.source(t, SSH, ip, 1);
        let user = clean(user);
        if !user.is_empty() {
            *self.hour(t).users.entry(user).or_insert(0) += 1;
        }
    }

    fn prune(&mut self, now: u64) {
        let oldest = now.saturating_sub(KEEP_SECONDS);
        self.minutes = self.minutes.split_off(&(oldest / 60 * 60));
        self.hours = self.hours.split_off(&(oldest / 3600 * 3600));
    }

    /// Reads new journal entries (on the first call: the last seven days). `units` are the
    /// gateway units whose "refused" lines count.
    pub fn read_journal(&mut self, now: u64, units: &[String]) {
        let mut args: Vec<String> = vec!["--no-pager".into(), "-q".into(), "-o".into(), "short-unix".into(), "--show-cursor".into()];
        if self.cursor.is_empty() {
            args.push(format!("--since=@{}", now.saturating_sub(KEEP_SECONDS)));
        } else {
            args.push(format!("--after-cursor={}", self.cursor));
        }
        let mut matches = vec!["SYSLOG_IDENTIFIER=sshd".to_string(), "SYSLOG_IDENTIFIER=sshd-session".into(), "_TRANSPORT=kernel".into()];
        matches.extend(units.iter().map(|u| format!("_SYSTEMD_UNIT={u}")));
        for (i, m) in matches.into_iter().enumerate() {
            if i > 0 {
                args.push("+".into());
            }
            args.push(m);
        }
        let child = Command::new("journalctl").args(&args).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn();
        let mut child = match child {
            Ok(c) => c,
            Err(e) => {
                self.journal_ok = false;
                self.journal_error = format!("journalctl: {e}");
                return;
            }
        };
        if let Some(out) = child.stdout.take() {
            for line in std::io::BufReader::new(out).lines().map_while(Result::ok) {
                if let Some(c) = line.strip_prefix("-- cursor: ") {
                    self.cursor = c.trim().to_string();
                } else {
                    self.parse(&line);
                }
            }
        }
        let mut err = String::new();
        if let Some(mut e) = child.stderr.take() {
            let _ = std::io::Read::read_to_string(&mut e, &mut err);
        }
        let ok = child.wait().map(|s| s.success()).unwrap_or(false);
        // Without read access journalctl still succeeds but warns and shows only the user's own entries.
        self.journal_ok = ok && !err.contains("not seeing messages from other users");
        self.journal_error = if self.journal_ok { String::new() } else { err.lines().next().unwrap_or("journalctl failed").to_string() };
        self.prune(now);
    }

    /// JSON for the panel: counts per bucket over the range, totals, top sources, user names,
    /// ports and the last successful SSH logins.
    pub fn json(&self, now: u64, range: &str, esc: &dyn Fn(&str) -> String) -> String {
        let (span, bucket) = match range {
            "24h" => (86_400, 900),
            "7d" => (7 * 86_400, 7200),
            _ => (3_600, 60),
        };
        let start = (now.saturating_sub(span)) / bucket * bucket;
        let n = ((now - start) / bucket + 1) as usize;
        let mut series = vec![vec![0u64; n]; K];
        let mut totals = [0u64; K];
        for (&t, counts) in self.minutes.range(start..) {
            let i = ((t - start) / bucket) as usize;
            for k in 0..K {
                if i < n {
                    series[k][i] += counts[k];
                }
                totals[k] += counts[k];
            }
        }
        // Top lists from the hours that overlap the range.
        let mut ips: HashMap<&str, [u64; K]> = HashMap::new();
        let mut users: HashMap<&str, u64> = HashMap::new();
        let mut ports: HashMap<&str, u64> = HashMap::new();
        for h in self.hours.range(now.saturating_sub(span) / 3600 * 3600..).map(|x| x.1) {
            for ((k, ip), c) in &h.sources {
                ips.entry(ip).or_insert([0; K])[*k] += *c as u64;
            }
            for (u, c) in &h.users {
                *users.entry(u).or_insert(0) += *c as u64;
            }
            for (p, c) in &h.ports {
                *ports.entry(p).or_insert(0) += *c as u64;
            }
        }
        let mut ips: Vec<(&str, [u64; K])> = ips.into_iter().collect();
        ips.sort_by(|a, b| b.1.iter().sum::<u64>().cmp(&a.1.iter().sum::<u64>()).then(a.0.cmp(b.0)));
        let distinct = ips.len();
        let top = |m: HashMap<&str, u64>| -> String {
            let mut v: Vec<(&str, u64)> = m.into_iter().collect();
            v.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(b.0)));
            v.iter().take(15).map(|(k, c)| format!("[{},{c}]", esc(k))).collect::<Vec<_>>().join(",")
        };
        let arr = |v: &[u64]| v.iter().map(u64::to_string).collect::<Vec<_>>().join(",");
        format!(
            "{{\"journal_ok\":{},\"journal_error\":{},\"bucket\":{bucket},\"t\":[{}],{},\"totals\":{{{}}},\"sources\":{distinct},\"top_ips\":[{}],\"users\":[{}],\"ports\":[{}],\"logins\":[{}]}}",
            self.journal_ok,
            esc(&self.journal_error),
            (0..n).map(|i| (start + i as u64 * bucket).to_string()).collect::<Vec<_>>().join(","),
            KINDS.iter().zip(&series).map(|(k, s)| format!("{}:[{}]", esc(k), arr(s))).collect::<Vec<_>>().join(","),
            KINDS.iter().zip(totals).map(|(k, c)| format!("{}:{c}", esc(k))).collect::<Vec<_>>().join(","),
            ips.iter().take(20).map(|(ip, c)| format!("[{},[{}]]", esc(ip), arr(c))).collect::<Vec<_>>().join(","),
            top(users),
            top(ports),
            self.logins.iter().rev().map(|l| format!("[{},{},{},{}]", l.t, esc(&l.user), esc(&l.ip), esc(&l.method))).collect::<Vec<_>>().join(",")
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn esc(s: &str) -> String {
        format!("\"{s}\"")
    }

    #[test]
    fn counts_ssh_failures_once_per_connection() {
        let mut s = Security::default();
        let t = 1_800_000_000;
        for m in [
            "Invalid user admin from 203.0.113.7 port 4242",
            "Connection closed by invalid user admin 203.0.113.7 port 4242 [preauth]",
            "Connection closed by authenticating user root 198.51.100.2 port 5000 [preauth]",
            "Disconnected from authenticating user root 198.51.100.2 port 5000 [preauth]",
            "Failed password for invalid user oracle from 2001:db8::1 port 22 ssh2",
            "Connection closed by invalid user  192.0.2.9 port 1 [preauth]",
            "Accepted publickey for root from 192.0.2.50 port 6000 ssh2: ED25519 SHA256:x",
            "Received disconnect from 198.51.100.2 port 5000:11: Bye Bye [preauth]",
        ] {
            s.parse(&format!("{t}.5 host sshd[1]: {m}"));
        }
        assert_eq!(s.minutes[&(t / 60 * 60)][SSH], 4);
        assert_eq!(s.logins.len(), 1);
        assert_eq!(s.logins[0].ip, "192.0.2.50");
        let h = &s.hours[&(t / 3600 * 3600)];
        assert_eq!(h.users["admin"], 1);
        assert_eq!(h.users["root"], 1);
        assert_eq!(h.users["oracle"], 1);
        assert_eq!(h.sources[&(SSH, "2001:db8::1".to_string())], 1);
    }

    #[test]
    fn firewall_gateway_and_json() {
        let mut s = Security::default();
        let t = 1_800_000_000;
        s.parse(&format!("{t}.1 host kernel: [12345.6] [UFW BLOCK] IN=eth0 OUT= MAC=aa SRC=203.0.113.9 DST=10.0.0.1 LEN=40 PROTO=TCP SPT=5555 DPT=23 WINDOW=1"));
        s.parse(&format!("{t}.2 host skirmish-web-gateway[9]: refused 429 203.0.113.9 (too many connections)"));
        s.parse(&format!("{t}.3 host skirmish-web-gateway[9]: refused 403 198.51.100.4 (origin)"));
        s.parse(&format!("{t}.4 host skirmish-web-gateway[9]: refused 7 more in the last minute"));
        s.parse(&format!("{t}.5 host kernel: [UFW BLOCK] IN=eth0 OUT= MAC=aa SRC=fe80:0000:0000:0000:0000:0000:0000:0001 DST=ff02:0000:0000:0000:0000:0000:0000:0001 LEN=40 PROTO=UDP SPT=5678 DPT=5678"));
        s.add_game(t, 3);
        let m = s.minutes[&(t / 60 * 60)];
        assert_eq!(m, [0, 1, 8, 1, 3]);
        let j = s.json(t + 30, "1h", &esc);
        assert!(j.contains("\"top_ips\":[[\"203.0.113.9\",[0,1,1,0,0]],[\"198.51.100.4\",[0,0,0,1,0]]]"), "{j}");
        assert!(j.contains("\"ports\":[[\"23/tcp\",1]]"), "{j}");
        assert!(j.contains("\"totals\":{\"ssh\":0,\"firewall\":1,\"gateway_429\":8,\"gateway_403\":1,\"game\":3}"), "{j}");
    }
}
