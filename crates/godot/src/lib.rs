//! Skirmish Godot 4 extension. Everything game-independent lives in `sim-godot`; this file only
//! maps Godot input to `skirmish::Input` and lists the bodies to draw. The layout of `views()`
//! and `game_info()` is documented in `skirmish::view`; the browser client reads the same.

use godot::prelude::*;
use sim_core::Sim;
use sim_godot::GodotBinding;
use sim_math::{Quat, Vec3};

struct SkirmishExtension;

#[gdextension]
unsafe impl ExtensionLibrary for SkirmishExtension {}

pub struct SkirmishBinding;

impl GodotBinding for SkirmishBinding {
    type Game = skirmish::Skirmish;

    fn make_input(move_x: f32, move_z: f32, buttons: u32) -> skirmish::Input {
        skirmish::Input::new(move_x, move_z, buttons as u8, 0.0, 0.0)
    }

    fn make_aimed_input(move_x: f32, move_z: f32, buttons: u32, yaw: f32, pitch: f32) -> skirmish::Input {
        skirmish::Input::new(move_x, move_z, buttons as u8, yaw, pitch)
    }

    fn collect_views(sim: &Sim<skirmish::Skirmish>, emit: &mut dyn FnMut(u32, u32, Vec3, Quat)) {
        skirmish::view::views(sim, emit);
    }

    fn info(sim: &Sim<skirmish::Skirmish>) -> Vec<f32> {
        skirmish::view::info(sim)
    }
}

sim_godot::client_class!(SkirmishClient, SkirmishBinding);
