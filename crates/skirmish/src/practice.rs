//! Solo practice only. Keep the online Game, its snapshots and its inventory unchanged.
use super::*;
use sim_core::Sim;

// At the fastest throw interval a frag needs a slot for its 108-tick
// fuse plus the pressure tail. Keep the eight-cloud rendering budget.
const SLOTS: usize = (108 + grenades::PRESSURE_TICKS as usize).div_ceil(26);
const CAPACITY: [usize; 2] = [SLOTS, 8];

pub struct Practice {
    shots: [[Grenade; 2]; SLOTS],
    next: [usize; 2],
}

impl Default for Practice {
    fn default() -> Self {
        Self {
            shots: [[Grenade::zeroed(); 2]; SLOTS],
            next: [0; 2],
        }
    }
}

impl Practice {
    pub fn step(&mut self, sim: &mut Sim<Skirmish>, input: Input) {
        debug_assert_eq!(sim.config().players, 1);
        let pause = sim.world.frame.res::<Match>().intermission;
        sim.step(&[input]);
        if pause > 0 {
            if pause == 1 {
                *self = Self::default();
            }
            return;
        }

        let (entity, player) = sim.world.frame.iter::<Player>().next().unwrap();
        let mut p = *player;
        for pair in &mut self.shots {
            for (kind, g) in pair.iter_mut().enumerate() {
                g.advance(&sim.world, kind);
            }
        }
        for (kind, capacity) in CAPACITY.into_iter().enumerate() {
            if p.utility_ticks[kind] > 0 {
                self.shots[self.next[kind]][kind] = p.grenades[kind];
                self.next[kind] = (self.next[kind] + 1) % capacity;
                p.utility_ticks[kind] = 0;
            }
        }
        // One frag at most can detonate next tick. Feed it to the standard
        // damage pass, including when another throw lands on that same tick.
        p.grenades[0] = self
            .shots
            .iter()
            .map(|pair| pair[0])
            .find(|g| g.phase == -1)
            .unwrap_or_else(Grenade::zeroed);
        p.grenades[1] = Grenade::zeroed();
        sim.world.frame.insert(entity, p);
    }

    /// Keep one player record, with SLOTS utility records then SLOTS speed pairs.
    pub fn info(&self, sim: &Sim<Skirmish>) -> Vec<f32> {
        let mut out = view::info(sim);
        let base = view::HEADER + view::STRIDE;
        let speeds = base + SLOTS * 9;
        // Move the shot and timer records past the additional projectile slots.
        let tail = speeds + SLOTS * 2;
        out.resize(tail + 6, 0.0);
        out.copy_within(base + 11..base + 17, tail);
        out[base + 9..tail].fill(0.0);
        for (slot, pair) in self.shots.iter().enumerate() {
            for (kind, g) in pair.iter().enumerate() {
                let at = base + slot * 9 + 1 + kind * 4;
                out[at] = g.phase as f32;
                out[at + 1..at + 4].copy_from_slice(&g.pos);
                out[speeds + slot * 2 + kind] = g.speed_squared();
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repeated_throws_keep_fuses_and_recycle_only_old_effects() {
        for (kind, bit) in [BTN_FRAG, BTN_SMOKE].into_iter().enumerate() {
            let mut sim = Sim::new(SessionConfig { seed: 7, players: 1 });
            let mut solo = Practice::default();
            let fuse = [108, 90][kind];
            let input = Input::new(0.0, 0.0, bit, 0.0, 0.35);
            let capacity = CAPACITY[kind];
            for i in 0..capacity + 2 {
                solo.step(&mut sim, input);
                assert_eq!(solo.shots[i % capacity][kind].phase, -fuse);
                if i > 0 {
                    assert_eq!(solo.shots[(i - 1) % capacity][kind].phase, -fuse + 30);
                }
                let info = solo.info(&sim);
                let base = view::HEADER + view::STRIDE;
                assert_eq!(info[base], (BTN_SMOKE | BTN_FRAG) as f32);
                assert_eq!(info[base + (i % capacity) * 9 + 1 + kind * 4], -fuse as f32);
                for _ in 1..30 {
                    solo.step(&mut sim, Input::default());
                }
            }
        }
    }

    #[test]
    fn earlier_frag_still_damages_on_the_next_throw() {
        let mut sim = Sim::new(SessionConfig { seed: 7, players: 1 });
        let mut solo = Practice::default();
        solo.step(&mut sim, Input::default());
        let input = Input::new(0.0, 0.0, BTN_FRAG, 0.0, -1.5);
        solo.step(&mut sim, input);
        for _ in 1..108 {
            solo.step(&mut sim, Input::default());
        }
        solo.step(&mut sim, input);
        assert_eq!(solo.shots[0][0].phase, 1);
        assert_eq!(solo.shots[1][0].phase, -108);
        assert!(sim.world.frame.iter::<Player>().next().unwrap().1.hp < MAX_HP);
    }
}
