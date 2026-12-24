import assert from 'node:assert/strict';
import { GRID, smokeField, sunVisibility } from '../web/js/smoke-field.js';

const data = new Uint8Array(4*GRID**3);
const at = (x,y,z) => 4*(x+16 + (y+12)*GRID + (z+16)*GRID**2);
const box = (p,h,q=[0,0,0,1]) => ({p,h,q});
function fill(...obstacles) {
  smokeField({x:0,y:1.36,z:0},[box([0,-.5,0],[15,.5,15]), ...obstacles],
    sunVisibility(obstacles,{x:.39,y:.265,z:1}),data);
}
fill();
assert.equal(data[at(0,0,0)],0);
assert.equal(data[at(0,-1,0)],255);
const direct = data[at(0,2,7)];
assert.equal(data[at(0,2,0)+1],255);
fill(box([0,1,.96],[.65,1,.32]));
assert.equal(data[at(0,2,3)],255);
assert.ok(data[at(0,2,0)+1] < 255);
assert.ok(data[at(0,2,7)] > direct && data[at(0,2,7)] < 255);
fill(box([0,1,.96],[10,10,.32]));
assert.equal(data[at(0,2,7)],255);
// Smoke can flow below the inclined deck, but not through it.
fill(box([0,1.36,0],[10,.16,10],[Math.sin(.08),0,0,Math.cos(.08)]));
assert.ok(data[at(0,1,6)] < 255);
assert.equal(data[at(0,7,0)],255);
fill();
assert.equal(data[at(0,2,7)],direct);
// A wall outside the 10.56 m smoke grid should still intercept sunlight.
const sun = {x:.39,y:.265,z:1};
const wall = box([3.9,3,10],[1,3,.2]);
fill(wall);
assert.equal(data[at(0,0,0)+1],0);
assert.equal(data[at(8,0,0)+1],255);
assert.equal(data[at(0,2,7)],direct);
// Camera-facing slices must not glow at solid boundaries.
assert.equal(data[at(0,-1,0)+3],0);
const roof = box([0,1.36,0],[2,.16,2]);
const lamp = {p:[0,3,0],range:8,energy:2};
const center = {x:0,y:1.36,z:0};
smokeField(center,[],sunVisibility([],sun),data,[lamp]);
assert.ok(data[at(0,0,0)+3]>0);
assert.equal(data[at(0,0,0)+2],255);
smokeField(center,[roof],sunVisibility([roof],sun),data,[lamp]);
assert.equal(data[at(0,0,0)+3],0);
assert.ok(data[at(0,0,0)+2]<255);
const rotation=[0,Math.sin(.42),0,Math.cos(.42)];
const rotated=sunVisibility([box([3.9,3,10],[1,3,.16],rotation)],sun);
assert.equal(rotated(0,0,0),0);
assert.equal(rotated(4,0,0),255);
assert.equal(rotated(4.68,3.18,12),255);
console.log('Smoke field OK');
