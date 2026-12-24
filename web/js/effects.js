// Shot effects: tracers, impact sparks and dust, bullet holes, hit sparks. All are
// pooled; no new objects are created per frame. Counterpart of `effects.gd`.
import * as THREE from 'three';
import { softTexture, srgb } from './world.js';

export const TRACER_SPEED = 260;
export const TRACER_LENGTH = 7;
const SPARKS = 320;
const DUST = 64;

class Particles {
  constructor(scene, count, size, additive) {
    this.count = count;
    this.positions = new Float32Array(count * 3).fill(1e6);
    this.colors = new Float32Array(count * 4);
    this.velocity = new Float32Array(count * 3);
    this.life = new Float32Array(count);
    this.maxLife = new Float32Array(count).fill(1);
    this.gravity = new Float32Array(count);
    this.base = new Float32Array(count * 4);
    this.next = 0;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(this.positions, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(this.colors, 4));
    const material = new THREE.PointsMaterial({
      size, map: softTexture(), vertexColors: true, transparent: true, depthWrite: false, sizeAttenuation: true,
      blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
    });
    this.points = new THREE.Points(geometry, material);
    this.points.frustumCulled = false;
    scene.add(this.points);
  }

  emit(at, velocity, life, gravity, color, alpha) {
    const i = this.next;
    this.next = (this.next + 1) % this.count;
    this.positions.set([at.x, at.y, at.z], i * 3);
    this.velocity.set([velocity.x, velocity.y, velocity.z], i * 3);
    this.life[i] = life;
    this.maxLife[i] = life;
    this.gravity[i] = gravity;
    this.base.set([color[0], color[1], color[2], alpha], i * 4);
  }

  update(delta, damping) {
    for (let i = 0; i < this.count; i++) {
      if (this.life[i] <= 0) continue;
      this.life[i] -= delta;
      const k = i * 3;
      if (this.life[i] <= 0) {
        this.positions[k] = 1e6;
        this.colors[i * 4 + 3] = 0;
        continue;
      }
      this.velocity[k + 1] -= this.gravity[i] * delta;
      const keep = Math.max(0, 1 - damping * delta);
      for (let a = 0; a < 3; a++) {
        this.velocity[k + a] *= keep;
        this.positions[k + a] += this.velocity[k + a] * delta;
      }
      const fade = this.life[i] / this.maxLife[i];
      this.colors[i * 4] = this.base[i * 4];
      this.colors[i * 4 + 1] = this.base[i * 4 + 1];
      this.colors[i * 4 + 2] = this.base[i * 4 + 2];
      this.colors[i * 4 + 3] = this.base[i * 4 + 3] * fade;
    }
    this.points.geometry.attributes.position.needsUpdate = true;
    this.points.geometry.attributes.color.needsUpdate = true;
  }
}

export class Effects {
  constructor(scene) {
    this.scene = scene;
    const tracerMaterial = new THREE.MeshBasicMaterial({ color: new THREE.Color(2.6, 1.9, 1.0), transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false });
    const tracerGeometry = new THREE.BoxGeometry(0.022, 0.022, 1);
    this.tracers = [];
    for (let i = 0; i < 24; i++) {
      const mesh = new THREE.Mesh(tracerGeometry, tracerMaterial);
      mesh.visible = false;
      mesh.frustumCulled = false;
      scene.add(mesh);
      this.tracers.push({ mesh, active: false, from: new THREE.Vector3(), to: new THREE.Vector3(), travel: 0, length: 0 });
    }
    this.sparks = new Particles(scene, SPARKS, 0.07, true);
    this.dust = new Particles(scene, DUST, 0.55, false);
    // Bullet hole: a small dark disc stuck to the surface.
    const hole = new THREE.MeshBasicMaterial({ color: 0x050505, map: softTexture(), transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 });
    const holeGeometry = new THREE.PlaneGeometry(0.16, 0.16);
    this.decals = [];
    this.nextDecal = 0;
    for (let i = 0; i < 48; i++) {
      const mesh = new THREE.Mesh(holeGeometry, hole);
      mesh.visible = false;
      scene.add(mesh);
      this.decals.push(mesh);
    }
    this.glows = [];
    this.nextGlow = 0;
    // Lights always stay in the scene (intensity is zeroed): if the light count changes Three.js
    // recompiles every shader and the game stutters.
    for (let i = 0; i < 6; i++) {
      const light = new THREE.PointLight(srgb(1.0, 0.7, 0.35), 0, 6, 2);
      scene.add(light);
      this.glows.push(light);
    }
    this._tmp = new THREE.Vector3();
    // Floating dust motes: drift inside a box around the camera.
    const count = 200;
    this.motePositions = new Float32Array(count * 3);
    this.moteSeeds = new Float32Array(count * 3);
    for (let i = 0; i < count * 3; i++) {
      this.motePositions[i] = (Math.random() - 0.5) * (i % 3 === 1 ? 7 : 18);
      this.moteSeeds[i] = Math.random() * Math.PI * 2;
    }
    const moteGeometry = new THREE.BufferGeometry();
    moteGeometry.setAttribute('position', new THREE.BufferAttribute(this.motePositions, 3));
    this.motes = new THREE.Points(moteGeometry, new THREE.PointsMaterial({ size: 0.028, map: softTexture(), color: new THREE.Color(1.2, 0.95, 0.7), transparent: true, opacity: 0.3, blending: THREE.AdditiveBlending, depthWrite: false, sizeAttenuation: true }));
    this.motes.frustumCulled = false;
    scene.add(this.motes);
    this._time = 0;
  }

  /// Short-lived light flash (muzzle flash, impact).
  flash(at, intensity, decay = 60, shot = false) {
    const light = this.glows[this.nextGlow];
    this.nextGlow = (this.nextGlow + 1) % this.glows.length;
    light.position.copy(at);
    light.intensity = intensity;
    light.userData.fadeRate = decay;
    // Smoke reconstructs both ends of a shot from the shared ray.
    light.userData.shot = shot;
  }

  tracer(from, to) {
    const length = from.distanceTo(to);
    if (length < 1.5) return;
    const slot = this.tracers.find((t) => !t.active);
    if (!slot) return;
    slot.active = true;
    slot.from.copy(from);
    slot.to.copy(to);
    slot.travel = 0;
    slot.length = length;
    slot.mesh.visible = true;
    this._placeTracer(slot);
  }

  _placeTracer(t) {
    const head = Math.min(t.travel + TRACER_LENGTH, t.length);
    const tail = Math.min(t.travel, t.length);
    const dir = this._tmp.copy(t.to).sub(t.from).divideScalar(t.length);
    t.mesh.position.copy(t.from).addScaledVector(dir, (head + tail) / 2);
    t.mesh.lookAt(t.to);
    t.mesh.scale.set(1, 1, Math.max(head - tail, 0.01));
  }

  _burst(pool, at, normal, count, speed, life, gravity, color, alpha, spread) {
    for (let i = 0; i < count; i++) {
      const v = new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).multiplyScalar(spread * 2).add(normal).normalize();
      v.multiplyScalar(speed * (0.35 + Math.random() * 0.65));
      pool.emit(at, v, life * (0.6 + Math.random() * 0.4), gravity, color, alpha);
    }
  }

  /// Impact on a static surface: sparks, dust and a hole.
  impact(at, normal) {
    const origin = at.clone().addScaledVector(normal, 0.03);
    this._burst(this.sparks, origin, normal, 12, 7, 0.35, 14, [3.0, 1.9, 0.7], 1, 0.6);
    this._burst(this.dust, origin, normal, 5, 1.5, 0.8, 0.6, [0.42, 0.39, 0.35], 0.28, 0.4);
    const decal = this.decals[this.nextDecal];
    this.nextDecal = (this.nextDecal + 1) % this.decals.length;
    decal.position.copy(at).addScaledVector(normal, 0.012);
    decal.lookAt(at.clone().add(normal));
    decal.rotateZ(Math.random() * Math.PI * 2);
    decal.scale.setScalar(0.7 + Math.random() * 0.5);
    decal.visible = true;
    this.flash(at.clone().addScaledVector(normal, 0.15), 3, 60, true);
  }

  explode(at) {
    const up = new THREE.Vector3(0, 1, 0);
    this.flash(at.clone().addScaledVector(up, .67), 235, 1500);
    // A few bright, tapered sprays followed by slower, scattered embers.
    // The samples share a velocity direction and the existing spark pool.
    const ember = [7,2.15,.24];
    const ray = new THREE.Vector3();
    for (let i=0; i<19; i++) {
      const azimuth = i*2.4;
      ray.set(Math.cos(azimuth),.08+Math.random()*1.25,Math.sin(azimuth))
        .normalize().multiplyScalar(14+Math.random()*13);
      for (let j=0; j<9; j++) {
        this.sparks.emit(at,ray,.21,14,ember,1-j/9);
        ray.multiplyScalar(.974);
      }
    }
    this._burst(this.sparks, at, up, 59, 12, .62, 21, ember, .9, 1.85);
    this._burst(this.dust, at, up, 20, 4.2, 1.45, 2, [.17,.132,.11], .85, 1.1);
    // The pressure front kicks dust out sideways to the existing damage radius.
    const velocity = new THREE.Vector3();
    const color = [.41,.31,.22];
    for (let i=0; i<44; i++) {
      const angle = (i+Math.random())*Math.PI/22;
      // Account for the dust pool's exponential drag (2/s).
      const life = .44+Math.random()*.18;
      const speed = 13/(1-Math.exp(-2*life));
      velocity.set(Math.cos(angle)*speed, .8+Math.random()*1.3, Math.sin(angle)*speed);
      this.dust.emit(at,velocity,life,3.5,color,.86);
    }
  }

  /// Player hit: a short red-orange spark burst.
  flesh(at, toward) {
    this._burst(this.sparks, at, toward, 14, 4.5, 0.4, 10, [2.2, 0.35, 0.2], 1, 0.6);
  }

  clearDecals() {
    for (const decal of this.decals) decal.visible = false;
  }

  update(delta, eye) {
    // Motes drift slowly; those that leave the camera's box re-enter from the opposite side.
    this._time += delta;
    const p = this.motePositions;
    for (let i = 0; i < p.length; i += 3) {
      p[i] += Math.sin(this._time * 0.3 + this.moteSeeds[i]) * 0.12 * delta;
      p[i + 1] += Math.sin(this._time * 0.2 + this.moteSeeds[i + 1]) * 0.06 * delta;
      p[i + 2] += Math.cos(this._time * 0.25 + this.moteSeeds[i + 2]) * 0.12 * delta;
      if (eye) {
        if (p[i] - eye.x > 9) p[i] -= 18; else if (p[i] - eye.x < -9) p[i] += 18;
        if (p[i + 1] - eye.y > 3.5) p[i + 1] -= 7; else if (p[i + 1] - eye.y < -3.5) p[i + 1] += 7;
        if (p[i + 2] - eye.z > 9) p[i + 2] -= 18; else if (p[i + 2] - eye.z < -9) p[i + 2] += 18;
      }
    }
    this.motes.geometry.attributes.position.needsUpdate = true;
    for (const t of this.tracers) {
      if (!t.active) continue;
      t.travel += TRACER_SPEED * delta;
      if (t.travel >= t.length) {
        t.active = false;
        t.mesh.visible = false;
      } else {
        this._placeTracer(t);
      }
    }
    this.sparks.update(delta, 0.3);
    this.dust.update(delta, 2);
    for (const light of this.glows) light.intensity = Math.max(0, light.intensity - delta * (light.userData.fadeRate ?? 60));
  }
}
