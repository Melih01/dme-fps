#!/usr/bin/env bash
# Installs the server panel: a password-protected page at https://<site>/panel/ that shows the
# host's CPU, memory, network and disk, the game server's matches, players and tick times, open
# browser connections and the state of the DME services, with up to seven days of history.
#
#   bash deploy/install-monitor.sh --host root@203.0.113.10 --site play.example.com
#
# Works with both layouts (deploy/deploy.sh and the older shared layout that
# deploy/update-shared-host.sh updates). It does NOT restart the game: running matches go on.
#
# With --no-public the collector is installed but Caddy is not touched (and an earlier /panel/ is
# removed): reach it privately instead, e.g. from another machine on a VPN with
#   ssh -N -L <vpn-ip>:7790:127.0.0.1:7790 root@203.0.113.10
# and open http://<vpn-ip>:7790/ (docs/server-panel.md).
#
# What it changes on the host (and only this):
#   - /opt/dme/<instance>-monitor, the collector (crates/monitor), built on the host;
#   - /etc/systemd/system/<instance>-monitor.service, which runs it as the unprivileged
#     dme user (or nobody) listening on 127.0.0.1 only, history in /var/lib/<instance>-monitor;
#     it may read the system journal (group systemd-journal) for the security counters;
#   - /etc/caddy/<instance>-panel.inc (password + proxy to the collector) and one `import` line
#     for it inside the site's block in the Caddy file that serves <site>; Caddy is reloaded
#     (not restarted) after `caddy validate`, and the old site file is restored if that fails.
#
# The password: PANEL_PASSWORD=... in the environment, otherwise the one saved by an earlier run in
# deploy/out/<site>-panel.txt, otherwise a new random one written there (git ignores deploy/out).
# The password is never put on a command line on either machine.
#
# Options:
#   --host user@host     SSH destination (key login; root or passwordless sudo). Required.
#   --site example.com   Domain whose Caddy site gets the panel. Required.
#   --ssh-port 22        SSH port. Extra ssh options: DME_SSH_OPTS="-i ~/.ssh/key".
#   --instance skirmish  Instance name (unit dme@<instance> or skirmish-server, env file).
#   --user panel         User name for the panel login.
#   --port 7790          Local port of the collector.
#   --no-public          No /panel/ in Caddy (removes an earlier one); the collector only.
#   --dry-run            Check the host and print the plan; change nothing.
set -euo pipefail
cd "$(dirname "$0")/.."
export COPYFILE_DISABLE=1

HOST="" SITE="" SSH_PORT="" INSTANCE=skirmish PANEL_USER=panel PORT=7790 DRY_RUN=0 PUBLIC=1
die() { echo "error: $*" >&2; exit 1; }
while [ $# -gt 0 ]; do
  case "$1" in
    --host) HOST="$2"; shift 2 ;;
    --site) SITE="$2"; shift 2 ;;
    --ssh-port) SSH_PORT="$2"; shift 2 ;;
    --instance) INSTANCE="$2"; shift 2 ;;
    --user) PANEL_USER="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --no-public) PUBLIC=0; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) sed -n '2,40p' "$0"; exit 0 ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
done
[ -n "$HOST" ] || die "--host user@host is required"
[[ "$SITE" =~ ^[A-Za-z0-9.-]+$ ]] || die "--site example.com is required"
[[ "$INSTANCE" =~ ^[a-z0-9-]+$ ]] || die "invalid instance name '$INSTANCE'"
[[ "$PANEL_USER" =~ ^[A-Za-z0-9_-]+$ ]] || die "invalid user name '$PANEL_USER'"
[[ "$PORT" =~ ^[0-9]+$ ]] || die "invalid port '$PORT'"

SSH=(ssh -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 -o StrictHostKeyChecking=accept-new)
[ -n "$SSH_PORT" ] && SSH+=(-p "$SSH_PORT")
# shellcheck disable=SC2206 # intentional word splitting of user-supplied options
[ -n "${DME_SSH_OPTS:-}" ] && SSH+=($DME_SSH_OPTS)
SSH+=("$HOST")
"${SSH[@]}" true 2>/dev/null || die "cannot log in to $HOST with an SSH key"
SUDO=""
if [ "$("${SSH[@]}" id -u)" != 0 ]; then
  "${SSH[@]}" sudo -n true 2>/dev/null || die "$HOST: the SSH user must be root or have passwordless sudo"
  SUDO="sudo -n"
fi

# Password (kept on this machine only in deploy/out, mode 600).
PW_FILE="deploy/out/$SITE-panel.txt"
if [ -n "${PANEL_PASSWORD:-}" ]; then PW="$PANEL_PASSWORD"
elif [ -f "$PW_FILE" ]; then PW="$(sed -n 's/^password: //p' "$PW_FILE" | head -1)"
else PW=""; fi
NEW_PW=0
if [ -z "$PW" ]; then
  PW="$(LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 20 || true)"
  [ ${#PW} = 20 ] || die "could not generate a password"
  NEW_PW=1
fi
[[ "$PW" =~ ^[[:print:]]+$ ]] && [ ${#PW} -ge 10 ] || die "the panel password must be at least 10 printable characters"

# Saved before anything changes on the host, so a failed run never leaves an unknown password.
if [ "$NEW_PW" = 1 ] && [ "$DRY_RUN" = 0 ] && [ "$PUBLIC" = 1 ]; then
  mkdir -p deploy/out
  (umask 077; printf 'url: https://%s/panel/\nuser: %s\npassword: %s\n' "$SITE" "$PANEL_USER" "$PW" > "$PW_FILE")
fi

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/src/crates"
cp -R crates/monitor "$STAGE/src/crates/monitor"
rm -rf "$STAGE/src/crates/monitor/target"
cp rust-toolchain.toml "$STAGE/src/crates/monitor/"
tar -czf "$STAGE/monitor.tar.gz" -C "$STAGE/src/crates" monitor

# Everything the remote part needs, on its standard input: settings, then the script.
{
  printf 'INSTANCE=%q SITE=%q PANEL_USER=%q PORT=%q DRY_RUN=%q PUBLIC=%q\n' "$INSTANCE" "$SITE" "$PANEL_USER" "$PORT" "$DRY_RUN" "$PUBLIC"
  printf 'PW=%q\n' "$PW"
  printf 'SRC_B64=%q\n' "$(base64 < "$STAGE/monitor.tar.gz" | tr -d '\n')"
  cat <<'REMOTE'
set -euo pipefail
step() { echo "  - $*"; }
fail() { echo "error: $*" >&2; exit 1; }

echo "Checking $(hostname)..."
command -v caddy >/dev/null || fail "caddy is not installed"
command -v systemctl >/dev/null || fail "systemd is required"
# The Caddy file that serves $SITE (the site's own file, or the main Caddyfile).
CADDY_MAIN="$(systemctl cat caddy 2>/dev/null | grep -o -- '--config [^ ]*' | tail -1 | awk '{print $2}')"
CADDY_MAIN="${CADDY_MAIN:-/etc/caddy/Caddyfile}"
SITE_RE="$(printf '%s' "$SITE" | sed 's/[.]/[.]/g')"
SITE_FILE=""
for f in "/etc/caddy/$INSTANCE.caddy" /etc/caddy/*.caddy /etc/caddy/sites/* /etc/caddy/conf.d/* "$CADDY_MAIN"; do
  [ -f "$f" ] || continue
  if grep -Eq "^[[:space:]]*(https?://)?$SITE_RE([[:space:]]|,|:443|\{|$)" "$f"; then SITE_FILE="$f"; break; fi
done
[ -n "$SITE_FILE" ] || fail "no Caddy site block for $SITE found under /etc/caddy"
echo "  Caddy site: $SITE_FILE"

# The game server's status page and the browser gateway's port.
UNITS_TEXT="$(systemctl cat "dme@$INSTANCE" "dme-gateway@$INSTANCE" skirmish-server skirmish-gateway web-gateway 2>/dev/null || true)"
ENV_TEXT="$(cat "/etc/dme/$INSTANCE.env" /etc/skirmish/*.env /etc/default/skirmish* 2>/dev/null || true)"
STATUS_PORT="$(printf '%s\n%s\n' "$UNITS_TEXT" "$ENV_TEXT" | grep -o -- '--status-port[ =][0-9]*' | grep -o '[0-9]*$' | head -1 || true)"
# The gateway's port: what its running process listens on, else its --listen option.
GW_PORT=""
for unit in "dme-gateway@$INSTANCE" "$INSTANCE-gateway"; do
  PID="$(systemctl show -p MainPID --value "$unit" 2>/dev/null || true)"
  if [ -n "$PID" ] && [ "$PID" != 0 ] && command -v ss >/dev/null; then
    GW_PORT="$(ss -Hltnp 2>/dev/null | grep "pid=$PID," | awk '{print $4}' | grep -o '[0-9]*$' | head -1 || true)"
  fi
  [ -n "$GW_PORT" ] && break
done
if [ -z "$GW_PORT" ]; then
  GW_PORT="$(systemctl cat "dme-gateway@$INSTANCE" "$INSTANCE-gateway" 2>/dev/null | grep '^ExecStart=' | grep -o -- '--listen[ =][^ ]*:[0-9]*' | grep -o '[0-9]*$' | tail -1 || true)"
fi
if [ -n "$STATUS_PORT" ] && curl -fsS -m 3 "http://127.0.0.1:$STATUS_PORT/status" >/dev/null 2>&1; then
  echo "  game status page: 127.0.0.1:$STATUS_PORT"
else
  echo "  warning: no reachable game status page (--status-port); the panel will show the host only" >&2
fi
echo "  browser gateway port: ${GW_PORT:-unknown}"
if ss -Hltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]$PORT\$" && ! systemctl is-active --quiet "$INSTANCE-monitor"; then
  fail "port $PORT is already in use (choose another with --port)"
fi
# "v2.10.2 h1:..." from caddyserver.com builds, "2.6.2" from Debian's package.
CADDY_VERSION="$(caddy version 2>/dev/null | grep -oE '^v?2\.[0-9]+' | head -1 | cut -d. -f2 || true)"
AUTH=basic_auth; [ "${CADDY_VERSION:-0}" -lt 8 ] && AUTH=basicauth
if [ "$PUBLIC" = 1 ]; then
  echo "Plan: build the collector, run $INSTANCE-monitor on 127.0.0.1:$PORT, serve https://$SITE/panel/ behind a password (user $PANEL_USER)."
else
  echo "Plan: build the collector, run $INSTANCE-monitor on 127.0.0.1:$PORT only; no /panel/ in Caddy."
fi
[ "$DRY_RUN" = 1 ] && exit 0

if [ -f /root/.cargo/env ]; then . /root/.cargo/env
elif [ -x /opt/rust/cargo/bin/cargo ]; then export RUSTUP_HOME=/opt/rust/rustup CARGO_HOME=/opt/rust/cargo PATH=/opt/rust/cargo/bin:$PATH
else fail "no rustup/cargo for root"; fi
step "building the collector"
BUILD="/root/$INSTANCE-monitor-build"
rm -rf "$BUILD" && mkdir -p "$BUILD"
printf '%s' "$SRC_B64" | base64 -d | tar -xzf - -C "$BUILD"
(cd "$BUILD/monitor" && CARGO_TARGET_DIR="$BUILD/target" cargo build --release --offline --quiet)
install -m 755 "$BUILD/target/release/server-monitor" "/opt/dme/$INSTANCE-monitor.new" 2>/dev/null \
  || { mkdir -p /opt/dme && install -m 755 "$BUILD/target/release/server-monitor" "/opt/dme/$INSTANCE-monitor.new"; }
mv "/opt/dme/$INSTANCE-monitor.new" "/opt/dme/$INSTANCE-monitor"

step "installing $INSTANCE-monitor.service"
TITLE="$(printf '%s' "$INSTANCE" | sed 's/^./\U&/')"
# A static user: with DynamicUser=yes, systemctl cannot reach systemd over D-Bus (the service list
# would stay empty). The shared layout's dme user, otherwise nobody.
if id -u dme >/dev/null 2>&1; then RUN_AS="User=dme
Group=dme"; else RUN_AS="User=nobody
Group=nogroup"; fi
STATUS_ARG=""; [ -n "$STATUS_PORT" ] && STATUS_ARG="--status http://127.0.0.1:$STATUS_PORT/status"
cat > "/etc/systemd/system/$INSTANCE-monitor.service" <<UNIT
# Written by deploy/install-monitor.sh (dme-fps): data for the server panel. Read-only.
[Unit]
Description=$TITLE server panel collector
After=network.target

[Service]
ExecStart=/opt/dme/$INSTANCE-monitor --listen 127.0.0.1:$PORT $STATUS_ARG --gateway-port ${GW_PORT:-0} --units "dme@*.service dme-gateway@*.service dme-api*.service skirmish*.service caddy.service" --state /var/lib/$INSTANCE-monitor/history.tsv --title $TITLE --gateway-units "dme-gateway@$INSTANCE.service $INSTANCE-gateway.service"
$RUN_AS
# Read access to the system journal: failed SSH logins, firewall drops, refused connections.
SupplementaryGroups=systemd-journal
StateDirectory=$INSTANCE-monitor
Restart=always
RestartSec=5
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
MemoryMax=64M

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --quiet "$INSTANCE-monitor"
systemctl restart "$INSTANCE-monitor"
ok=0
for _ in $(seq 15); do
  sleep 1
  if curl -fsS -m 3 "http://127.0.0.1:$PORT/api/now" >/dev/null 2>&1; then ok=1; break; fi
done
if [ "$ok" != 1 ]; then
  journalctl -u "$INSTANCE-monitor" -n 20 --no-pager >&2
  fail "the collector did not start; Caddy was not changed"
fi

INC="/etc/caddy/$INSTANCE-panel.inc"
if [ "$PUBLIC" = 0 ]; then
  if grep -qF "import $INC" "$SITE_FILE"; then
    step "removing /panel/ from the Caddy site"
    cp -p "$SITE_FILE" "$SITE_FILE.panel.bak"
    grep -vF "import $INC" "$SITE_FILE.panel.bak" > "$SITE_FILE.new" && cat "$SITE_FILE.new" > "$SITE_FILE" && rm -f "$SITE_FILE.new"
    if caddy validate --config "$CADDY_MAIN" --adapter caddyfile >/dev/null 2>&1 && systemctl reload caddy; then rm -f "$INC"
    else cat "$SITE_FILE.panel.bak" > "$SITE_FILE"; fail "caddy validate failed; the site file was restored"; fi
  fi
  echo "  - ok (collector on 127.0.0.1:$PORT only)"
  exit 0
fi
step "adding /panel/ to the Caddy site (password protected)"
HASH="$(printf '%s\n' "$PW" | caddy hash-password 2>/dev/null | tail -1)"
case "$HASH" in \$2*) ;; *) fail "caddy hash-password failed";; esac
INC_OLD=""; [ -f "$INC" ] && INC_OLD="$(cat "$INC")"
cat > "$INC" <<CADDY
# Written by deploy/install-monitor.sh (dme-fps): server panel behind a password.
redir /panel /panel/ 308
handle_path /panel/* {
	$AUTH {
		$PANEL_USER $HASH
	}
	header X-Robots-Tag "noindex, nofollow"
	reverse_proxy 127.0.0.1:$PORT
}
CADDY
chmod 644 "$INC"
cp -p "$SITE_FILE" "$SITE_FILE.panel.bak"
if ! grep -qF "import $INC" "$SITE_FILE"; then
  awk -v re="^[[:space:]]*(https?://)?$SITE_RE([[:space:]]|,|:443|[{]|\$)" -v line="	import $INC" '
    !done && $0 ~ re && $0 ~ /[{][[:space:]]*$/ { print; print line; done = 1; next } { print }
    END { if (!done) exit 3 }' "$SITE_FILE.panel.bak" > "$SITE_FILE.new" \
    || { rm -f "$SITE_FILE.new"; fail "could not find the opening line of the $SITE block in $SITE_FILE; nothing changed in Caddy"; }
  cat "$SITE_FILE.new" > "$SITE_FILE" && rm -f "$SITE_FILE.new"
fi
restore() {
  cat "$SITE_FILE.panel.bak" > "$SITE_FILE"
  if [ -n "$INC_OLD" ]; then printf '%s\n' "$INC_OLD" > "$INC"; else rm -f "$INC"; fi
  fail "$1; the Caddy site file was restored"
}
caddy validate --config "$CADDY_MAIN" --adapter caddyfile >/tmp/caddy-validate.log 2>&1 \
  || { tail -5 /tmp/caddy-validate.log >&2; restore "caddy validate failed"; }
systemctl reload caddy || restore "caddy reload failed"

step "checking https://$SITE/panel/"
code=000
for _ in $(seq 10); do
  code="$(curl -s -o /dev/null -w '%{http_code}' -m 8 --resolve "$SITE:443:127.0.0.1" "https://$SITE/panel/" || true)"
  [ "$code" = 401 ] && break
  sleep 1
done
[ "$code" = 401 ] || echo "  warning: without a password the panel answered HTTP $code (expected 401)" >&2
printf 'user = "%s:%s"\n' "$PANEL_USER" "$PW" > /root/.panel-check.curl && chmod 600 /root/.panel-check.curl
code="$(curl -s -o /dev/null -w '%{http_code}' -m 8 -K /root/.panel-check.curl --resolve "$SITE:443:127.0.0.1" "https://$SITE/panel/api/now" || true)"
rm -f /root/.panel-check.curl
[ "$code" = 200 ] || echo "  warning: with the password the panel answered HTTP $code (expected 200)" >&2
echo "  - ok"
REMOTE
} | "${SSH[@]}" $SUDO bash -s

[ "$DRY_RUN" = 1 ] && exit 0
[ "$PUBLIC" = 0 ] && { echo "Collector installed on $HOST (127.0.0.1:$PORT); reach it through an SSH tunnel."; exit 0; }
echo "Panel: https://$SITE/panel/ (user $PANEL_USER; password in ${PANEL_PASSWORD:+the PANEL_PASSWORD you gave}${PANEL_PASSWORD:-$PW_FILE})."
