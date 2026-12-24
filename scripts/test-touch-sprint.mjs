// node scripts/test-touch-sprint.mjs
import assert from 'node:assert/strict';
import { Touch } from '../web/js/touch.js';

globalThis.window = { innerWidth: 844 };
const stick = { classList: {add() {}, remove() {}}, style: {}, firstChild: {style: {}} };
const touch = new Touch({ addEventListener() {}, querySelector: () => stick, querySelectorAll: () => [] });
touch.scale = 390 / 720;
function send(type, x, y, pointerId = 1, b) {
  touch._pointer({type, pointerId, target: {dataset: {b}}, preventDefault() {},
    clientX: 140 + x * 80 * touch.scale, clientY: 300 + y * 80 * touch.scale});
}
const move = (x, y) => send('pointermove', x, y);
const actions = [];
touch.onUtility = (bit, action) => actions.push([bit, action]);
send('pointerdown', 0, 0, 3, 'smoke');
send('pointermove', 1, 1, 3);
assert.ok(touch.takeLook().x > 0);
assert.equal(touch.buttons & 192, 0);
send('pointercancel', 1, 1, 3);
send('pointerdown', 0, 0, 4, 'frag');
send('pointerup', 0, 0, 4);
assert.deepEqual(actions, [[128, 'hold'], [128, 'cancel'], [64, 'hold'], [64, 'release']]);
send('pointerdown', 0, 0);
move(0, -.6);
assert.equal(touch.sprinting, false);
move(0, -1);
assert.equal(touch.sprinting, true);
for (let i = 0; i < 1800; i++) {
  move(1.5 * Math.sin(i / 50), -.6 + .12 * Math.sin(i / 11));
  if (i === 50) send('pointerdown', 0, 0, 2, 'fire');
  if (i === 60) send('pointerup', 0, 0, 2, 'fire');
  assert.equal(touch.sprinting, true, 'lost sprint while steering at frame ' + i);
  assert.ok(Math.abs(Math.hypot(touch.move.x, touch.move.y) - 1) < 1e-6);
}
move(1, 0);
assert.equal(touch.sprinting, false);
move(.8, -.3);
assert.equal(touch.sprinting, true);
move(0, -.2);
move(0, -.6);
assert.equal(touch.sprinting, false);
move(.8, -.65);
assert.equal(touch.sprinting, true);
move(0, 1);
move(0, -.6);
assert.equal(touch.sprinting, false);
for (const event of ['pointerup', 'pointercancel', 'reset']) {
  move(0, -1);
  assert.equal(touch.sprinting, true);
  if (event === 'reset') touch.reset();
  else send(event, 0, 0);
  assert.equal(touch.sprinting, false);
  assert.deepEqual(touch.move, {x: 0, y: 0});
  send('pointerdown', 0, 0);
  move(0, -.55);
  assert.equal(touch.sprinting, false);
}
