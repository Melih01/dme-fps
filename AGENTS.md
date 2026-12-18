# Skirmish: agent guide

A first-person deathmatch built on DME (deterministic, server-authoritative rollback netcode,
https://github.com/Melih01/dme). It is a showcase: one set of game rules runs bit-identically on
the server, in a Godot 4 client and in the browser (WebAssembly + Three.js). Read this file before
changing code or deploying.

## Layout

| Path | What |
|---|---|
| `crates/skirmish` | Game rules (`skirmish::Skirmish` implements `sim_core::Game`). Deterministic code only. `view.rs`: what clients draw. |
| `crates/skirmish/level/make_level.py` | Single source of the map: writes the collision level, spawns and `godot/level.json` + `web/level.json`. |
| `crates/server` | One-line binaries: `skirmish-server`, `skirmish-bot`, `skirmish-loadtest`, `dme-api`. |
| `crates/monitor` | `server-monitor`: read-only host + game metrics collector and the server panel page (std only). |
| `crates/web-gateway` | Bridges browsers (WebSocket) to the lobby and match servers (QUIC); can serve `web/` (`--web`). Game-agnostic. |
| `crates/skirmish-web` | Browser core: rules, prediction and rollback compiled to wasm (`scripts/build-web.sh`). |
| `crates/godot` + `godot/` | Godot 4 extension (`SkirmishClient` node) and the Godot project. |
| `web/` | Browser client (Three.js in `web/vendor`, no build tools). |
| `scripts/run-local.sh` | Runs everything locally. |
| `deploy/deploy.sh` | Deploys to a Debian/Ubuntu host over SSH (server, gateway, web client, HTTPS). |
| `deploy/install-monitor.sh` | Installs the server panel collector; optionally a password-protected `https://<site>/panel/` (docs/server-panel.md). |
| `deploy/update-shared-host.sh` | Updates Skirmish on a host that runs other DME games in the older shared layout. |

## Commands

```sh
cargo test --release                       # rules + determinism tests
cargo clippy --workspace --all-targets     # must stay free of disallowed_methods errors
scripts/run-local.sh --bots 1              # server + browser client on http://127.0.0.1:8080
scripts/build-web.sh                       # wasm core -> web/skirmish_web.wasm
scripts/build-godot.sh                     # Godot extension -> godot/bin
python3 crates/skirmish/level/make_level.py  # after editing the map
```

## Determinism rules (never break these)

All code reachable from `Game` methods runs on every client and the server and must produce
bit-identical results (native and wasm alike):

- Use `sim_core::math::scalar::*` instead of `f32::sin/cos/powf/exp/mul_add/...` (Clippy denies them).
- Components and resources are `bytemuck::Pod`: no `Vec`, `String`, `Box`, references.
- No `HashMap`/`HashSet` iteration, clocks, OS randomness, threads or I/O in game code.
- Bump `RULES` in `crates/skirmish/src/lib.rs` whenever a change alters simulation results; old
  clients are then refused instead of desyncing. Changing the map changes the content id too.
- Keep `cargo test --release` green.
- `web/js` and `godot/*.gd` only draw and send input; game logic belongs in `crates/skirmish`.

Engine docs (also through the `dme_guide` MCP tool): game, server, godot, backend, deploy.

## MCP servers

Configured in `.mcp.json` (Claude Code) and `.codex/config.toml` (Codex):

- `dme`: `dme_guide` (engine docs), `dme_server_status` (live metrics of a deployed server),
  `dme_join_ticket`, `dme_new_game`. Install once: `cargo install --git https://github.com/Melih01/dme dme-mcp`.
- `context7`: current docs for rapier3d, godot-rust (gdext), quinn, three.js.
- `github`: issues, PRs, releases. Needs a `GITHUB_PAT` environment variable.

## Deploying

The `deploy` skill (`.claude/skills/deploy`, `.agents/skills/deploy`) covers it. In short:

```sh
deploy/deploy.sh --host root@203.0.113.10 [--domain play.example.com] [--players 4] [--with-api]
```

- Server panel: `deploy/install-monitor.sh --host root@203.0.113.10 --site play.example.com --no-public`
  installs the collector only (reach it over an SSH tunnel, docs/server-panel.md); without
  `--no-public` it also serves a password-protected `/panel/` (password in `deploy/out/`).
- Requires SSH key login to the host (root or passwordless sudo). Never ask for or type passwords.
- Re-running is safe and keeps the server identity. Never delete `/var/lib/skirmish/srv.key.der`
  on the host: native clients trust its certificate.
- Never commit `*.key.der`, `deploy/out/`, or real host names, IPs or domains of anyone's servers.
