#!/usr/bin/env bash
# Deploys Skirmish to your own Debian or Ubuntu server over SSH: the game server (lobby,
# matchmaking, matches), the web gateway, the browser client behind HTTPS (Caddy), and optionally
# the dme-api backend with PostgreSQL. Safe to re-run: it updates everything in place and keeps the
# server identity, so clients keep trusting the same certificate.
#
#   deploy/deploy.sh --host root@203.0.113.10 [--domain play.example.com] [options]
#
# Options:
#   --host user@host          SSH destination (or a ~/.ssh/config alias). Key-based login; root or
#                             passwordless sudo.
#   --ssh-port 22             SSH port. Extra ssh options can be given in the DME_SSH_OPTS variable.
#   --domain play.example.com Domain for the browser client (its DNS A record must point to the
#                             host). Without it, <ip>.sslip.io is used (a public DNS service that
#                             resolves names containing an IP address), which also gets HTTPS.
#   --http-only               Serve the browser client over plain HTTP on port 80 (no certificate;
#                             for LAN or test machines).
#   --players 4               Players per match.
#   --min-players 2           Start with at least this many after --fill-wait seconds.
#   --fill-wait 8             Seconds to wait for a full match.
#   --port 7777               Lobby UDP port (native Godot clients connect here).
#   --match-ports 7800-7899   UDP port range for matches.
#   --browser-only            Do not open the UDP ports in ufw: only browsers (through the
#                             gateway) can play; native clients cannot.
#   --max-clients 256         Maximum simultaneous browser connections.
#   --max-per-ip 8            Maximum browser connections per client address (0: no limit).
#   --status-port 8090        Metrics endpoint (HTTP, localhost only). Read it over SSH.
#   --with-api                Also install PostgreSQL and dme-api (persistent guest accounts,
#                             friends, match history, leaderboards).
#   --api-domain api.example.com  With --with-api: publish the API over HTTPS on this domain.
#   --dry-run                 Print the plan and exit without touching the host.
#
# Requirements: local git, cargo and ssh; a Debian 12+/Ubuntu 22.04+ host with outbound HTTPS
# (apt, rustup). Everything builds on the host from vendored sources (the host needs no access to
# any git repository); the first build takes 5-15 minutes. Hosts with less than 3 GB RAM get a
# 4 GB swap file. Output: deploy/out/<host>.cert.der, the certificate native clients must embed.
set -euo pipefail
cd "$(dirname "$0")/.."
export COPYFILE_DISABLE=1  # no macOS metadata files in archives

NAME=skirmish
HOST="" SSH_PORT="" DOMAIN="" HTTP_ONLY=0 PORT=7777 MATCH_PORTS=7800-7899 PLAYERS=4 MIN_PLAYERS=2
FILL_WAIT=8 BROWSER_ONLY=0 MAX_CLIENTS=256 MAX_PER_IP=8 STATUS_PORT=8090 WITH_API=0 API_DOMAIN="" DRY_RUN=0

die() { echo "deploy: $*" >&2; exit 1; }
while [ $# -gt 0 ]; do
  case "$1" in
    --host) HOST="$2"; shift 2 ;;
    --ssh-port) SSH_PORT="$2"; shift 2 ;;
    --domain) DOMAIN="$2"; shift 2 ;;
    --http-only) HTTP_ONLY=1; shift ;;
    --players) PLAYERS="$2"; shift 2 ;;
    --min-players) MIN_PLAYERS="$2"; shift 2 ;;
    --fill-wait) FILL_WAIT="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --match-ports) MATCH_PORTS="$2"; shift 2 ;;
    --browser-only) BROWSER_ONLY=1; shift ;;
    --max-clients) MAX_CLIENTS="$2"; shift 2 ;;
    --max-per-ip) MAX_PER_IP="$2"; shift 2 ;;
    --status-port) STATUS_PORT="$2"; shift 2 ;;
    --with-api) WITH_API=1; shift ;;
    --api-domain) API_DOMAIN="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) sed -n '2,36p' "$0"; exit 0 ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
done
[ -n "$HOST" ] || die "--host user@host is required"
[[ "$MATCH_PORTS" =~ ^[0-9]+-[0-9]+$ ]] || die "--match-ports must look like 7800-7899"
[ -z "$API_DOMAIN" ] || [ "$WITH_API" = 1 ] || die "--api-domain requires --with-api"
[ -z "$DOMAIN" ] || [ "$HTTP_ONLY" = 0 ] || die "--domain and --http-only exclude each other"
for n in "$PORT" "$PLAYERS" "$MIN_PLAYERS" "$FILL_WAIT" "$MAX_CLIENTS" "$MAX_PER_IP" "$STATUS_PORT"; do
  [[ "$n" =~ ^[0-9]+$ ]] || die "numeric option expected, got '$n'"
done
[ "$MIN_PLAYERS" -le "$PLAYERS" ] || die "--min-players must not exceed --players"
for d in "$DOMAIN" "$API_DOMAIN"; do
  [ -z "$d" ] || [[ "$d" =~ ^[A-Za-z0-9.-]+$ ]] || die "invalid domain '$d'"
done
ADDRESS="${HOST#*@}"
OUT="deploy/out/$ADDRESS.cert.der"

echo "Deploying $NAME to $HOST"
if [ "$HTTP_ONLY" = 1 ]; then SITE_NOTE="http://<host>/ (no HTTPS)"
else SITE_NOTE="https://${DOMAIN:-<host ip>.sslip.io}/"; fi
echo "  browser      $SITE_NOTE, up to $MAX_CLIENTS connections"
echo "  lobby        udp/$PORT, matches udp/$MATCH_PORTS$([ "$BROWSER_ONLY" = 1 ] && echo ' (not opened: browsers only)')"
echo "  matches      $PLAYERS players, starts with $MIN_PLAYERS after ${FILL_WAIT}s"
[ "$WITH_API" = 1 ] && echo "  backend      PostgreSQL + dme-api${API_DOMAIN:+, https://$API_DOMAIN}"
echo "  certificate  $OUT"
[ "$DRY_RUN" = 1 ] && exit 0

SSH=(ssh -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=accept-new)
[ -n "$SSH_PORT" ] && SSH+=(-p "$SSH_PORT")
# shellcheck disable=SC2206 # intentional word splitting of user-supplied options
[ -n "${DME_SSH_OPTS:-}" ] && SSH+=($DME_SSH_OPTS)
SSH+=("$HOST")
"${SSH[@]}" true 2>/dev/null || die "cannot log in to $HOST with an SSH key. Run: ssh-copy-id $HOST"
SUDO=""
if [ "$("${SSH[@]}" id -u)" != 0 ]; then
  "${SSH[@]}" sudo -n true 2>/dev/null || die "$HOST: the SSH user must be root or have passwordless sudo"
  SUDO="sudo -n"
fi

# Source + vendored dependencies: the host needs no access to the engine repository.
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/src"
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git ls-files -z --cached --others --exclude-standard | tar --null -T - -cf - | tar -xf - -C "$STAGE/src"
else
  tar --exclude=./target --exclude=./deploy/out -cf - . | tar -xf - -C "$STAGE/src"
fi
rm -rf "$STAGE/src/docs" "$STAGE/src/godot"
echo "Vendoring dependencies..."
if ! (cd "$STAGE/src" && cargo vendor --versioned-dirs vendor > "$STAGE/vendor.toml" 2> "$STAGE/vendor.log"); then
  cat "$STAGE/vendor.log" >&2
  die "cargo vendor failed"
fi
grep -q vendored-sources "$STAGE/vendor.toml" || die "cargo vendor printed no source configuration"
mkdir -p "$STAGE/src/.cargo"
{ echo; cat "$STAGE/vendor.toml"; } >> "$STAGE/src/.cargo/config.toml"
tar -czf "$STAGE/src.tar.gz" -C "$STAGE/src" .
echo "Uploading $(du -h "$STAGE/src.tar.gz" | cut -f1)..."
"${SSH[@]}" "cat > /tmp/$NAME-src.tar.gz" < "$STAGE/src.tar.gz"
VERSION="$(git rev-parse --short HEAD 2>/dev/null || echo local)-$(date +%s)"

echo "Building and installing on $HOST (the first build takes several minutes)..."
"${SSH[@]}" $SUDO bash -s -- "$NAME" "$PORT" "$MATCH_PORTS" "$PLAYERS" "$MIN_PLAYERS" "$FILL_WAIT" \
  "$STATUS_PORT" "$WITH_API" "${API_DOMAIN:-none}" "${DOMAIN:-auto}" "$HTTP_ONLY" "$BROWSER_ONLY" \
  "$MAX_CLIENTS" "$VERSION" "$MAX_PER_IP" <<'REMOTE'
set -euo pipefail
NAME=$1 PORT=$2 MATCH_PORTS=$3 PLAYERS=$4 MIN_PLAYERS=$5 FILL_WAIT=$6 STATUS_PORT=$7 WITH_API=$8
API_DOMAIN=$9 DOMAIN=${10} HTTP_ONLY=${11} BROWSER_ONLY=${12} MAX_CLIENTS=${13} VERSION=${14}
MAX_PER_IP=${15}
step() { echo "  - $*"; }
command -v apt-get >/dev/null || { echo "only Debian/Ubuntu hosts are supported" >&2; exit 1; }
export DEBIAN_FRONTEND=noninteractive

step "system packages"
apt-get update -qq
apt-get install -y -qq build-essential pkg-config curl ca-certificates >/dev/null

if [ "$(awk '/MemTotal/ {print $2}' /proc/meminfo)" -lt 3000000 ] && [ -z "$(swapon --show)" ]; then
  step "adding a 4 GB swap file (/swapfile) for the build"
  fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

export RUSTUP_HOME=/opt/rust/rustup CARGO_HOME=/opt/rust/cargo PATH=/opt/rust/cargo/bin:$PATH
if [ ! -x /opt/rust/cargo/bin/rustup ]; then
  step "installing Rust (rustup)"
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y -q --profile minimal --default-toolchain none --no-modify-path
fi

id -u "$NAME" >/dev/null 2>&1 || useradd --system --home-dir "/var/lib/$NAME" --create-home --shell /usr/sbin/nologin "$NAME"
install -d -o "$NAME" -g "$NAME" -m 750 "/var/lib/$NAME" "/var/lib/$NAME/results"
install -d /opt/$NAME/bin /opt/$NAME/build

step "building the server, gateway and WebAssembly client"
rm -rf "/opt/$NAME/build/src" && mkdir -p "/opt/$NAME/build/src"
tar --warning=no-unknown-keyword -xzf "/tmp/$NAME-src.tar.gz" -C "/opt/$NAME/build/src" && rm -f "/tmp/$NAME-src.tar.gz"
cd "/opt/$NAME/build/src"
export CARGO_TARGET_DIR=/opt/$NAME/build/target
BINS=(--bin "$NAME-server" --bin web-gateway)
[ "$WITH_API" = 1 ] && BINS+=(--bin dme-api)
cargo build --release --offline --quiet -p "$NAME-server" -p web-gateway "${BINS[@]}"
cargo build --release --offline --quiet -p skirmish-web --target wasm32-unknown-unknown \
  --config 'profile.release.debug=0' --config 'profile.release.strip=true'
install -m 755 "$CARGO_TARGET_DIR/release/$NAME-server" "$CARGO_TARGET_DIR/release/web-gateway" /opt/$NAME/bin/
[ "$WITH_API" = 1 ] && install -m 755 "$CARGO_TARGET_DIR/release/dme-api" /opt/$NAME/bin/

step "browser client"
rm -rf /opt/$NAME/web.new && cp -R web /opt/$NAME/web.new
cp "$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/skirmish_web.wasm" /opt/$NAME/web.new/
# Versioned URLs: a browser or CDN holding old scripts cannot mix them with a new release.
(cd /opt/$NAME/web.new
 entries=""
 for f in js/*.js; do entries="$entries, \"./$f\": \"./$f?v=$VERSION\""; done
 sed -i -e "s#href=\"style.css\"#href=\"style.css?v=$VERSION\"#" \
   -e "s#src=\"js/main.js\"#src=\"js/main.js?v=$VERSION\"#" \
   -e "s#\"three/addons/\": \"./vendor/three/addons/\" }#\"three/addons/\": \"./vendor/three/addons/\"$entries }#" index.html
 grep -q "js/main.js?v=$VERSION" index.html || echo "    (warning: index.html was not versioned)")
chmod -R a+rX /opt/$NAME/web.new
rm -rf /opt/$NAME/web.old; [ -d /opt/$NAME/web ] && mv /opt/$NAME/web /opt/$NAME/web.old
mv /opt/$NAME/web.new /opt/$NAME/web && rm -rf /opt/$NAME/web.old

ARGS="--lobby --identity /var/lib/$NAME/srv --port $PORT --players $PLAYERS --min-players $MIN_PLAYERS"
ARGS="$ARGS --fill-wait $FILL_WAIT --match-ports $MATCH_PORTS"
ARGS="$ARGS --status-port $STATUS_PORT --metrics-log /var/lib/$NAME/metrics.jsonl --results-dir /var/lib/$NAME/results"
if [ "$WITH_API" = 1 ]; then
  ARGS="$ARGS --accounts-url http://127.0.0.1:8082 --results-url http://127.0.0.1:8082/internal/matches?server=main"

  step "PostgreSQL and dme-api"
  apt-get install -y -qq postgresql >/dev/null
  systemctl enable --now postgresql >/dev/null 2>&1
  runuser -u postgres -- psql -tAc "SELECT 1 FROM pg_roles WHERE rolname='$NAME'" | grep -q 1 \
    || runuser -u postgres -- createuser "$NAME"
  runuser -u postgres -- psql -tAc "SELECT 1 FROM pg_database WHERE datname='$NAME'" | grep -q 1 \
    || runuser -u postgres -- createdb -O "$NAME" "$NAME"

  cat > "/etc/systemd/system/$NAME-api.service" <<UNIT
[Unit]
Description=$NAME backend (dme-api)
After=network-online.target postgresql.service
Wants=network-online.target postgresql.service

[Service]
User=$NAME
WorkingDirectory=/var/lib/$NAME
Environment=DATABASE_URL=postgres://$NAME@localhost/$NAME?host=/var/run/postgresql
# The game server creates its identity key on first start; results are verified with it.
ExecStartPre=/usr/bin/timeout 60 /bin/sh -c 'until [ -f /var/lib/$NAME/srv.key.der ]; do sleep 1; done'
ExecStart=/opt/$NAME/bin/dme-api serve --listen 127.0.0.1:8081 --internal 127.0.0.1:8082 --server main:$NAME=/var/lib/$NAME/srv
Restart=always
RestartSec=2
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=/var/lib/$NAME

[Install]
WantedBy=multi-user.target
UNIT
fi

cat > "/etc/systemd/system/$NAME-server.service" <<UNIT
[Unit]
Description=$NAME game server
After=network-online.target
Wants=network-online.target

[Service]
User=$NAME
WorkingDirectory=/var/lib/$NAME
ExecStart=/opt/$NAME/bin/$NAME-server $ARGS
Restart=always
RestartSec=2
LimitNOFILE=65536
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=/var/lib/$NAME

[Install]
WantedBy=multi-user.target
UNIT

cat > "/etc/systemd/system/$NAME-gateway.service" <<UNIT
[Unit]
Description=$NAME web gateway (browser clients)
After=network-online.target $NAME-server.service
Wants=network-online.target

[Service]
User=$NAME
WorkingDirectory=/var/lib/$NAME
ExecStartPre=/usr/bin/timeout 60 /bin/sh -c 'until [ -f /var/lib/$NAME/srv.cert.der ]; do sleep 1; done'
ExecStart=/opt/$NAME/bin/web-gateway --cert /var/lib/$NAME/srv.cert.der --lobby 127.0.0.1:$PORT --listen 127.0.0.1:7781 --max-clients $MAX_CLIENTS --max-per-ip $MAX_PER_IP
Restart=always
RestartSec=2
LimitNOFILE=65536
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT

step "starting services"
systemctl daemon-reload
systemctl enable "$NAME-server" "$NAME-gateway" >/dev/null 2>&1
systemctl restart "$NAME-server"
systemctl restart "$NAME-gateway"
if [ "$WITH_API" = 1 ]; then
  systemctl enable "$NAME-api" >/dev/null 2>&1
  systemctl restart "$NAME-api"
fi

if [ "$HTTP_ONLY" = 1 ]; then
  SITE="http://"
  SITE_URL="http://$(hostname -I | awk '{print $1}')/"  # informational; the local side prints the SSH address
else
  if [ "$DOMAIN" = auto ]; then
    IP="$(curl -4fsS --max-time 10 https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}')"
    DOMAIN="$(echo "$IP" | tr . -).sslip.io"
  fi
  SITE="$DOMAIN"
  SITE_URL="https://$DOMAIN/"
fi
echo "$SITE_URL" > /var/lib/$NAME/site-url

step "web server (Caddy)"
if ! command -v caddy >/dev/null; then
  apt-get install -y -qq caddy >/dev/null || {
    echo "caddy is not in this distribution's repositories; install it (https://caddyserver.com/docs/install) and re-run" >&2
    exit 1
  }
fi
mkdir -p /etc/caddy/conf.d
grep -q '^import /etc/caddy/conf.d/\*' /etc/caddy/Caddyfile 2>/dev/null \
  || echo 'import /etc/caddy/conf.d/*' >> /etc/caddy/Caddyfile
# The distribution's default site also listens on :80 and would clash with an http-only site.
if [ "$HTTP_ONLY" = 1 ] && grep -q '^:80' /etc/caddy/Caddyfile; then
  cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.orig
  sed -i '/^:80 {/,/^}/d' /etc/caddy/Caddyfile
fi
# The server panel of deploy/install-monitor.sh, if installed, stays in the site.
PANEL_IMPORT=""
[ -f "/etc/caddy/$NAME-panel.inc" ] && PANEL_IMPORT="	import /etc/caddy/$NAME-panel.inc"
{
  cat <<CADDY
# Written by deploy/deploy.sh; changes are overwritten on the next deploy.
$SITE {
$PANEL_IMPORT
	# wasm is not compressed by default; the core shrinks from ~3 MB to ~1 MB.
	encode {
		gzip
		match {
			header Content-Type text/*
			header Content-Type application/json*
			header Content-Type application/javascript*
			header Content-Type application/wasm*
		}
	}
	root * /opt/$NAME/web
	# Revalidated on every load (ETag), so an update never mixes old and new files.
	header Cache-Control "no-cache"
	@ws path /ws
	reverse_proxy @ws 127.0.0.1:7781
	file_server
}
CADDY
  if [ "$API_DOMAIN" != none ]; then
    cat <<CADDY

$API_DOMAIN {
	reverse_proxy 127.0.0.1:8081 {
		header_up X-Real-IP {remote_host}
	}
}
CADDY
  fi
} > "/etc/caddy/conf.d/$NAME.caddy"
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 \
  || { caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1 | tail -5; exit 1; }
systemctl enable caddy >/dev/null 2>&1
systemctl reload caddy 2>/dev/null || systemctl restart caddy

if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
  step "firewall (ufw)"
  ufw allow 80/tcp >/dev/null
  ufw allow 443/tcp >/dev/null
  if [ "$BROWSER_ONLY" = 0 ]; then
    ufw allow "$PORT/udp" >/dev/null
    ufw allow "${MATCH_PORTS/-/:}/udp" >/dev/null
  fi
fi

step "health check"
for i in $(seq 30); do
  [ -f "/var/lib/$NAME/srv.cert.der" ] && curl -fsS "http://127.0.0.1:$STATUS_PORT/status" >/dev/null 2>&1 && break
  sleep 1
done
for unit in "$NAME-server" "$NAME-gateway" caddy; do
  systemctl is-active --quiet "$unit" || { journalctl -u "$unit" -n 30 --no-pager; exit 1; }
done
if [ "$WITH_API" = 1 ]; then
  for i in $(seq 30); do curl -fsS http://127.0.0.1:8081/health >/dev/null 2>&1 && break; sleep 1; done
  curl -fsS http://127.0.0.1:8081/health >/dev/null || { journalctl -u "$NAME-api" -n 30 --no-pager; exit 1; }
fi
cmp -s "$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/skirmish_web.wasm" /opt/$NAME/web/skirmish_web.wasm \
  || { echo "the installed skirmish_web.wasm differs from the build" >&2; exit 1; }
echo "  - ok"
REMOTE

mkdir -p deploy/out
"${SSH[@]}" $SUDO cat "/var/lib/$NAME/srv.cert.der" > "$OUT"
[ -s "$OUT" ] || die "could not download the server certificate"
if [ "$HTTP_ONLY" = 1 ]; then SITE_URL="http://$ADDRESS/"
else SITE_URL="$("${SSH[@]}" $SUDO cat "/var/lib/$NAME/site-url")"; fi

echo "Checking $SITE_URL ..."
CODE=000
for _ in $(seq 30); do
  CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 "$SITE_URL" || true)"
  [ "$CODE" = 200 ] && break
  sleep 2
done
[ "$CODE" = 200 ] || echo "  warning: $SITE_URL answered HTTP $CODE from here. If HTTPS, the certificate may still be pending (check the DNS record and: journalctl -u caddy); also check that tcp/80 and tcp/443 are open in your cloud firewall."

SSH_HINT="ssh ${SSH_PORT:+-p $SSH_PORT }$HOST"
cat <<DONE

Deployed $NAME to $HOST.
  Play         $SITE_URL
  Native       lobby $ADDRESS:$PORT (UDP/QUIC); certificate $OUT
               Godot: copy it to godot/server.cert.der and write "$ADDRESS:$PORT" to godot/server.addr.
  Firewall     open tcp/80 and tcp/443$([ "$BROWSER_ONLY" = 0 ] && echo ", udp/$PORT and udp/$MATCH_PORTS") in any cloud firewall.
  Status       $SSH_HINT curl -s 127.0.0.1:$STATUS_PORT/status
  Logs         $SSH_HINT journalctl -u $NAME-server -u $NAME-gateway -f
DONE
[ "$WITH_API" = 1 ] && echo "  API          ${API_DOMAIN:+https://$API_DOMAIN }(local: 127.0.0.1:8081 on the host; logs: journalctl -u $NAME-api)"
exit 0
