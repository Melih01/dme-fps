// First-person weapon view: rifle, pistol and gloved arms from `models/` (built from beveled boxes
// at low quality or if a model is missing); recoil, sway, walk bob, aiming, magazine reload and
// weapon draw animations. Counterpart of `weapon_view.gd` in the Godot client.
//
// The weapon is drawn in a separate scene with a narrower FOV than the world, on top of it;
// so it doesn't stretch at wide FOVs and doesn't clip into walls when you stand against one.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { chamferBox, srgb } from './world.js';
import { projectile } from './grenades.js';

const VIEW_FOV = 52;
const HIP = [new THREE.Vector3(0.108, -0.112, -0.48), new THREE.Vector3(0.095, -0.098, -0.44)];
/// Extra hip-fire rotation (x pitch, y yaw, z roll; radians): the pistol is turned a little
/// inward and canted so its side and the hands show instead of only its back.
const HIP_TURN = [new THREE.Vector3(0, 0, 0), new THREE.Vector3(0.02, 0.12, -0.08)];
const AIM = [new THREE.Vector3(0, -0.0795, -0.3), new THREE.Vector3(0, -0.0625, -0.5)];
const MAGAZINE_REST = [new THREE.Vector3(0, -0.05, -0.04), new THREE.Vector3(0, -0.06, 0.045)];
/// The same, for the detailed models: their sights sit higher and the rifle is longer.
const MODEL_HIP = [new THREE.Vector3(0.135, -0.177, -0.414), new THREE.Vector3(0.098, -0.104, -0.405)];
const MODEL_TURN = [new THREE.Vector3(0.025, 0.1, -0.055), new THREE.Vector3(0.02, 0.16, -0.08)];
const MODEL_AIM = [new THREE.Vector3(0, -0.1325, -0.2), new THREE.Vector3(0, -0.0625, -0.46)];
const rad = THREE.MathUtils.degToRad;
const smoothstep = THREE.MathUtils.smoothstep;
const lerp = THREE.MathUtils.lerp;
const moveToward = (value, target, step) => (Math.abs(target - value) <= step ? target : value + Math.sign(target - value) * step);

// Name → [color, metalness, roughness].
const SPECS = {
  metal: [[0.15, 0.16, 0.175], 0.6, 0.4],
  dark: [[0.065, 0.068, 0.075], 0.45, 0.48],
  polymer: [[0.115, 0.12, 0.115], 0, 0.68],
  tan: [[0.44, 0.37, 0.26], 0, 0.62],
  steel: [[0.42, 0.43, 0.45], 0.75, 0.28],
  glove: [[0.085, 0.085, 0.09], 0, 0.82],
  sleeve: [[0.2, 0.22, 0.16], 0, 0.9],
};

export class WeaponView {
  constructor(world) {
    this.scene = new THREE.Scene();
    this.scene.environment = world.environment;
    this.scene.environmentIntensity = 1.0;
    this.camera = new THREE.PerspectiveCamera(VIEW_FOV, 1, 0.01, 10);
    this.rig = new THREE.Group();
    this.scene.add(this.rig);
    // Copies of the world lights; the sun is dimmed while the player is in shadow (`setShade`).
    this.sun = world.sun.clone();
    this.sun.castShadow = false;
    this.sunIntensity = world.sun.intensity;
    this.scene.add(this.sun, this.sun.target, world.fill.clone(), world.hemisphere.clone());
    this.flash = new THREE.PointLight(srgb(1.0, 0.72, 0.38), 0, 4, 2);
    // The light is not inside `rig`: hiding `rig` would change the light count and recompile
    // shaders (stutter). Its position is set relative to the camera every frame.
    this.scene.add(this.flash);
    this.materials = {};
    this.weapon = 0;
    this.aim = 0;
    this.visible = false;
    this.fovScale = 1;
    this._shown = 0;
    this._lowered = 1;
    this._recoil = new THREE.Vector3();
    this._recoilVelocity = new THREE.Vector3();
    this._sway = new THREE.Vector2();
    this._bob = 0;
    this._bobPhase = 0;
    this._land = 0;
    this._bolt = 0;
    this._flashTime = 0;
    this._shade = 1;
    // Sprint pose (weapon turns sideways): eases in; dropped immediately when firing.
    this._sprint = 0;
    this._fireHold = 0;
    this._magazines = [];
    this._muzzles = [];
    this._flashes = [];
    this._bolts = [];
    this._hands = [];
    this._pose = new Float32Array(19);
    this._guns = [this._buildRifle(), this._buildPistol()];
    this._guns[1].visible = false;
    this._hip = HIP;
    this._aim = AIM;
  }

  /// Replaces the box-built weapons with the detailed models. On failure the boxes stay.
  async load(anisotropy = 4, mobile = false) {
    try {
      const loader = new GLTFLoader();
      const model = name => {
        const source = suffix => loader.loadAsync(new URL(`../models/${name}${suffix}.glb`, import.meta.url).href);
        return mobile ? source('-mobile').catch(() => source('')) : source('');
      };
      const [rifle, pistol, arms, motion] = await Promise.all([
        ...['rifle', 'pistol', 'arms'].map(model),
        fetch(new URL('../models/reload.json', import.meta.url)).then(r => r.json()),
      ]);
      const hands = ['rifle', 'pistol'].map(name => ({
        left: arms.scene.getObjectByName(name + 'L'),
        right: arms.scene.getObjectByName(name + 'R'),
      }));
      if (hands.some(({left, right}) => !left?.morphTargetInfluences || !right?.morphTargetInfluences)) {
        throw new Error('Missing glove poses');
      }
      for (const asset of [rifle, pistol, arms]) {
        asset.scene.updateMatrixWorld(true);
        asset.scene.traverse((node) => {
          if (!node.isMesh) return;
          node.frustumCulled = false;
          if (node.material.map) node.material.map.anisotropy = anisotropy;
          if (node.material.normalMap) node.material.normalMap.anisotropy = anisotropy;
          if (node.material.roughnessMap) node.material.roughnessMap.anisotropy = anisotropy;
        });
      }
      [rifle, pistol].forEach((asset, index) => {
        const gun = this._guns[index];
        const bolt = this._bolts[index];
        const magazine = this._magazines[index];
        const keep = new Set([bolt, magazine, this._muzzles[index], this._flashes[index]]);
        for (const child of [...gun.children]) if (!keep.has(child)) gun.remove(child);
        bolt.clear();
        magazine.clear();
        const part = (name) => asset.scene.getObjectByName(name);
        gun.add(part('body'));
        const loose = part('magazine');
        loose.position.sub(MAGAZINE_REST[index]);
        magazine.add(loose);
        if (part('slide')) bolt.add(part('slide'));
        gun.add(hands[index].right, hands[index].left);
      });
      this._mesh(this._guns[0], new THREE.SphereGeometry(0.0011, 8, 6), this._emissive(1.0, 0.12, 0.06, 8), [0, 0.1325, -0.087]);
      for (const [index, y, z] of [[0, 0.064, -0.463], [1, 0.043, -0.144]]) {
        this._muzzles[index].position.set(0, y, z);
        this._flashes[index].position.set(0, y, z - 0.02);
      }
      this._hip = MODEL_HIP;
      this._aim = MODEL_AIM;
      this._hands = hands;
      this._motion = motion;
    } catch (error) {
      console.warn('Using procedural weapons', error);
    }
  }

  _material(name) {
    if (!this.materials[name]) {
      const [color, metalness, roughness] = SPECS[name];
      this.materials[name] = new THREE.MeshStandardMaterial({ color: srgb(...color), metalness, roughness });
    }
    return this.materials[name];
  }

  _mesh(parent, geometry, material, at, rotation = [0, 0, 0]) {
    const mesh = new THREE.Mesh(geometry, typeof material === 'string' ? this._material(material) : material);
    mesh.position.set(at[0], at[1], at[2]);
    mesh.rotation.set(rad(rotation[0]), rad(rotation[1]), rad(rotation[2]), 'YXZ');
    mesh.frustumCulled = false;
    parent.add(mesh);
    return mesh;
  }

  _box(parent, material, size, at, rotation = [0, 0, 0], bevel = 0.0035) {
    return this._mesh(parent, chamferBox(size[0], size[1], size[2], bevel), material, at, rotation);
  }

  /// Cylinder whose axis runs along z.
  _tube(parent, material, radius, length, at, sides = 20) {
    return this._mesh(parent, new THREE.CylinderGeometry(radius, radius, length, sides, 1), material, at, [90, 0, 0]);
  }

  _emissive(r, g, b, energy) {
    return new THREE.MeshBasicMaterial({ color: srgb(r, g, b).multiplyScalar(energy) });
  }

  /// Muzzle flash: camera-facing, star-shaped additive glow.
  _buildFlash(parent, at, size) {
    const material = new THREE.ShaderMaterial({
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthTest: false,
      depthWrite: false,
      vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vec2 d = vUv - 0.5;
          float r = length(d);
          float core = smoothstep(0.5, 0.0, r);
          float spikes = pow(max(0.0, 1.0 - abs(d.x * d.y) * 60.0), 3.0) * smoothstep(0.5, 0.1, r);
          float a = clamp(core * core * 1.6 + spikes * 0.5, 0.0, 1.0);
          gl_FragColor = vec4(mix(vec3(1.0, 0.42, 0.1), vec3(1.0, 0.92, 0.75), core) * a * 2.4, a);
        }`,
    });
    const flash = this._mesh(parent, new THREE.PlaneGeometry(size * 1.5, size * 1.5), material, at);
    flash.visible = false;
    flash.renderOrder = 10;
    return flash;
  }

  /// Arm: a gloved hand (unless `grip` is null: the hand is built separately) and a sleeve
  /// from hand to elbow.
  _buildArm(parent, hand, elbow, grip) {
    if (grip) this._box(parent, 'glove', [0.05, 0.05, 0.09], hand, grip, 0.012);
    const from = new THREE.Vector3(...hand);
    const dir = new THREE.Vector3(...elbow).sub(from);
    const total = dir.length();
    dir.normalize();
    const radius = 0.034;
    const arm = this._mesh(parent, new THREE.CapsuleGeometry(radius, Math.max(total - radius * 2, 0.01), 4, 12), 'sleeve', [0, 0, 0]);
    arm.position.copy(from).addScaledVector(dir, total / 2 + 0.025);
    arm.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
    const cuff = this._box(parent, 'glove', [0.072, 0.072, 0.03], [0, 0, 0], [0, 0, 0], 0.012);
    cuff.position.copy(from).addScaledVector(dir, 0.06);
    cuff.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), dir);
  }

  _buildRifle() {
    const gun = new THREE.Group();
    this.rig.add(gun);
    const box = (...a) => this._box(gun, ...a);
    // Upper and lower receiver.
    box('metal', [0.044, 0.046, 0.25], [0, 0.02, 0.01]);
    box('dark', [0.04, 0.04, 0.16], [0, -0.018, 0.04]);
    box('dark', [0.036, 0.055, 0.06], [0, -0.04, -0.04]);
    box('dark', [0.002, 0.02, 0.06], [0.0225, 0.022, 0], [0, 0, 0], 0);
    box('steel', [0.006, 0.014, 0.05], [0.022, 0.022, 0]);
    box('metal', [0.012, 0.012, 0.02], [0.026, 0.01, 0.07]);
    // Handguard: cooling slots on the sides, a grip underneath.
    box('tan', [0.05, 0.054, 0.3], [0, 0.018, -0.265], [0, 0, 0], 0.006);
    for (let i = 0; i < 6; i++) for (const sx of [-1, 1]) box('dark', [0.003, 0.011, 0.03], [sx * 0.0245, 0.022, -0.15 - i * 0.045], [0, 0, 0], 0);
    box('dark', [0.03, 0.02, 0.09], [0, -0.018, -0.22]);
    box('polymer', [0.028, 0.075, 0.032], [0, -0.06, -0.2], [10, 0, 0], 0.008);
    // Barrel and flash hider.
    this._tube(gun, 'steel', 0.0095, 0.2, [0, 0.018, -0.5]);
    this._tube(gun, 'dark', 0.0155, 0.065, [0, 0.018, -0.615], 14);
    for (let i = 0; i < 3; i++) this._tube(gun, 'steel', 0.0165, 0.006, [0, 0.018, -0.595 - i * 0.02], 14);
    box('dark', [0.022, 0.026, 0.03], [0, 0.03, -0.43]);
    // Top rail and its teeth.
    box('dark', [0.02, 0.008, 0.5], [0, 0.047, -0.14], [0, 0, 0], 0.002);
    for (let i = 0; i < 14; i++) box('metal', [0.023, 0.005, 0.01], [0, 0.052, 0.09 - i * 0.035], [0, 0, 0], 0.0015);
    // Red dot sight.
    box('dark', [0.03, 0.014, 0.065], [0, 0.06, -0.02]);
    for (const sx of [-1, 1]) box('dark', [0.005, 0.038, 0.05], [sx * 0.0165, 0.0845, -0.02], [0, 0, 0], 0.002);
    box('dark', [0.038, 0.005, 0.05], [0, 0.1045, -0.02], [0, 0, 0], 0.002);
    box('metal', [0.012, 0.012, 0.012], [0.024, 0.07, -0.02]);
    this._mesh(gun, new THREE.SphereGeometry(0.0013, 8, 6), this._emissive(1.0, 0.12, 0.06, 8), [0, 0.0795, -0.02]);
    box('dark', [0.014, 0.016, 0.014], [0, 0.058, -0.39]);
    // Grip, trigger and trigger guard.
    box('polymer', [0.032, 0.1, 0.042], [0, -0.082, 0.1], [-16, 0, 0], 0.009);
    box('dark', [0.006, 0.006, 0.065], [0, -0.058, 0.04]);
    box('dark', [0.006, 0.03, 0.006], [0, -0.045, 0.01]);
    box('steel', [0.005, 0.022, 0.008], [0, -0.042, 0.045], [-15, 0, 0], 0.0015);
    // Stock.
    this._tube(gun, 'dark', 0.014, 0.17, [0, 0.02, 0.215], 14);
    box('polymer', [0.036, 0.062, 0.14], [0, 0.004, 0.25], [0, 0, 0], 0.008);
    box('polymer', [0.04, 0.105, 0.022], [0, -0.012, 0.325], [0, 0, 0], 0.007);
    box('tan', [0.03, 0.016, 0.08], [0, 0.04, 0.24]);
    // Charging handle: cycles back and forth on each shot.
    const bolt = new THREE.Group();
    gun.add(bolt);
    this._box(bolt, 'steel', [0.016, 0.01, 0.028], [0.03, 0.03, -0.045]);
    this._bolts.push(bolt);
    // Magazine: separate node, drops out while reloading.
    const magazine = new THREE.Group();
    magazine.position.copy(MAGAZINE_REST[0]);
    gun.add(magazine);
    this._box(magazine, 'dark', [0.027, 0.085, 0.05], [0, -0.055, -0.006], [10, 0, 0], 0.004);
    this._box(magazine, 'dark', [0.027, 0.065, 0.05], [0, -0.118, -0.024], [20, 0, 0], 0.004);
    this._box(magazine, 'tan', [0.03, 0.014, 0.054], [0, -0.15, -0.037], [20, 0, 0], 0.003);
    this._magazines.push(magazine);
    const muzzle = new THREE.Group();
    muzzle.position.set(0, 0.018, -0.65);
    gun.add(muzzle);
    this._muzzles.push(muzzle);
    this._flashes.push(this._buildFlash(gun, [0, 0.018, -0.67], 0.13));
    this._buildArm(gun, [0.002, -0.088, 0.108], [0.11, -0.2, 0.42], [-16, 0, 0]);
    this._buildArm(gun, [-0.004, -0.07, -0.2], [-0.2, -0.22, 0.16], [10, 0, 0]);
    return gun;
  }

  _buildPistol() {
    const gun = new THREE.Group();
    this.rig.add(gun);
    const box = (...a) => this._box(gun, ...a);
    // Slide is a separate node: cycles back and forth on each shot.
    const slide = new THREE.Group();
    gun.add(slide);
    this._box(slide, 'metal', [0.03, 0.036, 0.2], [0, 0.03, -0.03], [0, 0, 0], 0.005);
    for (let i = 0; i < 6; i++) for (const sx of [-1, 1]) this._box(slide, 'dark', [0.002, 0.026, 0.004], [sx * 0.0152, 0.032, 0.025 + i * 0.008], [0, 0, 0], 0);
    this._box(slide, 'dark', [0.006, 0.01, 0.006], [0, 0.052, -0.12], [0, 0, 0], 0.001);
    for (const sx of [-1, 1]) this._box(slide, 'dark', [0.007, 0.01, 0.008], [sx * 0.009, 0.052, 0.06], [0, 0, 0], 0.001);
    this._mesh(slide, new THREE.SphereGeometry(0.0016, 8, 6), this._emissive(0.3, 1.0, 0.4, 5), [0, 0.058, -0.12]);
    this._bolts.push(slide);
    box('polymer', [0.028, 0.03, 0.17], [0, 0, -0.02], [0, 0, 0], 0.005);
    box('dark', [0.02, 0.012, 0.05], [0, -0.02, -0.08]);
    box('polymer', [0.03, 0.115, 0.05], [0, -0.064, 0.045], [-14, 0, 0], 0.01);
    box('dark', [0.006, 0.006, 0.055], [0, -0.034, -0.012]);
    box('dark', [0.006, 0.024, 0.006], [0, -0.024, -0.038]);
    box('steel', [0.005, 0.018, 0.007], [0, -0.022, -0.004], [-12, 0, 0], 0.0015);
    this._tube(gun, 'steel', 0.0075, 0.03, [0, 0.03, -0.135], 12);
    const magazine = new THREE.Group();
    magazine.position.copy(MAGAZINE_REST[1]);
    gun.add(magazine);
    this._box(magazine, 'dark', [0.024, 0.11, 0.036], [0, 0, 0], [-14, 0, 0], 0.004);
    this._box(magazine, 'tan', [0.028, 0.012, 0.042], [0, -0.057, 0.014], [-14, 0, 0], 0.003);
    this._magazines.push(magazine);
    const muzzle = new THREE.Group();
    muzzle.position.set(0, 0.03, -0.155);
    gun.add(muzzle);
    this._muzzles.push(muzzle);
    this._flashes.push(this._buildFlash(gun, [0, 0.03, -0.165], 0.085));
    this._buildPistolHands(gun);
    return gun;
  }

  /// Two-handed pistol grip: the shooting hand wraps the grip with the index finger along the
  /// frame, the support hand cups it from the left with both thumbs pointing forward.
  _buildPistolHands(gun) {
    const glove = (size, at, rotation = [-14, 0, 0], bevel = 0.008) => this._box(gun, 'glove', size, at, rotation, bevel);
    // Shooting (right) hand: back of the hand on the right of the grip, fingers around its front,
    // index finger straight along the frame above the trigger guard, thumb on the left.
    glove([0.026, 0.088, 0.066], [0.027, -0.062, 0.05]);
    glove([0.054, 0.07, 0.024], [0.004, -0.07, 0.01]);
    glove([0.012, 0.013, 0.052], [0.022, -0.026, -0.018], [0, 0, 0], 0.004);
    glove([0.013, 0.015, 0.05], [-0.023, -0.017, 0.004], [0, -4, 0], 0.005);
    // Web of the hand high on the backstrap, wrist behind the grip.
    glove([0.05, 0.06, 0.03], [0.004, -0.045, 0.08], [-20, 0, 0], 0.01);
    // Support (left) hand: palm over the shooting hand's fingers, fingers wrapped around the
    // front, thumb forward along the left of the frame.
    glove([0.028, 0.08, 0.072], [-0.031, -0.066, 0.034]);
    glove([0.06, 0.06, 0.024], [-0.006, -0.078, -0.01]);
    glove([0.013, 0.014, 0.06], [-0.024, -0.03, -0.036], [0, 0, 0], 0.005);
    // Forearms run back from the wrists, the left one wider (both elbows bent slightly outward).
    this._buildArm(gun, [0.026, -0.092, 0.07], [0.13, -0.27, 0.43], null);
    this._buildArm(gun, [-0.032, -0.096, 0.056], [-0.19, -0.27, 0.38], null);
  }

  /// Where the muzzle appears in the world (where tracers start): since the weapon is drawn with a
  /// narrower FOV, this computes its on-screen position rather than its true position.
  muzzlePosition(camera) {
    const local = this._muzzles[this._shown].getWorldPosition(new THREE.Vector3());
    this.rig.worldToLocal(local);
    local.x *= this.fovScale;
    local.y *= this.fovScale;
    return camera.localToWorld(local);
  }

  fire() {
    const heavy = this._shown === 0 ? 1 : 1.6;
    const ads = lerp(1, 0.4, this.aim);
    this._recoilVelocity.x += (Math.random() * 1.4 - 0.7) * ads;
    this._recoilVelocity.y += 1.5 * heavy * ads;
    this._recoilVelocity.z += 2.8 * heavy * ads;
    this._bolt = 1;
    // The weapon must face forward when firing: the sprint pose is dropped instantly and held off briefly.
    this._sprint = 0;
    this._fireHold = 0.45;
    const flash = this._flashes[this._shown];
    flash.visible = true;
    flash.rotation.z = Math.random() * Math.PI * 2;
    flash.scale.setScalar(0.75 + Math.random() * 0.5);
    this._flashTime = 0.04;
    this.flash.intensity = 2.2;
  }

  /// Trigger pressed: the sprint pose is dropped the same frame (so the first shot leaves a forward-facing barrel).
  holdFire() {
    this._sprint = 0;
    this._fireHold = Math.max(this._fireHold, 0.2);
  }

  throwUtility(bit) {
    this._release = 0;
    this._utility = bit;
    this._lowered = 1;
    this._sprint = 0;
    this._fireHold = .4;
  }

  showThrow(held, delta, active) {
    if (!active) this._release = undefined;
    const handActive = active && (held || this._release !== undefined);
    this._guns[this._shown].visible = !handActive;
    if (!handActive) {
      if (this._throwRig) this._throwRig.visible = false;
      this._drawTime = 0;
      return;
    }
    if (!this._throwRig) {
      const hand = this._throwRig = new THREE.Group();
      this.rig.add(hand);
      // Mirror the magazine grip. Both carry and open morphs use the same wrist.
      const glove = this._hands[0]?.left.clone();
      if (glove) {
        glove.scale.x *= -1;
        glove.rotation.set(0,0,0);
        glove.position.set(0,.095,.092);
        hand.add(glove);
        this._throwGlove = glove;
      } else {
        this._buildArm(hand, [0,0,.03], [.15,-.17,.31], [0,0,0]);
      }
      this._canisters = [projectile(false), projectile(true)];
      this._canisters.forEach((model,i) => {
        model.scale.setScalar(i ? .432 : .332);
        model.position.y = .012;
        hand.add(model);
      });
    }
    const hand = this._throwRig;
    hand.visible = true;
    const time = this._release;
    this._drawTime = (this._drawTime || 0) + delta;
    const ready = time === undefined ? smoothstep(this._drawTime,0,.22) : 1;
    const cock = time === undefined ? smoothstep(this._drawTime,.12,.34) : 1;
    const swing = time === undefined ? 0 : smoothstep(time,0,.135);
    const follow = time === undefined ? 0 : smoothstep(time,.105,.39);
    const open = time === undefined ? 0 : smoothstep(time,.024,.105);
    const windup = cock*(1-swing);
    const lift = Math.sin(swing*Math.PI);
    hand.position.set(.115 + .012*windup - .105*swing + .105*follow,
      -.105 - .22*(1-ready) + .032*windup + .103*lift - .24*follow + .003*Math.sin(this._drawTime*4),
      -.405 + .08*(1-ready) + .038*windup - .204*swing + .16*follow);
    hand.rotation.set(.13 + .24*windup - swing*.85 - follow*.42,
      -.24 - .14*windup + .49*swing, -.32 - .19*windup + .65*swing);
    if (this._throwGlove) {
      this._throwGlove.morphTargetInfluences[0] = 1-open;
      this._throwGlove.morphTargetInfluences[1] = open;
    }
    this._canisters.forEach((model,i) => {
      model.visible = (held || this._utility) === (i ? 128 : 64) && open < .45;
    });
    if (time !== undefined) this._release = time < .39 ? time + delta : undefined;
  }

  // Reproject the cap from the narrower weapon FOV at the same view depth.
  throwOrigin(camera, out, center = false) {
    const model = this._canisters?.find(canister => canister.visible);
    if (!this._throwRig?.visible || !model) return false;
    model.localToWorld(out.set(0, center ? 0 : .15, 0));
    this.camera.worldToLocal(out);
    const scale = this.camera.projectionMatrix.elements[5] / camera.projectionMatrix.elements[5];
    out.x *= scale;
    out.y *= scale;
    camera.localToWorld(out);
    return true;
  }

  land(strength) {
    this._land = THREE.MathUtils.clamp(strength, 0, 1);
  }

  /// Dims the sunlight on the weapon when the player is in shadow (0 shade, 1 sun).
  setShade(lit, delta) {
    this._shade = lerp(this._shade, lit, 1 - Math.exp(-delta * 8));
    this.sun.intensity = this.sunIntensity * (0.12 + 0.88 * this._shade);
  }

  /// `camera`: scene camera; `speed`: horizontal speed; `reload`: 0..1 reload progress (0 =
  /// not reloading); `look`: look movement this frame (radians).
  update(delta, camera, weapon, aiming, speed, grounded, sprinting, reload, look, empty = false) {
    this.weapon = weapon;
    this.rig.visible = this.visible;
    this.rig.position.copy(camera.position);
    this.rig.quaternion.copy(camera.quaternion);
    this.camera.position.copy(camera.position);
    this.camera.quaternion.copy(camera.quaternion);
    camera.localToWorld(this.flash.position.set(0.1, -0.05, -0.75));
    this.camera.aspect = camera.aspect;
    // While aiming the weapon FOV narrows a little too (the sight moves closer).
    this.camera.fov = lerp(VIEW_FOV, VIEW_FOV * 0.78, this.aim);
    this.camera.updateProjectionMatrix();
    this.fovScale = Math.tan(rad(camera.fov) / 2) / Math.tan(rad(this.camera.fov) / 2);
    // On weapon swap the old one lowers first, then the new one rises.
    if (weapon !== this._shown) {
      this._lowered = moveToward(this._lowered, 1, delta * 7);
      if (this._lowered >= 1) {
        this._guns[this._shown].visible = false;
        this._shown = weapon;
        this._guns[this._shown].visible = true;
      }
    } else {
      this._lowered = moveToward(this._lowered, 0, delta * 5);
    }
    const wantAim = aiming && reload <= 0 && weapon === this._shown ? 1 : 0;
    this.aim = lerp(this.aim, wantAim, 1 - Math.exp(-delta * 16));

    // Recoil spring: recovers quickly.
    this._recoilVelocity.addScaledVector(this._recoil, -210 * delta).multiplyScalar(Math.max(0, 1 - 23 * delta));
    this._recoil.addScaledVector(this._recoilVelocity, delta);
    this._bolt = moveToward(this._bolt, 0, delta * 16);
    this._bolts[this._shown].position.z = Math.sin(this._bolt * Math.PI) * (this._shown === 0 ? 0.03 : 0.035);

    // Sway: the weapon lags behind the view.
    const follow = 1 - Math.exp(-delta * 12);
    this._sway.x = lerp(this._sway.x, THREE.MathUtils.clamp(-look.x * 1.4, -0.05, 0.05), follow);
    this._sway.y = lerp(this._sway.y, THREE.MathUtils.clamp(look.y * 1.4, -0.04, 0.04), follow);
    const moving = grounded ? THREE.MathUtils.clamp(speed / 5.6, 0, 1.4) : 0;
    this._bob = lerp(this._bob, moving, 1 - Math.exp(-delta * 8));
    this._bobPhase += delta * (5.5 + speed * 1.15);
    this._land = moveToward(this._land, 0, delta * 4);
    const bobScale = lerp(1, 0.15, this.aim) * this._bob;

    const gun = this._guns[this._shown];
    this._fireHold = Math.max(0, this._fireHold - delta);
    const wantSprint = sprinting && grounded && this.aim < 0.2 && reload <= 0 && this._fireHold <= 0 ? 1 : 0;
    this._sprint = lerp(this._sprint, wantSprint, 1 - Math.exp(-delta * (wantSprint ? 9 : 22)));
    const sprint = this._sprint;
    gun.position.copy(this._hip[this._shown]).lerp(this._aim[this._shown], this.aim);
    gun.position.x += Math.cos(this._bobPhase) * 0.006 * bobScale + this._sway.x * 0.2;
    gun.position.y += -Math.abs(Math.sin(this._bobPhase)) * 0.007 * bobScale + this._sway.y * 0.2 - this._land * 0.025 - this._lowered * 0.2;
    gun.position.z += this._recoil.z * 0.02 + sprint * 0.03;
    const turn = (this._hip === MODEL_HIP ? MODEL_TURN : HIP_TURN)[this._shown];
    const hip = 1 - this.aim;
    let rx = this._recoil.y * 0.03 + this._sway.y * 0.5 - this._lowered * 0.9 + turn.x * hip;
    let ry = this._recoil.x * 0.012 + this._sway.x * 0.6 + turn.y * hip;
    let rz = this._sway.x * 0.9 + Math.cos(this._bobPhase) * 0.01 * bobScale + turn.z * hip;
    const run = sprint * (1 - this.aim);
    rx += -0.18 * run; ry += 0.55 * run; rz += 0.15 * run;

    // Magazine swap: the weapon tilts and lowers; the magazine drops and a new one is inserted.
    const magazine = this._magazines[this._shown];
    const rest = MAGAZINE_REST[this._shown];
    if (this._motion) {
      // Sample the same clip as Godot. Seeking also resets every channel on interruption.
      const frames = this._motion[this._shown];
      const time = (weapon === this._shown ? reload : 0) * (frames.length - 1);
      const i = Math.min(Math.floor(time), frames.length - 2);
      const pose = this._pose;
      for (let k = 0; k < pose.length; k++) pose[k] = lerp(frames[i][k], frames[i + 1][k], time - i);
      gun.position.x += pose[0]; gun.position.y += pose[1]; gun.position.z += pose[2];
      rx += pose[3]; ry += pose[4]; rz += pose[5];
      magazine.position.fromArray(pose, 6).add(rest);
      magazine.rotation.set(pose[9], pose[10], pose[11], 'YXZ');
      const { left, right } = this._hands[this._shown];
      // Both use the same rigid transform during contact. Hand vertices are in gun space.
      left.quaternion.copy(magazine.quaternion);
      left.position.copy(rest).applyQuaternion(left.quaternion).negate().add(magazine.position);
      left.position.x += pose[12]; left.position.y += pose[13]; left.position.z += pose[14];
      left.morphTargetInfluences[0] = pose[15];
      left.morphTargetInfluences[1] = pose[16];
      right.morphTargetInfluences[0] = pose[17];
      if (this._shown === 1 && empty && reload > 0) this._bolts[1].position.z = pose[18] * 0.031;
    } else if (reload > 0) {
      const t = reload;
      const tilt = smoothstep(t, 0, 0.14) * (1 - smoothstep(t, 0.84, 1));
      rx += 0.3 * tilt; ry += 0.12 * tilt; rz += -0.55 * tilt;
      gun.position.x += 0.015 * tilt; gun.position.y += -0.035 * tilt; gun.position.z += 0.02 * tilt;
      const drop = smoothstep(t, 0.15, 0.4) * (1 - smoothstep(t, 0.5, 0.72));
      magazine.position.set(rest.x, rest.y - 0.2 * drop, rest.z + 0.03 * drop);
      magazine.visible = !(t > 0.38 && t < 0.5);
      const rack = smoothstep(t, 0.8, 0.86) * (1 - smoothstep(t, 0.9, 0.97));
      this._bolts[this._shown].position.z = rack * 0.035;
      gun.position.z += 0.012 * rack;
    } else {
      magazine.position.copy(rest);
      magazine.visible = true;
    }
    gun.rotation.set(rx, ry, rz, 'YXZ');

    if (this._flashTime > 0) {
      this._flashTime -= delta;
      if (this._flashTime <= 0) for (const flash of this._flashes) flash.visible = false;
    }
    this.flash.intensity = moveToward(this.flash.intensity, 0, delta * 70);
  }
}
