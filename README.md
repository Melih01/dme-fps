# Skirmish: a multiplayer FPS built on DME

A fast first-person deathmatch for 2-4 players that runs **in the browser** and as a **native
Godot 4 game**, both in the same matches. It is a complete example of what you can build with
[DME](https://github.com/Melih01/dme), a deterministic, server-authoritative rollback netcode
engine written in Rust.

**Play it now in your browser: <https://fps.melihpampal.com>.** No install needed; open it in two
windows (or send the link to a friend) and press **Quick match**. The demo server is in Istanbul,
so players far from Turkey may see higher ping and more noticeable corrections.

| In the browser | Godot client |
|---|---|
| ![Browser client](docs/skirmish-web.png) | ![Godot client](docs/skirmish-fight.png) |

| Rooms and friends | Touch controls |
|---|---|
| ![Menu](docs/skirmish-web-menu.png) | ![Phone layout](docs/skirmish-web-touch.png) |

## What this shows about DME

- **One set of rules, every platform.** The game rules ([crates/skirmish](crates/skirmish/src/lib.rs),
  ~1000 lines of plain Rust) run on the server, in the Godot client and in the browser as
  WebAssembly. The simulation is bit-identical everywhere: clients compare state checksums with
  the server and report zero desyncs, even between a native server and a wasm client.
- **Rollback netcode with hitscan weapons.** Clients send only their inputs (8 bytes per tick).
  Movement and shooting are predicted locally and corrected by rolling back when the server's
  confirmed inputs differ. Shots are resolved against positions at the start of the tick, so
  everybody agrees on every hit.
- **Real physics, deterministically.** Players are kinematic capsules moving through a Rapier 3D
  level (crates, containers, ramps); bullets ray-cast against level geometry and head/body/leg
  hit spheres.
- **The platform around a game.** Guest accounts, friends, rooms with invites, quick
  matchmaking, signed match results, and an optional PostgreSQL backend come from the engine.
- **Browsers on a UDP/QUIC engine.** Browsers cannot speak QUIC to game servers, so
  [web-gateway](crates/web-gateway/src/main.rs) relays each browser's WebSocket to the lobby and
  match servers. It never looks inside match packets and works for any DME game.
- **Built to ship.** One script runs everything locally; another deploys it to your own server
  with HTTPS.

## Play it locally

Requirements: [Rust](https://rustup.rs) and git. Python 3 only if you edit the map.

```sh
git clone https://github.com/Melih01/dme-fps && cd dme-fps
scripts/run-local.sh --bots 1
```

On Windows, double-click `Skirmish.cmd` instead: it runs the same script with one bot and opens the
browser when the client is ready.

Open <http://127.0.0.1:8080>, pick a name and press **Quick match**. The bot joins you after a few
seconds. For a real match, open a second browser window (or a private window: each one is a
separate guest account) and queue in both. `--lan` lets phones and other computers on your network
join; `--help` lists all options.

The first run builds the server, the gateway and the WebAssembly core, which takes a few minutes.

### Godot client

Install [Godot 4.5+](https://godotengine.org/download), then:

```sh
scripts/build-godot.sh          # builds the extension into godot/bin
godot --path godot              # with scripts/run-local.sh running: joins your local server
godot --path godot -- --offline 1   # no server: walk around the map alone
```

`run-local.sh` writes `godot/server.addr` and `godot/server.cert.der`, which the Godot client uses
to find and trust your local server. Godot and browser players meet in the same matches.

## Deploy to your own server

Any Debian 12+ or Ubuntu 22.04+ VPS with SSH key access works (1 vCPU and 1 GB RAM are enough for
a few matches; the first build adds swap automatically):

```sh
deploy/deploy.sh --host root@203.0.113.10 --domain play.example.com
```

The script builds everything on the server from vendored sources, installs the game server and
gateway as hardened systemd services, serves the browser client over HTTPS with Caddy and prints
the URL. Without `--domain` it uses `<server-ip>.sslip.io`, which also gets a certificate. Open
tcp/80 and tcp/443 (plus udp/7777 and udp/7800-7899 for Godot clients) in your provider's
firewall. Re-running updates in place. Details and options: [docs/deploy.md](docs/deploy.md).

With [Claude Code](https://claude.com/claude-code) or Codex, a single prompt is enough; the
project's `deploy` skill runs the tests, the script and a health check:

```sh
claude -p "Deploy to root@203.0.113.10 with the domain play.example.com" --allowedTools "Bash,Read,Skill,mcp__dme__dme_server_status"
codex exec --sandbox danger-full-access "Deploy to root@203.0.113.10 with the domain play.example.com"
```

## Repository layout

| Path | What |
|---|---|
| [crates/skirmish](crates/skirmish) | Game rules: movement, weapons, damage, respawns, rounds, and their tests |
| [crates/skirmish/level](crates/skirmish/level) | `make_level.py`, the single source of the map (collision, spawns, visuals) |
| [crates/server](crates/server) | Server, bot, load test and backend binaries (one line each on top of DME) |
| [crates/web-gateway](crates/web-gateway) | WebSocket-to-QUIC relay for browsers; also serves `web/` locally |
| [crates/skirmish-web](crates/skirmish-web) | Browser core: rules + prediction + rollback compiled to WebAssembly |
| [crates/godot](crates/godot), [godot/](godot) | Godot 4 extension and project |
| [web/](web) | Browser client: Three.js renderer, HUD, menus, touch controls, procedural audio |
| [scripts/](scripts) | `run-local.sh`, build scripts, end-to-end tests |
| [deploy/](deploy) | `deploy.sh` for your own server |

How the pieces fit together: [docs/architecture.md](docs/architecture.md). Rules and controls:
[docs/game.md](docs/game.md).

## Tests

```sh
cargo test --release
```

The rules tests cover movement, jumping, both weapons, headshots, walls stopping bullets, spawn
protection, respawning, the end of a round, save/load determinism and two 40,000-tick stress
matches. `scripts/test-skirmish-web.mjs` plays two headless WebAssembly clients against each
other through the gateway, and `scripts/test-skirmish-browser.mjs` does the same with two real
headless Chrome pages.

## Working on it with AI agents

`AGENTS.md` (Codex) and `CLAUDE.md` (Claude Code) describe the layout, commands and determinism
rules. `.mcp.json` and `.codex/config.toml` configure the [DME MCP server](https://github.com/Melih01/dme/blob/main/docs/ai-agents.md)
(engine docs, live server status), Context7 and GitHub.

## Status

- Tested: rules tests, local play in the browser against bots, wasm clients against native bots,
  and a deployment to a fresh Debian 12 host.
- Not yet tuned by real playtesting: movement speeds, recoil and mouse sensitivity were chosen by
  design.
- The touch layout has only been tried in a phone-sized browser window, not on real phones.
- The browser client has no global illumination, screen-space reflections or volumetric fog
  (the Godot client does); it uses a baked environment map, contact shadows and dust particles
  instead.
- Match packets between browser and gateway travel over TCP (WebSocket), so packet loss causes
  longer hitches than in the native client.
