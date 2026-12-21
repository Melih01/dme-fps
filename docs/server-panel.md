# Server panel

A small page that shows how busy the game host is, to decide when a second server is needed:
host CPU (with a 70% line) and the game server's own CPU, memory, network, disk, players in
matches, running matches, open browser connections, tick p99, and the state, CPU and memory of
the DME services. Charts cover 1 hour (10 s points), 24 hours and 7 days (one-minute points).

The data is collected on the game host by `server-monitor` (`crates/monitor`, standard library
only, read-only). It listens on `127.0.0.1:7790`, so it is never reachable from outside by itself.

## Install the collector

```sh
bash deploy/install-monitor.sh --host root@203.0.113.10 --site play.example.com --no-public
```

This builds the collector on the host and installs `skirmish-monitor.service` (runs as the `dme`
user, or `nobody`). It does not restart the game. Without `--no-public` the script also adds a
password-protected `https://<site>/panel/` to the Caddy site (the password is saved in
`deploy/out/<site>-panel.txt`); running it again with `--no-public` removes that again.

## Open it privately over a VPN (e.g. Tailscale) from another machine

Forward the collector's port to that machine's VPN address with SSH, then open
`http://<vpn-ip>:7790/` from any device on the VPN. Binding to the VPN address (not 0.0.0.0) keeps
it off the local network; the VPN decides who can reach it, so no password is needed.

```sh
ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 \
  -L 100.64.0.10:7790:127.0.0.1:7790 root@203.0.113.10
```

On macOS, keep it running with a LaunchAgent
(`~/Library/LaunchAgents/<name>.plist`, loaded with `launchctl bootstrap gui/$(id -u) <plist>`):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>skirmish-panel-tunnel</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/ssh</string><string>-N</string>
    <string>-o</string><string>BatchMode=yes</string>
    <string>-o</string><string>ExitOnForwardFailure=yes</string>
    <string>-o</string><string>ServerAliveInterval=30</string>
    <string>-L</string><string>100.64.0.10:7790:127.0.0.1:7790</string>
    <string>root@203.0.113.10</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
</dict>
</plist>
```

If the VPN is not up yet when the agent starts, the forward fails and launchd retries it.

## Notes

- The match count needs the engine fix of Melih01/dme#3 (before it, the status page reported 0 or
  less while matches ran).
- The collector keeps its history in `/var/lib/skirmish-monitor/history.tsv`.

## Security counters

The panel's security section counts, per minute for seven days, failed SSH logins (one per
connection; with password login off they cannot get in), packets the firewall dropped (`[UFW
BLOCK]` kernel lines; ufw rate-limits its logging, so these are samples), WebSocket connections the
gateway refused (429 too many per address, 403 foreign origin) and packets the game server
rejected (bad packets, rate limited, bad tickets). It also lists the addresses that tried most,
the user names tried over SSH, the most probed ports and the last successful SSH logins. All of it
is read from the systemd journal (the collector's user is in `systemd-journal`) and rebuilt from it
when the collector starts; the gateway's "refused" lines need a gateway built from this version.

## Several hosts

With the lobby and the matches on different machines, run a collector on each host and forward
each one to its own port on the VPN address (one SSH forward per host). `--hosts "Lobi=7790,Maç=7791"`
on every collector adds buttons that switch between them; each button opens the same address
with that host's port, so the panel's address stays the same.

## Capacity

`--capacity FILE` (default `/etc/dme/capacity.json`) names a JSON file with the limits and the
estimated capacity of each game; the overview page (`/genel`) shows it next to the live numbers.
Start from `deploy/capacity.example.json` and copy it to the host that serves the overview:

```sh
scp deploy/capacity.example.json root@203.0.113.10:/etc/dme/capacity.json
```

The file is read on every request, so editing it needs no restart. Per game it holds the players per
match, the match limit (port range or `--capacity` of the match host), the browser gateway's
`--max-clients`, the names of the lobby and match services, and the estimated players a lobby and a
match host can carry with the basis of each estimate (measured with the game's `*-loadtest` bots).
A game whose matches run elsewhere than on `match_host` (or its lobby than on `lobby_host`) names its own
`match_host` / `lobby_host`. When match hosts report to the lobby, the limit they report is shown instead
of `max_matches`.
Every game runs all its matches on one thread, so a game uses at most one core of the match host.
A game whose matches are spread over several match host processes (one core each) lists them all
in `match_units` (and its `match_players` covers all of them).
Once at least four players are in matches, the page also estimates the capacity from the live CPU
use of the game's match service (`target_cpu_pct`, default 70).

## Player analytics

`/analitik` shows, per database, the registered, new, active and returning players and the finished
matches per day, and for a game with a `<database>_events` table also its usage events. The collector
itself never opens a database: `deploy/panel-analytics.sh` runs every five minutes as the `postgres`
user (read-only sessions) and writes totals, with no names, ids or addresses, to a JSON file that
`--analytics FILE` serves.

```sh
scp deploy/panel-analytics.sh root@203.0.113.10:/opt/dme/
scp deploy/panel-analytics.service deploy/panel-analytics.timer root@203.0.113.10:/etc/systemd/system/
ssh root@203.0.113.10 'chmod 755 /opt/dme/panel-analytics.sh && systemctl daemon-reload && systemctl enable --now panel-analytics.timer'
```

List the databases as `"Name=database"` in `panel-analytics.service`, then add
`--analytics /var/lib/panel-analytics/analytics.json` and an `Analitik=7790/analitik` entry in `--hosts`
to the collector's unit. `deploy/install-monitor.sh` rewrites that unit with its defaults, so these
options (and any other lobbies, units or status pages) must be added again after running it.
