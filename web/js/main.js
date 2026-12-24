// Skirmish browser client: feeds input to the WebAssembly core (crates/skirmish-web) and draws
// the core's state with Three.js. Game rules live in Rust (`crates/skirmish`); this is
// presentation only. Counterpart of `main.gd` in the Godot client (godot/).
//
// URL options (for testing): `?offline=N` N players without network, `?autoplay=hunt` test
// drive, `?drive=quick` quick match on load, `?profile=name` separate guest account,
// `?gateway=ws://address` a different gateway, `?quality=0..3` graphics quality (0 low, 1 medium,
// 2 high, 3 ultra). Touch uses 0 for performance and 1..3 for detailed weapons.
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { Core, HEADER, STRIDE, TICK_HZ } from './core.js';
import { Net } from './net.js';
import { World } from './world.js';
import { WeaponView } from './weapon.js';
import { Avatar, loadSoldier } from './avatar.js';
import { Effects } from './effects.js';
import { Audio } from './audio.js';
import { Hud } from './hud.js';
import { Menu } from './menu.js';
import { Touch } from './touch.js';
import { Grenades } from './grenades.js';

const EYE = 0.7;
const BTN = { jump: 1, fire: 2, reload: 4, sprint: 8, aim: 16, swap: 32, frag: 64, smoke: 128 };
const PITCH_LIMIT = 1.5;
const TAU = Math.PI * 2;
const params = new URLSearchParams(location.search);
const $ = (id) => document.getElementById(id);
const lerp = THREE.MathUtils.lerp;
const clamp = THREE.MathUtils.clamp;
const wrap = (value, lo, hi) => lo + ((((value - lo) % (hi - lo)) + (hi - lo)) % (hi - lo));
const smoothstep = THREE.MathUtils.smoothstep;

const isTouch = params.has('touch') || (navigator.maxTouchPoints > 0 && matchMedia('(pointer: coarse)').matches);
const isMac = /Mac/.test(navigator.userAgentData?.platform ?? navigator.platform ?? '');
// Aim toggles by default on Macs: a trackpad or Magic Mouse cannot hold the right button and
// click the left one at the same time, so a held aim made firing while aiming impossible.
const settings = { mouse: 0.0022, touch: 0.0052, volume: 0.8, quality: isTouch ? 1 : 2, aimToggle: isMac };
try { Object.assign(settings, JSON.parse(localStorage.getItem('skirmish.settings') ?? '{}')); } catch { /* private mode */ }
// A phone may have a desktop High/Ultra setting stored, or a bookmarked
// ?quality=2 URL. Never enable the desktop render targets on touch controls.
const qualityKey = isTouch ? 'mobileQuality' : 'quality';
const requested = Number(params.get('quality') ?? settings[qualityKey] ?? settings.quality);
const quality = Number.isInteger(requested) ? clamp(requested, 0, isTouch ? 1 : 3) : 0;
const worldQuality = isTouch ? 0 : quality;
const saveSettings = () => { try { localStorage.setItem('skirmish.settings', JSON.stringify(settings)); } catch { /* private mode */ } };

const statusEl = $('status');
const canvas = $('view');
// Mobile draws both the yard and weapon straight to the canvas. Use its native
// MSAA buffer for both passes, leaving the battery-saving Low profile unchanged.
const antialias = isTouch ? quality > 0 : quality === 0;
const renderer = new THREE.WebGLRenderer({ canvas, antialias, powerPreference: 'high-performance' });
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
renderer.toneMapping = THREE.AgXToneMapping;
renderer.toneMappingExposure = 1.15;
let mobileScale = 1;
const pixelRatio = () => Math.min(window.devicePixelRatio, isTouch ? mobileScale : quality >= 2 ? 1.5 : 1.25);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(78, 1, 0.05, 600);
camera.rotation.order = 'YXZ';
const world = new World(scene, renderer, worldQuality, isTouch, isTouch && quality > 0);
if (isTouch && !world.port) world.sun.shadow.mapSize.set(512, 512);
const weapon = new WeaponView(world);
const fx = new Effects(scene);
const sfx = new Audio();
sfx.volume = settings.volume;
const hud = new Hud($('hud'));
const touch = isTouch ? new Touch($('touch')) : null;
const grenades = new Grenades(scene, world, fx, touch, sfx);
const utilityKey = code => code === 'KeyG' ? BTN.frag : code === 'KeyH' ? BTN.smoke : 0;
if (touch) touch.onUtility = (bit, action) => grenades.input(bit, action);
document.body.classList.toggle('touch', isTouch);

let composer = null;
let ao = null;
if (worldQuality >= 1) {
  const target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: quality >= 2 ? 4 : 2 });
  composer = new EffectComposer(renderer, target);
  composer.addPass(new RenderPass(scene, camera));
  if (quality >= 3) {
    // Ambient occlusion (ultra quality only: it noticeably lowers the frame rate). At other
    // quality levels contact shadows come from the pre-drawn map in the surface shader.
    ao = new GTAOPass(scene, camera, 1, 1);
    ao.blendIntensity = 0.85;
    ao.updateGtaoMaterial({ radius: 0.6, distanceExponent: 1.5, thickness: 1.2, scale: 1.2, samples: 10 });
    composer.addPass(ao);
  }
  // The weapon is drawn over the world: color is kept, depth is cleared.
  const weaponPass = new RenderPass(weapon.scene, weapon.camera);
  weaponPass.clear = false;
  weaponPass.clearDepth = true;
  composer.addPass(weaponPass);
  composer.addPass(new UnrealBloomPass(new THREE.Vector2(1, 1), 0.32, 0.7, 1.0));
  // Color grading (before tone mapping, in linear space): slight saturation, cool shadows and
  // warm highlights, vignette.
  composer.addPass(new ShaderPass({
    uniforms: { tDiffuse: { value: null } },
    vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: /* glsl */ `
      uniform sampler2D tDiffuse;
      varying vec2 vUv;
      void main() {
        vec3 c = texture2D(tDiffuse, vUv).rgb;
        float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
        c = mix(vec3(l), c, 1.14);
        c *= mix(vec3(0.98, 0.99, 1.02), vec3(1.05, 1.0, 0.94), smoothstep(0.0, 1.1, l));
        vec2 d = vUv - 0.5;
        c *= 1.0 - dot(d, d) * 0.5;
        gl_FragColor = vec4(max(c, 0.0), 1.0);
      }`,
  }));
  composer.addPass(new OutputPass());
}

function resize() {
  const width = window.innerWidth;
  const height = window.innerHeight;
  renderer.setPixelRatio(pixelRatio());
  renderer.setSize(width, height, false);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
  composer?.setPixelRatio(pixelRatio());
  composer?.setSize(width, height);
  // Ambient occlusion runs at half resolution (it is soft, so the difference is not noticeable).
  if (ao) ao.setSize(Math.ceil(width * pixelRatio() / 2), Math.ceil(height * pixelRatio() / 2));
  // HUD and touch buttons are designed for a 720-unit height; they shrink on small screens.
  const scale = clamp(height / 720, 0.45, 1);
  document.documentElement.style.setProperty('--ui-scale', scale.toFixed(3));
  if (touch) touch.scale = scale;
}
window.addEventListener('resize', resize);

// --- State --------------------------------------------------------------------------------------
let core = null;
let net = null;
let menu = null;
let playing = false;
let online = false;
let fromRoom = false;
let matchId = null;
let yaw = 0;
let pitch = 0;
let look = { x: 0, y: 0 };
let climb = 0;
const punch = new THREE.Vector2();
const punchVelocity = new THREE.Vector2();
let fov = 78;
let stepDistance = 0;
let sprintGrace = 0;
let wasGrounded = true;
let fallSpeed = 0;
const lastEye = new THREE.Vector3(0, 3, 0);
let deathTime = 0;
let facedSpawn = false;
let localAlive = true;
let elapsed = 0;
let fpsFrames = 0;
let fpsTime = 0;
let fpsShown = 0;
let shadeTimer = 0;
let paused = false;
const avatars = new Map();
const seen = new Map();
const viewPos = new Map();
let viewFrame = 0;
/// The view reported by the core this frame (dead players have no view).
const liveView = (id) => {
  const entry = viewPos.get(id);
  return entry && entry.frame === viewFrame ? entry : undefined;
};
const killer = { name: '', color: '#fff' };
const autoplay = params.get('autoplay');
const keys = new Set();
/// Mouse buttons held, as in `MouseEvent.buttons`: 1 left, 2 right, 4 middle.
let mouseButtons = 0;
/// Aim switched on by a click in toggle mode (see `settings.aimToggle`).
let aimLatched = false;

// --- Input --------------------------------------------------------------------------------------
window.addEventListener('keydown', (event) => {
  if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return;
  keys.add(event.code);
  if (!touch && playing && !paused && !event.repeat && document.pointerLockElement === canvas) {
    grenades.input(utilityKey(event.code), 'hold');
  }
  if (event.code === 'Tab' || event.code === 'Space') event.preventDefault();
});
window.addEventListener('keyup', (event) => {
  keys.delete(event.code);
  if (!touch) grenades.input(utilityKey(event.code), 'release');
});
window.addEventListener('blur', () => { keys.clear(); mouseButtons = 0; grenades.cancel(); touch?.reset(); });
// Buttons are read from `event.buttons` (the full set held), not from which button changed: a
// second button pressed while another is held ("chorded") arrives as a pointermove, not as a
// pointerdown, and some browsers/devices skip the matching mousedown, so counting single
// presses and releases lost the left click while the right one (aim) was held.
const BUTTON_BITS = [1, 4, 2, 8, 16];
function pressButtons(event) {
  if (!playing || touch || document.pointerLockElement !== canvas) return;
  const before = mouseButtons;
  mouseButtons = event.buttons ?? mouseButtons;
  // A press with `buttons` not yet updated (seen on some macOS setups): count the button itself.
  if (event.type.endsWith('down')) mouseButtons |= BUTTON_BITS[event.button] ?? 0;
  if (settings.aimToggle && (mouseButtons & 2) && !(before & 2)) aimLatched = !aimLatched;
}
canvas.addEventListener('pointerdown', (event) => {
  sfx.unlock();
  if (!playing || touch || event.pointerType === 'touch') return;
  if (document.pointerLockElement !== canvas) {
    if (!paused) lockPointer();
    return;
  }
  pressButtons(event);
});
canvas.addEventListener('mousedown', pressButtons);
// A chorded press or release is a pointermove whose `button` names the button that changed
// (plain moves have -1 and are ignored: Chrome also sends synthetic ones with stale `buttons`).
document.addEventListener('pointermove', (event) => { if (event.pointerType !== 'touch' && event.button >= 0) pressButtons(event); });
window.addEventListener('pointerup', (event) => { mouseButtons = event.buttons ?? 0; });
window.addEventListener('mouseup', (event) => { mouseButtons = event.buttons ?? 0; });
canvas.addEventListener('contextmenu', (event) => event.preventDefault());
document.addEventListener('mousemove', (event) => {
  if (!playing || document.pointerLockElement !== canvas) return;
  const scale = settings.mouse * lerp(1, 0.55, weapon.aim);
  look.x += event.movementX * scale;
  look.y += event.movementY * scale;
});
// Esc releases the pointer lock: during a match this opens the pause menu.
document.addEventListener('pointerlockchange', () => {
  mouseButtons = 0;
  if (playing && !touch && !autoplay && document.pointerLockElement !== canvas) openPause();
});
document.addEventListener('click', () => sfx.unlock(), { once: true });
if (touch) touch.onPause = () => openPause();

/// Locks the pointer. The browser only allows this inside a user gesture; if refused (e.g. when
/// a match starts on its own) we wait for the player to click the canvas.
function lockPointer(reopenPause = false) {
  try {
    const request = canvas.requestPointerLock?.();
    // Chrome refuses a new lock for about a second after Esc released one: the pause menu comes
    // back instead of leaving the game running without mouse input (which looked frozen).
    request?.catch?.(() => { if (reopenPause && playing && !paused && !touch && !autoplay) openPause(); });
  } catch { /* not supported */ }
}

function readInput() {
  if (autoplay) return autoInput();
  if (paused) return [0, 0, 0];
  if (touch) {
    const delta = touch.takeLook();
    const scale = settings.touch * lerp(1, 0.5, weapon.aim);
    look.x += delta.x * scale;
    look.y += delta.y * scale;
    let buttons = touch.buttons;
    if (touch.sprinting) buttons |= BTN.sprint;
    return [touch.move.x, touch.move.y, buttons];
  }
  if (document.pointerLockElement !== canvas) return [0, 0, 0];
  const key = (code) => (keys.has(code) ? 1 : 0);
  let buttons = 0;
  if (key('Space')) buttons |= BTN.jump;
  if (mouseButtons & 1) buttons |= BTN.fire;
  if (settings.aimToggle ? aimLatched : (mouseButtons & 2)) buttons |= BTN.aim;
  if (key('KeyR')) buttons |= BTN.reload;
  if (key('ShiftLeft') || key('ShiftRight')) buttons |= BTN.sprint;
  if (key('KeyQ') || key('Digit1') || key('Digit2')) buttons |= BTN.swap;
  return [key('KeyD') - key('KeyA'), key('KeyS') - key('KeyW'), buttons];
}

/// Test drive. "hunt": turns to the nearest opponent, closes in and fires.
function autoInput() {
  const info = core.info();
  if (autoplay === 'hunt' && info.length >= HEADER + 2 * STRIDE) {
    const local = clamp(core.localSlot(), 0, info[0] - 1);
    const me = HEADER + local * STRIDE;
    let best = -1;
    let bestD = Infinity;
    for (let slot = 0; slot < info[0]; slot++) {
      const at = HEADER + slot * STRIDE;
      if (slot === local || info[at + 6] > 0) continue;
      const d = Math.hypot(info[at] - info[me], info[at + 1] - info[me + 1], info[at + 2] - info[me + 2]);
      if (d < bestD) { bestD = d; best = slot; }
    }
    if (best >= 0) {
      const at = HEADER + best * STRIDE;
      const to = [info[at] - info[me], info[at + 1] + 0.2 - info[me + 1] - EYE, info[at + 2] - info[me + 2]];
      const wantYaw = Math.atan2(-to[0], -to[2]);
      const wantPitch = Math.atan2(to[1], Math.hypot(to[0], to[2])) - info[me + 17];
      const turn = wrap(wantYaw - yaw, -Math.PI, Math.PI);
      look.x = -turn * 0.25;
      look.y = -(wantPitch - pitch) * 0.25;
      const fire = Math.abs(turn) < 0.05 && Math.floor(elapsed * 6) % 2 === 0 ? BTN.fire : 0;
      return [0, bestD > 9 ? -1 : 0, fire];
    }
  }
  look.x += 0.004;
  return [0.3, -1, (Math.floor(elapsed * 2) % 3 !== 0 ? BTN.fire : 0) | (Math.floor(elapsed) % 4 === 3 ? BTN.jump : 0)];
}

// --- Match flow ---------------------------------------------------------------------------------
function begin() {
  grenades.reset();
  playing = true;
  paused = false;
  aimLatched = false;
  // If a touch device is held upright, a "rotate" hint appears during play (the menu works upright too).
  document.body.classList.add('in-game');
  facedSpawn = false;
  seen.clear();
  for (const avatar of avatars.values()) scene.remove(avatar.group);
  avatars.clear();
  lastShadow = 0;
  fx.clearDecals();
  menu.visible = false;
  $('pause').hidden = true;
  hud.root.hidden = false;
  if (touch) {
    touch.reset();
    touch.root.hidden = false;
  } else if (!autoplay) {
    lockPointer();
  }
}

function startOffline(players) {
  online = false;
  core.startOffline(Math.max(players, 1));
  begin();
}

function leaveMatch() {
  grenades.reset();
  if (online) net.leaveMatch();
  core.stop();
  flushPackets();
  online = false;
  fromRoom = false;
  matchId = null;
  playing = false;
  document.body.classList.remove('in-game');
  paused = false;
  weapon.visible = false;
  hud.root.hidden = true;
  $('pause').hidden = true;
  statusEl.hidden = true;
  if (touch) touch.root.hidden = true;
  if (document.pointerLockElement === canvas) document.exitPointerLock();
  menu.visible = true;
  menu.render();
}

function openPause() {
  grenades.cancel();
  if (!playing) return;
  paused = true;
  $('pause').hidden = false;
  if (touch) {
    touch.reset();
    touch.root.hidden = true;
  }
}

function resume() {
  paused = false;
  $('pause').hidden = true;
  if (touch) touch.root.hidden = false;
  else lockPointer(true);
}

function buildPause() {
  const root = $('pause');
  root.innerHTML = `<div class="card"><h2>PAUSED</h2>
    <label>${touch ? 'Look sensitivity' : 'Mouse sensitivity'}<input type="range" id="set-sens" min="0" max="100"></label>
    <label>Volume<input type="range" id="set-volume" min="0" max="100"></label>
    ${touch ? '' : '<label>Aim (right click)<select id="set-aim"><option value="0">Hold</option><option value="1">Toggle</option></select></label>'}
    <label>Graphics<select id="set-quality">${touch
      ? '<option value="0">Performance</option><option value="1">Detailed weapons</option>'
      : '<option value="0">Low</option><option value="1">Medium</option><option value="2">High</option><option value="3">Ultra</option>'}</select></label>
    <p class="note" id="set-note" hidden>Graphics changes apply after reloading the page.</p>
    <button class="primary" id="pause-resume">Resume</button>
    <button id="pause-leave">Leave match</button></div>`;
  const range = touch ? [0.0015, 0.012] : [0.0006, 0.006];
  const sens = $('set-sens');
  sens.value = String(((touch ? settings.touch : settings.mouse) - range[0]) / (range[1] - range[0]) * 100);
  sens.addEventListener('input', () => {
    const value = range[0] + (Number(sens.value) / 100) * (range[1] - range[0]);
    if (touch) settings.touch = value; else settings.mouse = value;
    saveSettings();
  });
  const volume = $('set-volume');
  volume.value = String(settings.volume * 100);
  volume.addEventListener('input', () => {
    settings.volume = Number(volume.value) / 100;
    sfx.setVolume(settings.volume);
    saveSettings();
  });
  const aim = $('set-aim');
  if (aim) {
    aim.value = settings.aimToggle ? '1' : '0';
    aim.addEventListener('change', () => {
      settings.aimToggle = aim.value === '1';
      aimLatched = false;
      saveSettings();
    });
  }
  const pick = $('set-quality');
  pick.value = String(clamp(quality, 0, 3));
  pick.addEventListener('change', () => {
    settings[qualityKey] = Number(pick.value);
    $('set-note').hidden = settings[qualityKey] === quality;
    saveSettings();
  });
  $('pause-resume').addEventListener('click', resume);
  $('pause-leave').addEventListener('click', leaveMatch);
}

function flushPackets() {
  for (let packet = core.nextPacket(); packet; packet = core.nextPacket()) {
    if (online) net.sendPacket(packet);
  }
}

/// Returns to the menu when the room's match ends (the room reopens); room member names map to
/// slots in order (the match is created in member order).
function followRoom() {
  // If the match came from a room, the room shows as "playing"; track it once seen (the state
  // snapshot may arrive after the match notification).
  if (playing && online && !fromRoom && menu.roomPlaying()) fromRoom = true;
  if (!playing || !fromRoom) return;
  if (!menu.roomPlaying() && net.ready) {
    console.log(statusLine('SOCIAL match over'));
    leaveMatch();
    return;
  }
  if (menu.inRoom()) hud.names = net.snapshot.room.members.map((m) => m.name);
}

/// Watches the connection during an online match: a socket that looks open but has gone silent
/// is reopened (dead TCP connections after sleep or a network change can take minutes to close
/// by themselves), and a match that cannot be reached for a long time is left with a message
/// instead of standing still forever.
let lostSince = 0;
function watchConnection(now) {
  if (!playing || !online) { lostSince = 0; return; }
  if (net.connected && now - net.heard > 4000) net.reconnect();
  if (core.state() === 4 && net.connected) { lostSince = 0; return; }
  if (!lostSince) lostSince = now;
  if (now - lostSince > 30000) {
    console.log(statusLine('MATCH connection lost'));
    leaveMatch();
    menu.say('Lost the connection to the match.');
  }
}

function checkRejected() {
  if (!playing || core.state() !== 5) return;
  const reason = core.rejectReason();
  console.log(`MATCH rejected reason=${reason}`);
  leaveMatch();
  menu.say(reason === 1 ? 'This version is out of date. Reload the page to play online.' : reason === 2 ? 'That match is full.' : 'The match server refused to connect.');
}

// --- Frame --------------------------------------------------------------------------------------
function statusLine(prefix) {
  const info = core.info();
  let line = `${prefix} state=${core.state()} slot=${core.localSlot()} fps=${fpsShown}`;
  if (info.length >= HEADER) {
    line += ` tick=${info[1]} players=${info[0]}`;
    for (let slot = 0; slot < info[0]; slot++) {
      const at = HEADER + slot * STRIDE;
      line += ` p${slot}[hp=${info[at + 5]} k=${info[at + 9]} d=${info[at + 10]} shots=${info[at + 18]} hits=${info[at + 23]}]`;
    }
  }
  if (online) line += ` rtt=${core.stat(0).toFixed(0)} checksums=${core.stat(6)} desync=${core.stat(7)} rollbacks=${core.stat(4)}`;
  return line;
}

const tmp = { a: new THREE.Vector3(), b: new THREE.Vector3(), q: new THREE.Quaternion(), e: new THREE.Euler(0, 0, 0, 'YXZ') };

function play(delta) {
  const input = readInput();
  if (grenades.held || grenades.queued) {
    input[2] &= BTN.sprint | BTN.jump;
    if (grenades.queued && grenades.ready) input[2] |= grenades.queued;
  }
  yaw = wrap(yaw - look.x, 0, TAU);
  pitch = clamp(pitch - look.y, -PITCH_LIMIT, PITCH_LIMIT);
  const turned = look;
  look = { x: 0, y: 0 };
  core.setInput(input[0], input[1], input[2], yaw, pitch);
  core.process(delta);
  flushPackets();
  const info = core.info();
  if (info.length < HEADER) {
    // Match not started yet: connecting or downloading state.
    hud.root.hidden = true;
    weapon.visible = false;
    statusEl.hidden = false;
    statusEl.textContent = core.state() === 5 ? 'Connection refused' : 'Connecting…';
    idleCamera();
    return;
  }
  // Connection trouble mid-match (the core reconnects on its own; the WebSocket reconnects in
  // `Net`): the world stands still meanwhile, so say why instead of looking frozen.
  const reconnecting = online && (core.state() !== 4 || !net.connected);
  // A match that started on its own cannot take the mouse until the player clicks.
  const needsClick = !touch && !autoplay && !paused && document.pointerLockElement !== canvas;
  if (reconnecting || needsClick) {
    const text = reconnecting ? 'Connection lost — reconnecting…' : 'Click to play';
    statusEl.hidden = false;
    if (statusEl.textContent !== text) statusEl.textContent = text;
  } else if (!statusEl.hidden) {
    statusEl.hidden = true;
  }
  hud.root.hidden = false;
  const players = info[0];
  const local = clamp(core.localSlot(), 0, players - 1);

  // View objects are reused (to avoid per-frame allocations).
  viewFrame += 1;
  const views = core.views();
  for (let i = 0; i < views.length; i += 9) {
    let entry = viewPos.get(views[i]);
    if (!entry) {
      entry = { pos: new THREE.Vector3(), rot: new THREE.Quaternion(), frame: 0 };
      viewPos.set(views[i], entry);
    }
    entry.pos.set(views[i + 2], views[i + 3], views[i + 4]);
    entry.rot.set(views[i + 5], views[i + 6], views[i + 7], views[i + 8]);
    entry.frame = viewFrame;
  }
  const me = HEADER + local * STRIDE;
  const alive = info[me + 6] <= 0;
  const view = liveView(info[me + 30]);
  if (alive && view) lastEye.copy(view.pos).add(tmp.a.set(0, EYE, 0));
  // Face the center of the map on first spawn and every respawn.
  if (alive && (!facedSpawn || !localAlive)) {
    facedSpawn = true;
    yaw = wrap(Math.atan2(info[me], info[me + 2]), 0, TAU);
    pitch = 0;
    if (!localAlive) sfx.play('respawn', -8);
  }
  if (!alive && localAlive) deathTime = 0;
  if (!alive) aimLatched = false;
  localAlive = alive;

  events(info, players, local);
  const thrown = grenades.update(info, local, delta);
  if (thrown) weapon.throwUtility(thrown);
  updateAvatars(delta, info, players, local);
  updateCamera(delta, info, me, alive, input[2], turned, input[1] < 0);
  updateHud(delta, info, players, local, me, alive);
  weapon.showThrow(grenades.held || grenades.queued, delta, alive && !paused);
  // The WASM preview can grow memory. Read it after consuming this frame's views.
  grenades.preview(core, camera, weapon, yaw, pitch, delta);
}

/// Derives events from counter increments: shots, hits, damage, deaths.
function events(info, players, local) {
  for (let slot = 0; slot < players; slot++) {
    const at = HEADER + slot * STRIDE;
    const now = { shots: info[at + 18], hits: info[at + 23], deaths: info[at + 10], damage: info[at + 25], kills: info[at + 9] };
    const before = seen.get(slot);
    seen.set(slot, now);
    if (!before) continue;
    const body = new THREE.Vector3(info[at], info[at + 1], info[at + 2]);
    const shots = now.shots - before.shots;
    if (shots > 0 && shots < 6) {
      const end = new THREE.Vector3(info[at + 19], info[at + 20], info[at + 21]);
      const kind = info[at + 22];
      const pistol = info[at + 11] === 1;
      let start;
      if (slot === local) {
        weapon.fire();
        start = weapon.muzzlePosition(camera);
        fx.flash(start, 5);
        sfx.play(pistol ? 'pistol' : 'rifle', -5, 0.96 + Math.random() * 0.08);
        const kick = (pistol ? 1.4 : 1) * lerp(1, 0.6, weapon.aim);
        punchVelocity.x += (Math.random() - 0.5) * kick;
        punchVelocity.y += kick;
      } else {
        const avatar = avatars.get(slot);
        start = avatar ? avatar.muzzlePosition() : body.clone().add(tmp.a.set(0, EYE, 0));
        avatar?.fire();
        fx.flash(start, 7);
        sfx.playAt(pistol ? 'pistol' : 'rifle', start, 2, 0.94 + Math.random() * 0.09);
      }
      fx.tracer(start, end);
      grenades.cut(slot === local ? lastEye : start, end);
      const dir = end.clone().sub(start).normalize();
      if (kind === 0) {
        const hit = world.raycast(end.clone().addScaledVector(dir, -0.4), end.clone().addScaledVector(dir, 0.4));
        fx.impact(hit ? hit.point : end, hit ? hit.normal : dir.clone().negate());
        if (slot !== local || start.distanceTo(end) < 25) sfx.playAt('impact', end, -6, 0.8 + Math.random() * 0.5);
      } else if (kind === 1 || kind === 2) {
        fx.flesh(end, dir.clone().negate());
      }
    }
    if (slot === local && now.hits > before.hits) {
      const head = info[at + 24] === 2;
      const killed = now.kills > before.kills;
      hud.hit(head, killed);
      sfx.play(killed ? 'kill' : head ? 'headshot' : 'hit', -4);
    }
    if (slot === local && now.damage > before.damage) {
      const attacker = clamp(info[at + 26], 0, players - 1);
      const from = HEADER + attacker * STRIDE;
      // Attacker direction relative to view: 0 ahead, positive to the right.
      const angle = wrap(Math.atan2(-(info[from] - info[at]), -(info[from + 2] - info[at + 2])) - yaw, -Math.PI, Math.PI);
      hud.damage(-angle, now.damage - before.damage);
      sfx.play('hurt', -3);
      punchVelocity.x += (Math.random() - 0.5) * 3;
      punchVelocity.y += Math.random() * 2.5 - 1;
    }
    if (now.deaths > before.deaths) {
      const by = clamp(info[at + 27], 0, players - 1);
      hud.localSlot = local;
      hud.killFeed(by, slot, info[at + 28] > 0);
      if (slot === local) {
        sfx.play('death', -2);
        killer.name = by !== local ? hud.playerName(by) : '';
        killer.color = hud.playerColor(by);
      } else if (avatars.has(slot)) {
        avatars.get(slot).die();
        sfx.playAt('death', avatars.get(slot).group.position, 0);
      }
      if (by === local && slot !== local) hud.banner(`ELIMINATED  ${hud.playerName(slot)}`);
    }
  }
}

function updateAvatars(delta, info, players, local) {
  for (let slot = 0; slot < players; slot++) {
    if (slot === local) continue;
    const at = HEADER + slot * STRIDE;
    let avatar = avatars.get(slot);
    if (!avatar) {
      avatar = new Avatar(slot);
      scene.add(avatar.group);
      avatars.set(slot, avatar);
    }
    const view = liveView(info[at + 30]);
    const alive = info[at + 6] <= 0;
    if (alive && view) {
      if (avatar.dying > 0 || !avatar.group.visible) avatar.revive();
      tmp.e.setFromQuaternion(view.rot, 'YXZ');
      const speed = info[at + 29];
      const grounded = info[at + 8] > 0;
      avatar.update(delta, view.pos, tmp.e.y, tmp.e.x, speed, grounded);
      // Opponent footsteps.
      const rate = 1.6 + speed * 0.22;
      if (speed > 3 && grounded && (elapsed * rate + slot * 0.37) % 1 < delta * rate) {
        sfx.playAt('step', tmp.a.copy(view.pos).setY(view.pos.y - 0.9), -4, 0.85 + Math.random() * 0.25);
      }
    } else {
      avatar.update(delta, avatar.group.position, avatar.group.rotation.y, 0, 0, true);
    }
  }
}

function updateCamera(delta, info, me, alive, buttons, turned, forward) {
  // Recoil: the simulation's climb is applied to the aim (bullets go where you see), plus a
  // short-lived visual kick on top.
  climb = lerp(climb, info[me + 17], 1 - Math.exp(-delta * 28));
  punchVelocity.addScaledVector(punch, -160 * delta).multiplyScalar(Math.max(0, 1 - 18 * delta));
  punch.addScaledVector(punchVelocity, delta);
  const speed = info[me + 29];
  const grounded = info[me + 8] > 0;
  const aiming = (buttons & BTN.aim) !== 0;
  // Brief speed dips on ramps or tight turns must not pulse the FOV.
  // Release and ADS still stop the effect immediately. Firing only lowers the weapon.
  const wantsSprint = alive && forward && !aiming && (buttons & BTN.sprint) !== 0;
  if (!wantsSprint) sprintGrace = 0;
  else if (speed > 6) sprintGrace = 0.16;
  else sprintGrace = Math.max(0, sprintGrace - delta);
  const sprinting = sprintGrace > 0;
  if (buttons & BTN.fire) weapon.holdFire();
  const reloadTotal = Math.max(info[me + 15], 1);
  const reload = info[me + 14] <= 0 ? 0 : clamp(1 - info[me + 14] / reloadTotal, 0.001, 1);
  const weaponId = info[me + 11];

  if (alive) {
    camera.position.copy(lastEye);
    camera.rotation.set(pitch + climb + punch.y * 0.012, yaw + punch.x * 0.008, punch.x * 0.006);
    weapon.visible = true;
    if (grounded) {
      stepDistance += speed * delta;
      if (stepDistance > (sprinting ? 2.5 : 2.1)) {
        stepDistance = 0;
        sfx.play('step', -13, 0.85 + Math.random() * 0.25);
      }
      if (!wasGrounded) {
        const impact = clamp(fallSpeed / 9, 0.2, 1);
        weapon.land(impact);
        punchVelocity.y -= impact * 2;
        sfx.play('land', -10 + impact * 6);
      }
      fallSpeed = 0;
    } else {
      fallSpeed += 20 * delta;
    }
    wasGrounded = grounded;
    let targetFov = 78;
    if (weapon.aim > 0.01) targetFov = lerp(78, weaponId === 0 ? 52 : 64, weapon.aim);
    else if (sprinting) targetFov = 84;
    fov = lerp(fov, targetFov, 1 - Math.exp(-delta * 14));
    camera.fov = fov;
  } else {
    // Death camera: rises from where you fell and turns toward the killer.
    deathTime += delta;
    weapon.visible = false;
    const rise = smoothstep(deathTime, 0, 1.2);
    const back = tmp.a.set(Math.sin(yaw), 0, Math.cos(yaw)).multiplyScalar(rise * 2.4);
    camera.position.copy(lastEye).add(back);
    camera.position.y += -0.9 + rise * 2.6;
    const target = tmp.b.copy(lastEye);
    target.y -= 0.6;
    const players = info[0];
    const from = HEADER + clamp(info[me + 27], 0, players - 1) * STRIDE;
    if (from !== me && info[from + 6] <= 0) target.lerp(new THREE.Vector3(info[from], info[from + 1] + 0.4, info[from + 2]), 0.5 * rise);
    if (camera.position.distanceTo(target) > 0.1) camera.lookAt(target);
    camera.fov = lerp(camera.fov, 70, 1 - Math.exp(-delta * 6));
  }
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld();
  weapon.update(delta, camera, weaponId, aiming, speed, grounded, sprinting, reload, turned, info[me + 12] === 0);
  // Sunlight on the weapon: can the eye see the sun (checked a few times per second).
  shadeTimer -= delta;
  if (shadeTimer <= 0) {
    shadeTimer = 0.12;
    const toSun = tmp.a.copy(world.sunDirection).multiplyScalar(-60).add(camera.position);
    weapon._lit = world.raycast(camera.position, toSun) ? 0 : 1;
  }
  weapon.setShade(weapon._lit ?? 1, delta);
}

const hudState = {};

function updateHud(delta, info, players, local, me, alive) {
  const reloadTotal = Math.max(info[me + 15], 1);
  const speed = info[me + 29];
  const scores = [];
  for (let slot = 0; slot < players; slot++) {
    const at = HEADER + slot * STRIDE;
    scores.push([info[at + 9], info[at + 10]]);
  }
  Object.assign(hudState, {
    localSlot: local,
    alive,
    hp: info[me + 5],
    ammo: info[me + 12],
    magazine: info[me + 13],
    weapon: info[me + 11],
    reload: info[me + 14] <= 0 ? 0 : clamp(1 - info[me + 14] / reloadTotal, 0.001, 1),
    spread: clamp(info[me + 16] * 0.75 + (speed / 7.6) * 0.5 + (info[me + 8] > 0 ? 0 : 0.9), 0, 1.6),
    aim: weapon.aim,
    respawnSeconds: info[me + 6] / TICK_HZ,
    protect: info[me + 7] / TICK_HZ,
    timeLeft: info[2] / TICK_HZ,
    intermission: info[3] / TICK_HZ,
    winner: info[5],
    fragLimit: info[6],
    showScores: keys.has('Tab') || (touch?.scoresOn ?? false),
    fps: fpsShown,
    mobileScale: isTouch ? Math.round(mobileScale * 100) : 0,
    ping: online && core.state() === 4 ? Math.round(core.stat(0)) : -1,
    scores,
    killerName: killer.name,
    killerColor: killer.color,
  });
  hud.update(delta, hudState);
}

/// Slowly orbiting overview behind the menu.
function idleCamera() {
  const angle = elapsed * 0.05;
  camera.position.set(Math.cos(angle) * 30, 11, Math.sin(angle) * 30);
  camera.lookAt(0, 1.5, 0);
  camera.fov = 60;
  camera.updateProjectionMatrix();
  weapon.visible = false;
  weapon.update(0.016, camera, 0, false, 0, true, false, 0, { x: 0, y: 0 });
}

let last = performance.now();
let nextMobileFrame = 0;
let lastLog = 0;
let lastShadow = 0;
let slowWindows = 0;
let fastWindows = 0;
let scaleCeiling = world.port ? Math.min(1.25, Math.max(1, window.devicePixelRatio)) : 1;

// Change the 3D buffer only after sustained pressure. HUD and touch coordinates stay in CSS pixels.
function adaptResolution(fps) {
  slowWindows = fps < 55 ? slowWindows + 1 : 0;
  fastWindows = fps >= 59 ? fastWindows + 1 : 0;
  const step = slowWindows >= (fps < 40 ? 2 : 3) ? -0.125 : fastWindows >= 12 ? 0.125 : 0;
  if (!step) return;
  slowWindows = fastWindows = 0;
  // Reserve the last reduction for severe drops. Don't oscillate at a 30 Hz cap.
  if (step < 0 && mobileScale <= 0.75 && fps >= 25) return;
  // Stop retrying an oversampled resolution if the device couldn't sustain it.
  if (step < 0 && mobileScale > 1) scaleCeiling = Math.max(1, mobileScale + step);
  const next = clamp(mobileScale + step, 0.625, scaleCeiling);
  if (next === mobileScale) return;
  mobileScale = next;
  renderer.setPixelRatio(pixelRatio());
}

function frame(now) {
  requestAnimationFrame(frame);
  // Use a rolling deadline so fractional refresh intervals don't accumulate drift.
  // Never skip a normal 60 Hz frame after a stall.
  const interval = now - last;
  if (isTouch) {
    const period = 1000 / 60;
    if (interval < period - 1 && now < nextMobileFrame - 1) return;
    nextMobileFrame = now - nextMobileFrame >= period
      ? now + period
      : Math.min(now, nextMobileFrame) + period;
  }
  const delta = Math.min(interval / 1000, 0.1);
  last = now;
  elapsed += delta;
  fpsFrames += 1;
  fpsTime += interval / 1000;
  if (fpsTime >= 0.5) {
    fpsShown = Math.round(fpsFrames / fpsTime);
    if (isTouch && playing && !paused && !document.hidden) adaptResolution(fpsShown);
    fpsFrames = 0;
    fpsTime = 0;
  }
  if (core) {
    followRoom();
    checkRejected();
    watchConnection(now);
    if (playing) play(delta);
    else idleCamera();
  }
  fx.update(delta, camera.position);
  camera.getWorldDirection(tmp.a);
  sfx.listen(camera.position, tmp.a, camera.up);
  world.road?.update(renderer, scene, camera, world.floor, now);
  // Static scenery dominates the shadow pass. Refresh moving shadows at 10 Hz on Low.
  if (worldQuality === 0 && (avatars.size || lastShadow === 0) && now - lastShadow >= 100) {
    world.sun.shadow.needsUpdate = true;
    lastShadow = now;
  }
  if (composer) {
    composer.render(delta);
  } else {
    renderer.autoClear = true;
    renderer.render(scene, camera);
    renderer.autoClear = false;
    renderer.clearDepth();
    renderer.render(weapon.scene, weapon.camera);
  }
  if ((autoplay || params.has('drive')) && core && elapsed - lastLog >= 2) {
    lastLog = elapsed;
    console.log(statusLine('SKIRMISH STATUS'));
  }
}

// The browser produces no frames while the tab is in the background. During a match the core
// still advances (without drawing): the player is not dropped and needs no resync on return.
let hiddenLast = 0;
setInterval(() => {
  if (!document.hidden || !core || !playing) { hiddenLast = 0; return; }
  const now = performance.now();
  const delta = hiddenLast ? Math.min((now - hiddenLast) / 1000, 0.25) : 0.05;
  hiddenLast = now;
  core.setInput(0, 0, 0, yaw, pitch);
  core.process(delta);
  flushPackets();
  last = now;
}, 50);

/// Warm-up: pooled effects and a player model are drawn visibly for one frame so shaders compile
/// at startup and the game does not stutter on the first shot or first opponent.
function warmUp() {
  const dummy = new Avatar(0);
  dummy.group.visible = true;
  dummy.group.position.set(0, -30, 0);
  scene.add(dummy.group);
  const shown = [];
  for (const object of [fx.tracers[0].mesh, fx.decals[0], ...weapon._flashes]) {
    shown.push([object, object.visible]);
    object.visible = true;
  }
  weapon.visible = true;
  weapon.update(0.016, camera, 0, false, 0, true, false, 0, { x: 0, y: 0 });
  grenades.warmUp(camera);
  if (composer) composer.render(0.016);
  else {
    renderer.render(scene, camera);
    renderer.render(weapon.scene, weapon.camera);
  }
  for (const [object, visible] of shown) object.visible = visible;
  weapon.showThrow(128, .25, true);
  renderer.render(weapon.scene, weapon.camera);
  weapon.showThrow(0, 0, false);
  grenades.reset();
  scene.remove(dummy.group);
  weapon.visible = false;
}

/// Loading-screen step text and progress bar (0..1).
function loading(text, progress) {
  $('loading-text').textContent = text;
  $('loading-bar').style.width = `${Math.round(progress * 100)}%`;
}

/// Waits for the next frame (so loading-screen text is drawn before a heavy step).
const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));

// Deployment may append `?v=<version>` to the URLs in index.html; the map and core are requested
// with the same version so the browser cache does not serve stale files after an update.
const VERSION = new URL(import.meta.url).search;

async function start() {
  resize();
  // No frames are drawn until ready: the loading screen covers everything.
  loading('Loading map…', 0.1);
  await Promise.all([
    world.load(`level.json${VERSION}`),
    ...(isTouch ? [world.loadProbe()] : []),
    ...(quality > 0 ? [weapon.load(world.anisotropy, isTouch)] : []),
    ...(worldQuality > 0 ? [loadSoldier()] : []),
  ]);
  loading('Building lighting…', 0.4);
  await nextFrame();
  weapon.scene.environment = world.captureReflections(renderer);
  warmUp();
  loading('Loading game core…', 0.6);
  core = await Core.load(`skirmish_web.wasm${VERSION}`);
  const gateway = params.get('gateway') ?? `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
  net = new Net(gateway);
  menu = new Menu($('menu'), $('banner'), net);
  menu.onSolo = () => startOffline(1);
  net.onPacket = (bytes) => { if (online) core.pushPacket(bytes); };
  // The gateway could not hand the match back after a reconnect (e.g. it was restarted).
  net.onRejoin = (ok) => {
    if (ok || !playing || !online) return;
    console.log(statusLine('MATCH rejoin refused'));
    leaveMatch();
    menu.say('Lost the connection to the match.');
  };
  net.onMatch = (id, slot, ticket) => {
    // After a reconnect the same match is announced again: keep the running session.
    if (playing && online && matchId === id) return;
    if (playing) core.stop();
    if (!core.startOnline(ticket)) {
      menu.say('The server sent an invalid match ticket.');
      return;
    }
    online = true;
    matchId = id;
    net.match = id;
    fromRoom = false;
    hud.names = [];
    console.log(`SOCIAL match joined id=${id} slot=${slot}`);
    begin();
  };
  buildPause();
  // Wait for the server connection (not in offline mode). If it is not up within a few seconds
  // the menu opens anyway: solo play works and the menu keeps trying to connect.
  if (!params.has('offline')) {
    loading('Connecting to server…', 0.8);
    const started = performance.now();
    // Players without an account (who will pick a name) do not wait: the welcome screen opens immediately.
    while (net.mode && !net.ready && performance.now() - started < 6000) await new Promise((resolve) => setTimeout(resolve, 100));
    if (net.mode && !net.ready) loading('Server not reachable yet — opening the menu…', 0.9);
  }
  loading('Ready', 1);
  statusEl.hidden = true;
  menu.visible = true;
  menu.render();
  idleCamera();
  last = performance.now();
  requestAnimationFrame(frame);
  // After the first frames are drawn the loading screen fades out.
  await nextFrame();
  await nextFrame();
  $('loading').classList.add('done');
  setTimeout(() => { $('loading').hidden = true; }, 600);
  // Test hook: browser tests read state from here.
  window.skirmish = { status: () => statusLine('SKIRMISH'), core, net, menu, leave: leaveMatch, input: () => readInput() };
  if (params.has('offline')) startOffline(Number(params.get('offline')));
  else if (params.get('drive') === 'quick') {
    const wait = setInterval(() => {
      if (net.ready && !playing && net.queue < 0) net.quick();
      if (playing) clearInterval(wait);
    }, 500);
  }
}

start().catch((error) => {
  console.error(error);
  $('loading').classList.add('failed');
  $('loading-text').textContent = `Could not start: ${error.message}. Reload the page to try again.`;
});
