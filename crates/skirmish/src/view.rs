//! Presentation data: flat number arrays derived from the simulation, which the clients (Godot and
//! browser) read in order to draw. Does not modify the simulation.
//!
//! Views: only living players (kind 0); position is the capsule center, rotation is the look
//! direction (yaw, then pitch).
//!
//! `info`: header (`HEADER` = 8 values): player count, tick, ticks left in the round, ticks left in
//! the intermission, round number, winning slot, frag limit, values per player. Then, in slot
//! order, `STRIDE` = 32 values per player:
//! 0-2 position, 3 yaw, 4 pitch, 5 health, 6 ticks until respawn, 7 protection ticks, 8 grounded,
//! 9 kills, 10 deaths, 11 weapon, 12 rounds in magazine, 13 magazine size, 14 ticks until reloaded,
//! 15 reload duration, 16 heat, 17 muzzle climb (radians), 18 shot count, 19-21 end point of the
//! last shot, 22 kind of the last shot, 23 hit count, 24 zone of the last hit, 25 total damage
//! taken, 26 slot of the last attacker, 27 killer's slot, 28 killed by a headshot, 29 horizontal
//! speed, 30 view id, 31 ticks until the next shot.
//! After all player records, each slot has 9 more values: inventory mask,
//! then phase and xyz for frag and smoke respectively (negative = flying).
//! Next are two squared flight speeds per slot for impact audio, then four
//! values per player (shot origin xyz, tick), then two refill timers in ticks per player (frag, smoke).

use crate::{Match, Player, Skirmish, FRAG_LIMIT, WEAPON_TABLE};
use sim_core::Sim;
use sim_math::{scalar, Quat, Vec3};

pub const HEADER: usize = 8;
pub const STRIDE: usize = 32;

pub fn views(sim: &Sim<Skirmish>, emit: &mut dyn FnMut(u32, u32, Vec3, Quat)) {
    let world = &sim.world;
    for (e, p) in world.frame.iter::<Player>() {
        if p.respawn > 0 {
            continue;
        }
        if let Some(b) = world.physics.body(p.body) {
            let t = b.translation();
            let rot = Quat::from_rotation_y(p.yaw) * Quat::from_rotation_x(p.pitch);
            emit(e.index, 0, Vec3::new(t.x, t.y, t.z), rot);
        }
    }
}

pub fn info(sim: &Sim<Skirmish>) -> Vec<f32> {
    let world = &sim.world;
    let m = world.frame.res::<Match>();
    let players = sim.config().players as usize;
    let utility = HEADER + players * STRIDE;
    let speeds = utility + players * 9;
    let rays = speeds + players * 2;
    let timers = rays + players * 4;
    let mut out = vec![0.0; timers + players * 2];
    out[..HEADER].copy_from_slice(&[
        players as f32,
        m.tick as f32,
        m.round_left as f32,
        m.intermission as f32,
        m.round as f32,
        m.winner as f32,
        FRAG_LIMIT as f32,
        STRIDE as f32,
    ]);
    for (e, p) in world.frame.iter::<Player>() {
        let slot = p.slot as usize;
        if slot >= players {
            continue;
        }
        let w = &WEAPON_TABLE[p.weapon as usize];
        let t = world.physics.body(p.body).map(|b| b.translation());
        let (x, y, z) = t.map_or((0.0, 0.0, 0.0), |t| (t.x, t.y, t.z));
        let speed = scalar::sqrt(p.vel[0] * p.vel[0] + p.vel[2] * p.vel[2]);
        let record = [
            x,
            y,
            z,
            p.yaw,
            p.pitch,
            p.hp as f32,
            p.respawn as f32,
            p.protect as f32,
            p.grounded as f32,
            p.kills as f32,
            p.deaths as f32,
            p.weapon as f32,
            p.ammo[p.weapon as usize] as f32,
            w.magazine as f32,
            p.reload as f32,
            w.reload_ticks as f32,
            p.heat,
            p.heat * w.climb,
            p.shots as f32,
            p.shot_end[0],
            p.shot_end[1],
            p.shot_end[2],
            p.shot_kind as f32,
            p.hits as f32,
            p.hit_zone as f32,
            p.damage_taken as f32,
            p.attacker as f32,
            p.killer as f32,
            p.killed_by_head as f32,
            speed,
            e.index as f32,
            p.cooldown as f32,
        ];
        let at = HEADER + slot * STRIDE;
        out[at..at + STRIDE].copy_from_slice(&record);
        let offset = utility + slot * 9;
        out[offset] = p.utility() as f32;
        let ray = rays + 4 * slot;
        out[ray..ray + 3].copy_from_slice(&p.shot_origin);
        out[ray + 3] = p.shot_tick as f32;
        for (kind, g) in p.grenades.iter().enumerate() {
            let i = offset + 1 + kind * 4;
            out[i] = g.phase as f32;
            out[i + 1..i + 4].copy_from_slice(&g.pos);
            out[timers + slot * 2 + kind] = p.utility_ticks[kind] as f32;
            out[speeds + slot * 2 + kind] = g.speed_squared();
        }
    }
    out
}

/// Sample a disposable copy using the actual fuse, static colliders and quantized aim.
/// The last point is the detonation. The simulation and rollback state are untouched.
pub fn throw_path(sim: &Sim<Skirmish>, slot: u32, smoke: bool, yaw: f32, pitch: f32, out: &mut Vec<f32>) {
    let world = &sim.world;
    let Some((_, p)) = world.frame.iter::<Player>().find(|(_, p)| p.slot == slot && p.respawn == 0) else { return };
    let Some(body) = world.physics.body(p.body) else { return };
    let t = body.translation();
    let aim = crate::Input::new(0.0, 0.0, 0, yaw, pitch);
    let dir = crate::direction(aim.yaw_radians(), aim.pitch_radians());
    let kind = usize::from(smoke);
    let mut g = crate::Grenade::throw(Vec3::new(t.x, t.y + crate::EYE_Y, t.z), dir, kind);
    while g.phase < 0 {
        g.advance(world, kind);
        out.extend_from_slice(&g.pos);
        if g.speed_squared() == 0.0 {
            break;
        }
    }
}
