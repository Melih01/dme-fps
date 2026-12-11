#!/usr/bin/env bash
# Updates Skirmish on a host that runs several DME games in the older shared layout, without
# changing anything else on it:
#
#   bash deploy/update-shared-host.sh --host root@203.0.113.10 [--site play.example.com]
#
# The shared layout: binaries under /opt/dme, the web client in /opt/dme/web/<instance>, the
# lobby as the systemd unit dme@<instance> (settings in /etc/dme/<instance>.env) and the browser
# gateway as dme-gateway@<instance>, both running as user dme in /var/lib/dme; Caddy serves the
# site from its own file. Use deploy/deploy.sh for a dedicated host instead: on a shared host it
# would install a second lobby, gateway and Caddy site next to the existing ones.
#
# What this script changes (and only this):
#   - /opt/dme/<instance>-server, the lobby binary of this instance (the old one is kept as .bak);
#   - /opt/dme/<instance>-web-gateway, a gateway binary for this instance only, wired in with a
#     systemd drop-in for dme-gateway@<instance>; /opt/dme/web-gateway, which other games'
#     gateways may share, is left alone;
#   - /opt/dme/web/<instance>, the browser client (the old one is kept as <instance>.bak);
#   - restarts dme@<instance> and dme-gateway@<instance>: running matches of this game end,
#     accounts and friends stay (they live in the lobby's account store or dme-api).
# Units' settings, /etc/dme/*.env, Caddy, the firewall, dme-api, the server identity
# (/var/lib/dme/srv.*.der) and other games are not touched. If a service fails to come back, the
# previous binaries and web client are restored automatically.
#
# Options:
#   --host user@host      SSH destination (key login; root or passwordless sudo). Required.
#   --ssh-port 22         SSH port. Extra ssh options: DME_SSH_OPTS="-i ~/.ssh/key".
#   --instance skirmish   Instance name in the shared layout.
#   --site example.com    Fetch https://<site>/ at the end as a check.
#   --dry-run             Check the host's layout and print the plan; change nothing.
#
# The build runs on the host from vendored sources (no access to any git repository needed),
# with the host's rustup (root's ~/.cargo or /opt/rust); rust-toolchain.toml selects the
# toolchain and the WebAssembly target.
set -euo pipefail
cd "$(dirname "$0")/.."
export COPYFILE_DISABLE=1  # no macOS metadata files in archives

HOST="" SSH_PORT="" INSTANCE=skirmish SITE="" DRY_RUN=0
die() { echo "error: $*" >&2; exit 1; }
while [ $# -gt 0 ]; do
  case "$1" in
    --host) HOST="$2"; shift 2 ;;
    --ssh-port) SSH_PORT="$2"; shift 2 ;;
    --instance) INSTANCE="$2"; shift 2 ;;
    --site) SITE="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) sed -n '2,34p' "$0"; exit 0 ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
done
[ -n "$HOST" ] || die "--host user@host is required"
[[ "$INSTANCE" =~ ^[a-z0-9-]+$ ]] || die "invalid instance name '$INSTANCE'"
[ -z "$SITE" ] || [[ "$SITE" =~ ^[A-Za-z0-9.-]+$ ]] || die "invalid site '$SITE'"

SSH=(ssh -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=accept-new)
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

echo "Checking the shared layout on $HOST..."
# shellcheck disable=SC2087 # $INSTANCE is expanded locally on purpose
"${SSH[@]}" $SUDO bash -s <<CHECK || die "$HOST does not have the shared layout for '$INSTANCE'; nothing was changed"
set -e
for unit in dme@$INSTANCE dme-gateway@$INSTANCE; do
  systemctl cat "\$unit" >/dev/null 2>&1 || { echo "  missing unit \$unit" >&2; exit 1; }
done
for path in /opt/dme/$INSTANCE-server /etc/dme/$INSTANCE.env /var/lib/dme/srv.cert.der /opt/dme/web/$INSTANCE; do
  [ -e "\$path" ] || { echo "  missing \$path" >&2; exit 1; }
done
id -u dme >/dev/null 2>&1 || { echo "  missing user dme" >&2; exit 1; }
if [ -f /root/.cargo/env ] || [ -x /opt/rust/cargo/bin/cargo ]; then :; else echo "  no rustup/cargo for root" >&2; exit 1; fi
echo "  dme@$INSTANCE: \$(systemctl is-active dme@$INSTANCE), dme-gateway@$INSTANCE: \$(systemctl is-active dme-gateway@$INSTANCE)"
systemctl cat dme-gateway@$INSTANCE | grep '^ExecStart=' | tail -1 | sed 's/^/  gateway: /'
CHECK

VERSION="$(git rev-parse --short HEAD 2>/dev/null || echo local)-$(date +%s)"
echo "Plan: build $(git rev-parse --short HEAD 2>/dev/null || echo 'local tree') on $HOST, replace the $INSTANCE lobby, gateway and web client, restart dme@$INSTANCE and dme-gateway@$INSTANCE."
[ "$DRY_RUN" = 1 ] && exit 0

# Source + vendored dependencies (as in deploy.sh).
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
"${SSH[@]}" "cat > /tmp/dme-fps-$INSTANCE-src.tar.gz" < "$STAGE/src.tar.gz"

echo "Building and installing on $HOST (the first build takes several minutes)..."
"${SSH[@]}" $SUDO bash -s -- "$INSTANCE" "$VERSION" <<'REMOTE'
set -euo pipefail
INSTANCE=$1 VERSION=$2
step() { echo "  - $*"; }
if [ -f /root/.cargo/env ]; then . /root/.cargo/env
else export RUSTUP_HOME=/opt/rust/rustup CARGO_HOME=/opt/rust/cargo PATH=/opt/rust/cargo/bin:$PATH; fi

BUILD=/root/dme-fps-build
step "building the lobby, gateway and WebAssembly client"
rm -rf "$BUILD/src" && mkdir -p "$BUILD/src"
tar --warning=no-unknown-keyword -xzf "/tmp/dme-fps-$INSTANCE-src.tar.gz" -C "$BUILD/src"
rm -f "/tmp/dme-fps-$INSTANCE-src.tar.gz"
cd "$BUILD/src"
export CARGO_TARGET_DIR="$BUILD/target"
cargo build --release --offline --quiet -p skirmish-server -p web-gateway --bin skirmish-server --bin web-gateway
cargo build --release --offline --quiet -p skirmish-web --target wasm32-unknown-unknown \
  --config 'profile.release.debug=0' --config 'profile.release.strip=true'

step "preparing the browser client"
WEB=/opt/dme/web/$INSTANCE
rm -rf "$WEB.new" && cp -R web "$WEB.new"
cp "$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/skirmish_web.wasm" "$WEB.new/"
# Versioned URLs: a browser or CDN holding old scripts cannot mix them with a new release.
(cd "$WEB.new"
 entries=""
 for f in js/*.js; do entries="$entries, \"./$f\": \"./$f?v=$VERSION\""; done
 sed -i -e "s#href=\"style.css\"#href=\"style.css?v=$VERSION\"#" \
   -e "s#src=\"js/main.js\"#src=\"js/main.js?v=$VERSION\"#" \
   -e "s#\"three/addons/\": \"./vendor/three/addons/\" }#\"three/addons/\": \"./vendor/three/addons/\"$entries }#" index.html
 grep -q "js/main.js?v=$VERSION" index.html || { echo "index.html could not be versioned" >&2; exit 1; })
chown -R root:root "$WEB.new" && chmod -R u=rwX,go=rX "$WEB.new"

SERVER=/opt/dme/$INSTANCE-server
GATEWAY=/opt/dme/$INSTANCE-web-gateway
DROPIN=/etc/systemd/system/dme-gateway@$INSTANCE.service.d
step "backing up the current version (.bak)"
cp -p "$SERVER" "$SERVER.bak"
if [ -f "$GATEWAY" ]; then cp -p "$GATEWAY" "$GATEWAY.bak"; else rm -f "$GATEWAY.bak"; fi
if [ -f "$DROPIN/dme-fps.conf" ]; then cp -p "$DROPIN/dme-fps.conf" "$DROPIN/dme-fps.conf.bak"; else rm -f "$DROPIN/dme-fps.conf.bak"; fi
rm -rf "$WEB.bak" && cp -a "$WEB" "$WEB.bak"

rollback() {
  echo "  - FAILED: restoring the previous version" >&2
  cp -p "$SERVER.bak" "$SERVER"
  if [ -f "$GATEWAY.bak" ]; then cp -p "$GATEWAY.bak" "$GATEWAY"; fi
  if [ -f "$DROPIN/dme-fps.conf.bak" ]; then cp -p "$DROPIN/dme-fps.conf.bak" "$DROPIN/dme-fps.conf"; else rm -f "$DROPIN/dme-fps.conf"; fi
  rm -rf "$WEB.failed"; mv "$WEB" "$WEB.failed" && cp -a "$WEB.bak" "$WEB"
  systemctl daemon-reload
  systemctl restart "dme@$INSTANCE"; sleep 1; systemctl restart "dme-gateway@$INSTANCE"
  exit 1
}

step "installing"
install -m 755 "$CARGO_TARGET_DIR/release/skirmish-server" "$SERVER.new" && mv "$SERVER.new" "$SERVER"
install -m 755 "$CARGO_TARGET_DIR/release/web-gateway" "$GATEWAY.new" && mv "$GATEWAY.new" "$GATEWAY"
# The unit's own ExecStart, with only the program swapped for this instance's gateway.
START="$(systemctl cat "dme-gateway@$INSTANCE" | grep '^ExecStart=' | grep -v '^ExecStart=$' | tail -1)"
case "$START" in
  *web-gateway\ *) ;;
  *) echo "unexpected ExecStart in dme-gateway@$INSTANCE: $START" >&2; rollback ;;
esac
START="$(echo "$START" | sed -E "s#^ExecStart=[^ ]*web-gateway #ExecStart=$GATEWAY #")"
mkdir -p "$DROPIN"
printf '# Written by deploy/update-shared-host.sh (dme-fps): this instance runs its own gateway build.\n[Service]\nExecStart=\n%s\n' "$START" > "$DROPIN/dme-fps.conf"
rm -rf "$WEB.old"; mv "$WEB" "$WEB.old" && mv "$WEB.new" "$WEB" && rm -rf "$WEB.old"
systemctl daemon-reload

step "restarting dme@$INSTANCE and dme-gateway@$INSTANCE"
systemctl restart "dme@$INSTANCE" || rollback
sleep 1
systemctl restart "dme-gateway@$INSTANCE" || rollback
STATUS_PORT="$(grep -o -- '--status-port [0-9]*' "/etc/dme/$INSTANCE.env" | awk '{print $2}' | head -1 || true)"
ok=0
for _ in $(seq 20); do
  sleep 1
  systemctl is-active --quiet "dme@$INSTANCE" && systemctl is-active --quiet "dme-gateway@$INSTANCE" || continue
  if [ -n "$STATUS_PORT" ] && ! curl -fsS "http://127.0.0.1:$STATUS_PORT/status" >/dev/null 2>&1; then continue; fi
  ok=1; break
done
# Still running a few seconds later (not crash-looping)?
sleep 3
systemctl is-active --quiet "dme@$INSTANCE" && systemctl is-active --quiet "dme-gateway@$INSTANCE" || ok=0
if [ "$ok" != 1 ]; then
  journalctl -u "dme@$INSTANCE" -u "dme-gateway@$INSTANCE" -n 30 --no-pager >&2
  rollback
fi
cmp -s "$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/skirmish_web.wasm" "$WEB/skirmish_web.wasm" \
  || { echo "the installed skirmish_web.wasm differs from the build" >&2; rollback; }
journalctl -u "dme-gateway@$INSTANCE" -n 3 --no-pager -o cat | grep -i 'listening' | tail -1 | sed 's/^/    /'
echo "  - ok (previous version kept as $SERVER.bak and $WEB.bak)"
REMOTE

if [ -n "$SITE" ]; then
  echo "Checking https://$SITE/ ..."
  CODE=000
  for _ in $(seq 15); do
    CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 "https://$SITE/" || true)"
    [ "$CODE" = 200 ] && break
    sleep 2
  done
  [ "$CODE" = 200 ] || die "https://$SITE/ answered HTTP $CODE"
fi
echo "Updated $INSTANCE on $HOST ($VERSION)."
