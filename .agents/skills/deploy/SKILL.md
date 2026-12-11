---
name: deploy
description: Deploy or update Skirmish (game server, browser gateway, web client with HTTPS, optionally the dme-api backend) on a remote Debian/Ubuntu host over SSH, then verify it is healthy. Use when the user asks to deploy, ship, release, update or put the game online.
---

# Deploy Skirmish

1. **Collect parameters** from the user's request. Required: the SSH destination (`user@host`,
   or an alias from `~/.ssh/config`; `--ssh-port` for a non-standard port). If it is missing, ask;
   do not guess.
   Optional: `--domain` (browser client domain; without it `<ip>.sslip.io` is used), `--http-only`
   (no HTTPS, LAN/test), `--players` (default 4), `--min-players` (default 2), `--fill-wait`,
   `--browser-only` (keep the UDP ports closed), `--with-api` (PostgreSQL + dme-api),
   `--api-domain`.

2. **Pre-flight** (stop and report if any fails):
   - `cargo test --release` passes.
   - `ssh -o BatchMode=yes <host> true` works. If not, tell the user to run
     `ssh-copy-id <host>`; never ask for or type a password.
   - With `--domain`, its DNS A record must point to the host (`dig +short <domain>`).

3. **Deploy**: `bash deploy/deploy.sh --host <host> [options]`. If the host already runs DME
   games in the shared layout (units `dme@skirmish`, `dme-gateway@skirmish`, binaries in `/opt/dme`;
   check with `ssh <host> systemctl list-units 'dme*'`), use
   `bash deploy/update-shared-host.sh --host <host> --site <domain>` instead (see docs/deploy.md). Run it in the background or with
   a long timeout: the first build on a fresh host takes 5-15 minutes. Use `--dry-run` first if
   the user asked to preview.

4. **Verify**:
   - The script ends by fetching the site URL; read its summary.
   - Call the `dme_server_status` MCP tool with `ssh` set to the host (`ssh_port` if not 22; or run
     `ssh <host> curl -s 127.0.0.1:8090/status`) and check the JSON.
   - Optionally run a bot from this machine (native path, needs the UDP ports open):
     `cargo run --release --bin skirmish-bot -- --lobby <address>:7777 --cert deploy/out/<address>.cert.der --id 1 --seconds 20`.
   - On failure: `ssh <host> journalctl -u skirmish-server -u skirmish-gateway -u caddy -n 100 --no-pager`
     (and `skirmish-api` with the backend), fix the cause and re-run the script.

5. **Report** to the user: the play URL, the lobby address for native clients and the certificate
   path (`deploy/out/<address>.cert.der`), and which ports the cloud firewall must allow
   (tcp/80, tcp/443, and udp/7777 + udp/7800-7899 unless `--browser-only`).

Rules: re-running is safe; never delete `/var/lib/skirmish/srv.*.der` on the host, never commit
`*.key.der` or `deploy/out/`, never open the status port (8090) to the internet.
