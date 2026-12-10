# Skirmish: rules and controls

First-person deathmatch: 2-4 players shoot each other in a freight-depot yard at sunset; the dead
respawn three seconds later. There are no AI enemies (bots only exist as test clients). As in every
DME game, players only send their inputs; the world is simulated bit-identically on every device.

![Map](skirmish-map.png)

## Rules

- **Movement:** walk 5.6 m/s, sprint 7.6 m/s (forward only), 3.4 m/s while aiming. Jumps reach
  about 1.2 m: one-metre crates can be climbed, and from crates the containers.
- **Weapons:** rifle (automatic, 30 rounds; 4 body shots or 2 headshots kill) and pistol
  (semi-automatic, 12 rounds; 3 body shots or 2 headshots). Hit zones are head, body and legs.
- **Recoil and spread** are part of the rules: the barrel climbs during sustained fire, spread
  grows while moving and in the air and shrinks while aiming. The crosshair is drawn from the same
  values, so bullets go where it shows.
- **Death and respawn:** 100 health, no regeneration. The dead respawn after 3 seconds at the
  spawn point furthest from opponents, with full magazines, and are protected from damage for 1.5
  seconds (firing ends the protection).
- **Rounds:** 5 minutes or the first to 25 kills. The scoreboard shows for 8 seconds, then scores
  reset and a new round starts.

## Controls

| | Keyboard and mouse | Touch |
|---|---|---|
| Move | W A S D | left stick |
| Look | mouse | drag on the right half of the screen |
| Fire | left click | FIRE (drag while holding to keep turning) |
| Aim | right click (hold; toggle on Macs, changeable in the pause menu) | AIM (toggle) |
| Jump | space | JUMP |
| Sprint | Shift | push the stick all the way forward |
| Reload | R | RELOAD |
| Switch weapon | Q | SWAP |
| Scoreboard | Tab | tap the score strip at the top |
| Pause and settings | Esc | button at the top right |

## Playing with friends

Every player gets a guest account (a secret key stored in the browser or on the device) and a
friend code. In **Play with friends** you can add friends by name or code (Godot also has QR
codes), create public or private rooms, invite friends and start the match as the room's host.
**Quick match** puts you in a queue: a match starts when it is full, or with at least the minimum
number of players after a short wait.

## Options

Browser URL parameters: `?quality=0..3` (visual quality; phones default to 0, desktops to 2),
`?gateway=ws://host:port/ws` (another gateway).

Godot command line (after `--`): `--offline N` (N local players without a server, for trying the
map), `--quality 0..3`, `--server host:port --quic cert.der` (another server).

## Changing the map

`crates/skirmish/level/make_level.py` is the single source. It writes the collision level and
spawn points that the rules embed, and `level.json` for both clients:

```sh
python3 crates/skirmish/level/make_level.py
cargo test --release
```

The level text is part of the game's content id, so clients built from an older map are refused
by the server instead of desyncing.
