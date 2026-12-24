use super::*;
use sim_physics::rapier::{QueryFilter, Ray};

// Keep the detonation in snapshots through the last smoke pressure tick.
// The client hides the fireball after 36 ticks. Only phase -1 -> 1 deals damage.
pub(super) const PRESSURE_TICKS: i32 = 203;

/// Negative phase counts down the fuse, positive phase ages the effect.
#[derive(Clone, Copy, Debug, PartialEq, Pod, Zeroable)]
#[repr(C)]
pub(super) struct Grenade {
    pub pos: [f32; 3],
    vel: [f32; 3],
    pub phase: i32,
}

impl Grenade {
    pub(super) fn speed_squared(&self) -> f32 {
        let v = Vec3::from_array(self.vel);
        v.dot(v)
    }

    pub fn throw(eye: Vec3, dir: Vec3, kind: usize) -> Self {
        let velocity = dir * 14.0 + Vec3::new(0.0, 3.2, 0.0);
        Self { pos: eye.to_array(), vel: velocity.to_array(), phase: if kind == 0 { -108 } else { -90 } }
    }

    /// Returns true only on the tick of a fragmentation blast.
    pub fn advance(&mut self, world: &World, kind: usize) -> bool {
        if self.phase == 0 {
            return false;
        }
        if self.phase > 0 {
            self.phase += 1;
            if self.phase > [PRESSURE_TICKS, 840][kind] {
                self.phase = 0;
            }
            return false;
        }
        let mut v = Vec3::from_array(self.vel);
        if v != Vec3::ZERO {
            v.y -= 16.0 * DT;
            let speed = scalar::sqrt(v.dot(v));
            if speed > 0.0001 {
                let dir = v / speed;
                let travel = speed * DT;
                let ray = Ray::new(Vector::from_array(self.pos), Vector::from_array(dir.to_array()));
                let mut pos = Vec3::from_array(self.pos);
                if let Some((_, hit)) = world.physics.world.cast_ray_and_get_normal(&ray, travel + 0.075, true, QueryFilter::only_fixed()) {
                    let n = Vec3::new(hit.normal.x, hit.normal.y, hit.normal.z);
                    pos += dir * (hit.time_of_impact - 0.075).max(0.0);
                    v = (v - n * (1.55 * v.dot(n))) * 0.74;
                    if n.y > 0.8 && v.dot(v) < 1.0 {
                        v = Vec3::ZERO;
                    }
                } else {
                    pos += dir * travel;
                }
                self.pos = pos.to_array();
                self.vel = v.to_array();
            }
        }
        self.phase += 1;
        if self.phase == 0 {
            self.phase = 1;
            return kind == 0;
        }
        false
    }

    pub fn damage(&self, world: &World, target: Vec3) -> Option<i32> {
        let delta = target - Vec3::from_array(self.pos);
        let d = scalar::sqrt(delta.dot(delta));
        if d >= 6.5 {
            return None;
        }
        if d > 0.001 && world.physics.ray_static(Vector::from_array(self.pos), Vector::from_array((delta / d).to_array()), d).is_some() {
            return None;
        }
        Some(((6.5 - d) * 22.0) as i32).filter(|&n| n > 0)
    }
}
