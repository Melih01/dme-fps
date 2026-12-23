// Opponent player model: a skinned soldier from `models/soldier.glb` (built from beveled boxes at
// low quality or if the model is missing). Placed at the body center; the upper body tilts with the
// look angle, the legs swing with speed. Each player has its own accent color.
// Counterpart of `avatar.gd` in the Godot client.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone } from 'three/addons/utils/SkeletonUtils.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { chamferBox, softTexture, srgb } from './world.js';

export const PLAYER_COLORS = [[0.2, 0.75, 1.0], [1.0, 0.5, 0.15], [0.95, 0.25, 0.75], [0.55, 1.0, 0.25]];
const rad = THREE.MathUtils.degToRad;
const smoothstep = THREE.MathUtils.smoothstep;
const moveToward = (value, target, step) => (Math.abs(target - value) <= step ? target : value + Math.sign(target - value) * step);

function material(r, g, b, roughness, metalness = 0) {
  const color = srgb(r, g, b);
  // Very slight self-illumination: the silhouette stays visible even in shadow.
  return new THREE.MeshStandardMaterial({ color, roughness, metalness, emissive: color, emissiveIntensity: 0.12 });
}

function box(parent, mat, size, at, rotation = [0, 0, 0], bevel = 0.02) {
  const mesh = new THREE.Mesh(chamferBox(size[0], size[1], size[2], bevel), mat);
  mesh.position.set(at[0], at[1], at[2]);
  mesh.rotation.set(rad(rotation[0]), rad(rotation[1]), rad(rotation[2]), 'YXZ');
  mesh.castShadow = true;
  parent.add(mesh);
  return mesh;
}

// Each joint has the same shape across player slots. Reuse its geometry, but
// keep the player-specific accent material and all moving children separate.
const jointGeometry = new Map();
function batchJoint(joint, name) {
  const groups = new Map();
  for (const child of joint.children) {
    if (!child.isMesh || child.geometry.index) continue;
    if (!groups.has(child.material)) groups.set(child.material, []);
    groups.get(child.material).push(child);
  }
  let index = 0;
  for (const [mat, parts] of groups) {
    if (parts.length < 2) continue;
    const key = name + index++;
    if (!jointGeometry.has(key)) {
      jointGeometry.set(key, mergeGeometries(parts.map(part => {
        part.updateMatrix();
        return part.geometry.clone().applyMatrix4(part.matrix);
      })));
    }
    const merged = new THREE.Mesh(jointGeometry.get(key), mat);
    merged.castShadow = true;
    joint.remove(...parts);
    joint.add(merged);
  }
}

/// The detailed soldier shared by all avatars; null until loaded (then boxes are used).
let soldier = null;

export async function loadSoldier() {
  try {
    const asset = await new GLTFLoader().loadAsync(new URL('../models/soldier.glb', import.meta.url).href);
    asset.scene.traverse((node) => {
      if (!node.isMesh) return;
      node.castShadow = node.receiveShadow = true;
      // The pose changes every frame; the rest-pose bounds would cull a toppled body.
      node.frustumCulled = false;
      if (!node.material.map) return;
      // Very slight self-illumination: the silhouette stays visible even in shadow.
      node.material.emissive.setScalar(0.1);
      node.material.emissiveMap = node.material.map;
    });
    soldier = asset.scene;
  } catch (error) {
    console.warn('Using procedural soldier', error);
  }
}

export class Avatar {
  constructor(slot) {
    this.slot = slot;
    this.dying = 0;
    this.group = new THREE.Group();
    this.group.visible = false;
    this._legs = [];
    this._phase = 0;
    this._stride = 0;
    this._recoil = 0;
    this._flashTime = 0;
    this._knees = [];
    this._feet = [];
    const body = new THREE.Group();
    this.group.add(body);
    this._body = body;
    if (soldier) this._buildSoldier();
    else this._buildBoxes();
    const flashMaterial = new THREE.SpriteMaterial({ color: new THREE.Color(2.6, 1.8, 1.0), blending: THREE.AdditiveBlending, depthWrite: false, map: softTexture() });
    this._flash = new THREE.Sprite(flashMaterial);
    this._flash.scale.setScalar(0.5);
    this._flash.visible = false;
    this._muzzle.add(this._flash);
  }

  _accent() {
    const accent = PLAYER_COLORS[this.slot % PLAYER_COLORS.length];
    return new THREE.MeshStandardMaterial({ color: srgb(...accent), emissive: srgb(...accent), emissiveIntensity: 3.2, roughness: 0.4 });
  }

  _buildSoldier() {
    const model = clone(soldier);
    this._body.add(model);
    const bone = (name) => model.getObjectByName(name);
    model.traverse((node) => {
      // Arm bands in the player's color; dimmer than the old light strips, they are cloth.
      if (node.isMesh && node.material.name === 'band') {
        node.material = this._accent();
        node.material.emissiveIntensity = 1.1;
        node.castShadow = false;
      }
    });
    this._upper = bone('upper');
    this._legs = [bone('thighL'), bone('thighR')];
    this._knees = [bone('shinL'), bone('shinR')];
    this._feet = [bone('footL'), bone('footR')];
    this._muzzle = new THREE.Group();
    this._muzzle.position.set(0.095, 0.547, -0.82).sub(this._upper.position);
    this._upper.add(this._muzzle);
  }

  _buildBoxes() {
    const accent = PLAYER_COLORS[this.slot % PLAYER_COLORS.length];
    const cloth = material(0.3, 0.32, 0.25, 0.9);
    const armorColor = srgb(0.17, 0.18, 0.2).lerp(srgb(...accent), 0.12);
    const armor = new THREE.MeshStandardMaterial({ color: armorColor, roughness: 0.55, metalness: 0.15, emissive: armorColor, emissiveIntensity: 0.12 });
    const dark = material(0.09, 0.095, 0.1, 0.6, 0.2);
    const gunMetal = material(0.1, 0.105, 0.115, 0.4, 0.6);
    const glow = this._accent();
    const body = this._body;
    // Legs: swing from the hip (y = −0.05).
    for (const sx of [-1, 1]) {
      const hip = new THREE.Group();
      hip.position.set(sx * 0.1, -0.05, 0);
      body.add(hip);
      box(hip, cloth, [0.16, 0.44, 0.19], [0, -0.22, 0], [0, 0, 0], 0.04);
      box(hip, cloth, [0.135, 0.4, 0.155], [0, -0.6, 0.01], [0, 0, 0], 0.035);
      box(hip, dark, [0.145, 0.1, 0.27], [0, -0.8, -0.04], [0, 0, 0], 0.03);
      box(hip, armor, [0.15, 0.13, 0.06], [0, -0.41, -0.085]);
      box(hip, dark, [0.05, 0.16, 0.1], [sx * 0.1, -0.16, 0]);
      this._legs.push(hip);
    }
    box(body, cloth, [0.36, 0.18, 0.23], [0, 0.02, 0], [0, 0, 0], 0.04);
    box(body, dark, [0.38, 0.055, 0.25], [0, 0.085, 0]);
    for (let i = 0; i < 3; i++) box(body, dark, [0.085, 0.1, 0.05], [-0.11 + i * 0.11, 0.045, -0.135]);

    // Upper body: tilts forward/back from chest height (y = 0.25).
    const upper = new THREE.Group();
    upper.position.set(0, 0.25, 0);
    body.add(upper);
    this._upper = upper;
    box(upper, cloth, [0.41, 0.4, 0.23], [0, 0.07, 0], [0, 0, 0], 0.05);
    box(upper, armor, [0.34, 0.32, 0.29], [0, 0.09, 0], [0, 0, 0], 0.04);
    box(upper, armor, [0.28, 0.3, 0.11], [0, 0.1, 0.18], [0, 0, 0], 0.03);
    box(upper, glow, [0.05, 0.22, 0.012], [0, 0.11, 0.24], [0, 0, 0], 0);
    box(upper, glow, [0.2, 0.025, 0.012], [0, 0.2, -0.149], [0, 0, 0], 0);
    for (const sx of [-1, 1]) {
      box(upper, armor, [0.14, 0.12, 0.21], [sx * 0.25, 0.25, 0], [0, 0, 0], 0.035);
      box(upper, glow, [0.012, 0.07, 0.13], [sx * 0.322, 0.25, 0], [0, 0, 0], 0);
    }
    // Neck, head, helmet, visor.
    box(upper, dark, [0.1, 0.08, 0.1], [0, 0.3, 0]);
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.11, 16, 12), dark);
    head.position.set(0, 0.44, -0.005);
    head.scale.y = 1.05;
    head.castShadow = true;
    upper.add(head);
    const helmet = new THREE.Mesh(new THREE.SphereGeometry(0.132, 16, 10, 0, Math.PI * 2, 0, Math.PI / 2), armor);
    helmet.position.set(0, 0.45, 0.005);
    upper.add(helmet);
    box(upper, armor, [0.275, 0.03, 0.285], [0, 0.455, 0], [0, 0, 0], 0.012);
    for (const sx of [-1, 1]) box(upper, dark, [0.03, 0.09, 0.08], [sx * 0.125, 0.43, 0.01]);
    box(upper, glow, [0.16, 0.036, 0.02], [0, 0.425, -0.105], [0, 0, 0], 0);
    // Arms hold the rifle forward.
    box(upper, cloth, [0.105, 0.11, 0.3], [0.235, 0.14, -0.1], [25, -8, 0], 0.035);
    box(upper, cloth, [0.09, 0.09, 0.28], [0.16, 0.1, -0.3], [-8, -38, 0], 0.03);
    box(upper, cloth, [0.105, 0.11, 0.3], [-0.235, 0.14, -0.12], [22, 12, 0], 0.035);
    box(upper, cloth, [0.09, 0.09, 0.32], [-0.13, 0.09, -0.36], [-6, 42, 0], 0.03);
    box(upper, dark, [0.08, 0.08, 0.09], [0.07, 0.085, -0.43]);
    box(upper, dark, [0.08, 0.08, 0.09], [0.06, 0.1, -0.62]);
    // Rifle.
    box(upper, gunMetal, [0.05, 0.075, 0.42], [0.07, 0.16, -0.4], [0, 0, 0], 0.012);
    box(upper, material(0.4, 0.34, 0.24, 0.65), [0.056, 0.06, 0.26], [0.07, 0.165, -0.66], [0, 0, 0], 0.012);
    box(upper, gunMetal, [0.024, 0.024, 0.2], [0.07, 0.17, -0.88], [0, 0, 0], 0.006);
    box(upper, gunMetal, [0.034, 0.14, 0.055], [0.07, 0.065, -0.44], [14, 0, 0], 0.008);
    box(upper, gunMetal, [0.04, 0.045, 0.045], [0.07, 0.22, -0.42], [0, 0, 0], 0.008);
    box(upper, gunMetal, [0.042, 0.075, 0.2], [0.07, 0.15, -0.1], [0, 0, 0], 0.012);
    const muzzle = new THREE.Group();
    muzzle.position.set(0.07, 0.17, -1.0);
    upper.add(muzzle);
    this._muzzle = muzzle;
    batchJoint(body, 'body');
    batchJoint(upper, 'upper');
    this._legs.forEach((hip, i) => batchJoint(hip, 'leg' + i + ':'));
  }

  muzzlePosition() {
    return this._muzzle.getWorldPosition(new THREE.Vector3());
  }

  fire() {
    this._flash.visible = true;
    this._flash.scale.setScalar(0.4 + Math.random() * 0.25);
    this._flashTime = 0.05;
    this._recoil = 1;
  }

  /// Shot down: the body topples backward, then sinks into the ground and hides.
  die() {
    this.dying = 0.0001;
  }

  revive() {
    this.dying = 0;
    this.group.visible = true;
    this._body.rotation.set(0, 0, 0);
    this._body.position.set(0, 0, 0);
  }

  /// `at`: body center; `yaw`/`pitch`: look; `speed`: horizontal speed.
  update(delta, at, yaw, pitch, speed, grounded) {
    if (this.dying > 0) {
      this.dying += delta;
      const fall = smoothstep(this.dying, 0, 0.45);
      this._body.rotation.x = fall * 1.45;
      this._body.position.y = -fall * 0.55 - smoothstep(this.dying, 2, 3) * 0.6;
      if (this.dying > 3) this.group.visible = false;
      this._flash.visible = false;
      return;
    }
    this.group.position.copy(at);
    this.group.rotation.y = yaw;
    this._recoil = moveToward(this._recoil, 0, delta * 9);
    this._upper.rotation.x = THREE.MathUtils.clamp(pitch, -1.1, 1.1) * 0.85 + this._recoil * 0.05;
    const target = grounded ? THREE.MathUtils.clamp(speed / 5.5, 0, 1.3) : 0.25;
    this._stride += (target - this._stride) * (1 - Math.exp(-delta * 10));
    this._phase += delta * (4 + speed * 1.5);
    for (let i = 0; i < 2; i++) {
      const swing = this._phase + Math.PI * i;
      const thigh = grounded ? Math.sin(swing) * (soldier ? 0.6 : 0.75) * this._stride : 0.35 - 0.5 * i;
      this._legs[i].rotation.x = thigh;
      if (!this._knees[i]) continue;
      // The knee folds while the leg travels forward; the foot stays roughly level.
      const knee = grounded ? -(0.15 + 0.85 * Math.max(0, Math.cos(swing))) * this._stride : -0.6;
      this._knees[i].rotation.x = knee;
      this._feet[i].rotation.x = -(thigh + knee) * 0.55;
    }
    this._body.position.y = Math.abs(Math.sin(this._phase)) * 0.03 * this._stride;
    if (this._flashTime > 0) {
      this._flashTime -= delta;
      if (this._flashTime <= 0) this._flash.visible = false;
    }
  }
}
