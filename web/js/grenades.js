import * as THREE from 'three';
import { HEADER, STRIDE, TICK_HZ } from './core.js';
import { GRID, EXTENT, smokeField } from './smoke-field.js';

const V = THREE.Vector3;
const bits = [64, 128];
let field;

function noiseVolume() {
  if (field) return field;
  // Pack the curl of a periodic vector potential and a density seed into
  // one shared RGBA texture. No derivatives or flow solver per fragment.
  const data = new Uint8Array(32 ** 3 * 4);
  let seed = 18317;
  for (let i = 0; i < data.length; i++) {
    seed = (Math.imul(seed,1664525) + 1013904223) >>> 0;
    data[i] = seed >>> 24;
  }
  const potential = data.slice();
  const diff = (a,b,c,d,k,j) => Math.min(255,Math.max(0,128 +
    (potential[a+k]-potential[b+k]-potential[c+j]+potential[d+j])*.38));
  const at = (x,y,z) => 4*((x&31)+32*(y&31)+1024*(z&31));
  for (let z=0;z<32;z++) for (let y=0;y<32;y++) for (let x=0;x<32;x++) {
    const i=at(x,y,z);
    const dx=at(x+1,y,z), mx=at(x-1,y,z);
    const dy=at(x,y+1,z), my=at(x,y-1,z);
    const dz=at(x,y,z+1), mz=at(x,y,z-1);
    data[i] = diff(dy,my,dz,mz,2,1);
    data[i+1] = diff(dz,mz,dx,mx,0,2);
    data[i+2] = diff(dx,mx,dy,my,1,0);
  }
  field = new THREE.Data3DTexture(data, 32, 32, 32);
  field.minFilter = field.magFilter = THREE.LinearFilter;
  field.wrapS = field.wrapT = field.wrapR = THREE.RepeatWrapping;
  field.needsUpdate = true;
  return field;
}

// Slice the density field in view space, back to front. The depth test clips
// each slice against solid cover, including players standing inside the plume.
function slices(layers) {
  const geometry = new THREE.InstancedBufferGeometry();
  const plane = new THREE.PlaneGeometry(2, 2);
  geometry.setIndex(plane.index);
  geometry.setAttribute('position', plane.attributes.position);
  geometry.instanceCount = layers;
  geometry.boundingSphere = new THREE.Sphere(new V(), 5);
  return geometry;
}

function volume(mobile) {
  const fill = new THREE.Data3DTexture(new Uint8Array(2 * GRID ** 3), GRID, GRID, GRID);
  fill.format = THREE.RGFormat;
  fill.minFilter = fill.magFilter = THREE.LinearFilter;
  fill.unpackAlignment = 1;
  const layers = mobile ? 10 : 20;
  const geometry = slices(layers);
  const material = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false,
    uniforms: {
      noiseMap: { value: noiseVolume() }, age: { value: 0 },
      fillMap: { value: fill }, sunDir: { value: new V() },
      blast: { value: new THREE.Vector4(0,0,0,0) },
      cuts: { value: Array.from({length: 4}, () => new THREE.Vector4()) },
      ends: { value: Array.from({length: 4}, () => new V()) },
    },
    defines: { MOBILE_VOLUME: mobile ? 1 : 0, EXTENT: EXTENT.toFixed(3), LAYERS: layers.toFixed(1) },
    vertexShader: `
      varying vec3 local;
      varying float spread;
      uniform float age;
      void main(){
        spread = 1.0 - exp(-2.45 * age);
        float depth = (float(gl_InstanceID) + .5) * 2.0 / LAYERS - 1.0;
        float width = sqrt(1.-depth*depth);
        vec3 offset = vec3(position.xy*width, depth) * (4.95 * spread);
        local = offset * mat3(viewMatrix);
        local.y -= 1.12 * (1.0-spread);
        gl_Position = projectionMatrix * (modelViewMatrix[3] + vec4(mat3(viewMatrix)*local, 0.0));
      }`,
    fragmentShader: `
      precision highp sampler3D;
      varying vec3 local;
      varying float spread;
      uniform sampler3D noiseMap, fillMap;
      uniform float age;
      uniform vec3 sunDir;
      uniform vec4 cuts[4], blast;
      uniform vec3 ends[4];
      void main(){
        vec3 p = (local + vec3(0.,1.12*(1.-spread),0.)) / max(.025,spread);
        vec3 q = p * vec3(.21,.31,.21);
        float r = length(q);
        if (r > 1.02) discard;
        float blastDist = length(local-blast.xyz);
        if (blast.w > 0. && blastDist+.7 < blast.w*.69) discard;
        vec2 field = texture(fillMap,local/EXTENT+.5).rg;
        float reach = 5.15*spread;
        float travel = field.r * (255./32.);
        if (travel > reach+.65) discard;

        // Roll the leading edge outwards then back over itself. Rotate the
        // radial/vertical cross section around a rising torus, then break
        // its symmetry with two scales of advected curl.
        vec4 a0 = texture(noiseMap,p*.024 + vec3(.003,-.008,.002)*age);
        vec3 eddy = (a0.rgb-.5);
        float radial = max(.01,length(p.xz));
        vec2 v = vec2(radial-2.62,p.y-.24) + eddy.xy*1.45;
        // Half-angle rotation caps stretching as the smoke ages.
        float t = (1.36*spread + eddy.z*1.7)/(1.+1.22*dot(v,v));
        vec2 twisted = 2.*t*(vec2(-v.y,v.x)-t*v)/(1.+t*t);
        vec3 flow = p + vec3(p.x/radial*twisted.x,twisted.y,p.z/radial*twisted.x);
        vec3 uv = flow*.051 + eddy*.064 + vec3(.002,-.022,.003)*age;
        vec4 a1 = texture(noiseMap,uv);
        vec3 fine = uv*2.83 + (a1.rgb-.5)*.13 - vec3(.0,.014,.0)*age;
        vec4 a2 = texture(noiseMap,fine);
        float f = a2.a;
        float cloud = dot(vec3(a0.a,a1.a,f),vec3(.36,.43,.21));
        float fade = smoothstep(11.,14.,age);
        float edge = r + (.5-cloud)*1.04 + fade*(.69-.6*f);
        float density = (1.-smoothstep(.61,.97,edge)) * (.42+1.1*cloud);
        density *= 1.-smoothstep(.87,1.02,r);
        density *= 1.-smoothstep(reach-.85,reach+.65,travel+(.5-f)*.75);
        if (density < .003) discard;

        float flash = 0.;
        if (blast.w > 0.) {
          float d = blastDist + (cloud-.5)*1.4;
          density *= smoothstep(blast.w*.69,blast.w,d);
          flash = .24 * smoothstep(4.,6.,blast.w) * (1.-smoothstep(3.,6.,d));
        }
        for(int i=0;i<4;i++){
          if(cuts[i].w <= 0.0) continue;
          vec3 a = local - cuts[i].xyz, b = ends[i] - cuts[i].xyz;
          float t = clamp(dot(a,b)/max(.0001,dot(b,b)),0.,1.);
          float d = length(a-b*t)/cuts[i].w + (f-.5)*.48;
          density *= smoothstep(.56,1.,d);
          flash += .36*smoothstep(.48,.56,cuts[i].w)*(1.-smoothstep(.8,2.,d));
        }
        density *= smoothstep(-1.43,-.96,local.y) * smoothstep(0.,.32,age) * (1.-fade);
        // Estimate light blocked by the next fold toward the sun.
        float shade = texture(noiseMap,uv + sunDir*.032).a;
        float folds = (a1.a-shade)*.86 + (f-.5)*.64 + (a0.a-.5)*.43;
        float rim = .29 + .42*q.y + .36*dot(q,sunDir) + folds + .15*r;
        float light = clamp(rim * (.26+.74*field.g),0.,1.);
        #if MOBILE_VOLUME
        // Pre-graded endpoints avoid applying AgX to every blended slice.
        vec3 color = mix(vec3(.021,.03,.052),vec3(.63,.54,.455),light*light);
        #else
        vec3 color = mix(vec3(.016,.023,.038),vec3(.75,.64,.52),light*light);
        #endif
        color += flash * vec3(1.,.38,.09);
        gl_FragColor = vec4(color,1.-exp(-density * 19.0 / LAYERS));
        #if !MOBILE_VOLUME
        #include <tonemapping_fragment>
        #endif
        #include <colorspace_fragment>
      }`,
  });
  return new THREE.Mesh(geometry, material);
}

// A fast incandescent core breaks into buoyant pockets of soot. Depth
// testing per slice lets boxes and players intersect the expanding blast.
function fireball(mobile) {
  const layers = mobile ? 8 : 15;
  const material = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false,
    uniforms: { noiseMap: { value: noiseVolume() }, age: { value: 0 } },
    defines: { LAYERS: layers.toFixed(1) },
    vertexShader: `
      varying vec3 p;
      uniform float age;
      void main() {
        float depth = (float(gl_InstanceID)+.5)*2./LAYERS-1.;
        vec3 offset = vec3(position.xy*sqrt(1.-depth*depth),depth);
        p = offset * mat3(viewMatrix);
        float radius = .26 + 2.54*(1.-exp(-13.*age));
        offset *= radius;
        offset += mat3(viewMatrix)*vec3(0.,radius*.32 + age*1.85,0.);
        gl_Position = projectionMatrix*(modelViewMatrix[3]+vec4(offset,0.));
      }`,
    fragmentShader: `
      precision highp sampler3D;
      varying vec3 p;
      uniform sampler3D noiseMap;
      uniform float age;
      void main() {
        float r = length(p);
        if (r>1.) discard;
        vec3 uv = p*.086 - vec3(.009,.084,.0)*age;
        vec4 curl = texture(noiseMap,uv);
        vec4 folds = texture(noiseMap,uv*2.7 + (curl.rgb-.5)*.13);
        float detail = texture(noiseMap,uv*6.8 + folds.rgb*.135).a;
        float fuel = .46*curl.a + .34*folds.a + .2*detail;
        float edge = r + (.5-fuel)*.94;
        float density = (1.-smoothstep(.82,1.,r))*(1.-smoothstep(.50,.92,edge))*(1.-smoothstep(.28,.61,age));
        if (density<.003) discard;
        float heat = 1.44 - 3.61*age - 1.08*r + (fuel-.5)*2.7 + (detail-.5)*.46;
        vec3 soot = vec3(.026,.021,.019) * (.4+fuel+max(0.,p.y));
        vec3 fire = mix(vec3(.74,.026,.002),vec3(1.,.28,.012),smoothstep(.09,.57,heat));
        fire = mix(fire,vec3(1.,.91,.49),smoothstep(.56,.98,heat));
        vec3 color = mix(soot,fire,smoothstep(.0,.26,heat));
        gl_FragColor = vec4(color,1.-exp(-density*14./LAYERS));
        #include <colorspace_fragment>
      }`,
  });
  return new THREE.Mesh(slices(layers),material);
}

export function projectile(smoke) {
  const group = new THREE.Group();
  const part = (shape, color, y) => {
    const mesh = new THREE.Mesh(shape, new THREE.MeshStandardMaterial({color, roughness: .54, metalness: .33}));
    mesh.position.y = y;
    group.add(mesh);
  };
  part(smoke ? new THREE.CylinderGeometry(.067,.067,.22,24) : new THREE.DodecahedronGeometry(.105,2),
    smoke ? 0x879292 : 0x465131, 0);
  part(new THREE.CylinderGeometry(.043,.049,.055,8), 0x282828, .125);
  part(new THREE.BoxGeometry(.035,.19,.035), 0x494641, .06);
  group.children[2].position.x = .076;
  part(new THREE.CylinderGeometry(smoke ? .069 : .106,smoke ? .069 : .106,.021,48),
    smoke ? 0xa5dbe1 : 0xf5a331, .006);
  part(new THREE.CylinderGeometry(.046,.046,.014,12),0x87847b,.151);
  const ring = new THREE.Mesh(new THREE.TorusGeometry(.029,.004,6,20),group.children[4].material);
  ring.position.set(-.047,.125,.018);
  group.add(ring);
  part(new THREE.BoxGeometry(.114,.012,.037),0x635e50,.166);
  group.children.at(-1).position.x = .025;
  if (smoke) {
    for (const y of [-.1,.1]) part(new THREE.CylinderGeometry(.071,.071,.012,16),0x353735,y);
  } else {
    for (const y of [-.055,.055]) part(new THREE.CylinderGeometry(.092,.092,.009,24),0x313627,y);
  }
  // Stencilled identification and worn paint on the close-up shell.
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#e1dfd8';
  ctx.fillRect(0,0,512,256);
  ctx.fillStyle = '#272725';
  ctx.font = 'bold 19px monospace';
  ctx.textAlign = 'center';
  for (const x of [64,192,320,448]) {
    ctx.fillText(smoke ? 'SMOKE' : 'FRAG',x,91);
    ctx.font = 'bold 12px monospace';
    ctx.fillText(smoke ? 'S-14  /  02' : 'F-06  /  01',x,108);
    ctx.font = 'bold 19px monospace';
  }
  const pixels = ctx.getImageData(0,0,512,256);
  for (let i=0; i<pixels.data.length; i+=4) {
    const grain = Math.random()*42-21;
    for (let j=0;j<3;j++) pixels.data[i+j] += grain;
  }
  ctx.putImageData(pixels,0,0);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  group.children[0].material.map = texture;
  return group;
}

function drawRibbon(mesh, points, last, camera, trail = false) {
  const positions = mesh.geometry.attributes.position;
  const tangent = new V(), eye = new V(), side = new V(), prev = new V(1,0,0);
  for (let i = 0; i <= last; i++) {
    const point = points[i];
    tangent.subVectors(points[Math.min(i+1,last)], points[Math.max(i-1,0)]);
    eye.subVectors(point, camera.position);
    side.crossVectors(tangent, eye);
    if (side.lengthSq() < 1e-12) side.copy(prev);
    if (side.dot(prev) < 0) side.negate();
    prev.copy(side.normalize());
    const width = trail ? .0065*Math.sqrt(i/last) : .0055;
    side.multiplyScalar(width * eye.length() / camera.projectionMatrix.elements[5]);
    positions.setXYZ(i*2, point.x-side.x, point.y-side.y, point.z-side.z);
    positions.setXYZ(i*2+1, point.x+side.x, point.y+side.y, point.z+side.z);
  }
  positions.needsUpdate = true;
  mesh.geometry.setDrawRange(0,last*6);
}

// A short, depth-tested trace of the local player's actual flight and rebounds.
function makeTrail(line, scene, kind) {
  const paint = line.material.clone();
  paint.depthTest = true;
  paint.color.setHex(kind ? 0x91edff : 0xffb543);
  const mesh = new THREE.Mesh(line.geometry.clone(),paint);
  mesh.frustumCulled = mesh.visible = false;
  scene.add(mesh);
  return {mesh, samples: Array.from({length: 31}, () => new V()), count: 0};
}

function trace(item, camera, weapon) {
  const {trail, body, flight, phase} = item;
  const {mesh, samples} = trail;
  mesh.visible = false;
  if (!item.own || phase >= 0) return;
  if (flight < 7 && weapon.throwOrigin(camera, item.hand, true)) {
    body.visible = false;
    trail.count = 0;
    trail.inHand = true;
    return;
  }
  body.visible = true;
  if (trail.inHand) {
    trail.inHand = false;
    trail.start = flight;
    samples[trail.count++].copy(item.hand);
  }
  // Blend away the viewmodel offset only until the first collision.
  if (flight < trail.start + 6 && item.lastBounce === -200) {
    const t = (flight - trail.start + 1) / 7;
    body.position.lerp(item.hand,(1-t)**2);
    body.scale.setScalar(.48+.52*t);
  } else body.scale.setScalar(1);
  if (trail.tick !== phase) {
    trail.tick = phase;
    if (trail.count === samples.length) {
      samples.push(samples.shift());
      trail.count--;
    }
    samples[trail.count++].copy(body.position);
  }
  if (trail.count < 2) return;
  mesh.material.opacity = .87*Math.min(1,Math.sqrt(item.speed2)/2);
  mesh.visible = mesh.material.opacity > .01;
  if (mesh.visible) drawRibbon(mesh,samples,trail.count-1,camera,true);
}

export class Grenades {
  constructor(scene, world, fx, touch, sfx) {
    Object.assign(this, {scene, world, fx, touch, sfx});
    this.guide = new THREE.Group();
    const paint = new THREE.MeshBasicMaterial({toneMapped:false, transparent:true, depthWrite:false, depthTest:false, fog:false});
    // A connected ribbon avoids the one-pixel WebGL line limit on phones.
    this.points = Array.from({length: 110}, () => new V());
    const ribbon = new THREE.BufferGeometry();
    const indices = [];
    for (let i = 0; i < this.points.length - 1; i++) {
      const a = i * 2;
      indices.push(a, a+1, a+2, a+2, a+1, a+3);
    }
    ribbon.setIndex(indices);
    ribbon.setAttribute('position', new THREE.BufferAttribute(new Float32Array(this.points.length * 6), 3));
    this.line = new THREE.Mesh(ribbon, paint);
    this.line.frustumCulled = false;
    this.marker = new THREE.Mesh(new THREE.RingGeometry(.29,.34,40),paint);
    this.marker.rotation.x = -Math.PI/2;
    this.line.renderOrder = this.marker.renderOrder = 100;
    paint.side = THREE.DoubleSide;
    this.target = new THREE.Mesh(new THREE.RingGeometry(.73,1,4),paint);
    this.target.renderOrder = 100;
    this.guide.add(this.line, this.marker, this.target);
    scene.add(this.guide);
    this.cancel();
    this.items = [];
    this.holes = [];
    this.blasts = [];
    this.controls = ['frag','smoke'].map((name,i) => {
      if (touch) return touch.root.querySelector('.'+name);
      const label = document.createElement('span');
      label.textContent = i ? 'H  SMOKE' : 'G  FRAG';
      label.className = 'utility '+name;
      document.querySelector('#hud').append(label);
      return label;
    });
  }

  cancel() {
    this.held = this.queued = 0;
    this.guide.visible = false;
  }

  input(bit, action) {
    if (!bit) return;
    if (action === 'hold') {
      if (this.held || this.queued || !(this.previousMask & bit) || !this.available) return;
      this.held = bit;
      this.refresh = 0;
      this.sfx.play('pin', -6);
    } else if (bit === this.held) {
      this.cancel();
      if (action === 'release') this.queued = bit;
    }
  }

  preview(core, camera, weapon, yaw, pitch, delta) {
    for (const item of this.items) {
      if (item?.trail) trace(item,camera,weapon);
    }
    const points = this.points;
    this.guide.visible = false;
    if (!this.held || !weapon.throwOrigin(camera, points[0])) return;
    if ((this.refresh -= delta) <= 0 || yaw !== this.lastYaw || pitch !== this.lastPitch) {
      this.refresh = 1 / 30;
      this.lastYaw = yaw;
      this.lastPitch = pitch;
      // The WASM buffer is transient. Keep a copy between physics previews.
      this.path = core.throwPath(this.held === 128, yaw, pitch).slice();
    }
    const path = this.path;
    if (!path.length) return;
    this.guide.visible = true;
    this.line.material.color.setHex(this.held === 128 ? 0x91edff : 0xffb543);
    const last = Math.min(points.length - 1, path.length / 3);
    let lead = Math.min(16, last);
    for (let i = 1; i <= last; i++) {
      points[i].fromArray(path, (i - 1) * 3);
      if (i > 1 && i < lead && points[i].distanceTo(points[i-1]) < .13) lead = i;
    }
    // Fade out the hand offset before the first contact, keeping the endpoint fixed.
    const offset = new V().subVectors(points[0], camera.position);
    for (let i = 1; i < lead; i++) points[i].addScaledVector(offset, (1-i/lead) ** 2);
    drawRibbon(this.line, points, last, camera);
    const p = points[last];
    this.marker.position.copy(p);
    this.marker.position.y += .035;
    const size = Math.max(.06, camera.position.distanceTo(p)*.031);
    this.target.scale.setScalar(size);
    this.target.position.copy(p).y += size + .045;
    this.target.quaternion.copy(camera.quaternion);
  }

  reset() {
    this.cancel();
    this.previousMask = 0;
    for (const item of this.items) if (item) {
      item.phase = 0;
      if (item.trail) item.trail.mesh.visible = false;
      item.body.visible = item.effect.visible = false;
    }
    this.holes.length = this.blasts.length = 0;
  }

  warmUp(camera) {
    for (const kind of [0,1]) {
      const item = this.items[kind] = this.create(kind);
      const {effect,body} = item;
      if (kind) {
        item.trail = makeTrail(this.line,this.scene,kind);
        item.trail.mesh.visible = true;
      }
      camera.localToWorld(effect.position.set(0,0,-12));
      camera.localToWorld(body.position.set(0,0,-2));
      effect.material.uniforms.age.value = .12;
      if (kind) effect.material.uniforms.fillMap.value.needsUpdate = true;
    }
  }

  create(kind) {
    const body = projectile(kind);
    const effect = kind ? volume(!!this.touch) : fireball(!!this.touch);
    this.scene.add(body, effect);
    return { body, effect, phase: 0 };
  }

  cut(start, end, blast = false) {
    if (!blast && !this.items.some((item,i) => i % 2 && item?.phase > 0)) return;
    if (blast) {
      this.blasts.unshift({start: start.clone(), left: 1.9});
      return;
    }
    this.holes.unshift({ray: new THREE.Line3(start.clone(),end.clone()), left: .62});
    if (this.holes.length > 16) this.holes.pop();
  }

  update(info, local, dt) {
    const base = HEADER + info[0] * STRIDE;
    const mask = info[base + local * 9];
    const thrown = (this.previousMask ?? 0) & ~mask;
    this.previousMask = mask;
    const me = HEADER + local * STRIDE;
    this.available = !info[3] && info[me + 6] === 0 && info[me + 14] === 0;
    this.ready = this.available && info[me + 31] === 0;
    if (!this.available || !((this.held || this.queued) & mask)) this.cancel();
    this.controls.forEach((el,i) => el.classList.toggle('spent', !(mask & bits[i])));
    for (const list of [this.holes, this.blasts]) {
      for (let i = list.length - 1; i >= 0; i--) {
        if ((list[i].left -= dt) <= 0) list.splice(i,1);
      }
    }
    for (let j = 0; j < info[0] * 2; j++) {
      const kind = j % 2;
      const at = base + Math.floor(j / 2) * 9 + 1 + kind * 4;
      const phase = info[at];
      if (!phase && !this.items[j]?.phase) continue;
      const item = this.items[j] ??= this.create(kind);
      const {body, effect} = item;
      const first = item.phase <= 0;
      const previous = item.phase;
      item.phase = phase;
      const own = Math.floor(j / 2) === local;
      item.flight = phase + (kind ? 90 : 108);
      body.visible = phase < 0;
      item.own = own;
      effect.visible = phase > 0;
      if (!phase) continue;
      body.position.fromArray(info, at + 1);
      if (phase < 0) {
        const speed2 = info[base + info[0] * 9 + j];
        if (previous >= 0) {
          if (own) this.sfx.play('throw', -3);
          else this.sfx.playAt('throw',body.position,-6);
          item.lastBounce = -200;
          body.rotation.set(-.32,.13,.14);
          body.scale.setScalar(1);
          if (own) {
            item.hand ??= new V();
            item.trail ??= makeTrail(this.line,this.scene,kind);
            Object.assign(item.trail,{count:0, inHand:false, start:-10, tick:null});
          }
        } else if (phase - item.lastBounce >= 6 && phase > previous && item.speed2 > 4 && speed2 < item.speed2 * .65) {
          item.lastBounce = phase;
          this.sfx.playAt('bounce',body.position,Math.max(-22,-5 + 10*Math.log10(item.speed2/180)),kind ? 1.16 : .95);
        }
        item.speed2 = speed2;
        const spin = Math.sqrt(speed2) * dt;
        body.rotation.x -= spin*.89;
        body.rotation.y += spin*.29;
        body.rotation.z += spin*(item.lastBounce === -200 ? .18 : -.5);
        if (!speed2) {
          const settle = 1-Math.exp(-22*dt);
          body.rotation.x += (Math.PI/2 + Math.PI*Math.floor(body.rotation.x/Math.PI) - body.rotation.x)*settle;
          body.position.y += kind ? .05 : .08;
        }
        continue;
      }
      const age = phase / TICK_HZ;
      effect.position.copy(body.position);
      if (first && age < .3) this.sfx.playAt(kind ? 'hiss' : 'blast',effect.position,kind ? -5 : 1);
      if (!kind) {
        if (first && age < .25) {
          this.fx.explode(effect.position);
          this.cut(effect.position, effect.position, true);
        }
        effect.material.uniforms.age.value = age;
        continue;
      }
      const u = effect.material.uniforms;
      const center = effect.position;
      center.y += 1.28;
      if (first || item.origin.distanceToSquared(center) > .01) {
        item.origin = center.clone();
        u.sunDir.value.copy(this.world.sunDirection).negate();
        smokeField(center, this.world.smokeObstacles, u.sunDir.value, u.fillMap.value.image.data);
        u.fillMap.value.needsUpdate = true;
      }
      u.age.value = age;
      const blast = u.blast.value;
      blast.w = 0;
      let closestEdge = 5;
      for (const h of this.blasts) {
        const radius = 6.3 * THREE.MathUtils.smoothstep(1.9-h.left,0,.16)
          * THREE.MathUtils.smoothstep(h.left,0,1.77);
        const edge = center.distanceTo(h.start) - radius;
        if (edge < closestEdge) {
          closestEdge = edge;
          blast.set(h.start.x-center.x,h.start.y-center.y,h.start.z-center.z,radius);
        }
      }
      let count = 0;
      for (const {ray,left} of this.holes) {
        if (count === 4) break;
        const end = u.ends.value[count];
        if (ray.closestPointToPoint(center,true,end).distanceToSquared(center)>30) continue;
        const a = ray.start;
        u.cuts.value[count++].set(a.x-center.x,a.y-center.y,a.z-center.z,.56*Math.sqrt(left/.62));
        end.copy(ray.end).sub(center);
      }
      while (count < 4) u.cuts.value[count++].w = 0;
    }
    return thrown;
  }
}
