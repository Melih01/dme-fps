import assert from 'node:assert/strict';
import { GRID, GroundShade, SHADE_SPAN, pressureField, lampField, smokeField, sunVisibility } from '../web/js/smoke-field.js';

const data = new Uint8Array(4*GRID**3);
const at = (x,y,z) => 4*(x+16 + (y+12)*GRID + (z+16)*GRID**2);
const box = (p,h,q=[0,0,0,1]) => ({p,h,q});
function fill(...obstacles) {
  smokeField({x:0,y:1.36,z:0},[box([0,-.5,0],[15,.5,15]), ...obstacles],
    sunVisibility(obstacles,{x:.39,y:.265,z:1}),data);
}
// Blast paths store excess distance, independent of the smoke source.
const paths = new Uint8Array(GRID**3);
const probe = (x,y,z) => paths[16+x+GRID*(16+y+GRID*(16+z))];
const floor = box([0,-.5,0],[12,.5,12]);
const blast = (...walls) => pressureField({x:0,y:.08,z:0},[floor,...walls],paths);
blast();
assert.equal(probe(8,4,-6),0);
blast(box([0,2,-1.5],[12,8,.08]));
assert.equal(probe(0,2,-6),255);
assert.equal(probe(0,2,6),0);
blast(box([0,2,-1.5],[1,8,.08]));
assert.ok(probe(0,2,-6)>0 && probe(0,2,-6)<255);
blast(box([-6,2,-1.5],[5.2,8,.08]),box([6,2,-1.5],[5.2,8,.08]));
assert.equal(probe(0,2,-6),0);
for (const sign of [-1,1]) {
  // A thin wall can occupy the coarse source cell on either side.
  blast(box([sign*.17,2,0],[.075,8,12]));
  assert.equal(probe(sign*5,1,0),255);
  assert.equal(probe(-sign*5,1,0),0);
}
blast();
assert.equal(probe(5,1,0),0);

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
assert.equal(data[at(0,2,3)+2],1);
assert.equal(data[at(0,2,7)+2],0);
// Smoke can flow below the inclined deck, but not through it.
fill(box([0,1.36,0],[10,.16,10],[Math.sin(.08),0,0,Math.cos(.08)]));
assert.ok(data[at(0,1,6)] < 255);
assert.equal(data[at(0,7,0)],255);
fill();
assert.equal(data[at(0,2,7)],direct);
// A wall outside the 10.56 m smoke grid should still intercept sunlight.
const sun = {x:.39,y:.265,z:1};
const wall = box([3.9,3,10],[1,3,.2]);
// Fractional visibility across the outermost blocker must be continuous,
// including where the old nearest-texel test switches from shadow to sun.
const edgeLight=sunVisibility([wall],sun);
const samples=Array.from({length:11},(_,i)=>edgeLight(.87+.04*i,0,0,true));
assert.equal(samples[0],0);
assert.equal(samples.at(-1),255);
for (let i=1;i<samples.length;i++) {
  const gain=samples[i]-samples[i-1];
  assert.ok(gain>=0 && gain<50);
}
assert.equal(edgeLight(1.05,0,0),0);
assert.equal(edgeLight(1.09,0,0),255);
assert.equal(edgeLight(1.05+sun.x*12,sun.y*12,12,true),255);
fill(wall);
assert.equal(data[at(0,0,0)+1],0);
assert.equal(data[at(8,0,0)+1],255);
assert.equal(data[at(0,2,7)],direct);
// Camera-facing slices must not glow at solid boundaries.
assert.equal(data[at(0,-1,0)+3],0);
const roof = box([0,1.36,0],[2,.16,2]);
const warm = {p:[0,3,0],range:8,energy:2,color:[1,.72,.42]};
const cool = {...warm,color:[.45,.85,1]};
function sampleLamps(obstacles,lights,point=[0,.75,0],bounce) {
  const {data,nx,ny,cell,ox,oy,oz}=lampField(obstacles,lights,bounce);
  const [x,y,z]=point.map((p,i)=>Math.round((p-[ox,oy,oz][i])/cell));
  const index=4*(x+nx*(y+ny*z));
  return Array.from(data.slice(index,index+3));
}
const paint={red:{base:[.5,.1,.07]},blue:{base:[.07,.2,.42]}};
const bounce={materials:paint,sun:{x:-1,y:0,z:0},sunlight:()=>255};
const panel={...box([-1,1,0],[.25,1,2]),m:'red'};
const reflected=sampleLamps([panel],[],undefined,bounce);
const shaded=sampleLamps([panel],[],undefined,{...bounce,sunlight:()=>0});
const ocean=sampleLamps([{...panel,m:'blue'}],[],undefined,bounce);
assert.ok(reflected[0]>shaded[0] && shaded[0]>shaded[2]);
assert.ok(ocean[2]>ocean[0]);
assert.deepEqual(sampleLamps([panel],[],[4,.75,0],bounce),[0,0,0]);
assert.deepEqual(sampleLamps([panel,box([0,1,0],[.25,1,2])],[],[1,.75,0],bounce),[0,0,0]);
// Contact is independent of illumination. Thin ceilings must occupy
// their cells even if the scene has no lamps or bounce materials.
{
  const {data,nx,ny,cell,ox,oy,oz}=lampField([roof],[]);
  const column=Math.round(-ox/cell)+nx*ny*Math.round(-oz/cell);
  const contact=y=>data[4*(column+nx*Math.round((y-oy)/cell))+3];
  assert.equal(contact(.75),0);
  assert.equal(contact(1.25),255);
  assert.equal(contact(1.75),0);
}
// A single lamp supplies a direction. Two equal and opposite lamps
// retain their energy, but their first angular moment is zero.
function lampDirection(obstacles,lights) {
  const {directions,nx,ny,ox,oy,oz,cell}=lampField(obstacles,lights);
  const i=4*((.25-ox)/cell+nx*((.75-oy)/cell+ny*(.25-oz)/cell));
  return Array.from(directions.slice(i,i+3));
}
const rightLamp={...warm,p:[2.25,.75,.25]};
const leftLamp={...warm,p:[-1.75,.75,.25]};
assert.deepEqual(lampDirection([],[rightLamp,leftLamp]),[128,128,128]);
assert.deepEqual(lampDirection([box([1,1,0],[.3,1,2])],[rightLamp]),[128,128,128]);
assert.ok(lampDirection([],[rightLamp])[0]>250);
assert.ok(lampDirection([],[leftLamp])[0]<6);
const amber=sampleLamps([],[warm]), blue=sampleLamps([],[cool]);
assert.ok(amber[0]>amber[1] && amber[1]>amber[2] && amber[2]>0);
assert.ok(blue[2]>blue[1] && blue[1]>blue[0] && blue[0]>0);
const both=sampleLamps([],[warm,cool]);
assert.ok(both[2]>blue[2] && both[0]>amber[0]);
assert.deepEqual(sampleLamps([roof],[warm]),[0,0,0]);
assert.deepEqual(sampleLamps([],[warm],[9,.75,0]),[0,0,0]);
// Even a blocker outside the old smoke-centred grid intercepts light.
const farLamp={...cool,p:[6.5,1.25,0]};
assert.ok(sampleLamps([],[farLamp],[0,1.25,0])[2]>0);
assert.deepEqual(sampleLamps([box([5.7,1,0],[.12,1,1])],[farLamp],[0,1.25,0]),[0,0,0]);
const center = {x:0,y:1.36,z:0};
smokeField(center,[],sunVisibility([],sun),data);
assert.equal(data[at(0,0,0)+3],0);
assert.equal(data[at(0,0,0)+2],255);
smokeField(center,[roof],sunVisibility([roof],sun),data);
assert.equal(data[at(0,0,0)+3],0);
assert.ok(data[at(0,0,0)+2]<255);
// Below the same slab, the sides see more sky than the middle.
// Moving out from under the edge must not jump directly to full sky.
const skyAt=x=>data[at(x,0,0)+2];
assert.ok(skyAt(0)>1 && skyAt(0)<skyAt(5));
assert.ok(skyAt(5)<skyAt(7) && skyAt(7)<skyAt(11));
assert.equal(skyAt(-5),skyAt(5));
assert.equal(skyAt(11),255);
// A patch of sun warms nearby shade, falls off with distance, and
// cannot pass straight through a panel even when smoke flows around it.
const patch=(x)=>x>.5 ? 255 : 0;
smokeField(center,[],patch,data);
assert.ok(data[at(1,0,0)+3]>data[at(-1,0,0)+3]);
assert.ok(data[at(-1,0,0)+3]>data[at(-8,0,0)+3]);
smokeField(center,[box([.32,0,0],[.1,9,1.6])],patch,data);
assert.equal(data[at(2,0,0)+1],255);
assert.equal(data[at(0,0,0)+3],0);
const rotation=[0,Math.sin(.42),0,Math.cos(.42)];
const rotated=sunVisibility([box([3.9,3,10],[1,3,.16],rotation)],sun);
assert.equal(rotated(0,0,0),0);
assert.equal(rotated(4,0,0),255);
assert.equal(rotated(4.68,3.18,12),255);
// Open air has the same front speed on axes and diagonals.
fill();
assert.equal(data[at(3,0,4)],data[at(0,0,5)]);
const directDiagonal=data[at(4,0,8)];
// A monotone path exists round the right side, but the straight line
// crosses the box. Counting extra axis steps alone misses this delay.
fill(box([0,1,.96],[.82,1,.32]));
assert.ok(data[at(4,0,8)]>directDiagonal);
assert.equal(data[at(-4,0,8)],data[at(4,0,8)]);
assert.ok(data[at(0,0,6)]>data[at(2,0,6)]);
assert.ok(data[at(0,0,6)]>data[at(-2,0,6)]);
fill(box([0,1,.8],[10,10,.035]));
assert.equal(data[at(0,0,6)],255);
fill();
assert.equal(data[at(4,0,8)],directDiagonal);
// A doorway can redirect the plume, but a solid wall, an unreachable
// opening or a waist-high row of crates must not generate an outlet.
const exit = new Float32Array(4), passage = new Float32Array(2);
const door = [box([1.92,1.7,-5],[.1,1.7,4.3]),box([1.92,1.7,5],[.1,1.7,4.3]),
              box([1.92,2.86,0],[.1,.47,.7])];
const windowOut=new Float32Array(4), windowPass=new Float32Array(2);
function findExit(boxes) {
  smokeField(center,[box([0,-.5,0],[9,.5,9]),box([0,3.5,0],[9,.2,9]),...boxes],()=>255,data,exit,passage,windowOut,windowPass);
  return Array.from(exit);
}
assert.deepEqual(findExit(door).slice(1),[0,1,0]);
assert.ok(Math.abs(exit[0]-1.92)<.01);
assert.ok(data[at(9,0,0)]<255);
const [halfWidth,arrivalAtDoor]=passage;
assert.ok(Math.abs(halfWidth-.8)<.01);
assert.equal(arrivalAtDoor,data[at(6,2,0)]/32);
findExit(door.map(({p,h},i)=>box(p,[h[0],h[1],i<2 ? 4.55 : h[2]])));
assert.ok(passage[0]>0 && passage[0]<halfWidth);
assert.deepEqual(findExit(door.map(({p,h})=>box([-p[2],p[1],-p[0]],[h[2],h[1],h[0]]))).slice(2),[0,-1]);
assert.deepEqual(Array.from(passage),[halfWidth,arrivalAtDoor]);
assert.deepEqual(findExit(door.slice(0,2)),[0,0,0,0]);
assert.deepEqual(Array.from(passage),[0,0]);
assert.deepEqual(findExit([...door,box([1.92,1.25,0],[.1,1.25,.7])]),[0,0,0,0]);
assert.equal(data[at(9,0,0)],255);
assert.deepEqual(Array.from(passage),[0,0]);
assert.deepEqual(findExit([...door,box([.96,1,0],[.1,9,9])]),[0,0,0,0]);

// Contact shade follows reachable air. Direct shade falls away from the
// sun, and a roof that already shadows the receiver suppresses it.
const ground=new GroundShade(()=>255,sun);
const covered=new GroundShade(()=>0,sun);
const sample=(map,x,z)=>{
  const cell=n=>Math.floor((n/SHADE_SPAN+.5)*map.side);
  return map.data[cell(x)+map.side*cell(z)];
};
function project(map,opacity=1,pressure=null) {
  map.clear();
  map.add(center,data,{x:1},{x:0,y:0,z:0,w:0},[],opacity,pressure);
  map.finish();
}
fill();
project(ground);
project(covered);
assert.ok(sample(ground,-2,-6)>0);
assert.equal(sample(ground,2,6),0);
assert.equal(sample(covered,-2,-6),0);
const contact=sample(covered,0,0);
assert.ok(contact>0);
project(covered,.5);
assert.ok(Math.abs(sample(covered,0,0)-contact/2)<2);
project(covered,0);
assert.equal(covered.data.some(Boolean),false);
findExit(door);
project(covered);
assert.ok(sample(covered,2.9,0)>0);
findExit([box([1.92,1,0],[.1,9,9])]);
project(covered);
assert.equal(sample(covered,2.9,0),0);
fill();
const front={waves:{value:[{x:-2,y:-1.28,z:0,w:3},{w:0}]},
  waveTimes:{value:{x:0}},firstPath:{value:{image:{data:new Uint8Array(GRID**3)}}}};
project(covered,1,front);
assert.equal(sample(covered,-2,0),0);
assert.ok(sample(covered,2,0)>0);
front.firstPath.value.image.data.fill(255);
project(covered,1,front);
assert.ok(sample(covered,-2,0)>0);
// The four light-space channels must stay independent across pressure
// updates and slot reuse. A shifted cloud along the same ray aligns.
function castMass(slot,pressure,source=center) {
  ground.clear(true);
  ground.add(source,data,{x:1},{x:0,y:0,z:0,w:0},[],1,pressure,slot);
  ground.finish();
  const sum=[0,0,0,0];
  ground.projection.data.forEach((v,i)=>sum[i%4]+=v);
  return sum;
}
// A gap between the upper rolls must transmit light to the ground
// and elevated receivers without reducing the contact shadow.
function crestShade(age) {
  const heads=[{x:-.45,y:.31,z:0},{x:.45,y:.31,z:0},
               {x:0,y:.22,z:.42},{x:0,y:.22,z:-.42}];
  ground.clear(true);
  ground.add(center,data,{x:1},{x:0,y:0,z:0,w:0},heads,1,null,0,null,age);
  ground.finish();
  return {
    direct:ground.direct.reduce((a,b)=>a+b,0),
    projected:ground.projection.data.reduce((a,b)=>a+b,0),
    contact:ground.contact.slice(),
  };
}
const initial=crestShade(.72), forming=crestShade(1.06), mature=crestShade(1.4);
for (const key of ['direct','projected']) {
  assert.ok(initial[key]>forming[key] && forming[key]>mature[key]);
  assert.ok(mature[key]>.5*initial[key]);
}
assert.deepEqual(initial.contact,mature.contact);
const full=castMass(0,null)[0];
assert.ok(full>0);
assert.deepEqual(castMass(2,front),[0,0,full,0]);
front.firstPath.value.image.data.fill(0);
const cleared=castMass(1,front);
assert.ok(cleared[1]>0 && cleared[1]<full);
assert.equal(cleared[2],0);
// Coincident pressure fronts open one cavity. Composing a second
// identical blast must not subtract optical depth from its rim twice.
const pair={...front,waves:{value:[front.waves.value[0],front.waves.value[0]]},
  waveTimes:{value:{x:0,y:0}},secondPath:front.firstPath};
assert.deepEqual(castMass(1,pair),cleared);
// Isolate the advected density term on a constant tile. At the same
// recovery time, a denser front should cast more shade in both maps.
const tile=new Uint8Array([128,128,128,0]);
const returning={...front,waveTimes:{value:{x:.9}},
  noiseMap:{value:{image:{width:1,data:tile}}}};
function projected(alpha) {
  tile[3]=alpha;
  const mass=castMass(0,returning)[0];
  return [mass,ground.data.reduce((sum,v)=>sum+v,0)];
}
const thin=projected(0), dense=projected(255);
assert.ok(dense[0]>thin[0] && dense[1]>thin[1]);
assert.deepEqual(projected(0),thin);
assert.deepEqual(castMass(3,null),[0,0,0,full]);
const prior=ground.projection.data.slice();
castMass(3,null,{x:sun.x*3,y:center.y+sun.y*3,z:3});
assert.deepEqual(ground.projection.data,prior);
assert.deepEqual(castMass(-1,null),[0,0,0,0]);
// A wall with a raised opening opposite a normal doorway must feed
// two independent fronts. A blocked or removed window leaves no jet.
const raisedDoor=door.map(({p,h})=>box([-p[0],p[1],p[2]],h));
const sill=box([-1.92,.55,0],[.1,.55,.7]);
findExit([...door,...raisedDoor,sill]);
assert.deepEqual(Array.from(exit.slice(2)),[1,0]);
assert.deepEqual(Array.from(windowOut.slice(2)),[-1,0]);
assert.ok(windowPass[1]>passage[1] && windowPass[1]<3);
function skirt(age) {
  covered.clear();
  covered.add(center,data,{x:.84},{x:0,y:0,z:0,w:0},[],1,null,-1,
    {windowOut:{value:windowOut},windowPass:{value:windowPass},age:{value:age}});
  covered.finish();
  return [sample(covered,-2.7,0),sample(covered,2.7,0)];
}
const suspended=skirt(.35), settled=skirt(1.6);
assert.ok(suspended[0]<settled[0] && suspended[1]===settled[1],JSON.stringify({suspended,settled}));
findExit([...door,...raisedDoor,box([-1.92,1.2,0],[.1,1.2,.7])]);
assert.deepEqual(Array.from(windowOut),[0,0,0,0]);
assert.deepEqual(Array.from(windowPass),[0,0]);
console.log('Smoke field OK');
