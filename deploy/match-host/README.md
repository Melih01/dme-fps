# Match host (lobby on another machine)

Since engine `d56d9ae` a lobby can hand its matches to match servers on other machines
(see the engine's `docs/server.md`, "Lobby and matches on different machines"). This folder holds
the units of the shared-layout match host (user `dme`, binaries in `/opt/dme`, state in
`/var/lib/dme`) as it runs in production:

- `dme-match@.service`: `<instance>-server --match-host`, settings in `/etc/dme/<instance>-match.env`:
  `LOBBY_CONTROL=<lobby ip>:<cluster port>`, `MATCH_PORTS=8000-8099`, `PUBLIC_IP=<this host>`,
  `NAME=<label>`, `STATUS_PORT=8092`.
- `dme-gateway@.service`: the browser gateway next to the matches, `LOBBY=<lobby ip>:<lobby port>` and
  `LISTEN_PORT` in `/etc/dme/<instance>-gateway.env`; Caddy serves the site and proxies `/ws` to it.

Setup on a new match host:

1. Copy `/var/lib/dme/srv.cert.der` and `srv.key.der` from the lobby host (same identity; the key
   authenticates the host to the lobby and verifies tickets). Owner `dme`, key mode 600.
2. Build `skirmish-server` and `web-gateway` (release) and install them in `/opt/dme`.
3. Install the units and env files, `systemctl enable --now dme-match@skirmish dme-gateway@skirmish`.
4. Firewall: here the match UDP range and 80/443; on the lobby host allow the cluster TCP port and
   the lobby UDP port from this host only.
5. On the lobby host the lobby runs with `--cluster-listen 0.0.0.0:<port>` (and `--local-fallback`
   while migrating). Its `/status` lists the registered hosts under `hosts`.

Drain a host before updating it: `touch /var/lib/dme/skirmish.drain` (no new matches), wait until
its status shows no matches, update, `rm` the file.
