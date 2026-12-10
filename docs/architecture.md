# How Skirmish is built

```
 Godot client (native)          Browser client (Three.js + wasm)
  sim-godot + crates/skirmish     crates/skirmish-web (wasm)
          │  QUIC (UDP)                     │  WebSocket (wss)
          │                         ┌───────┴────────┐
          │                         │  web-gateway   │  one lobby client per browser,
          │                         └───────┬────────┘  match packets relayed as-is
          │                                 │  QUIC (UDP)
          ▼                                 ▼
 ┌──────────────────────────────────────────────────────┐
 │ skirmish-server: lobby + matchmaking + match servers  │──► dme-api + PostgreSQL (optional)
 └──────────────────────────────────────────────────────┘
```

## Rules: `crates/skirmish`

`skirmish::Skirmish` implements `sim_core::Game`. Everything in it is deterministic.

- **Players** are kinematic capsules (`Physics::move_character`). Shots are instant: a ray first
  tests the static level (`Physics::ray_static`), then opponents' hit spheres (head, body, legs).
  All shots of a tick are evaluated against positions at the start of the tick and damage is
  applied together afterwards, so the order of players never matters.
- **Input** is 8 bytes: movement axes, buttons, and view angles (16-bit yaw and pitch).
- **View** (`view.rs`) turns the state into what clients draw: bodies plus a `game_info` array
  (health, ammo, scores, timers, event counters). Clients detect shots, hits and deaths from
  counter changes, so no events need to be sent over the network.

## Server: `crates/server`

Each binary is one line on top of `sim-server`: the lobby process opens matches on demand on a
UDP port range, hands players signed join tickets, and keeps guest accounts, friends and rooms.
With `--accounts-url` these live in the `dme-api` backend (PostgreSQL) instead of a local file, and
signed match results go there too.

## Godot client: `crates/godot` + `godot/`

`sim-godot` turns the game into a Godot node (`SkirmishClient`) that handles prediction, rollback,
interpolation and misprediction smoothing; `crates/godot` only maps input and views. The GDScript
side draws an untextured, procedural look: one surface shader for every material, weapons and
players built from bevelled boxes (`shapes.gd`), sounds synthesized at startup.

## Browser client: `crates/skirmish-web` + `web/`

- **Core:** `crates/skirmish-web` compiles the same rules plus prediction and rollback to
  `wasm32-unknown-unknown` with a plain C ABI (about 3 MB, 1 MB gzipped). No wasm-bindgen or npm.
- **Gateway:** browsers cannot open QUIC connections to game servers. `web-gateway` keeps a lobby
  client per browser (social state goes to the browser as JSON, commands come back as text) and,
  once a match is assigned, relays binary match packets between the WebSocket and the match
  server's QUIC connection unchanged. It does not understand game packets, so it works for any
  DME game. The match connection is kept per guest key for 90 s after a WebSocket drops, so a
  browser that reconnects (`rejoin <match>`) carries on in the same match without the match server
  noticing.
- **Renderer:** `web/` is the Three.js counterpart of the Godot client: the same map file, surface
  shader, weapon and player models; WebAudio sounds; HTML HUD and menus; touch controls.
- **Render clock:** simulation ticks and display frames do not line up (a frame can contain zero or
  two ticks). The core keeps the last ticks and picks the drawn moment from the wall clock, which
  cut the per-frame position error under irregular frame times from 23.5 mm to 1.5 mm on average.

## Determinism across native and wasm

The engine's math (`sim_math::scalar`) and Rapier's enhanced-determinism mode give identical
floating-point results on x86-64, ARM64 and wasm32. The server periodically sends state
checksums; clients compare them with their own and report desyncs. In tests, native servers with
wasm and native clients report zero.
