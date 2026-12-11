# Deploying Skirmish to your own server

`deploy/deploy.sh` installs everything on a Debian 12+ or Ubuntu 22.04+ host over SSH:

| Service | What | Listens on |
|---|---|---|
| `skirmish-server` | lobby, matchmaking, matches | udp/7777, udp/7800-7899, status 127.0.0.1:8090 |
| `skirmish-gateway` | browser bridge | 127.0.0.1:7781 |
| `caddy` | web client + HTTPS, `/ws` to the gateway | tcp/80, tcp/443 |
| `skirmish-api` (`--with-api`) | dme-api backend + PostgreSQL | 127.0.0.1:8081/8082 |

## Prerequisites

1. A VPS with a public IPv4 address. 1 vCPU / 1 GB RAM is enough for several matches; the build
   adds a swap file on small hosts.
2. SSH key login as root or a user with passwordless sudo: `ssh-copy-id root@<ip>`.
3. On your machine: git, Rust and ssh (the script vendors dependencies locally, so the server
   needs no git access).
4. Optional: a domain whose A record points to the server.
5. In your provider's firewall (security group): tcp/80, tcp/443, and udp/7777 + udp/7800-7899
   for Godot clients. If `ufw` is active on the host, the script opens these itself.

## Deploy

```sh
deploy/deploy.sh --host root@203.0.113.10 --domain play.example.com
```

The first run takes 5-15 minutes (Rust toolchain and a release build on the host); updates take
about a minute. At the end the script checks the site and prints:

- the play URL,
- the lobby address and `deploy/out/<host>.cert.der` for native clients: copy the certificate to
  `godot/server.cert.der` and write `<host>:7777` to `godot/server.addr` before exporting the
  Godot game,
- status and log commands.

Without `--domain`, the site is `https://<ip with dashes>.sslip.io/` (a public DNS service that
resolves such names to the IP inside them; Caddy gets a certificate for it). `--http-only` serves
plain HTTP on port 80 for LAN or test machines.

## Options

| Option | Default | |
|---|---|---|
| `--players` | 4 | players per match |
| `--min-players` | 2 | start with fewer after `--fill-wait` seconds |
| `--fill-wait` | 8 | seconds to wait for a full match |
| `--port`, `--match-ports` | 7777, 7800-7899 | UDP ports |
| `--browser-only` | off | keep the UDP ports closed in ufw (browsers only) |
| `--max-clients` | 256 | simultaneous browser connections |
| `--max-per-ip` | 8 | browser connections per client address (IPv6: per /64); 0 turns it off |
| `--with-api` | off | PostgreSQL + dme-api: accounts survive restarts, match history, leaderboards |
| `--api-domain` | | publish the API over HTTPS |
| `--ssh-port` | 22 | extra ssh options: `DME_SSH_OPTS="-i ~/.ssh/key"` |
| `--dry-run` | | print the plan only |

The gateway also refuses WebSocket handshakes whose `Origin` names another site (a page elsewhere
cannot open game connections from its visitors' browsers). Clients that send no `Origin`, such as
scripts, are not affected by that check; the per-address limit applies to everyone.

## Hosts that already run other DME games

Some hosts run several DME games in an older shared layout: binaries in `/opt/dme`, units
`dme@<game>` and `dme-gateway@<game>`, settings in `/etc/dme/<game>.env`, a Caddy site in its own
file. `deploy.sh` would install a second lobby, gateway and site next to those and clash with
them (ports, duplicate Caddy site). Update Skirmish there with:

```sh
bash deploy/update-shared-host.sh --host root@203.0.113.10 --site play.example.com [--dry-run]
```

It builds on the host and replaces only Skirmish's lobby binary, its web client and a gateway
binary of its own (wired in with a systemd drop-in, so other games' gateways keep theirs), then
restarts `dme@skirmish` and `dme-gateway@skirmish`. Units' settings, `/etc/dme`, Caddy, the
firewall, dme-api and the server identity are left as they are. If a service does not come back,
the previous version is restored; it also stays on disk as `.bak`.

## Operating

```sh
ssh root@host journalctl -u skirmish-server -u skirmish-gateway -f   # logs
ssh root@host curl -s 127.0.0.1:8090/status                         # live metrics (JSON)
ssh root@host systemctl restart skirmish-server                     # ends running matches
```

Re-running the script updates the binaries and the web client and keeps
`/var/lib/skirmish/srv.key.der`, the server identity. Never delete it: native clients only trust
the certificate that belongs to it. Match replays and signed results are kept in
`/var/lib/skirmish/results`.

## Load testing

From a different machine than the server (bots sharing the server's CPU distort the result):

```sh
ssh -N -L 8090:127.0.0.1:8090 root@host &
cargo run --release --bin skirmish-loadtest -- --lobby <host>:7777 \
  --cert deploy/out/<host>.cert.der --profile basic --status http://127.0.0.1:8090/status
```

Profiles range from `basic` (50 bots, 15 minutes) to `capacity` (1000 bots); the run passes when
CPU, RAM, tick time, packet loss and desync targets hold.
