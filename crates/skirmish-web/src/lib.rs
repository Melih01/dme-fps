//! Skirmish's browser core (WebAssembly): simulation, prediction and rollback run in the browser;
//! JavaScript only supplies input, carries packets over WebSocket and renders the result.
//!
//! Exposes a plain C interface that needs no extra toolchain (no wasm-bindgen): JavaScript passes
//! numbers directly and arrays as pointer + length into wasm memory. There is a single client.
//!
//! Networking: the core runs `NetClient` over a packet queue. JavaScript feeds every incoming
//! WebSocket message via `sk_push_packet`, and after `sk_process` drains outgoing packets with
//! `sk_next_packet` and sends them. On the server side `web-gateway` relays these packets
//! unchanged to the match server's QUIC connection; the protocol is the same as for native clients.
//!
//! Interpolating views between ticks and smoothing misprediction corrections follows the same
//! logic as `ClientCore` in `sim-godot` (that crate depends on Godot, so a small copy lives here).

// The C interface takes raw pointers; the only caller is our own JavaScript wrapper.
#![allow(clippy::missing_safety_doc)]

use sim_core::{SessionConfig, Sim};
use sim_math::{scalar, Quat, Vec3};
use sim_net::{ClientConfig, ClientState, NetClient, TicketBytes, Transport};
use skirmish::{practice::Practice, Input, Skirmish};
use std::cell::RefCell;
use std::collections::{BTreeMap, VecDeque};
use std::rc::Rc;

const TICK_MS: f64 = 1000.0 / skirmish::TICK_HZ as f64;
/// Number of ticks kept for interpolation.
const HISTORY: usize = 8;
/// The rendered moment trails the newest tick by this much on average.
const RENDER_DELAY_TICKS: f64 = 0.5;
/// Floats per view: id, kind, position (3), rotation (4).
const FLOATS_PER_VIEW: usize = 9;

#[derive(Default)]
struct Queues {
    inbox: VecDeque<Vec<u8>>,
    outbox: VecDeque<Vec<u8>>,
}

/// Transport for `NetClient`: puts packets into queues that JavaScript fills and drains.
struct Pipe(Rc<RefCell<Queues>>);

impl Transport for Pipe {
    type Addr = ();

    fn send(&mut self, _to: (), data: &[u8]) {
        let mut q = self.0.borrow_mut();
        // Don't pile up while disconnected: the oldest packets are dropped (the protocol resends).
        if q.outbox.len() >= 256 {
            q.outbox.pop_front();
        }
        q.outbox.push_back(data.to_vec());
    }

    fn recv(&mut self) -> Option<((), Vec<u8>)> {
        self.0.borrow_mut().inbox.pop_front().map(|d| ((), d))
    }
}

#[derive(Copy, Clone)]
struct View {
    kind: f32,
    pos: Vec3,
    rot: Quat,
}

fn extract(sim: &Sim<Skirmish>) -> BTreeMap<u32, View> {
    let mut out = BTreeMap::new();
    skirmish::view::views(sim, &mut |id, kind, pos, rot| {
        out.insert(id, View { kind: kind as f32, pos, rot });
    });
    out
}

/// Visual smoothing of misprediction corrections (see `sim_godot::Smoother`).
#[derive(Default)]
struct Smoother {
    offsets: BTreeMap<u32, Vec3>,
    turns: BTreeMap<u32, Quat>,
}

impl Smoother {
    const HALF_LIFE: f32 = 0.06;
    const MAX_ERROR: f32 = 3.0;
    const MAX_TURN: f32 = core::f32::consts::FRAC_PI_2;
    const EPSILON: f32 = 0.001;

    fn correct(&mut self, id: u32, shown: View, corrected: View) {
        let total = self.offsets.get(&id).copied().unwrap_or(Vec3::ZERO) + shown.pos - corrected.pos;
        if total.length() > Self::MAX_ERROR {
            self.offsets.remove(&id);
        } else if total.length() > Self::EPSILON {
            self.offsets.insert(id, total);
        }
        let turn = (self.turn(id) * shown.rot * corrected.rot.inverse()).normalize();
        let angle = Self::angle(turn);
        if angle > Self::MAX_TURN {
            self.turns.remove(&id);
        } else if angle > Self::EPSILON {
            self.turns.insert(id, turn);
        }
    }

    fn angle(q: Quat) -> f32 {
        2.0 * scalar::acos(q.w.abs().min(1.0))
    }

    fn decay(&mut self, delta: f32) {
        let keep = scalar::exp(-core::f32::consts::LN_2 * delta.max(0.0) / Self::HALF_LIFE);
        self.offsets.retain(|_, o| {
            *o *= keep;
            o.length() > Self::EPSILON
        });
        self.turns.retain(|_, q| {
            *q = Quat::IDENTITY.slerp(*q, keep);
            Self::angle(*q) > Self::EPSILON
        });
    }

    fn offset(&self, id: u32) -> Vec3 {
        self.offsets.get(&id).copied().unwrap_or(Vec3::ZERO)
    }

    fn turn(&self, id: u32) -> Quat {
        self.turns.get(&id).copied().unwrap_or(Quat::IDENTITY)
    }
}

enum Mode {
    Idle,
    Offline { sim: Box<Sim<Skirmish>>, practice: Option<Box<Practice>>, accumulator_ms: f64 },
    Online(Box<NetClient<Skirmish, Pipe>>),
}

struct Core {
    mode: Mode,
    queues: Rc<RefCell<Queues>>,
    input: Input,
    clock_ms: f64,
    /// Views of recent ticks (tick, views), oldest to newest.
    history: VecDeque<(u32, BTreeMap<u32, View>)>,
    /// Origin of the render clock: rendered fractional tick = (clock − this) / tick duration.
    render_base_ms: Option<f64>,
    smoother: Smoother,
    scratch: Option<Box<Sim<Skirmish>>>,
    /// Outputs handed to JavaScript by pointer; valid until the next call.
    views_out: Vec<f32>,
    info_out: Vec<f32>,
    path_out: Vec<f32>,
    packet_out: Vec<u8>,
}

impl Core {
    fn new() -> Core {
        Core {
            mode: Mode::Idle,
            queues: Rc::new(RefCell::new(Queues::default())),
            input: Input::default(),
            clock_ms: 0.0,
            history: VecDeque::new(),
            render_base_ms: None,
            smoother: Smoother::default(),
            scratch: None,
            views_out: Vec::new(),
            info_out: Vec::new(),
            path_out: Vec::new(),
            packet_out: Vec::new(),
        }
    }

    fn reset_views(&mut self) {
        self.smoother = Smoother::default();
        self.scratch = None;
        self.history.clear();
        self.render_base_ms = None;
        let mut q = self.queues.borrow_mut();
        q.inbox.clear();
        q.outbox.clear();
    }

    fn process(&mut self, delta: f64) {
        self.clock_ms += delta * 1000.0;
        self.smoother.decay(delta as f32);
        let input = self.input;
        let mut corrected: Option<(u32, BTreeMap<u32, View>)> = None;
        // Ticks observed in this call: every step when offline, the latest predicted tick when online.
        let mut observed: Vec<(u32, BTreeMap<u32, View>)> = Vec::new();
        let scratch = &mut self.scratch;
        match &mut self.mode {
            Mode::Idle => {}
            Mode::Offline { sim, practice, accumulator_ms } => {
                *accumulator_ms += delta * 1000.0;
                // Time accumulated during a long pause (background tab) is not caught up.
                let mut budget = 8;
                while *accumulator_ms >= TICK_MS && budget > 0 {
                    if let Some(solo) = practice {
                        solo.step(sim, input);
                    } else {
                        sim.step(&vec![input; sim.config().players as usize]);
                    }
                    *accumulator_ms -= TICK_MS;
                    budget -= 1;
                    observed.push((sim.tick(), extract(sim)));
                }
                if budget == 0 {
                    *accumulator_ms = 0.0;
                }
                if observed.is_empty() && self.history.is_empty() {
                    observed.push((sim.tick(), extract(sim)));
                }
            }
            Mode::Online(client) => {
                client.update(self.clock_ms as u64, &mut |_tick| input);
                if let Some(session) = client.session_mut() {
                    session.set_capture_corrections(true);
                    let config = session.sim().config();
                    if let Some(snapshot) = session.take_correction() {
                        let sim = scratch.get_or_insert_with(|| Box::new(Sim::new(config)));
                        sim.load(snapshot);
                        corrected = Some((sim.tick(), extract(sim)));
                    }
                }
                if let Some(s) = client.session() {
                    observed.push((s.predicted_tick(), extract(s.sim())));
                }
            }
        }
        // If the tick being rendered (the newest) was resimulated, the difference between the old
        // prediction and the corrected state is added to the visual offset and the view is replaced.
        if let Some((tick, views)) = corrected {
            if let Some((last, shown)) = self.history.back_mut() {
                if *last == tick {
                    for (id, new) in &views {
                        if let Some(old) = shown.get(id) {
                            self.smoother.correct(*id, *old, *new);
                        }
                    }
                    *shown = views;
                }
            }
        }
        let mut advanced = false;
        for (tick, views) in observed {
            match self.history.back_mut() {
                // The same tick may have been resimulated (rollback): refresh the view.
                Some((last, shown)) if *last == tick => *shown = views,
                // If the tick went backwards (resync), the history is meaningless.
                Some((last, _)) if tick < *last => {
                    self.history.clear();
                    self.render_base_ms = None;
                    self.history.push_back((tick, views));
                    advanced = true;
                }
                _ => {
                    self.history.push_back((tick, views));
                    advanced = true;
                }
            }
        }
        while self.history.len() > HISTORY {
            self.history.pop_front();
        }
        if let Some((latest, shown)) = self.history.back() {
            let shown_ids = shown;
            self.smoother.offsets.retain(|id, _| shown_ids.contains_key(id));
            self.smoother.turns.retain(|id, _| shown_ids.contains_key(id));
            // Render clock: simulation steps don't line up with frames (one frame may take no
            // step, the next two). So the rendered moment follows the wall clock, not the steps,
            // and is kept half a tick behind the newest tick on average; the clock is nudged
            // gradually, and reset outright on a large drift (pause, resync).
            if advanced {
                let target = *latest as f64 - RENDER_DELAY_TICKS;
                match self.render_base_ms {
                    Some(base) => {
                        let error = target - (self.clock_ms - base) / TICK_MS;
                        if error.abs() > 3.0 {
                            self.render_base_ms = Some(self.clock_ms - target * TICK_MS);
                        } else {
                            self.render_base_ms = Some(base - error * TICK_MS * 0.04);
                        }
                    }
                    None => self.render_base_ms = Some(self.clock_ms - target * TICK_MS),
                }
            }
        }
    }

    fn views(&mut self) -> usize {
        self.views_out.clear();
        let (Some((oldest, _)), Some((latest, newest))) = (self.history.front(), self.history.back()) else { return 0 };
        let base = self.render_base_ms.unwrap_or(self.clock_ms);
        let at = ((self.clock_ms - base) / TICK_MS).clamp(*oldest as f64, *latest as f64);
        // The two ticks around the rendered moment: `a` before, `b` after.
        let mut a = (*latest, newest);
        let mut b = (*latest, newest);
        for pair in self.history.iter().zip(self.history.iter().skip(1)) {
            let ((ta, va), (tb, vb)) = pair;
            if (*ta as f64) <= at && at <= *tb as f64 {
                a = (*ta, va);
                b = (*tb, vb);
                break;
            }
        }
        let alpha = if b.0 > a.0 { ((at - a.0 as f64) / (b.0 - a.0) as f64) as f32 } else { 1.0 };
        for (id, c) in b.1 {
            // A body missing from the previous tick (just spawned) is drawn without interpolation.
            let p = a.1.get(id).copied().unwrap_or(*c);
            let pos = p.pos.lerp(c.pos, alpha) + self.smoother.offset(*id);
            let rot = self.smoother.turn(*id) * p.rot.slerp(c.rot, alpha);
            self.views_out.extend_from_slice(&[*id as f32, c.kind, pos.x, pos.y, pos.z, rot.x, rot.y, rot.z, rot.w]);
        }
        self.views_out.len() / FLOATS_PER_VIEW
    }

    fn info(&mut self) -> usize {
        self.info_out = match &self.mode {
            Mode::Offline { sim, practice: Some(solo), .. } => solo.info(sim),
            Mode::Offline { sim, .. } => skirmish::view::info(sim),
            Mode::Online(client) => client.session().map(|s| skirmish::view::info(s.sim())).unwrap_or_default(),
            Mode::Idle => Vec::new(),
        };
        self.info_out.len()
    }

    /// 0 idle, 1 offline, 2 connecting, 3 syncing state, 4 playing, 5 rejected.
    fn state(&self) -> i32 {
        match &self.mode {
            Mode::Idle => 0,
            Mode::Offline { .. } => 1,
            Mode::Online(client) => match client.state() {
                ClientState::Connecting => 2,
                ClientState::Syncing => 3,
                ClientState::Playing => 4,
                ClientState::Rejected(_) => 5,
            },
        }
    }

    /// 0 rtt (ms), 1 input delay, 2 verified tick, 3 predicted tick, 4 rollback count,
    /// 5 deepest rollback, 6 matching checksums, 7 desyncs, 8 stalls, 9 reconnects.
    fn stat(&self, index: i32) -> f32 {
        let Mode::Online(client) = &self.mode else { return 0.0 };
        let n = client.stats();
        let (verified, predicted, rollbacks, deepest) = client.session().map_or((0, 0, 0, 0), |s| {
            let r = s.stats();
            (s.verified_tick(), s.predicted_tick(), r.rollbacks, r.max_rollback)
        });
        match index {
            0 => n.rtt_ms,
            1 => client.input_delay() as f32,
            2 => verified as f32,
            3 => predicted as f32,
            4 => rollbacks as f32,
            5 => deepest as f32,
            6 => n.checksums_ok as f32,
            7 => n.desyncs as f32,
            8 => n.stalls as f32,
            9 => n.reconnects as f32,
            _ => 0.0,
        }
    }
}

thread_local! {
    static CORE: RefCell<Core> = RefCell::new(Core::new());
}

fn with<R>(f: impl FnOnce(&mut Core) -> R) -> R {
    CORE.with(|c| f(&mut c.borrow_mut()))
}

/// Allocates `len` bytes for JavaScript to write a packet into; release with `sk_free`.
#[no_mangle]
pub extern "C" fn sk_alloc(len: usize) -> *mut u8 {
    let mut buffer = Vec::<u8>::with_capacity(len.max(1));
    let ptr = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    ptr
}

#[no_mangle]
pub unsafe extern "C" fn sk_free(ptr: *mut u8, len: usize) {
    drop(Vec::from_raw_parts(ptr, 0, len.max(1)));
}

#[no_mangle]
pub extern "C" fn sk_start_offline(players: i32, seed: u32) {
    with(|c| {
        let config = SessionConfig { seed: seed as u64, players: players.clamp(1, 8) as u8 };
        let practice = (config.players == 1).then(Box::<Practice>::default);
        c.mode = Mode::Offline { sim: Box::new(Sim::new(config)), practice, accumulator_ms: 0.0 };
        c.reset_views();
    });
}

/// Starts connecting to a match. `ticket` is the join ticket from the lobby (`TICKET_LEN` bytes);
/// a length of 0 connects without a ticket. Returns 0 if the length is wrong.
#[no_mangle]
pub unsafe extern "C" fn sk_start_online(ticket: *const u8, len: usize) -> i32 {
    let ticket: Option<TicketBytes> = if len == 0 {
        None
    } else {
        match TicketBytes::try_from(std::slice::from_raw_parts(ticket, len)) {
            Ok(t) => Some(t),
            Err(_) => return 0,
        }
    };
    with(|c| {
        c.reset_views();
        let config = ClientConfig { ticket, ..ClientConfig::default() };
        c.mode = Mode::Online(Box::new(NetClient::new(Pipe(c.queues.clone()), (), config)));
    });
    1
}

#[no_mangle]
pub extern "C" fn sk_stop() {
    with(|c| {
        if let Mode::Online(client) = &mut c.mode {
            client.disconnect();
        }
        c.mode = Mode::Idle;
        // The outbox is not cleared so the leave packet stays queued.
        c.smoother = Smoother::default();
        c.scratch = None;
        c.history.clear();
        c.render_base_ms = None;
        c.queues.borrow_mut().inbox.clear();
    });
}

/// Feeds a packet received from the server.
#[no_mangle]
pub unsafe extern "C" fn sk_push_packet(data: *const u8, len: usize) {
    let packet = std::slice::from_raw_parts(data, len).to_vec();
    with(|c| {
        let mut q = c.queues.borrow_mut();
        if q.inbox.len() < 1024 {
            q.inbox.push_back(packet);
        }
    });
}

/// Returns the length of the next outgoing packet (0 if none); the bytes are at `sk_packet_ptr`.
#[no_mangle]
pub extern "C" fn sk_next_packet() -> usize {
    with(|c| {
        let next = c.queues.borrow_mut().outbox.pop_front();
        c.packet_out = next.unwrap_or_default();
        c.packet_out.len()
    })
}

#[no_mangle]
pub extern "C" fn sk_packet_ptr() -> *const u8 {
    with(|c| c.packet_out.as_ptr())
}

/// Axes in [-1, 1]; `buttons` is the game's `BTN_*` mask; angles in radians.
#[no_mangle]
pub extern "C" fn sk_set_input(move_x: f32, move_z: f32, buttons: u32, yaw: f32, pitch: f32) {
    with(|c| c.input = Input::new(move_x, move_z, buttons as u8, yaw, pitch));
}

/// Advances the simulation by `delta` seconds (online: processes packets, predicts, rolls back).
#[no_mangle]
pub extern "C" fn sk_process(delta: f64) {
    with(|c| c.process(delta.clamp(0.0, 0.25)));
}

/// Returns the number of views; data is at `sk_views_ptr`, 9 floats per view.
#[no_mangle]
pub extern "C" fn sk_views() -> usize {
    with(|c| c.views())
}

#[no_mangle]
pub extern "C" fn sk_views_ptr() -> *const f32 {
    with(|c| c.views_out.as_ptr())
}

/// Returns the length of the `skirmish::view::info` array; data is at `sk_info_ptr`.
#[no_mangle]
pub extern "C" fn sk_info() -> usize {
    with(|c| c.info())
}

#[no_mangle]
pub extern "C" fn sk_info_ptr() -> *const f32 {
    with(|c| c.info_out.as_ptr())
}

#[no_mangle]
pub extern "C" fn sk_throw_path(smoke: u32, yaw: f32, pitch: f32) -> usize {
    with(|c| {
        c.path_out.clear();
        match &c.mode {
            Mode::Offline { sim, .. } => skirmish::view::throw_path(sim, 0, smoke != 0, yaw, pitch, &mut c.path_out),
            Mode::Online(client) => {
                if let (Some(s), Some(slot)) = (client.session(), client.slot()) {
                    skirmish::view::throw_path(s.sim(), slot as u32, smoke != 0, yaw, pitch, &mut c.path_out);
                }
            }
            Mode::Idle => {}
        }
        c.path_out.len()
    })
}

#[no_mangle]
pub extern "C" fn sk_throw_path_ptr() -> *const f32 {
    with(|c| c.path_out.as_ptr())
}

#[no_mangle]
pub extern "C" fn sk_state() -> i32 {
    with(|c| c.state())
}

/// The match server's rejection reason (1 version mismatch, 2 full, 3 ticket); -1 if not rejected.
#[no_mangle]
pub extern "C" fn sk_reject_reason() -> i32 {
    with(|c| match &c.mode {
        Mode::Online(client) => match client.state() {
            ClientState::Rejected(reason) => reason as i32,
            _ => -1,
        },
        _ => -1,
    })
}

#[no_mangle]
pub extern "C" fn sk_local_slot() -> i32 {
    with(|c| match &c.mode {
        Mode::Offline { .. } => 0,
        Mode::Online(client) => client.slot().map_or(-1, |s| s as i32),
        Mode::Idle => -1,
    })
}

#[no_mangle]
pub extern "C" fn sk_stat(index: i32) -> f32 {
    with(|c| c.stat(index))
}

/// Ticket length (for validation in JavaScript).
#[no_mangle]
pub extern "C" fn sk_ticket_len() -> usize {
    sim_net::TICKET_LEN
}
