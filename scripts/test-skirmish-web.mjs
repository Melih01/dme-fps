// Headless end-to-end test of the browser stack: two WebAssembly clients (inside Node) connect to
// the gateway over WebSocket, join the same match via quick match, then hunt and shoot each other.
// Nothing is rendered; it exercises the same core and protocol the `web/` client uses.
//
//   node scripts/test-skirmish-web.mjs <skirmish_web.wasm> <ws://host:port/ws> [seconds]
//   e.g. node scripts/test-skirmish-web.mjs web/skirmish_web.wasm ws://127.0.0.1:8080/ws
import { readFileSync } from 'node:fs';

const [wasmPath, url, secondsArg] = process.argv.slice(2);
const seconds = Number(secondsArg ?? 25);
const bytes = readFileSync(wasmPath);
const HEADER = 8, STRIDE = 32;

async function client(name) {
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const w = instance.exports;
  const ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  const me = { name, w, ws, match: null, yaw: 0, pitch: 0, texts: [] };
  ws.onmessage = (event) => {
    if (typeof event.data === 'string') {
      const kind = event.data[0], body = event.data.slice(1);
      me.texts.push(kind);
      if (kind === 'M') {
        const [id, slot, ticket] = body.split(' ');
        const raw = Uint8Array.from(ticket.match(/../g).map((h) => parseInt(h, 16)));
        const ptr = w.sk_alloc(raw.length);
        new Uint8Array(w.memory.buffer, ptr, raw.length).set(raw);
        if (!w.sk_start_online(ptr, raw.length)) throw new Error('ticket rejected');
        w.sk_free(ptr, raw.length);
        me.match = { id, slot: Number(slot) };
        console.log(`${name}: match ${id} slot ${slot}`);
      } else if (kind === 'E' || kind === 'R') {
        console.log(`${name}: ${kind} ${body}`);
      }
    } else {
      const data = new Uint8Array(event.data);
      const ptr = w.sk_alloc(data.length);
      new Uint8Array(w.memory.buffer, ptr, data.length).set(data);
      w.sk_push_packet(ptr, data.length);
      w.sk_free(ptr, data.length);
    }
  };
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const secret = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('');
  ws.send(`hello ${secret}`);
  ws.send('quick');
  return me;
}

function info(c) {
  const n = c.w.sk_info();
  return new Float32Array(c.w.memory.buffer, c.w.sk_info_ptr(), n);
}

/// Turns toward the nearest opponent, closes in and fires.
function drive(c, t) {
  const data = info(c);
  let move = [0, 0], buttons = 0;
  if (data.length >= HEADER + 2 * STRIDE) {
    const local = Math.max(0, c.w.sk_local_slot());
    const me = HEADER + local * STRIDE;
    let best = -1, bestD = Infinity;
    for (let slot = 0; slot < data[0]; slot++) {
      const at = HEADER + slot * STRIDE;
      if (slot === local || data[at + 6] > 0) continue;
      const d = Math.hypot(data[at] - data[me], data[at + 2] - data[me + 2]);
      if (d < bestD) { bestD = d; best = slot; }
    }
    if (best >= 0) {
      const at = HEADER + best * STRIDE;
      const to = [data[at] - data[me], data[at + 1] + 0.2 - data[me + 1] - 0.7, data[at + 2] - data[me + 2]];
      const wantYaw = Math.atan2(-to[0], -to[2]);
      const wantPitch = Math.atan2(to[1], Math.hypot(to[0], to[2])) - data[me + 17];
      let dy = wantYaw - c.yaw;
      dy = Math.atan2(Math.sin(dy), Math.cos(dy));
      c.yaw += dy * 0.25;
      c.pitch += (wantPitch - c.pitch) * 0.25;
      if (Math.abs(dy) < 0.05 && Math.floor(t * 6) % 2 === 0) buttons |= 2;
      move = [0, bestD > 9 ? -1 : 0];
    }
  }
  c.w.sk_set_input(move[0], move[1], buttons, c.yaw, c.pitch);
}

const clients = [await client('a'), await client('b')];
const started = performance.now();
let last = started;
await new Promise((resolve) => {
  const timer = setInterval(() => {
    const now = performance.now();
    const dt = (now - last) / 1000;
    last = now;
    for (const c of clients) {
      drive(c, (now - started) / 1000);
      c.w.sk_process(dt);
      for (let len = c.w.sk_next_packet(); len > 0; len = c.w.sk_next_packet()) {
        if (c.match && c.ws.readyState === 1) c.ws.send(new Uint8Array(c.w.memory.buffer, c.w.sk_packet_ptr(), len).slice());
      }
    }
    if (now - started > seconds * 1000) { clearInterval(timer); resolve(); }
  }, 8);
});

let ok = true;
const lines = clients.map((c) => {
  const data = info(c);
  const players = data.length >= HEADER ? data[0] : 0;
  let score = '';
  for (let slot = 0; slot < players; slot++) {
    const at = HEADER + slot * STRIDE;
    score += ` p${slot}[k=${data[at + 9]} d=${data[at + 10]} shots=${data[at + 18]} hits=${data[at + 23]}]`;
  }
  const stats = { state: c.w.sk_state(), rtt: c.w.sk_stat(0), checksums: c.w.sk_stat(6), desync: c.w.sk_stat(7), rollbacks: c.w.sk_stat(4), tick: players ? data[1] : 0 };
  if (stats.state !== 4 || stats.desync !== 0 || stats.checksums < 5) ok = false;
  console.log(`${c.name}: state=${stats.state} rtt=${stats.rtt.toFixed(0)} checksums=${stats.checksums} desync=${stats.desync} rollbacks=${stats.rollbacks}${score}`);
  return score;
});
// The two clients' predictions can be one tick apart (shot counts may differ at that moment):
// only kills and deaths are compared.
const kd = (line) => (line.match(/k=\d+ d=\d+/g) ?? []).join(' ');
if (kd(lines[0]) !== kd(lines[1])) { console.log('scores differ between the two clients'); ok = false; }
// Whether a kill happens depends on spawn points (bots may end up behind walls): only check
// that both sides fired.
if ((lines[0].match(/shots=[1-9]/g) ?? []).length < 2) { console.log('not both players fired'); ok = false; }
if (!/k=[1-9]/.test(lines[0])) console.log('note: no kills in this match (bots may not have seen each other)');
for (const c of clients) c.ws.close();
console.log(ok ? 'SKIRMISH WEB TEST OK' : 'SKIRMISH WEB TEST FAIL');
process.exit(ok ? 0 : 1);
