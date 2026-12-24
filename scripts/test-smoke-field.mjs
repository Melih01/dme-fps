import assert from 'node:assert/strict';
import { GRID, smokeField } from '../web/js/smoke-field.js';

const data = new Uint8Array(2*GRID**3);
const at = (x,y,z) => 2*(x+16 + (y+12)*GRID + (z+16)*GRID**2);
const box = (p,h,q=[0,0,0,1]) => ({p,h,q});
function fill(...obstacles) {
  smokeField({x:0,y:1.36,z:0},[box([0,-.5,0],[15,.5,15]), ...obstacles],
    {x:.39,y:.265,z:1},data);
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
console.log('Smoke field OK');
