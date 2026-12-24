import * as THREE from 'three';
import { HEADER, STRIDE, TICK_HZ } from './core.js';
import { softTexture } from './world.js';

const V = THREE.Vector3;
const bits = [64, 128];
let field;

function noiseVolume() {
  if (field) return field;
  const data = new Uint8Array(32 ** 3);
  let seed = 18317;
  for (let i = 0; i < data.length; i++) {
    seed = (Math.imul(seed,1664525) + 1013904223) >>> 0;
    data[i] = seed >>> 24;
  }
  field = new THREE.Data3DTexture(data, 32, 32, 32);
  field.format = THREE.RedFormat;
  field.minFilter = field.magFilter = THREE.LinearFilter;
  field.wrapS = field.wrapT = field.wrapR = THREE.RepeatWrapping;
  field.needsUpdate = true;
  return field;
}

// Slice the density field in view space, back to front. The depth test clips
// each slice against solid cover, including players standing inside the plume.
function volume(mobile) {
  const layers = mobile ? 12 : 20;
  const geometry = new THREE.InstancedBufferGeometry();
  const plane = new THREE.PlaneGeometry(2, 2);
  geometry.setIndex(plane.index);
  geometry.setAttribute('position', plane.attributes.position);
  geometry.instanceCount = layers;
  const material = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false,
    uniforms: {
      noiseMap: { value: noiseVolume() }, age: { value: 0 },
      bounds: { value: new THREE.Vector4(5, 5, 5, 5) },
      cuts: { value: Array.from({length: 4}, () => new THREE.Vector4()) },
      ends: { value: Array.from({length: 4}, () => new V()) },
    },
    defines: { LAYERS: layers.toFixed(1) },
    vertexShader: `
      varying vec3 local;
      uniform float age;
      void main(){
        float spread = 1.0 - exp(-3.6 * age);
        float depth = ((float(gl_InstanceID) + .5) * 2.0 / LAYERS - 1.0);
        vec3 offset = vec3(position.xy, depth) * (4.9 * spread);
        local = offset * mat3(viewMatrix);
        gl_Position = projectionMatrix * (modelViewMatrix[3] + vec4(offset, 0.0));
      }`,
    fragmentShader: `
      precision highp sampler3D;
      varying vec3 local;
      uniform sampler3D noiseMap;
      uniform float age;
      uniform vec4 bounds;
      uniform vec4 cuts[4];
      uniform vec3 ends[4];
      void main(){
        vec3 p = local / max(.04, 1.0 - exp(-3.6 * age));
        vec3 q = p * vec3(.235,.355,.235);
        float r = length(q);
        if (r > 1.16 || any(greaterThan(vec4(local.xz, -local.xz), bounds))) discard;
        vec3 drift = vec3(.035,-.19,.02) * age;
        float n = texture(noiseMap, (p + drift) * .047).r;
        float f = texture(noiseMap, (p + drift * 1.8) * .126 + n * .039).r;
        float cloud = n * .58 + f * .42;
        float density = 1.0 - smoothstep(.46,.95,r + (.5-cloud)*.77);
        density *= smoothstep(-1.27,-.64,local.y);
        density *= .65 + .7 * cloud;
        for(int i=0;i<4;i++){
          if(cuts[i].w <= 0.0) continue;
          vec3 a = local - cuts[i].xyz, b = ends[i] - cuts[i].xyz;
          float t = clamp(dot(a,b)/max(.0001,dot(b,b)),0.,1.);
          density *= smoothstep(.38,1.,length(a-b*t)/cuts[i].w);
        }
        density *= smoothstep(0.,.45,age) * (1.-smoothstep(11.4,14.,age));
        float light = clamp(.29 + .34*q.y + .21*q.z + .18*q.x + .81*(cloud-.5),0.,1.);
        vec3 color = mix(vec3(.038,.041,.05),vec3(.63,.51,.39),light);
        gl_FragColor = vec4(color,1.-exp(-density * 17.0 / LAYERS));
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
  geometry.boundingSphere = new THREE.Sphere(new V(), 5);
  return new THREE.Mesh(geometry, material);
}

function projectile(smoke) {
  const group = new THREE.Group();
  const part = (shape, color, y) => {
    const mesh = new THREE.Mesh(shape, new THREE.MeshStandardMaterial({color, roughness: .54, metalness: .33}));
    mesh.position.y = y;
    group.add(mesh);
  };
  part(smoke ? new THREE.CylinderGeometry(.067,.067,.22,12) : new THREE.DodecahedronGeometry(.105,1),
    smoke ? 0x879292 : 0x465131, 0);
  part(new THREE.CylinderGeometry(.043,.049,.055,8), 0x282828, .125);
  part(new THREE.BoxGeometry(.035,.19,.035), 0x494641, .06);
  group.children[2].position.x = .076;
  part(new THREE.CylinderGeometry(smoke ? .069 : .104,smoke ? .069 : .104,.026,12),
    smoke ? 0xa5dbe1 : 0xf5a331, .006);
  return group;
}

export class Grenades {
  constructor(scene, world, fx, touch) {
    Object.assign(this, {scene, world, fx, touch});
    this.items = [];
    this.holes = [];
    this.controls = ['frag','smoke'].map((name,i) => {
      if (touch) return touch.root.querySelector('.'+name);
      const label = document.createElement('span');
      label.textContent = i ? 'H  SMOKE' : 'G  FRAG';
      label.className = 'utility '+name;
      document.querySelector('#hud').append(label);
      return label;
    });
  }

  reset() {
    for (const item of this.items) if (item) {
      item.phase = 0;
      item.body.visible = item.effect.visible = false;
    }
    this.holes.length = 0;
  }

  create(kind) {
    const body = projectile(kind);
    const effect = kind ? volume(!!this.touch) : new THREE.Sprite(new THREE.SpriteMaterial({
      map: softTexture(), color: 0xffb34f, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false,
    }));
    this.scene.add(body, effect);
    return { body, effect, phase: 0 };
  }

  cut(start, end, blast = false) {
    if (!blast && !this.items.some((item,i) => i % 2 && item?.phase > 0)) return;
    const life = blast ? 1.9 : .62;
    this.holes.unshift({start: start.clone(), end: end.clone(), radius: blast ? 6.5 : .56, life, left: life});
    if (this.holes.length > 16) this.holes.pop();
  }

  update(info, local, dt) {
    const base = HEADER + info[0] * STRIDE;
    const mask = info[base + local * 9];
    const thrown = (this.previousMask ?? 0) & ~mask;
    this.previousMask = mask;
    this.controls.forEach((el,i) => el.classList.toggle('spent', !(mask & bits[i])));
    for (let i = this.holes.length - 1; i >= 0; i--) {
      if ((this.holes[i].left -= dt) <= 0) this.holes.splice(i,1);
    }
    for (let j = 0; j < info[0] * 2; j++) {
      const kind = j % 2;
      const at = base + Math.floor(j / 2) * 9 + 1 + kind * 4;
      const phase = info[at];
      if (!phase && !this.items[j]?.phase) continue;
      const item = this.items[j] ??= this.create(kind);
      const {body, effect} = item;
      const first = item.phase <= 0;
      item.phase = phase;
      body.visible = phase < 0;
      effect.visible = phase > 0;
      if (!phase) continue;
      body.position.fromArray(info, at + 1);
      if (phase < 0) {
        body.rotation.set(phase*.18, phase*.07, phase*.11);
        continue;
      }
      const age = phase / TICK_HZ;
      effect.position.copy(body.position);
      if (!kind) {
        if (first && age < .25) {
          this.fx.explode(effect.position);
          this.cut(effect.position, effect.position, true);
        }
        effect.scale.setScalar(1.5 + age * 8);
        effect.material.opacity = Math.max(0,1-age*3.5);
        continue;
      }
      const u = effect.material.uniforms;
      effect.position.y += 1.22;
      if (first) {
        const center = effect.position;
        [new V(1,0,0),new V(0,0,1),new V(-1,0,0),new V(0,0,-1)].forEach((axis,i) => {
          const hit = this.world.raycast(center, center.clone().addScaledVector(axis,5));
          u.bounds.value.setComponent(i,hit ? center.distanceTo(hit.point) : 5);
        });
      }
      u.age.value = age;
      let count = 0;
      for (const h of this.holes) {
        if (count === 4) break;
        const cut = u.cuts.value[count];
        cut.set(h.start.x-effect.position.x,h.start.y-effect.position.y,h.start.z-effect.position.z,
          h.radius * Math.sqrt(h.left/h.life));
        u.ends.value[count++].copy(h.end).sub(effect.position);
      }
      while (count < 4) u.cuts.value[count++].w = 0;
    }
    return thrown;
  }
}
