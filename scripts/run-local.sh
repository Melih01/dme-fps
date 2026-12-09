#!/usr/bin/env bash
# Runs Skirmish on this machine: the game server (lobby, matchmaking, matches) and the web
# gateway, which also serves the browser client. Open the printed URL in two browser windows
# (or tabs on two devices with --lan) and press "Quick match" in both.
#
#   scripts/run-local.sh [options]
#
# Options:
#   --players 4        Players per match.
#   --min-players 2    Start with fewer players after --fill-wait seconds (1: play alone).
#   --fill-wait 8      Seconds to wait for a full match.
#   --bots 0           Also run N bot clients that keep queueing for quick matches (they move
#                      and shoot with scripted inputs; useful to try the game alone). Each bot
#                      plays 2-minute stints and then queues again, so a match it sits in
#                      does not run forever.
#   --web-port 8080    HTTP/WebSocket port of the browser client.
#   --lan              Listen on all interfaces, so phones and other computers on your network
#                      can join (open http://<this machine's LAN IP>:8080).
#   --no-web           Skip the WebAssembly build and the gateway (server only, for Godot clients).
#
# Requirements: Rust (rustup), git. The WebAssembly target is installed on first use.
# State (server identity, guest accounts) is kept in target/local/. Stop with Ctrl+C.
set -euo pipefail
cd "$(dirname "$0")/.."

PLAYERS=4 MIN_PLAYERS=2 FILL_WAIT=8 BOTS=0 WEB_PORT=8080 HOST=127.0.0.1 WEB=1
LOBBY_PORT=7777 MATCH_PORTS=7800-7899
while [ $# -gt 0 ]; do
  case "$1" in
    --players) PLAYERS="$2"; shift 2 ;;
    --min-players) MIN_PLAYERS="$2"; shift 2 ;;
    --fill-wait) FILL_WAIT="$2"; shift 2 ;;
    --bots) BOTS="$2"; shift 2 ;;
    --web-port) WEB_PORT="$2"; shift 2 ;;
    --lan) HOST=0.0.0.0; shift ;;
    --no-web) WEB=0; shift ;;
    -h|--help) sed -n '2,24p' "$0"; exit 0 ;;
    *) echo "unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
done
[ "$MIN_PLAYERS" -le "$PLAYERS" ] || MIN_PLAYERS="$PLAYERS"

# The engine repository may be private; let cargo use the system git (and its credentials).
export CARGO_NET_GIT_FETCH_WITH_CLI=true

if [ "$WEB" = 1 ]; then echo "Building the server, gateway and browser client..."; else echo "Building the server..."; fi
cargo build --release --bin skirmish-server --bin skirmish-bot --bin web-gateway
if [ "$WEB" = 1 ]; then
  bash scripts/build-web.sh >/dev/null
fi

STATE=target/local
mkdir -p "$STATE"
BIN="$PWD/target/release"
PIDS=()
cleanup() {
  trap - INT TERM EXIT
  [ ${#PIDS[@]} -gt 0 ] && kill "${PIDS[@]}" 2>/dev/null || true
  wait 2>/dev/null || true
}
trap cleanup INT TERM EXIT

# The lobby listens on all interfaces; with --lan, clients learn the match address from the
# address they reached the lobby on, so no --public-ip is needed.
(cd "$STATE" && exec "$BIN/skirmish-server" --lobby --identity srv --port "$LOBBY_PORT" \
  --match-ports "$MATCH_PORTS" --players "$PLAYERS" --min-players "$MIN_PLAYERS" \
  --fill-wait "$FILL_WAIT" --status-port 8090 > server.log 2>&1) &
PIDS+=($!)
for _ in $(seq 100); do [ -f "$STATE/srv.cert.der" ] && break; sleep 0.1; done
[ -f "$STATE/srv.cert.der" ] || { echo "the server did not start; see $STATE/server.log" >&2; exit 1; }

# The Godot client reads these two files from its project folder.
cp -f "$STATE/srv.cert.der" godot/server.cert.der
echo "127.0.0.1:$LOBBY_PORT" > godot/server.addr

if [ "$WEB" = 1 ]; then
  "$BIN/web-gateway" --cert "$STATE/srv.cert.der" --lobby "127.0.0.1:$LOBBY_PORT" \
    --listen "$HOST:$WEB_PORT" --web web > "$STATE/gateway.log" 2>&1 &
  PIDS+=($!)
fi

for i in $(seq 1 "$BOTS"); do
  # Each bot plays a 2-minute stint and exits; the loop queues it again.
  (while true; do
    "$BIN/skirmish-bot" --lobby "127.0.0.1:$LOBBY_PORT" --cert "$STATE/srv.cert.der" \
      --id $((1000 + i)) --seconds 120 --queue-seconds 3600 >> "$STATE/bot$i.log" 2>&1 || sleep 2
  done) &
  PIDS+=($!)
done

sleep 1
echo
BOT_NOTE=""; [ "$BOTS" -gt 0 ] && BOT_NOTE=", $BOTS bot(s) queueing"
echo "Skirmish is running ($PLAYERS players per match, starts with $MIN_PLAYERS after ${FILL_WAIT}s$BOT_NOTE)."
if [ "$WEB" = 1 ]; then
  echo "  Browser   http://127.0.0.1:$WEB_PORT/"
  if [ "$HOST" = 0.0.0.0 ]; then
    LAN_IP="$( (ipconfig getifaddr en0 || hostname -I | awk '{print $1}') 2>/dev/null || true)"
    echo "  LAN       http://${LAN_IP:-<LAN IP>}:$WEB_PORT/  (allow ports $WEB_PORT/tcp, $LOBBY_PORT/udp, $MATCH_PORTS/udp in the firewall)"
  fi
fi
echo "  Godot     godot --path godot   (after scripts/build-godot.sh; uses godot/server.addr and godot/server.cert.der)"
echo "  Status    curl -s 127.0.0.1:8090/status"
echo "  Logs      $STATE/*.log"
echo "Press Ctrl+C to stop."
wait
