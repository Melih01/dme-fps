// Wrapper for the WebAssembly core (crates/skirmish-web). Simulation, prediction and rollback
// run in the core; only numbers and byte arrays cross this boundary.
export const HEADER = 8;
export const STRIDE = 32;
export const TICK_HZ = 60;

export class Core {
  static async load(url) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`failed to load core: ${response.status}`);
    const { instance } = await WebAssembly.instantiate(await response.arrayBuffer(), {});
    return new Core(instance.exports);
  }

  constructor(exports) {
    this.w = exports;
  }

  startOffline(players, seed = 7) {
    this.w.sk_start_offline(players, seed);
  }

  /// `ticket`: join ticket from the lobby (Uint8Array). Returns false if the length is wrong.
  startOnline(ticket) {
    const ptr = this.w.sk_alloc(ticket.length);
    new Uint8Array(this.w.memory.buffer, ptr, ticket.length).set(ticket);
    const ok = this.w.sk_start_online(ptr, ticket.length) === 1;
    this.w.sk_free(ptr, ticket.length);
    return ok;
  }

  stop() {
    this.w.sk_stop();
  }

  pushPacket(data) {
    const ptr = this.w.sk_alloc(data.length);
    new Uint8Array(this.w.memory.buffer, ptr, data.length).set(data);
    this.w.sk_push_packet(ptr, data.length);
    this.w.sk_free(ptr, data.length);
  }

  /// Copy of the next outgoing packet, or null if there is none.
  nextPacket() {
    const len = this.w.sk_next_packet();
    return len > 0 ? new Uint8Array(this.w.memory.buffer, this.w.sk_packet_ptr(), len).slice() : null;
  }

  setInput(moveX, moveZ, buttons, yaw, pitch) {
    this.w.sk_set_input(moveX, moveZ, buttons, yaw, pitch);
  }

  process(delta) {
    this.w.sk_process(delta);
  }

  throwPath(smoke, yaw, pitch) {
    const length = this.w.sk_throw_path(+smoke, yaw, pitch);
    return new Float32Array(this.w.memory.buffer, this.w.sk_throw_path_ptr(), length);
  }

  /// Interpolated views of live players: 9 floats per view (id, kind, position,
  /// rotation). The returned array is valid until the next call.
  views() {
    const count = this.w.sk_views();
    return new Float32Array(this.w.memory.buffer, this.w.sk_views_ptr(), count * 9);
  }

  /// The `skirmish::view::info` array (empty if no match has started).
  info() {
    const count = this.w.sk_info();
    return new Float32Array(this.w.memory.buffer, this.w.sk_info_ptr(), count);
  }

  /// 0 idle, 1 offline, 2 connecting, 3 downloading state, 4 playing, 5 rejected.
  state() {
    return this.w.sk_state();
  }

  rejectReason() {
    return this.w.sk_reject_reason();
  }

  localSlot() {
    return this.w.sk_local_slot();
  }

  /// 0 rtt, 4 rollbacks, 6 matching checksums, 7 desyncs (see `stat` in the core).
  stat(index) {
    return this.w.sk_stat(index);
  }
}
