// Map visuals: meshes from the boxes in `level.json`, lights, sky and atmosphere.
// Three.js counterpart of `world.gd` and `surface.gdshader` in the Godot client: meshes and
// procedural surface details share the same layout. Collision lives in the simulation (WebAssembly);
// rays are cast against these meshes only to find the normal of the surface a tracer hits.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/// Material name → shader parameters (colors in linear space).
const MATERIALS = {
  ground: { base: [0.15, 0.15, 0.16], alt: [0.23, 0.22, 0.2], rough: 0.9, noise: 0.55, wet: 1, speckle: 0.5, dirt: 0, bump: 0.5, wear: 0 },
  wall: { base: [0.46, 0.44, 0.41], alt: [0.34, 0.33, 0.32], rough: 0.88, noise: 0.7, panel: 3, dirt: 0.75, speckle: 0.4 },
  trim: { base: [0.1, 0.1, 0.11], alt: [0.06, 0.06, 0.07], rough: 0.7, stripes: 0.85, dirt: 0.5 },
  deck: { base: [0.27, 0.29, 0.31], alt: [0.2, 0.21, 0.23], rough: 0.42, metal: 0.75, noise: 1.6, panel: 1.25, dirt: 0.3, corrugation: 0.5, corrFreq: 38 , wear: 0.7 },
  steel: { steel: true, base: [0.35, 0.32, 0.29], alt: [0.20, 0.16, 0.13], rough: 0.5, metal: 0.68, noise: 2, dirt: 0.35 , wear: 0.8 },
  ramp: { base: [0.3, 0.31, 0.33], alt: [0.22, 0.23, 0.24], rough: 0.45, metal: 0.7, noise: 1.5, corrugation: 0.55, corrFreq: 34, dirt: 0.3 , wear: 0.7 },
  barrier: { base: [0.45, 0.43, 0.4], alt: [0.35, 0.34, 0.32], rough: 0.9, noise: 1.2, dirt: 0.8, speckle: 0.5 },
  container_red: { base: [0.5, 0.1, 0.07], alt: [0.36, 0.08, 0.06], rough: 0.5, metal: 0.35, corrugation: 0.75, dirt: 0.6 , wear: 0.9 },
  container_blue: { base: [0.07, 0.2, 0.42], alt: [0.06, 0.14, 0.3], rough: 0.5, metal: 0.35, corrugation: 0.75, dirt: 0.6 , wear: 0.9 },
  container_teal: { base: [0.06, 0.34, 0.33], alt: [0.05, 0.25, 0.25], rough: 0.5, metal: 0.35, corrugation: 0.75, dirt: 0.6 , wear: 0.9 },
  container_yellow: { base: [0.62, 0.42, 0.06], alt: [0.48, 0.31, 0.05], rough: 0.5, metal: 0.35, corrugation: 0.75, dirt: 0.6 , wear: 0.9 },
  crate: { base: [0.3, 0.33, 0.2], alt: [0.24, 0.27, 0.16], rough: 0.62, metal: 0.1, noise: 1.2, panel: 0.5, dirt: 0.5 , wear: 0.7 },
  plaster: { base: [0.46, 0.42, 0.37], alt: [0.36, 0.33, 0.29], rough: 0.92, noise: 0.9, dirt: 0.7, speckle: 0.25 },
  roof: { base: [0.16, 0.17, 0.19], alt: [0.11, 0.12, 0.13], rough: 0.55, metal: 0.5, corrugation: 0.6, corrFreq: 16, dirt: 0.4 , wear: 0.6 },
  lamp: { base: [1, 0.85, 0.6], alt: [1, 0.85, 0.6], dirt: 0, emissive: [1, 0.72, 0.42], emissiveIntensity: 6 },
};

/// Edge bevel per material (meters); unlisted ones get 3 cm.
const BEVELS = {
  ground: 0, wall: 0.05, trim: 0, deck: 0.025, steel: 0.02, ramp: 0.02, barrier: 0.07, crate: 0.04, plaster: 0.02, roof: 0.03, lamp: 0.015,
  container_red: 0.045, container_blue: 0.045, container_teal: 0.045, container_yellow: 0.045,
};

const SURFACE_PARS_VERTEX = /* glsl */ `
varying vec2 vSurfUv;
varying vec3 vSurfTu;
varying vec3 vSurfTv;
varying vec3 vSurfLocalN;
varying vec2 vSurfSeed;
varying float vSurfTop;
varying float vSurfWorldY;
varying float vSurfEdge;
varying vec2 vSurfWorldXZ;
`;

const SURFACE_VERTEX = /* glsl */ `
{
  // 2D coordinate from the surface's dominant local axis, plus its tangents (in view space).
  vec3 an = abs(normal);
  vec3 tu;
  vec3 tv;
  vSurfTop = 0.0;
  if (an.y > an.x && an.y > an.z) {
    vSurfUv = position.xz; tu = vec3(1.0, 0.0, 0.0); tv = vec3(0.0, 0.0, 1.0); vSurfTop = 1.0;
  } else if (an.x > an.z) {
    vSurfUv = position.zy; tu = vec3(0.0, 0.0, 1.0); tv = vec3(0.0, 1.0, 0.0);
  } else {
    vSurfUv = position.xy; tu = vec3(1.0, 0.0, 0.0); tv = vec3(0.0, 1.0, 0.0);
  }
  vSurfTu = normalMatrix * tu;
  vSurfTv = normalMatrix * tv;
  vSurfLocalN = normal;
  vSurfSeed = modelMatrix[3].xz * 0.37 + modelMatrix[3].y * 1.7;
  vec4 surfWorld = modelMatrix * vec4(position, 1.0);
  vSurfWorldY = surfWorld.y;
  vSurfWorldXZ = surfWorld.xz;
  // On bevelled edges and corners the normal is oblique to the axes: 0 flat face, ~0.3 edge, ~0.4 corner.
  vSurfEdge = 1.0 - max(an.x, max(an.y, an.z));
}
`;

const SURFACE_PARS_FRAGMENT = /* glsl */ `
varying vec2 vSurfUv;
varying vec3 vSurfTu;
varying vec3 vSurfTv;
varying vec3 vSurfLocalN;
varying vec2 vSurfSeed;
varying float vSurfTop;
varying float vSurfWorldY;
varying float vSurfEdge;
varying vec2 vSurfWorldXZ;
uniform float uWear;
uniform bool uSteel;
uniform sampler2D uContact;
uniform sampler2D uAsphalt;
uniform vec3 uBase;
uniform vec3 uAlt;
uniform float uRough;
uniform float uMetal;
uniform float uNoise;
uniform float uCorrugation;
uniform float uCorrFreq;
uniform float uPanel;
uniform float uDirt;
uniform float uWet;
uniform float uSpeckle;
uniform float uStripes;
uniform float uBump;

float surfHash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float surfNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(surfHash(i), surfHash(i + vec2(1.0, 0.0)), u.x), mix(surfHash(i + vec2(0.0, 1.0)), surfHash(i + vec2(1.0, 1.0)), u.x), u.y);
}
#ifdef SURF_GROUND
/// Distance to the nearest border of a jittered cell grid: the crack pattern of old paving.
float surfCrack(vec2 p) {
  p += 0.34 * vec2(surfNoise(p * 2.3), surfNoise(p * 2.3 + 19.0)) + 0.06 * surfNoise(p * 17.0);
  vec2 cell = floor(p);
  vec2 at = fract(p);
  float nearest = 8.0;
  float second = 8.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 g = vec2(float(x), float(y));
      vec2 r = g + vec2(surfHash(cell + g), surfHash(cell + g + 37.0)) - at;
      float d = dot(r, r);
      if (d < nearest) { second = nearest; nearest = d; } else second = min(second, d);
    }
  }
  return sqrt(second) - sqrt(nearest);
}
#endif
float surfFbm(vec2 p) {
  float sum = 0.0;
  float amp = 0.5;
  for (int i = 0; i < 4; i++) {
    sum += amp * surfNoise(p);
    p = p * 2.03 + vec2(17.1, 9.7);
    amp *= 0.5;
  }
  return sum;
}
vec3 surfAlbedo;
float surfRough;
float surfMetal;
vec3 surfShift;   // normal offset in view space

// MSAA only smooths silhouettes. Filter painted lines over one pixel's footprint,
// retaining fractional coverage when a distant stripe becomes thinner than a pixel.
float paintLine(float distanceToCenter, float halfWidth, float footprint) {
  float width = max(0.025, footprint);
  vec2 limits = clamp((vec2(-halfWidth, halfWidth) - distanceToCenter) / width, -0.5, 0.5);
  return limits.y - limits.x;
}

float paintDash(float phase, float gap, float footprint) {
  float width = min(1.0, footprint);
  float center = 0.5 + gap * 0.5;
  float coverage = paintLine(fract(phase) - center, 0.5 * (1.0 - gap), width);
  coverage += paintLine(fract(phase) + 1.0 - center, 0.5 * (1.0 - gap), width);
  return mix(coverage, 1.0 - gap, smoothstep(0.25, 0.95, width));
}

void surface() {
  vec2 uv = vSurfUv;
  vec2 seed = vSurfSeed;
  bool top = vSurfTop > 0.5;
#ifdef SURF_FAST
  // Use the mipmapped aggregate for mottling instead of evaluating nested noise
  // and crack neighbourhoods per fragment. Retain the contact map and lane paint.
  vec3 grain = texture2D(uAsphalt, uv * 0.19 + seed).rgb;
  float n2 = clamp(grain.r * 5.0, 0.0, 1.0);
  vec3 albedo = mix(uBase, uAlt, n2) * (0.83 + n2 * 0.38);
  float rough = uRough;
  float metal = uMetal;
  vec2 shift = vec2(0.0);
#else
  vec2 p = uv * uNoise + seed;
  float n1 = surfFbm(p);
  float n2 = surfFbm(p * 4.3 + 7.0);
  vec3 albedo = mix(uBase, uAlt, smoothstep(0.25, 0.75, n1)) * (0.88 + 0.24 * n2);
  float rough = uRough * (0.9 + 0.2 * n2);
  float metal = uMetal;
  vec2 shift = vec2(0.0);   // along (tu, tv)

  float e = 0.04;
  float hx = surfFbm((uv + vec2(e, 0.0)) * uNoise * 3.0 + seed) - surfFbm((uv - vec2(e, 0.0)) * uNoise * 3.0 + seed);
  float hy = surfFbm((uv + vec2(0.0, e)) * uNoise * 3.0 + seed) - surfFbm((uv - vec2(0.0, e)) * uNoise * 3.0 + seed);
  shift -= vec2(hx, hy) * uBump * 1.2;

  if (uSpeckle > 0.0) {
    float dots = smoothstep(0.66, 0.78, surfNoise(uv * 38.0 + seed));
    albedo *= 1.0 - uSpeckle * 0.3 * dots;
    albedo += uSpeckle * 0.05 * smoothstep(0.8, 0.9, surfNoise(uv * 61.0 + 3.0));
  }
#endif
  if (uCorrugation > 0.0 && !top) {
    float phase = uv.x * uCorrFreq;
    shift.x -= cos(phase) * uCorrugation * 0.9;
    albedo *= 0.86 + 0.14 * sin(phase);
  } else if (uCorrugation > 0.0 && vSurfLocalN.y > 0.5) {
    float phase = (uv.x + uv.y) * uCorrFreq;
    float phase2 = (uv.x - uv.y) * uCorrFreq;
    shift -= vec2(1.0, 1.0) * cos(phase) * uCorrugation * 0.35 + vec2(1.0, -1.0) * cos(phase2) * uCorrugation * 0.35;
  }
  if (uPanel > 0.0) {
    vec2 cell = abs(fract(uv / uPanel + 0.5) - 0.5) * uPanel;
    float seam = 1.0 - smoothstep(0.012, 0.035, min(cell.x, cell.y));
    albedo *= 1.0 - 0.6 * seam;
    rough = mix(rough, 0.95, seam);
    metal *= 1.0 - seam;
  }
  if (uStripes > 0.0) {
    float phase = (uv.x + uv.y) * 1.3;
    float band = paintDash(phase, 0.5, fwidth(phase));
    albedo = mix(albedo, mix(vec3(0.9, 0.62, 0.08), vec3(0.03), band) * (0.55 + 0.4 * n2), uStripes * smoothstep(0.22, 0.62, n2));
  }
  // Edge wear: paint thins on bevels, the lighter base shows through and the surface gets shinier.
  float edge = smoothstep(0.08, 0.22, vSurfEdge) * uWear * (0.55 + 0.45 * n2);
  albedo = mix(albedo, albedo * 1.55 + vec3(0.03), edge);
  rough = mix(rough, rough * 0.75, edge);
#ifndef SURF_FAST
  if (uDirt > 0.0 && !top) {
    float low = smoothstep(1.4, 0.0, vSurfWorldY) * (0.5 + 0.8 * n1);
    float streak = smoothstep(0.55, 0.8, surfFbm(vec2(uv.x * 2.6 + seed.x, uv.y * 0.25)));
    float grime = clamp((low + streak * 0.5) * uDirt, 0.0, 0.85);
    albedo = mix(albedo, vec3(0.2, 0.16, 0.12) * (0.6 + 0.6 * n2), grime);
    rough = mix(rough, 0.95, grime);
    metal *= 1.0 - grime;
  }
#endif
  if (uSteel && !top) {
    float oxide = texture2D(uAsphalt, uv * vec2(0.27, 0.54)).r;
    float seam = abs(fract(uv.x / 1.25 + 0.5) - 0.5) * 1.25;
    float rust = smoothstep(0.54, 0.78, n2 + oxide);
    albedo = mix(albedo, vec3(0.25, 0.075, 0.019), rust * 0.78);
    albedo *= (0.62 + 4.2 * oxide) * mix(0.38, 1.0, smoothstep(0.002, 0.009, seam));
    rough = mix(rough, 0.88, rust);
    vec2 offset = vec2(seam - 0.046, abs(uv.y) - 0.102);
    float bolt = 1.0 - smoothstep(0.015, 0.022, length(offset));
    albedo = mix(albedo, vec3(0.36, 0.32, 0.24), bolt);
    shift += (offset * 22.0) * bolt;
  }
#ifdef SURF_GROUND
  if (top) {
#ifdef SURF_FAST
    vec3 grit = grain;
    float n1 = clamp(texture2D(uAsphalt, uv * 0.043).r * 5.0, 0.0, 1.0);
    // Use a coarse mip for broad wet patches so individual stones don't sparkle.
    float pool = textureLod(uAsphalt, uv * 0.043, 5.0).r * 5.0 - 0.025 * n2;
    float puddle = smoothstep(0.49, 0.59, pool);
    float damp = smoothstep(0.31, 0.58, pool);
    albedo = grit * vec3(1.1, 1.0, 0.9) * (1.0 - 0.42 * damp - 0.32 * puddle);
    rough = mix(mix(0.79, 0.34, damp), 0.085, puddle);
#else
    vec3 grit = texture2D(uAsphalt, uv * 0.19).rgb;
    // A second, rotated layer hides the repeat of the tile.
    vec3 broad = texture2D(uAsphalt, mat2(0.8, -0.6, 0.6, 0.8) * uv * 0.057).rgb;
    vec3 stone = mix(grit, broad, 0.35);
    albedo = stone * vec3(1.12, 1.0, 0.87) * (0.62 + 0.9 * n1) * (0.78 + n2 * 0.4);
    // Relief of the aggregate from the same photo, fading before it turns into noise.
    vec2 texel = vec2(0.0016, 0.0);
    float near = 1.0 - smoothstep(5.0, 16.0, length(vViewPosition));
    shift += near * 2.6 * vec2(
      grit.r - texture2D(uAsphalt, uv * 0.19 + texel.xy).r,
      grit.r - texture2D(uAsphalt, uv * 0.19 + texel.yx).r);
    rough = mix(0.9, 0.62, smoothstep(0.02, 0.16, grit.r));
    // Wide settlement cracks, and fine crazing in the worn patches.
    float aged = smoothstep(0.40, 0.62, surfFbm(uv * 0.21 + 41.0));
    float crack = 1.0 - smoothstep(0.001, 0.004 + 0.017 * n2, surfCrack(uv * 0.23 + 5.0));
    crack = max(crack * smoothstep(0.40, 0.56, n1), 0.6 * aged * (1.0 - smoothstep(0.004, 0.034, surfCrack(uv * 1.35))));
    albedo *= 1.0 - 0.62 * crack;
    rough = mix(rough, 0.95, crack);
    // Oil and tyre stains.
    float stain = smoothstep(0.56, 0.74, surfFbm(uv * 0.55 + 23.0));
    albedo *= 1.0 - 0.38 * stain;
    // Depressed patches collect water; the outline is broad with a slightly ragged rim.
    float pool = surfFbm(uv * 0.34 + 3.1) + 0.05 * (surfNoise(uv * 2.1) - 0.5) + 0.028 * (surfNoise(uv * 7.0) - 0.5) - 0.12 * grit.r;
    // Worn parallel tyre tracks follow the central freight lane.
    float track = abs(abs(uv.x + 0.18 * sin(uv.y * 0.42)) - 1.06);
    float rubber = (1.0 - smoothstep(0.11, 0.17, track)) * smoothstep(0.3, 0.68, n2);
    albedo *= 1.0 - 0.34 * rubber;
    // Small hollows interrupt large reflections. Damp tracks extend beyond standing water.
    pool = mix(pool, n1, 0.32) + 0.055 * rubber + 0.025 * crack;
    pool += 0.09 * (n2 - 0.5) + 0.07 * (aged - 0.5) - 0.018;
    float puddle = smoothstep(0.535, 0.56, pool) * uWet;
    float damp = smoothstep(0.36, 0.55, pool) * uWet;
    albedo *= 1.0 - 0.5 * damp;
    // Standing water: the dark bottom shows through, the reflection does the rest.
    albedo *= mix(vec3(1.0), vec3(0.52, 0.47, 0.42), puddle);
    rough = mix(rough, 0.29 + 0.1 * n2, damp * (1.0 - puddle));
    rough = mix(rough, 0.06, puddle);
    shift *= 1.0 - 0.97 * puddle;
#endif
    vec2 pixel = fwidth(uv);
    float lane = paintLine(abs(uv.x) - 12.0, 0.075, pixel.x) * paintDash(uv.y / 4.0, 0.35, pixel.y / 4.0);
    lane += paintLine(abs(uv.y) - 18.5, 0.075, pixel.y);
    lane += paintLine(abs(uv.x) - 2.3, 0.0575, pixel.x) * paintDash(uv.y / 3.5, 0.15, pixel.y / 3.5);
    lane += paintLine(uv.x, 0.0605, pixel.x) * paintDash(uv.y / 2.8, 0.34, pixel.y / 2.8);
    lane *= smoothstep(0.015, 0.09, grit.r + 0.1 * (n2 - 0.5));
    albedo = mix(albedo, vec3(0.86, 0.49, 0.095), clamp(lane, 0.0, 1.0) * 0.66 * (0.4 + n1) * (1.0 - 0.65 * puddle));
  }
#endif
  // Contact shadow (without screen-space work): on the ground, a pre-drawn soft shadow map at
  // the base of boxes; on vertical surfaces, darkening near the ground.
  float contact = 1.0;
  if (top && vSurfWorldY < 0.1) contact = texture2D(uContact, vSurfWorldXZ / 56.0 + 0.5).r;
  else if (!top) contact = mix(0.68, 1.0, smoothstep(0.0, 0.75, vSurfWorldY));
  albedo *= contact;
  surfAlbedo = albedo;
  surfRough = clamp(rough, 0.03, 1.0);
  surfMetal = clamp(metal, 0.0, 1.0);
  surfShift = vSurfTu * shift.x + vSurfTv * shift.y;
}
`;

// Forward-scattered light in the port haze. Use the view ray so turning
// away from the sun leaves the opposite side of the yard readable.
const sunRay = new THREE.Vector3(0.39, 0.265, 1).normalize();
// The shared map already accounts for solid cover and the sun angle.
function addSmokeShade(shader, shadows) {
  shader.uniforms.uSmokeGround = shadows.ground;
  shader.uniforms.uSmokeScale = shadows.scale;
  shader.fragmentShader = 'uniform sampler2D uSmokeGround; uniform float uSmokeScale;\n' + shader.fragmentShader.replace(
    '#include <opaque_fragment>', `
      if (uSmokeScale>0.) {
        vec3 positionWS = cameraPosition - vViewPosition * mat3(viewMatrix);
        float obscured = texture2D(uSmokeGround,positionWS.xz*uSmokeScale+.5).r;
        outgoingLight *= 1.-obscured*vec3(.48,.43,.36);
      }
      #include <opaque_fragment>`);
}

// Reuse the sun-space smoke projection on elevated receivers. Attenuate
// only the key light before the material computes diffuse and specular.
function addPlumeShade(shader, shadows) {
  shader.uniforms.uPlumeMap = shadows.projected;
  shader.uniforms.uPlumeGrid = shadows.grid;
  shader.uniforms.uPlumes = {value:shadows.volumes};
  const key = 'getDirectionalLightInfo( directionalLight, directLight );';
  const lighting = THREE.ShaderChunk.lights_fragment_begin.replace(key, key + `
    if (uPlumes[0].w>0. && dot(directLight.direction,mat3(viewMatrix)*uDaylight)>.999) {
      vec3 point = cameraPosition - vViewPosition * mat3(viewMatrix);
      vec2 uv = (point.xy-point.z*uDaylight.xy/uDaylight.z)*uPlumeGrid.xy+vec2(.5,uPlumeGrid.z);
      vec4 depth = texture2D(uPlumeMap,uv);
      float transmission = 1.;
      for (int j=0;j<4;j++) {
        if (uPlumes[j].w<=0.) break;
        float along = dot(uPlumes[j].xyz-point,uDaylight);
        transmission *= 1.-.86*depth.x*smoothstep(-.4,2.6,along);
        depth = depth.yzwx;
      }
      directLight.color *= transmission;
    }`);
  shader.fragmentShader = `uniform sampler2D uPlumeMap;
    uniform vec3 uPlumeGrid;
    uniform vec4 uPlumes[4];
    ` + shader.fragmentShader.replace('#include <lights_fragment_begin>',lighting);
}

function addHaze(shader, distant = false) {
  shader.uniforms.uDaylight = { value: sunRay };
  shader.fragmentShader = 'uniform vec3 uDaylight;\n' + shader.fragmentShader.replace(
    '#include <opaque_fragment>', `
      vec3 ray = (vec4(-normalize(vViewPosition), 0.0) * viewMatrix).xyz;
      float forwardLight = pow(max(dot(ray, uDaylight), 0.0), 20.0);
      float mist = smoothstep(1.0, 27.0, length(vViewPosition));
      outgoingLight += vec3(0.235, 0.104, 0.038) * forwardLight * mist;
      ${distant ? `
      // Port silhouettes fade into the glow behind them, more so low over the water.
      float depth = length(vViewPosition);
      float air = (1.0 - exp(-depth * 0.0088)) * mix(1.0, 0.72, smoothstep(0.08, 0.34, ray.y));
      float towardSun = 0.5 + 0.5 * dot(normalize(ray.xz), normalize(uDaylight.xz));
      outgoingLight = mix(outgoingLight, mix(vec3(0.30, 0.215, 0.235), vec3(0.43, 0.215, 0.135), towardSun * towardSun), air);
      ` : ''}
      #include <opaque_fragment>`);
}

// Break up blurred atlas texels at close range. Sample in metres along the
// dominant face so the grain stays the same size on a crate and a container.
function addSurfaceDetail(material, face, image, patch, shadows) {
  material.onBeforeCompile = shader => {
    addHaze(shader);
    if (patch) addSmokeShade(shader,shadows);
    else addPlumeShade(shader,shadows);
    shader.uniforms.uDetail = asphaltUniform;
    if (face) {
      shader.uniforms.uFace = { value: image };
      shader.uniforms.uTopRow = { value: new THREE.Vector4(...face.top) };
      shader.uniforms.uBottomRow = { value: new THREE.Vector4(...face.bottom) };
      shader.uniforms.uGain = { value: face.gain };
    }
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vDetail; varying vec3 vObject;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vObject = position;
        vec3 local = position * vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz));
        vec3 face = abs(normal);
        vec2 patchUV = face.y > max(face.x, face.z) ? local.xz : (face.x > face.z ? local.zy : local.xy);
        vDetail = vec3(patchUV, (instanceMatrix * vec4(position, 1.0)).y);`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vDetail; varying vec3 vObject; uniform sampler2D uDetail; uniform sampler2D uFace; uniform vec4 uTopRow, uBottomRow; uniform float uGain;')
      .replace('#include <map_fragment>', `#include <map_fragment>
        float grain = texture2D(uDetail, vDetail.xy * 0.55).r;
        float patina = texture2D(uDetail, vDetail.xy * 0.12).r;
        diffuseColor.rgb *= clamp(0.68 + grain * 2.4 + patina * 1.5, 0.63, 1.55);
        #ifdef DEPOT_FACE
          vec3 a = abs(vObject);
          vec2 panel = vec2(vObject.x * sign(vObject.z), -vObject.y);
          float edge = a.z - max(a.x, a.y);
          #ifdef DEPOT_SIDES
            if (a.x > a.z) {
              panel.x = -vObject.z * sign(vObject.x);
              edge = a.x - max(a.z, a.y);
            }
          #endif
          #ifdef DEPOT_TOP
            panel = vObject.xz;
            edge = vObject.y - max(a.x, a.z);
          #endif
          vec4 row = mix(uTopRow, uBottomRow, clamp(panel.y + 0.5, 0.0, 1.0));
          vec2 coord = mix(row.xy, row.zw, clamp(panel.x + 0.5, 0.0, 1.0));
          vec3 paint = texture2D(uFace, coord).rgb * uGain;
          diffuseColor.rgb = mix(diffuseColor.rgb, paint, 0.91 * smoothstep(-0.008, 0.04, edge));
        #endif
        #ifdef DEPOT_PATCH
          vec3 gravel = texture2D(uDetail, vDetail.xy * 0.24).rgb;
          diffuseColor.rgb = mix(diffuseColor.rgb, gravel * 1.25, 0.81);
        #else
          diffuseColor.rgb *= mix(0.49, 1.0, smoothstep(0.0, 0.38, vDetail.z));
        #endif`);
  };
  if (face) {
    material.defines.DEPOT_FACE = 1;
    material.defines['DEPOT_' + face.axis.toUpperCase()] = 1;
  }
  if (patch) material.defines.DEPOT_PATCH = 1;
  material.customProgramCacheKey = () => 'depot-detail-' + (patch ? 'patch' : face?.axis ?? 'base');
}

const asphaltUniform = { value: null };

// Mirror the view about the asphalt plane. Reproject the previous capture
// between updates instead of rendering the entire level twice every frame.
class RoadReflection {
  constructor() {
    this.buffer = new THREE.WebGLRenderTarget(640, 360, { type: THREE.HalfFloatType });
    this.eye = new THREE.PerspectiveCamera();
    this.matrix = new THREE.Matrix4().multiplyScalar(0);
    this.last = -Infinity;
  }

  update(renderer, scene, camera, floor, now) {
    if (now - this.last < 1000 / 30 || !floor) return;
    this.last = now;
    const eye = this.eye;
    eye.position.copy(camera.position);
    eye.position.y *= -1;
    eye.quaternion.copy(camera.quaternion);
    eye.quaternion.x *= -1;
    eye.quaternion.z *= -1;
    eye.projectionMatrix.copy(camera.projectionMatrix);
    eye.projectionMatrixInverse.copy(camera.projectionMatrixInverse);
    eye.updateMatrixWorld();
    this.matrix.multiplyMatrices(eye.projectionMatrix, eye.matrixWorldInverse);
    const target = renderer.getRenderTarget();
    const shadows = renderer.shadowMap.autoUpdate;
    const clear = renderer.autoClear;
    const visible = floor.visible;
    try {
      floor.visible = false;
      renderer.autoClear = true;
      renderer.shadowMap.autoUpdate = false;
      renderer.setRenderTarget(this.buffer);
      renderer.render(scene, eye);
    } finally {
      renderer.setRenderTarget(target);
      renderer.autoClear = clear;
      renderer.shadowMap.autoUpdate = shadows;
      floor.visible = visible;
    }
  }
}

function surfaceMaterial(spec, mirror, fast, shadows) {
  const uniforms = {
    uBase: { value: srgb(...spec.base) },
    uAlt: { value: srgb(...spec.alt) },
    uRough: { value: spec.rough ?? 0.8 },
    // No indirect lighting in the browser: fully metallic surfaces go black in shadow, so tone it down.
    uMetal: { value: (spec.metal ?? 0) * 0.55 },
    uNoise: { value: spec.noise ?? 1 },
    uCorrugation: { value: spec.corrugation ?? 0 },
    uCorrFreq: { value: spec.corrFreq ?? 22 },
    uPanel: { value: spec.panel ?? 0 },
    uDirt: { value: spec.dirt ?? 0.3 },
    uWet: { value: spec.wet ?? 0 },
    uSpeckle: { value: spec.speckle ?? 0 },
    uStripes: { value: spec.stripes ?? 0 },
    uBump: { value: spec.bump ?? 0.25 },
    uSteel: { value: !!spec.steel },
    uWear: { value: spec.wear ?? 0.5 },
    uContact: contactUniform,
    uAsphalt: asphaltUniform,
  };
  const material = new THREE.MeshStandardMaterial({ color: 0xffffff });
  if (spec.wet) material.defines.SURF_GROUND = 1;
  if (fast) material.defines.SURF_FAST = 1;
  if (spec.emissive) {
    material.emissive = srgb(...spec.emissive);
    material.emissiveIntensity = spec.emissiveIntensity ?? 1;
  }
  material.onBeforeCompile = (shader) => {
    addHaze(shader);
    Object.assign(shader.uniforms, uniforms);
    if (spec.wet) addSmokeShade(shader,shadows);
    else addPlumeShade(shader,shadows);
    if (mirror) {
      shader.uniforms.uRoad = { value: mirror.buffer.texture };
      shader.uniforms.uProjection = { value: mirror.matrix };
      shader.fragmentShader = 'uniform sampler2D uRoad; uniform mat4 uProjection;\n' + shader.fragmentShader;
      shader.fragmentShader = shader.fragmentShader.replace('#include <opaque_fragment>', `
        if (vSurfTop > 0.5 && surfRough < 0.43) {
          vec4 clip = uProjection * vec4(vSurfWorldXZ.x, 0.0, vSurfWorldXZ.y, 1.0);
          vec2 projected = 0.5 + 0.5 * clip.xy / max(clip.w, 0.001);
          vec2 limit = min(projected, 1.0 - projected);
          float mask = smoothstep(0.0, 0.055, min(limit.x, limit.y)) * step(0.01, clip.w);
          float fresnel = pow(1.0 - clamp(dot(normal, normalize(vViewPosition)), 0.0, 1.0), 4.0);
          float water = 1.0 - smoothstep(0.07, 0.40, surfRough);
          vec2 ripple = texture2D(uAsphalt, vSurfWorldXZ * 0.27).rg - 0.08;
          vec3 reflected = texture2D(uRoad, projected + ripple * vec2(0.008, 0.026)).rgb;
          outgoingLight = mix(outgoingLight, reflected, mask * water * (0.22 + 0.68 * fresnel));
        }
        #include <opaque_fragment>`);
    }
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${SURFACE_PARS_VERTEX}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${SURFACE_VERTEX}`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${SURFACE_PARS_FRAGMENT}`)
      .replace('#include <map_fragment>', 'surface();\ndiffuseColor.rgb = surfAlbedo;')
      .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = surfRough;')
      .replace('#include <metalnessmap_fragment>', 'float metalnessFactor = surfMetal;')
      .replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\nnormal = normalize(normal + surfShift);');
  };
  material.customProgramCacheKey = () => mirror ? 'depot-road' : spec.wet ? 'depot-ground' : 'skirmish-surface';
  return material;
}

/// Godot color values are sRGB; convert to Three.js's (linear) working space.
export function srgb(r, g, b) {
  return new THREE.Color().setRGB(r, g, b, THREE.SRGBColorSpace);
}

/// Ground contact-shadow map; all surface materials share this uniform, and the map is filled
/// in when the level loads.
const contactUniform = { value: new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1) };
contactUniform.value.needsUpdate = true;

let soft = null;

/// Round texture, bright in the middle and transparent at the edge (flashes, dust, bullet holes, lamp halos).
export function softTexture() {
  if (soft) return soft;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const context = canvas.getContext('2d');
  const gradient = context.createRadialGradient(32, 32, 0, 32, 32, 32);
  gradient.addColorStop(0, 'rgba(255,255,255,1)');
  gradient.addColorStop(0.4, 'rgba(255,255,255,0.6)');
  gradient.addColorStop(1, 'rgba(255,255,255,0)');
  context.fillStyle = gradient;
  context.fillRect(0, 0, 64, 64);
  soft = new THREE.CanvasTexture(canvas);
  return soft;
}

const boxCache = new Map();

/// Box with edges chamfered by `bevel` (flat-shaded faces). Counterpart of `shapes.gd`.
export function chamferBox(sx, sy, sz, bevel) {
  const key = `${sx.toFixed(4)},${sy.toFixed(4)},${sz.toFixed(4)},${bevel.toFixed(4)}`;
  if (boxCache.has(key)) return boxCache.get(key);
  const h = [sx / 2, sy / 2, sz / 2];
  const b = Math.min(bevel, Math.min(h[0], h[1], h[2]) * 0.8);
  const positions = [];
  const normals = [];
  const sub = (a, c) => [a[0] - c[0], a[1] - c[1], a[2] - c[2]];
  const cross = (a, c) => [a[1] * c[2] - a[2] * c[1], a[2] * c[0] - a[0] * c[2], a[0] * c[1] - a[1] * c[0]];
  const dot = (a, c) => a[0] * c[0] + a[1] * c[1] + a[2] * c[2];
  const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]); return [a[0] / l, a[1] / l, a[2] / l]; };
  // Three.js front faces are counter-clockwise: fix the winding against the normal.
  const tri = (p0, p1, p2, n) => {
    if (dot(cross(sub(p1, p0), sub(p2, p0)), n) < 0) [p1, p2] = [p2, p1];
    positions.push(...p0, ...p1, ...p2);
    normals.push(...n, ...n, ...n);
  };
  const quad = (p0, p1, p2, p3, n) => { tri(p0, p1, p2, n); tri(p0, p2, p3, n); };
  for (let a = 0; a < 3; a++) {
    const u = (a + 1) % 3;
    const v = (a + 2) % 3;
    for (const s of [-1, 1]) {
      const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([cu, cv]) => {
        const p = [0, 0, 0];
        p[a] = s * h[a]; p[u] = cu * (h[u] - b); p[v] = cv * (h[v] - b);
        return p;
      });
      const n = [0, 0, 0];
      n[a] = s;
      quad(corners[0], corners[1], corners[2], corners[3], n);
    }
  }
  if (b > 0) {
    for (const [a, c, e] of [[0, 1, 2], [1, 2, 0], [0, 2, 1]]) {
      for (const sa of [-1, 1]) {
        for (const sc of [-1, 1]) {
          const pts = [[0, b, -1], [0, b, 1], [b, 0, 1], [b, 0, -1]].map(([da, dc, se]) => {
            const p = [0, 0, 0];
            p[a] = sa * (h[a] - da); p[c] = sc * (h[c] - dc); p[e] = se * (h[e] - b);
            return p;
          });
          const n = [0, 0, 0];
          n[a] = sa; n[c] = sc;
          quad(pts[0], pts[1], pts[2], pts[3], norm(n));
        }
      }
    }
    for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1]) {
      tri([x * h[0], y * (h[1] - b), z * (h[2] - b)], [x * (h[0] - b), y * h[1], z * (h[2] - b)], [x * (h[0] - b), y * (h[1] - b), z * h[2]], norm([x, y, z]));
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  boxCache.set(key, geometry);
  return geometry;
}

function mulberry32(seed) {
  let a = seed;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Bake the panel projection once on the CPU. The phone draws one static mesh
// per texture, with a single lookup for paint, fasteners and weathering.
function mobilePanel(mesh, box, face) {
  const geometry = mesh.geometry.clone();
  const { position, normal } = geometry.attributes;
  const uv = [], colors = [];
  const tint = srgb(...MATERIALS[box.m].base);
  const container = box.m.startsWith('container_');
  const point = new THREE.Vector3(), worldPoint = new THREE.Vector3();
  for (let i = 0; i < position.count; i++) {
    point.fromBufferAttribute(position, i);
    const nx = normal.getX(i), ny = normal.getY(i), nz = normal.getZ(i);
    const side = Math.abs(nx) > Math.abs(nz);
    const horizontal = side ? -point.z * Math.sign(nx) : point.x * Math.sign(nz);
    const worldY = worldPoint.copy(point).applyMatrix4(mesh.matrix).y;
    const shade = 0.62 + 0.38 * THREE.MathUtils.smoothstep(worldY, 0, 0.6);
    if (face) {
      // Keep the bevel inside the photograph instead of sampling its white border.
      const cap = Math.abs(ny) > 0.9;
      const u = 0.5 + 0.47 * (cap ? point.x / box.h[0] : horizontal / box.h[side ? 2 : 0]);
      const v = 0.5 + (cap ? (face.axis === 'top' ? 0.47 : 0.32) * point.z / box.h[2] : -0.47 * point.y / box.h[1]);
      for (let k = 0; k < 2; k++) {
        const top = THREE.MathUtils.lerp(face.top[k], face.top[k + 2], u);
        const bottom = THREE.MathUtils.lerp(face.bottom[k], face.bottom[k + 2], u);
        uv.push(THREE.MathUtils.lerp(top, bottom, v));
      }
      const gain = shade * face.gain;
      if (container) {
        colors.push(...tint.toArray().map(c => gain * (0.13 + 3.3 * c)));
      } else {
        colors.push(gain, gain, gain);
      }
    } else {
      uv.push((side ? point.z : point.x) * 0.35, (Math.abs(ny) > 0.9 ? point.z : point.y) * 0.35);
      colors.push(...tint.toArray().map(c => c * shade * 7));
    }
  }
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  return geometry.applyMatrix4(mesh.matrix);
}

export class World {
  /// `quality`: 0 low (phone), 1 medium, 2 high.
  constructor(scene, renderer, quality, mobile = false, port = mobile) {
    this.mobile = mobile;
    this.port = port;
    this.scene = scene;
    this.quality = quality;
    this.road = quality >= 2 ? new RoadReflection() : null;
    this.solids = [];
    this.materials = {};
    this.raycaster = new THREE.Raycaster();
    this.sunDirection = sunRay.clone().negate();
    this.smokeShadows = {
      ground: {value:null}, scale: {value:0},
      projected: {value:null}, grid: {value:new THREE.Vector3()},
      volumes: Array.from({length:4},()=>new THREE.Vector4(0,0,0,0)),
    };
    this.anisotropy = Math.min(port ? 2 : quality === 0 ? 1 : 4, renderer.capabilities.getMaxAnisotropy());
    this._buildSky();
    this._buildLights();
  }

  material(name) {
    if (!this.materials[name]) this.materials[name] = surfaceMaterial(MATERIALS[name], name === 'ground' && this.road,
      this.quality === 0, this.smokeShadows);
    return this.materials[name];
  }

  async load(url) {
    const level = await (await fetch(url)).json();
    this.smokeMaterials = MATERIALS;
    this.smokeObstacles = level.boxes.filter(b => b.solid);
    this.spawns = level.spawns;
    const detailed = new Set();
    const textures = new THREE.TextureLoader();
    const texture = async name => {
      const map = await textures.loadAsync(new URL('../models/' + name + '.jpg', import.meta.url).href);
      map.colorSpace = THREE.SRGBColorSpace;
      map.wrapS = map.wrapT = THREE.MirroredRepeatWrapping;
      map.anisotropy = this.anisotropy;
      return map;
    };
    const groups = this.quality > 0 ? { ...level.props } : {};
    if (this.port) {
      groups.crane = level.props.crane;
      groups.ship = level.props.ship;
    }
    if (this.quality >= 2) {
      for (const key of level.fittings ?? []) {
        groups[key + '_fittings'] = groups[key].filter(item => item.box >= 0);
      }
    }
    const panels = new Map();
    const batches = new Map();
    await Promise.all([
      ...(this.port ? ['crate', 'container', 'barrier', 'wall', 'deck', 'ramp'] :
        this.mobile ? ['crate', 'container', 'barrier'] : []).map(async name => {
        try {
          const map = await texture(name + '-face');
          map.flipY = false;
          panels.set(name, map);
        } catch {
          // A missing image falls back to the original procedural surface.
        }
      }),
      texture('sunset').then(map => { this.sky.material.uniforms.uSky.value = map; }),
      texture('asphalt').then(map => { asphaltUniform.value = map; }),
      ...Object.entries(groups).map(async ([name, items]) => {
        try {
          const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
          const suffix = this.port ? '-mobile.glb' : '.glb';
          const asset = await new GLTFLoader().loadAsync(new URL('../models/' + name + suffix, import.meta.url).href);
          const source = asset.scene.getObjectByProperty('isMesh', true);
          const mat = source.material;
          const fitting = name.endsWith('_fittings');
          const distant = ['crane', 'ship'].includes(name);
          if (fitting) mat.onBeforeCompile = shader => { addHaze(shader); addPlumeShade(shader,this.smokeShadows); };
          if (distant) {
            // The haze above replaces the exponential fog, which was tuned for the yard itself.
            mat.fog = false;
            mat.onBeforeCompile = shader => addHaze(shader, true);
            mat.customProgramCacheKey = () => 'depot-distant';
          }
          if (mat.map) mat.map.anisotropy = this.anisotropy;
          if (!fitting && !distant && name !== 'lamp') {
            const face = this.quality >= 2 && level.faces?.[name];
            const image = face && await texture(name + '-face').catch(() => null);
            if (image) image.flipY = false;
            addSurfaceDetail(mat, image && face, image, name === 'ground', this.smokeShadows);
          }
          if (name === 'lamp') {
            mat.emissiveMap = mat.map;
            mat.emissive.setRGB(4, 2.4, 1.2);
          }
          const batch = new THREE.InstancedMesh(source.geometry, mat, items.length);
          batch.name = name;
          batch.castShadow = !fitting && !distant && !['lamp', 'ground'].includes(name);
          batch.receiveShadow = !this.port || !distant;
          items.forEach(({ p, q, size, color, box }, i) => {
            batch.setMatrixAt(i, new THREE.Matrix4().compose(
              new THREE.Vector3(...p), new THREE.Quaternion(...q), new THREE.Vector3(...size)));
            if (!fitting) {
              batch.setColorAt(i, new THREE.Color('#' + color));
              if (box >= 0) detailed.add(box);
            }
          });
          this.scene.add(batch);
          if (this.port && name === 'crane') {
            // The thin hoist line disappears during simplification. Reconnect hook and boom.
            const cables = items.map((_, i) => {
              const matrix = new THREE.Matrix4();
              batch.getMatrixAt(i, matrix);
              return new THREE.BoxGeometry(.004, .28, .009).translate(-.46, .323, 0).applyMatrix4(matrix);
            });
            this.scene.add(new THREE.Mesh(mergeGeometries(cables), new THREE.MeshBasicMaterial({color: 0x544443})));
          }
        } catch (error) {
          console.warn('Using procedural ' + name, error);
        }
      }),
    ]);
    // Project the weathered concrete once per six-metre section, not across a whole wall.
    if (panels.has('wall')) {
      const sections = level.props.wall.map(({p, q, size}) => {
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(...size));
        mesh.position.fromArray(p);
        mesh.quaternion.fromArray(q);
        mesh.updateMatrix();
        return mobilePanel(mesh, {m: 'wall', h: size.map(s => s / 2)}, level.faces.wall);
      });
      batches.set(panels.get('wall'), sections);
    }
    const hardware = [];
    for (const [index, b] of level.boxes.entries()) {
      const mesh = new THREE.Mesh(chamferBox(b.h[0] * 2, b.h[1] * 2, b.h[2] * 2, BEVELS[b.m] ?? 0.03), this.material(b.m));
      mesh.position.set(b.p[0], b.p[1], b.p[2]);
      mesh.quaternion.set(b.q[0], b.q[1], b.q[2], b.q[3]);
      mesh.castShadow = b.m !== 'lamp' && b.m !== 'ground';
      mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      // Keep the original boxes as inexpensive ray targets for impact effects.
      mesh.visible = !detailed.has(index) && !(b.m === 'wall' && panels.has('wall'));
      if (this.mobile && mesh.visible) {
        const name = b.m.startsWith('container_') ? 'container' : b.m;
        const map = panels.get(name);
        if (map || name === 'steel' || name === 'plaster') {
          const key = map ?? asphaltUniform.value;
          if (!batches.has(key)) batches.set(key, []);
          batches.get(key).push(mobilePanel(mesh, b, map && level.faces[name]));
          if (this.port && name === 'container') {
            const [x, y, z] = b.h;
            const bar = (size, p) => hardware.push(new THREE.BoxGeometry(...size).translate(...p).applyMatrix4(mesh.matrix));
            for (const end of [-1, 1]) {
              for (const sign of [-1, 1]) {
                bar([.11, y * 2, .11], [end * (x - .045), 0, sign * (z - .045)]);
                bar([2 * x, .09, .06], [0, end * (y - .05), sign * (z - .02)]);
                bar([.05, y * 1.9, .046], [end * (x + .025), 0, sign * .29]);
              }
            }
          }
          // Keep the individual transforms for bullet raycasts.
          mesh.visible = false;
        }
      }
      if (b.m === 'ground') this.floor = mesh;
      if (b.m === 'wall' && this.scene.getObjectByName('wall')) {
        // Recess the opaque backing so the relief on each panel stays visible.
        const backing = mesh.clone();
        if (b.h[0] < b.h[2]) backing.scale.x = 0.62;
        else backing.scale.z = 0.62;
        backing.updateMatrix();
        this.scene.add(backing);
        mesh.visible = false;
      }
      this.scene.add(mesh);
      if (b.solid) this.solids.push(mesh);
    }
    if (hardware.length) {
      const trim = new THREE.Mesh(mergeGeometries(hardware), new THREE.MeshLambertMaterial({color: 0x554940}));
      trim.material.onBeforeCompile = shader => { addHaze(shader); addPlumeShade(shader,this.smokeShadows); };
      trim.receiveShadow = true;
      this.scene.add(trim);
    }
    for (const [map, parts] of batches) {
      const material = new THREE.MeshLambertMaterial({ map, vertexColors: true });
      material.onBeforeCompile = shader => { addHaze(shader); addPlumeShade(shader,this.smokeShadows); };
      if (map === panels.get('deck') || map === panels.get('ramp')) {
        material.onBeforeCompile = shader => {
          addHaze(shader);
          addPlumeShade(shader,this.smokeShadows);
          shader.uniforms.uGrain = asphaltUniform;
          shader.vertexShader = 'varying vec2 plateUV;\n' + shader.vertexShader.replace(
            '#include <begin_vertex>', '#include <begin_vertex>\nplateUV = position.xz;');
          shader.fragmentShader = 'varying vec2 plateUV; uniform sampler2D uGrain;\n' + shader.fragmentShader.replace(
            '#include <map_fragment>', `#include <map_fragment>
              float grit = texture2D(uGrain, plateUV * 0.43).r;
              vec2 edge = abs(fract(plateUV * vec2(.5, .75)) - .5);
              float joint = smoothstep(.48, .498, max(edge.x, edge.y));
              diffuseColor.rgb *= (.56 + min(1.0, grit * 3.8)) * (1.0 - .48 * joint);`);
        };
      }
      const batch = new THREE.Mesh(mergeGeometries(parts), material);
      batch.castShadow = batch.receiveShadow = true;
      this.scene.add(batch);
    }
    // At low quality only the longest-range lights are on.
    const lights = [...level.lights].sort((a, b) => b.range - a.range).slice(0, this.quality === 0 ? 2 : level.lights.length);
    // Static light scattering is baked, independent of the dynamic light budget.
    this.smokeLights = level.lights;
    for (const l of lights) {
      const light = new THREE.PointLight(srgb(l.color[0], l.color[1], l.color[2]), l.energy * 2.6, l.range, 1.7);
      light.position.set(l.p[0], l.p[1], l.p[2]);
      this.scene.add(light);
      // Halo around pole lamps, as if dust in the air scatters the light.
      if (l.range >= 12) {
        const halo = new THREE.Sprite(new THREE.SpriteMaterial({ map: softTexture(), color: srgb(l.color[0], l.color[1], l.color[2]).multiplyScalar(0.28), blending: THREE.AdditiveBlending, depthWrite: false, fog: false }));
        halo.position.set(l.p[0], l.p[1] + 0.2, l.p[2]);
        halo.scale.setScalar(1.65);
        this.scene.add(halo);
      }
    }
    this._buildContactMap(level.boxes);
    if (!this.scene.getObjectByName('crane')) this._buildSkyline();
    this.scene.updateMatrixWorld(true);
  }

  _buildSky() {
    const material = new THREE.ShaderMaterial({
      side: THREE.BackSide, depthWrite: false, fog: false,
      uniforms: { uSky: { value: null }, uSun: { value: this.sunDirection.clone().negate() } },
      vertexShader: 'varying vec3 vDir; void main() { vDir = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: /* glsl */ `
        varying vec3 vDir;
        uniform sampler2D uSky;
        uniform vec3 uSun;
        void main() {
          vec3 d = normalize(vDir);
          float azimuth = atan(d.x * uSun.z - d.z * uSun.x, dot(d.xz, uSun.xz));
          float v = 0.505 + asin(clamp(d.y, 0.0, 1.0)) * 0.55;
          vec3 clouds = texture2D(uSky, vec2(0.5 + azimuth / 6.283185, min(0.98, v))).rgb;
          float glare = max(dot(d, uSun), 0.0);
          // Crossfade across the back seam without stretching the panorama.
          float seamU = 0.24 + (azimuth - sign(azimuth) * 3.141593) / 6.283185;
          vec3 back = texture2D(uSky, vec2(seamU, min(0.98, v))).rgb;
          clouds = mix(clouds, back, smoothstep(2.62, 3.12, abs(azimuth)));
          vec3 sky = mix(pow(clouds, vec3(1.13)), vec3(0.65,0.38,0.22), 0.045) * 1.2;
          sky += vec3(1.0,0.53,0.17) * (pow(glare, 8700.0) * 36.0 + pow(glare, 105.0) * 1.35);
          gl_FragColor = vec4(mix(vec3(0.14,0.10,0.08), sky, smoothstep(-0.2,0.04,d.y)), 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
    });
    const dome = new THREE.Mesh(new THREE.SphereGeometry(400, 32, 16), material);
    dome.frustumCulled = false;
    this.scene.add(dome);
    this.sky = dome;
    // captureReflections builds the environment once the panorama and meshes are ready.
    this.scene.fog = new THREE.FogExp2(srgb(0.92, 0.73, 0.58), 0.009);
  }

  _buildLights() {
    const sun = new THREE.DirectionalLight(srgb(1.0, 0.75, 0.50), 6.8);
    sun.position.copy(this.sunDirection).multiplyScalar(-70);
    sun.castShadow = true;
    if (this.quality === 0) {
      sun.shadow.autoUpdate = false;
      sun.shadow.needsUpdate = true;
    }
    const size = this.quality >= 2 ? 4096 : this.quality === 1 ? 2048 : 1024;
    sun.shadow.mapSize.set(size, size);
    const camera = sun.shadow.camera;
    camera.left = -36; camera.right = 36; camera.top = 30; camera.bottom = -30; camera.near = 20; camera.far = 125;
    sun.shadow.bias = -0.00012;
    sun.shadow.normalBias = 0.017;
    sun.shadow.radius = 2.5;
    this.scene.add(sun, sun.target);
    this.sun = sun;
    // Soft reflected light keeps shadowed faces readable.
    const fill = new THREE.DirectionalLight(srgb(1.0, 0.86, 0.72), 0.55);
    fill.position.copy(new THREE.Vector3(0, 0, -1).applyEuler(new THREE.Euler(THREE.MathUtils.degToRad(-38), THREE.MathUtils.degToRad(-52), 0, 'YXZ'))).multiplyScalar(-50);
    this.scene.add(fill);
    this.fill = fill;
    this.hemisphere = new THREE.HemisphereLight(srgb(0.70, 0.66, 0.70), srgb(0.62, 0.48, 0.36), 1.12);
    this.scene.add(this.hemisphere);
  }

  /// Contact-shadow map for the ground: each grounded box's footprint is drawn dark and blurred;
  /// the ground shader samples it by world position (56 × 56 m, centered).
  _buildContactMap(boxes) {
    const size = 1024;
    const scale = size / 56;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, size, size);
    const draw = (grow, blur, alpha) => {
      context.filter = `blur(${blur}px)`;
      context.fillStyle = `rgba(0,0,0,${alpha})`;
      for (const b of boxes) {
        // Only solid boxes touching the ground (perimeter walls included: their base darkens too).
        if (!b.solid || b.m === 'ground' || b.p[1] - b.h[1] > 0.15) continue;
        const yaw = 2 * Math.atan2(b.q[1], b.q[3]);
        context.save();
        context.translate(size / 2 + b.p[0] * scale, size / 2 + b.p[2] * scale);
        context.rotate(-yaw);
        context.fillRect(-(b.h[0] + grow) * scale, -(b.h[2] + grow) * scale, (b.h[0] + grow) * 2 * scale, (b.h[2] + grow) * 2 * scale);
        context.restore();
      }
    };
    draw(0.5, 14, 0.38);   // wide, soft shadow
    draw(0.08, 4, 0.5);    // narrow, dark line at the base
    context.filter = 'none';
    const texture = new THREE.CanvasTexture(canvas);
    texture.flipY = false;
    texture.colorSpace = THREE.NoColorSpace;
    contactUniform.value = texture;
  }

  /// Skyline beyond the walls: warehouses, silos, a crane; only for a sense of depth.
  _buildSkyline() {
    const random = mulberry32(7);
    const range = (lo, hi) => lo + (hi - lo) * random();
    const dark = new THREE.MeshStandardMaterial({ color: srgb(0.035, 0.04, 0.055), roughness: 0.95 });
    const beacon = new THREE.MeshBasicMaterial({ color: new THREE.Color(6, 0.6, 0.3) });
    const window = new THREE.MeshBasicMaterial({ color: new THREE.Color(2.5, 1.8, 0.9) });
    // The distant skyline never moves. Batch its tiny windows, beacons and buildings.
    const batches = new Map();
    const add = (geometry, material, x, y, z, rotation = 0) => {
      if (!batches.has(material)) batches.set(material, []);
      batches.get(material).push(geometry.rotateY(rotation).translate(x, y, z));
    };
    for (let i = 0; i < 26; i++) {
      const angle = (Math.PI * 2 * i) / 26 + range(-0.08, 0.08);
      const radius = range(44, 78);
      const size = [range(8, 22), range(9, 30), range(8, 20)];
      const x = Math.cos(angle) * radius;
      const z = Math.sin(angle) * radius;
      const y = size[1] / 2 - 1;
      if (i % 5 === 2) add(new THREE.CylinderGeometry(size[0] * 0.3, size[0] * 0.3, size[1], 20), dark, x, y, z);
      else add(new THREE.BoxGeometry(size[0], size[1], size[2]), dark, x, y, z, range(0, Math.PI * 2));
      if (size[1] > 18) add(new THREE.SphereGeometry(0.35, 10, 8), beacon, x, y + size[1] / 2 + 0.6, z);
      if (i % 5 !== 2) {
        const count = 2 + Math.floor(random() * 5);
        for (let w = 0; w < count; w++) {
          const inward = Math.min(size[0], size[2]) / 2;
          add(new THREE.BoxGeometry(0.9, 0.6, 0.9), window, x - Math.cos(angle) * inward + range(-3, 3), y + range(-size[1] * 0.3, size[1] * 0.4), z - Math.sin(angle) * inward + range(-3, 3));
        }
      }
    }
    for (const [p, s] of [[[-34, 16, -52], [1.6, 32, 1.6]], [[-22, 16, -52], [1.6, 32, 1.6]], [[-20, 33, -52], [46, 2.2, 2.4]]]) {
      add(new THREE.BoxGeometry(s[0], s[1], s[2]), dark, p[0], p[1], p[2]);
    }
    for (const [material, parts] of batches) {
      this.scene.add(new THREE.Mesh(mergeGeometries(parts), material));
    }
  }

  /// Captures a cube map of the scene once and uses it for ambient light and reflections: wet
  /// ground and metals reflect not just the sky but also containers, walls and lamps.
  captureProbe(renderer) {
    const target = new THREE.WebGLCubeRenderTarget(this.quality === 0 ? 128 : 256, { type: THREE.HalfFloatType });
    const probe = new THREE.CubeCamera(0.1, 500, target);
    probe.position.set(0, 3.2, 11);
    probe.update(renderer, this.scene);
    const pmrem = new THREE.PMREMGenerator(renderer);
    const filtered = pmrem.fromCubemap(target.texture);
    pmrem.dispose();
    target.dispose();
    return filtered;
  }

  async loadProbe() {
    if (!globalThis.DecompressionStream) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const url = new URL('../models/depot-probe.bin', import.meta.url);
      url.search = new URL(import.meta.url).search;
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) throw new Error(response.statusText);
      const stream = response.body.pipeThrough(new DecompressionStream('gzip'));
      const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
      // art/depot/bake_probe.cjs stores log RGB, face first, including the base level.
      const sizes = [256, 128, 64, 32, 16, 8];
      if (bytes.length !== sizes.reduce((n, s) => n + s * s * 18, 0)) throw new Error('Invalid probe size');
      const lut = Uint16Array.from({length: 256}, (_, i) => THREE.DataUtils.toHalfFloat((2 ** (i / 25.5) - 1) / 32));
      let p = 0;
      const faces = Array.from({length: 6}, () => ({
        width: 256, height: 256,
        mipmaps: sizes.map(size => {
          const data = new Uint16Array(size * size * 4);
          for (let j = 0; j < data.length; j += 4) {
            data[j] = lut[bytes[p++]];
            data[j + 1] = lut[bytes[p++]];
            data[j + 2] = lut[bytes[p++]];
            data[j + 3] = 0x3c00;
          }
          return {data, width: size, height: size};
        }),
      }));
      const probe = new THREE.CompressedCubeTexture(faces, THREE.RGBAFormat, THREE.HalfFloatType);
      probe.colorSpace = THREE.LinearSRGBColorSpace;
      probe.isPMREMTexture = true;
      probe.minFilter = THREE.LinearMipmapLinearFilter;
      probe.magFilter = THREE.LinearFilter;
      probe.generateMipmaps = false;
      probe.needsUpdate = true;
      this.bakedProbe = probe;
    } catch (err) {
      console.warn('Using local reflection capture', err);
    } finally {
      clearTimeout(timer);
    }
  }

  captureReflections(renderer) {
    this.environment = this.bakedProbe ?? this.captureProbe(renderer).texture;
    this.scene.environment = this.environment;
    this.scene.environmentIntensity = 0.39;
    return this.environment;
  }

  /// Casts a ray against solid boxes: { point, normal } or null.
  raycast(from, to) {
    const direction = to.clone().sub(from);
    const length = direction.length();
    if (length < 1e-5) return null;
    this.raycaster.set(from, direction.divideScalar(length));
    this.raycaster.far = length;
    const hit = this.raycaster.intersectObjects(this.solids, false)[0];
    if (!hit || !hit.face) return null;
    return { point: hit.point, normal: hit.face.normal.clone().transformDirection(hit.object.matrixWorld) };
  }
}
