import * as THREE from 'three';
import { TRACER_LENGTH, TRACER_SPEED } from './effects.js';
import { HEADER, STRIDE, TICK_HZ } from './core.js';
import { GRID, EXTENT, GroundShade, SHADE_SPAN, PRESSURE_CELL, pressureField, lampField, smokeField, sunVisibility } from './smoke-field.js';

const V = THREE.Vector3;
const bits = [64, 128];
// Shared with PRESSURE_TICKS in skirmish/src/grenades.rs.
const PRESSURE_LIFE = 203 / TICK_HZ;
const WAKE_LIFE = .62;
// Keep the shader and the shared shot history in sync. Two rifles can
// leave fourteen overlapping wakes before the earliest ones close.
const MAX_WAKES = 16;
let field;

// Periodic cellular noise. Splat the nearest puffs into a tile once at
// load time so the shader can sample rounded lobes without searching cells.
function puffTile(step, random) {
  const tile = new Float32Array(48**3);
  for (let z=0;z<48;z+=step) for (let y=0;y<48;y+=step) for (let x=0;x<48;x+=step) {
    const cx=x+random()*step, cy=y+random()*step, cz=z+random()*step;
    for (let k=Math.ceil(cz-step);k<cz+step;k++) {
      const dz=(k-cz)/step;
      for (let j=Math.ceil(cy-step);j<cy+step;j++) {
        const dy=(j-cy)/step, remaining=1-dy*dy-dz*dz;
        if (remaining<=0) continue;
        const row = ((k+48)%48*48+(j+48)%48)*48;
        for (let i=Math.ceil(cx-step);i<cx+step;i++) {
          const dx=(i-cx)/step, index=row+(i+48)%48;
          tile[index]=Math.max(tile[index],remaining-dx*dx);
        }
      }
    }
  }
  return tile;
}

function noiseVolume() {
  if (field) return field;
  let seed = 18317;
  function random() {
    seed = (Math.imul(seed,1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  }
  const large = puffTile(8,random), small = puffTile(4,random);
  const data = new Uint8Array(48**3*4);
  // Swizzle the potential to obtain three decorrelated components of curl.
  const at = (x,y,z) => large[(x+48)%48+48*((y+48)%48)+2304*((z+48)%48)];
  const curl = (x,y,z) => Math.min(255,Math.max(0,128+135*(
    at(z,x,y+1)-at(z,x,y-1)-at(y,z+1,x)+at(y,z-1,x))));
  for (let z=0,i=0;z<48;z++) for (let y=0;y<48;y++) for (let x=0;x<48;x++,i++) {
    data[4*i] = curl(x,y,z);
    data[4*i+1] = curl(y,z,x);
    data[4*i+2] = curl(z,x,y);
    data[4*i+3] = 255*(large[i]*.72+small[i]*.28);
  }
  field = new THREE.Data3DTexture(data,48,48,48);
  field.minFilter = field.magFilter = THREE.LinearFilter;
  field.wrapS = field.wrapT = field.wrapR = THREE.RepeatWrapping;
  field.needsUpdate = true;
  return field;
}

// Slice the density field in view space, back to front. The depth test clips
// each slice against solid cover, including players standing inside the plume.
function slices(layers, segments = 1) {
  const geometry = new THREE.InstancedBufferGeometry();
  const plane = new THREE.PlaneGeometry(2, 2, segments, segments);
  geometry.setIndex(plane.index);
  geometry.setAttribute('position', plane.attributes.position);
  geometry.instanceCount = layers;
  geometry.boundingSphere = new THREE.Sphere(new V(), 5);
  return geometry;
}

function volume(mobile, shadows, lamps, flashCount) {
  const fill = new THREE.Data3DTexture(new Uint8Array(4 * GRID ** 3), GRID, GRID, GRID);
  fill.minFilter = fill.magFilter = THREE.LinearFilter;
  fill.unpackAlignment = 1;
  const layers = mobile ? 10 : 20;
  const geometry = slices(layers, mobile ? 14 : 24);
  const material = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false,
    uniforms: {
      noiseMap: { value: noiseVolume() }, age: { value: 0 },
      growth: { value: new THREE.Vector4(.5,.25,1,0) },
      current: { value: new THREE.Vector4(0,0,0,0) },
      coarseOffset: { value: new V() }, fineOffset: { value: new V() },
      motion: { value: new THREE.Vector4(.47,.36,.17,.93) },
      lampDirections: {value:lamps.directions}, lampMap: { value: lamps.map }, lampOrigin: { value: lamps.origin }, lampScale: { value: lamps.scale },
      sunDepth: { value: lamps.sunDepth }, sunGrid: { value: lamps.sunGrid },
      center: { value: new V() },
      fillMap: { value: fill }, sunDir: { value: new V() },
      firstPath: { value: null }, secondPath: { value: null },
      waveTimes: { value: new THREE.Vector4() },
      flashes: { value: Array.from({length:flashCount}, () => new THREE.Vector4()) },
      plumes: { value: shadows.volumes }, plumeMap: {value:lamps.plumeMap},
      plumeGrid: {value:lamps.plumeGrid},
      windowOut: { value: new Float32Array(4) }, windowPass: { value: new Float32Array(2) },
      outlet: { value: new Float32Array(4) }, passage: { value: new Float32Array(2) },
      band: { value: 0 }, join: { value: new THREE.Vector4(0,0,0,0) },
      heads: { value: Array.from({length:4}, () => new V()) },
      seed: { value: new V() }, drift: { value: new THREE.Vector4(0,0,0,0) },
      waves: { value: [new THREE.Vector4(0,0,0,0),new THREE.Vector4(0,0,0,0)] },
      cuts: { value: Array.from({length: MAX_WAKES}, () => new THREE.Vector4()) },
      tracks: { value: Array.from({length: MAX_WAKES}, () => new THREE.Vector4()) },
    },
    defines: { MAX_WAKES, FLASH_COUNT: flashCount, PRESSURE_SPAN: (GRID*PRESSURE_CELL).toFixed(2), CELL_UV: (1/GRID).toFixed(8), EXTENT: EXTENT.toFixed(3), LAYERS: layers.toFixed(1) },
    vertexShader: `
      varying vec3 local;
      uniform vec4 growth;
      varying vec3 deflection;
      varying float coverage;
      varying vec2 waveVisibility;
      varying vec4 incident;
      varying float sunAngle;
      varying vec2 innerLight;
      varying float sunlight;
      varying vec3 lampLight, lampDir;
      uniform float band;
      uniform vec4 join, plumes[4];
      uniform sampler2D plumeMap;
      uniform vec3 plumeGrid;
      precision highp sampler3D;
      uniform sampler3D fillMap, lampMap, lampDirections;
      uniform vec3 lampOrigin, lampScale;
      uniform vec4 waves[2], waveTimes, flashes[FLASH_COUNT];
      uniform vec3 sunDir;
      // Trace only during flashes, once per mesh vertex. Ignore a small
      // bias at the emitter so an impact on steel can light its near face.
      float visibleFrom(vec3 emitter, float radius) {
        vec3 ray = emitter-local;
        float dist = length(ray);
        if (dist>radius+.7) return 0.;
        int steps = int(ceil(dist/.235));
        vec3 stepGrid = ray / (max(1.,float(steps))*EXTENT*CELL_UV);
        vec3 cell = (local/EXTENT+.5)/CELL_UV;
        for (int i=0;i<28;i++) {
          if (i>=steps) break;
          if (any(lessThan(cell,vec3(0.))) || any(greaterThanEqual(cell,vec3(1./CELL_UV)))) {
            // The emitter can be outside this cloud. Continue the segment
            // through the yard occupancy already stored in the lamp atlas.
            vec3 world = modelMatrix[3].xyz+(cell*CELL_UV-.5)*EXTENT;
            vec3 uv = (world-lampOrigin)*lampScale;
            if (all(greaterThanEqual(uv,vec3(0.))) && all(lessThan(uv,vec3(1.)))) {
              ivec3 at = ivec3(uv*vec3(textureSize(lampMap,0)));
              if (texelFetch(lampMap,at,0).a>.5) return 0.;
            }
          } else {
            float sky = texelFetch(fillMap,ivec3(cell),0).b;
            if (sky>0. && sky<.01) return 0.;
          }
          cell += stepGrid;
        }
        return 1.;
      }
      // Backtrace only toward cells the front reached earlier. Never
      // differentiate across the unreachable sentinel inside solid cover.
      float slope(vec3 uv, vec3 stepUV, float here) {
        float hi = texture(fillMap,uv+stepUV).r;
        float lo = texture(fillMap,uv-stepUV).r;
        const float stepTime = 32.*EXTENT*CELL_UV/255.;
        return clamp(here-lo,0.,stepTime)-clamp(here-hi,0.,stepTime);
      }
      void main(){
        // The first pressure pulse expands quickly, then loses momentum.
        float spread = growth.x;
        float index = LAYERS-1.-float(gl_InstanceID)-band;
        vec3 eye = cameraPosition - modelMatrix[3].xyz;
        float extent = max(.001,4.95*spread);
        // Integrate along the eye ray, independent of camera orientation.
        // Project a conservative rectangle around the active smoke sphere.
        // Touching plumes move continuously onto a shared set of chords.
        // Enlarge the bounds, retaining each cloud's own extinction scale.
        vec3 origin = eye - join.xyz + vec3(0.,1.28*(1.-spread),0.);
        float radius = extent+length(join.xyz);
        float distanceToEye = length(origin);
        // Inside the cloud only a fraction of its diameter is visible.
        // Drop whole far layers before rasterization, tapering the last
        // interval continuously so crossing the threshold cannot pop.
        float count = LAYERS*(.53+.47*smoothstep(.12,.94,distanceToEye/radius));
        float fraction = clamp(count-index,0.,1.);
        if (fraction<=0.) {
          gl_Position = vec4(2.,2.,2.,1.);
          return;
        }
        vec3 view = -(mat3(viewMatrix)*origin);
        vec2 scale = vec2(projectionMatrix[0][0],projectionMatrix[1][1]);
        vec2 ndc = position.xy;
        if (-view.z>radius) {
          // Slopes of the two tangent rays on each axis.
          float denom = view.z*view.z-radius*radius;
          vec2 span = radius*sqrt(view.xy*view.xy+denom);
          vec2 lo = clamp((-view.z*view.xy-span)*scale/denom,-1.,1.);
          vec2 hi = clamp((-view.z*view.xy+span)*scale/denom,-1.,1.);
          ndc = mix(lo,hi,.5+.5*ndc);
        }
        vec3 dir = normalize(vec3(ndc/scale,-1.))*mat3(viewMatrix);
        // At the rim, tangential chords collapse rapidly. Ease toward
        // concentric shells there to keep neighbouring rays coherent.
        float closest = -dot(dir,origin);
        float halfChord = sqrt(max(0.,radius*radius-dot(origin,origin)+closest*closest));
        float shell = smoothstep(.46,1.12,distanceToEye/radius);
        float enter = max(.055,mix(closest-halfChord,distanceToEye-radius,shell));
        float exitAt = mix(closest+halfChord,distanceToEye+radius,shell);
        float span = max(0.,exitAt-enter);
        float f = (index+.5*fraction)/count;
        // Concentrate the existing intervals near the eye before the
        // camera crosses the plume. Preserve optical depth via the
        // derivative in coverage and keep distant shells uniform.
        float relative = distanceToEye/radius;
        // Hold a moderate front bias across the approach, then ease
        // back to even spacing when the plume occupies less of the view.
        float rimBias = .38*(1.-smoothstep(1.4,1.8,relative));
        float warp = mix(.81,rimBias,smoothstep(.81,1.32,relative));
        coverage = .5*span/extent*(1.+warp*(2.*f-1.))*fraction*(LAYERS/count);
        local = eye+dir*(enter+span*f*(1.-warp*(1.-f)));
        vec3 uv = local/EXTENT+.5;
        // Another plume can intercept the sun before it reaches this
        // fold. Reuse the ground-shadow volumes and their blast response.
        sunlight = 1.;
        if (plumes[1].w>0. && coverage>0.) {
          vec3 world = local+modelMatrix[3].xyz;
          vec2 p = world.xy-world.z*sunDir.xy/sunDir.z;
          vec4 shade = texture(plumeMap,p*plumeGrid.xy+vec2(.5,plumeGrid.z));
          for (int j=0;j<4;j++) {
            vec4 cloud = plumes[j];
            if (cloud.w<=0.) break;
            vec3 center = cloud.xyz-modelMatrix[3].xyz;
            float separate = smoothstep(1.,3.,length(center));
            float t = dot(center-local,sunDir);
            sunlight *= 1.-.82*shade.x*separate*smoothstep(.2,2.6,t);
            shade = shade.yzwx;
          }
        }
        vec3 lampUV = (local+modelMatrix[3].xyz-lampOrigin)*lampScale;
        vec4 irradiance = texture(lampMap,lampUV);
        lampLight = irradiance.rgb*irradiance.rgb;
        lampDir = (texture(lampDirections,lampUV).rgb*255.-128.)/127.;
        // Taper each slice as it meets solid cover. Otherwise the depth
        // test drops a whole interval at once on low ceilings.
        coverage *= 1.-smoothstep(.12,.63,irradiance.a);
        vec3 ray = local-eye;
        sunAngle = dot(ray,sunDir)/max(.001,length(ray));
        waveVisibility = vec2(0.);
        incident = vec4(0.);
        // Gather independently so a bright impact on the far side cannot
        // extinguish a closer muzzle flash. Trace only affected vertices.
        for (int i=0;i<FLASH_COUNT;i++) {
          vec4 source = flashes[i];
          if (source.w<=0.) break;
          vec3 delta = local-source.xyz;
          float d2 = dot(delta,delta);
          if (d2<5.29) {
            float energy = source.w*(1.-d2/5.29)/(.58+d2);
            float light = energy*visibleFrom(source.xyz,2.3);
            incident += light*vec4(-delta,1.);
          }
        }
        if (waves[0].w>0. && waveTimes.z>0.) waveVisibility.x = visibleFrom(waves[0].xyz,5.8);
        if (waves[1].w>0. && waveTimes.w>0.) waveVisibility.y = visibleFrom(waves[1].xyz,5.8);
        vec4 cell = texture(fillMap,uv);
        float here = cell.r;
        // Dense gas close to the eye mixes light arriving from several
        // directions. Gather broad illumination on the slice grid only.
        float nearEye = 1.-smoothstep(.23,2.6,length(ray));
        innerLight = vec2(nearEye,0.);
        if (nearEye>0. && coverage>0.) {
          vec3 d = vec3(1.5*CELL_UV,0.,0.);
          float light = texture(fillMap,uv+d.xyz).g + texture(fillMap,uv-d.xyz).g
                      + texture(fillMap,uv+d.yxz).g + texture(fillMap,uv-d.yxz).g
                      + texture(fillMap,uv+d.yzx).g + texture(fillMap,uv-d.yzx).g;
          innerLight.y = nearEye*sunlight*(.25*cell.g+.125*light);
        }
        vec3 radial = local + vec3(0.,1.28,0.);
        float delay = here*(255./32.) - length(radial);
        deflection = vec3(0.);
        if (delay>.05 && here<.94 && coverage>0.) {
          vec3 stepUV = vec3(CELL_UV,0.,0.);
          vec3 grad = vec3(slope(uv,stepUV.xyz,here),slope(uv,stepUV.yxz,here),
                           slope(uv,stepUV.yzx,here));
          vec3 bend = grad/max(.022,length(grad)) - radial/max(.18,length(radial));
          // Limit shear so opposing streams cannot stretch a single fold
          // across the entire doorway.
          deflection = bend/(1.+dot(bend,bend))*smoothstep(.05,.6,delay)
                     * (1.-smoothstep(.69,.85,here));
        }
        gl_Position = projectionMatrix * (modelViewMatrix[3] + vec4(mat3(viewMatrix)*local, 0.0));
      }`,
    fragmentShader: `
      precision highp sampler3D;
      varying vec3 local;
      uniform vec4 growth;
      varying vec3 deflection;
      varying float coverage;
      varying vec2 waveVisibility;
      varying vec4 incident;
      varying float sunAngle;
      varying vec2 innerLight;
      varying float sunlight;
      varying vec3 lampLight, lampDir;
      uniform sampler3D noiseMap, fillMap, firstPath, secondPath;
      uniform highp sampler2D sunDepth;
      uniform vec3 sunGrid, center;
      uniform float age;
      uniform vec3 sunDir;
      uniform vec4 drift, outlet, motion, current;
      uniform vec2 passage, windowPass;
      uniform vec4 windowOut;
      uniform vec3 coarseOffset, fineOffset;
      uniform vec4 cuts[MAX_WAKES], waves[2], waveTimes;
      uniform vec3 seed, heads[4];
      uniform vec4 tracks[MAX_WAKES];
      const float tracerSpeed = ${TRACER_SPEED.toFixed(1)};
      const float lead = ${TRACER_LENGTH.toFixed(1)};
      const float lifetime = ${WAKE_LIFE.toFixed(3)};

      // Keep small shafts anchored in world space. Only resolve partial
      // shadow cells. Filter four visibility comparisons, never depth.
      float directSun(float coarse) {
        if (coarse<=0. || coarse>=1. || sunGrid.z==0.) return coarse;
        vec3 world = local+center;
        vec2 p = (world.xy-world.z*sunDir.xy/sunDir.z)*sunGrid.z-sunGrid.xy;
        ivec2 cell = ivec2(floor(p));
        if (any(lessThan(cell,ivec2(0))) || any(greaterThanEqual(cell+1,textureSize(sunDepth,0)))) return coarse;
        vec4 depths = vec4(texelFetch(sunDepth,cell,0).r,
                           texelFetch(sunDepth,cell+ivec2(1,0),0).r,
                           texelFetch(sunDepth,cell+ivec2(0,1),0).r,
                           texelFetch(sunDepth,cell+ivec2(1,1),0).r);
        vec4 light = step(depths,vec4(world.z+.08));
        vec2 row = mix(light.xz,light.yw,fract(p.x));
        // Across the sun ray, adjacent slices can land on opposite
        // sides of a blocker. Broaden the filter across this footprint
        // while retaining fine shafts when looking along the beam.
        float aligned = smoothstep(.96,.999,abs(sunAngle));
        float weight = (.16+.58*aligned)*smoothstep(0.,.12,min(coarse,1.-coarse));
        return mix(coarse,mix(row.x,row.y,fract(p.y)),weight);
      }
      // A low skirt feeds several rolling heads. Their relative heights
      // change as the impulse dies and the central column overtakes them.
      float plume(vec3 q) {
        vec3 skirt = (q+vec3(0.,.28,0.))*vec3(.962,1.56,.98);
        vec3 a = q-heads[0];
        vec3 b = q-heads[1];
        vec3 c = q-heads[2];
        vec3 d = q-heads[3];
        float edge = min(dot(skirt,skirt),dot(q,q)+.247);
        edge = min(edge,min(dot(a,a)+.445,dot(b,b)+.455));
        edge = min(edge,min(dot(c,c)+.478,dot(d,d)+.465));
        return edge;
      }
      void main(){
        if (coverage<=0.) discard;
        float spread = growth.x;
        vec3 p = (local + vec3(0.,1.28*(1.-spread),0.)) / max(.025,spread);
        // Expand along the ground before the column rolls upward.
        float rise = growth.y;
        vec3 q = p * vec3(.21,.329-.027*rise,.21);
        q.y += .09*(1.-rise);
        // Short ground jets feed the column. The first billow lifts the
        // core before the cooler fringe catches up.
        q.y += growth.z*(.25*q.y+.04) - growth.w*(.065-dot(q.xz,q.xz)*.08);
        float r = length(q);
        if (r > 1.02) discard;
        // The exposed floor refills first. Higher air carries the
        // depression longer, so the returning front rolls in under it.
        vec3 push = vec3(0.);
        float gap = 2., ring = 0., exposed = 0., flash = 0.;
        for (int i=0;i<2;i++) {
          vec4 wave = waves[i];
          if (wave.w<=0.) break;
          float recovery = i==0 ? waveTimes.x : waveTimes.y;
          vec3 delta = local-wave.xyz;
          float dist = length(delta);
          float low = 1.-smoothstep(-1.19,.31,local.y);
          float high = smoothstep(-.41,1.3,local.y);
          float pressure = wave.w*(1.+.14*high-(.45*low+.085*high)*recovery);
          // Only the direct ray carries the flash. Pressure can still
          // reach sheltered air by travelling around an obstacle.
          float light = i==0 ? waveTimes.z*waveVisibility.x : waveTimes.w*waveVisibility.y;
          flash += light*(1.-smoothstep(.6,5.8,dist));
          if (dist>1.12*pressure) continue;
          vec3 coords = delta/PRESSURE_SPAN+.5;
          float extra = i==0 ? texture(firstPath,coords).r : texture(secondPath,coords).r;
          if (extra>.94) continue;
          float d = (dist+extra*(255./32.))/max(.001,pressure);
          vec3 normal = delta/max(.01,dist);
          // Advect a broken front in the frame of the blast. Sample in
          // world space so neighbouring plumes share the same returning
          // streams. Taper before the outer cutoff and at final collapse.
          vec3 turn = vec3(0.);
          if (recovery>0. && d<1.12) {
            float returnFlow = recovery*smoothstep(.4,2.5,pressure)
                             *(1.-smoothstep(.83,1.12,d));
            vec3 source = (local+center)*.063 + normal*(.085*recovery)
                        - vec3(0.,.047*recovery,0.);
            vec4 eddies = texture(noiseMap,source);
            turn = (eddies.rgb-.5)*returnFlow;
            d += clamp((eddies.a-.66)*.62 + dot(eddies.rgb-.5,normal)*.32,
                       -.18,.21)*returnFlow - .105*returnFlow;
          }
          if (d<.49) discard;
          gap = min(gap,d);
          // Roll the compressed lip up and back into the cavity. A smooth
          // falloff keeps the backtrace continuous at the outer edge.
          float rim = 1.-smoothstep(.025,.35,abs(d-.88));
          float weight = rim*smoothstep(.0,1.5,pressure);
          ring = max(ring,weight);
          vec3 riseAlongRim = vec3(0.,1.,0.)-normal*normal.y;
          push += (normal*(.54-.96*recovery-.19*local.y)
                  + riseAlongRim*(.27+.36*recovery+.75*(d-.86))
                  + cross(normal,turn)*1.35)*weight;
          exposed = max(exposed,-dot(delta,sunDir)*weight/max(.01,dist));
        }
        vec4 field = texture(fillMap,local/EXTENT+.5);
        float reach = 5.15*spread;
        float travel = field.r * (255./32.);
        if (travel > reach+.65) discard;

        // Roll the leading edge outwards then back over itself. Rotate the
        // radial/vertical cross section around a rising torus, then break
        // its symmetry with two scales of advected curl.
        float pulse = motion.x;
        // Sustained convection after the initial surge. The swirl itself
        // saturates, while smaller folds continue to travel upward.
        float clock = motion.y;
        // Follow the moving edge of a pressure wave. The displacement
        // decays with its radius so closing holes do not pop back to rest.
        // Backtrace along the curved path from the shell. The two sides
        // of a crate feed opposing streams into the sheltered region.
        float detour = max(0.,travel-length(local+vec3(0.,1.28,0.)));
        float transit = smoothstep(-.45,1.2,reach-travel);
        // Upper wisps peel off first in open air. Keep the arrival field
        // fixed in world space so transport never carries gas through cover.
        float fade = drift.w;
        float shelter = 1.-.79*smoothstep(.04,.87,detour);
        vec3 advection = drift.xyz*shelter*(.21+.79*smoothstep(-1.3,1.85,local.y));
        vec3 parcel = p-push-advection;
        vec3 diverted = deflection*(.18+.83*transit);
        // Let fine structures form as air is entrained, rather than
        // magnifying every mature fold from the canister at ignition.
        parcel *= 1.-.43*growth.z;
        vec3 axis = parcel.xzy * vec3(.075,.075,.06) + seed;
        // Trace the large folds along a recirculating ring. The rising
        // core feeds an outward crown and a descending outer curtain.
        vec2 plane = parcel.xz;
        float radius = max(.1,length(plane));
        vec2 ringUV = vec2(radius-1.82,parcel.y-.58);
        float flowSpeed = current.w*(.48+.52*shelter)/(1.+.23*dot(ringUV,ringUV));
        vec2 radialDir = plane/radius;
        // Rotate each backtrace around the roll instead of extrapolating
        // along its tangent. The rational rotation preserves the distance
        // to the vortex core even near the end of a transport cycle.
        vec2 halfTurn = .5*flowSpeed*current.xy;
        vec2 scale = 2.*halfTurn/(1.+halfTurn*halfTurn);
        vec2 dr = scale*(ringUV.y+halfTurn*ringUV.x);
        vec2 dy = scale*(halfTurn*ringUV.y-ringUV.x);
        dy *= smoothstep(-1.32,-.52,local.y);
        // Opposite circulation around two moving updrafts. The tangential
        // components cancel far from the heads and shear at their seam.
        vec2 left = plane-4.76*heads[0].xz;
        vec2 right = plane-4.76*heads[1].xz;
        vec2 spinPair = left/(1.+dot(left,left))-right/(1.+dot(right,right));
        vec2 shear = vec2(-spinPair.y,spinPair.x)*current.w*shelter
                   * smoothstep(-.85,.52,parcel.y);
        vec3 traceA = vec3(radialDir*dr.x+shear*current.x,dy.x);
        vec3 traceB = vec3(radialDir*dr.y+shear*current.y,dy.y);
        vec3 texelScale = vec3(.075,.075,.06);
        vec3 shift = (traceA-traceB)*texelScale;
        vec3 base = axis+coarseOffset;
        // At startup the two backtraces coincide. Fade in contrast
        // compensation with their separation to avoid a one-frame pop.
        float contrast = current.z*(1.-current.z)*smoothstep(0.,.00367,dot(shift,shift));
        vec4 a0 = texture(noiseMap,base-traceA*texelScale);
        if (current.w>0.) {
          vec4 other = texture(noiseMap,base-traceB*texelScale);
          a0 = mix(a0,other,current.z);
          // Restore contrast when decorrelated parcels meet halfway.
          a0 += (a0-vec4(.5,.5,.5,.68))*(.95*contrast);
        }
        vec3 eddy = a0.rgb-.5;
        // Follow the tracer head along a finite segment. Use the largest
        // displacement so that overlapping bursts never add light or rims.
        float channel = 1., curl = 0., spark = 0., shaft = 0.;
        float nearestWake = 2.;
        vec3 entrained = vec3(0.);
        for(int i=0;i<MAX_WAKES;i++){
          if (cuts[i].w<=0.) break;
          vec3 a = local-cuts[i].xyz;
          vec3 dir = tracks[i].xyz;
          float along = clamp(dot(a,dir),0.,tracks[i].w);
          vec3 offset = a-dir*along;
          if (dot(offset,offset)>1.44) continue;
          float elapsed = cuts[i].w-max(0.,along-lead)/tracerSpeed;
          if (elapsed<=0. || elapsed>=lifetime) continue;
          float closing = smoothstep(0.,lifetime,elapsed);
          float radius = .282*(1.-closing);
          vec3 wakeDrift = eddy*(.120+.27*closing) + vec3(0.,.175*closing,0.);
          vec3 delta = offset-wakeDrift;
          float dist = length(delta);
          // Vary the rim along the wake without moving the impact point.
          float fold = dot(delta,eddy.yzx)/max(.05,dist);
          // Sample only the thin returning collar. Carry the same
          // irregular edge along the shot while it curls back inward.
          float depth = dist-radius*(.90+.81*(a0.a-.67)+.46*fold);
          if (abs(depth)<.36) {
            vec3 normal = delta/max(.06,dist);
            vec3 turn = cross(dir,normal);
            vec3 collar = (normal+.86*closing*turn)*.098
                        + seed+cuts[i].xyz*.062+eddy*.057+vec3(.014,-.057,.023)*elapsed;
            float roll = textureLod(noiseMap,collar,0.).a-.68;
            depth -= radius*clamp(1.02*roll,-.185,.205)
                   *(1.-smoothstep(.19,.36,abs(depth)));
          }
          // Blend nearby pressure fronts where two passing wakes touch.
          // Their shared rim expands until the older channel rolls shut.
          float join = max(0.,1.-abs(nearestWake-depth)*3.6);
          depth -= .083*join*join*(1.-closing);
          nearestWake = min(nearestWake,depth);
          float remaining = smoothstep(0.,.084,radius);
          channel = min(channel,mix(1.,smoothstep(-.044,.044,depth),remaining));
          float lip = (1.-smoothstep(.01,.173,abs(depth-.026)))*remaining;
          if (lip>curl) {
            // Return flow curls around the axis, lifting the trailing wisps.
            vec3 tangent = cross(dir,delta);
            entrained = lip*(dir*.13 + tangent*(.32+closing) + vec3(0.,.15*closing,0.));
            curl = lip;
          }
          if (lip>0.) {
            // A grazing ray can travel down the bore without facing its
            // wall. Limit the clear path to the swept segment, including
            // the moving tracer head, and narrow the cone as gas returns.
            float alignment = dot(dir,sunDir);
            float tip = min(tracks[i].w,lead+cuts[i].w*tracerSpeed);
            float run = alignment>0. ? tip-along : along;
            float width = radius*radius;
            float angle2 = max(0.,1.-alignment*alignment);
            float axial = width*(1.-angle2)/(width+1.44*angle2+.001);
            float openPath = axial*smoothstep(.12,1.6,run)*remaining;
            float facingSun = max(0.,-dot(delta,sunDir))/max(dist,.04);
            // Break up the lit band on the same folds as the closing lip.
            float scatter = .19+.39*smoothstep(-.2,.22,fold+.65*(a0.a-.67));
            exposed = max(exposed,lip*facingSun);
            shaft = max(shaft,lip*scatter*openPath);
          }
          // The tracer lights the compressed rim, then leaves a brief
          // warm scatter as the low-density channel closes behind it.
          float trail = cuts[i].w*tracerSpeed-along;
          float afterglow = smoothstep(-lead,-.5*lead,trail)*(1.-smoothstep(0.,lead,trail));
          float glint = (1.-smoothstep(.0,.097,abs(depth)))*remaining;
          spark = max(spark,glint*afterglow*smoothstep(.01,.23,fold+.47*(a0.a-.67)));
        }
        parcel -= entrained;
        float radial = max(.01,length(parcel.xz));
        // Let the rolling front climb and move outward after ignition.
        // The same displaced shape drives both extinction and sun shadow.
        float lift = motion.z;
        vec2 v = vec2(radial-2.14-.61*lift,parcel.y+.34-.98*lift) + eddy.xy*.89;
        // The warm column rises on the inside and spills down the outside.
        // The backwards rotation maps each point to the parcel that fed it.
        float t = (1.19*pulse + .23*min(clock,2.2) + eddy.z*1.24)/(1.+1.1*dot(v,v));
        vec2 twisted = 2.*t*(vec2(-v.y,v.x)-t*v)/(1.+t*t);
        vec3 flow = parcel + vec3(parcel.x/radial*twisted.x,twisted.y,parcel.z/radial*twisted.x);
        // Bend the transported texture after the roll. Warping before
        // rotating would amplify small velocity gradients at door jambs.
        // The floor jet rolls upwards just past the lintel. Backtrace
        // this smaller roll in the frame of the opening, not the canister.
        float jet = 0., filling = 0.;
        vec3 bent = flow;
        vec4 throatAxis = outlet;
        vec2 route = passage;
        float sill = 0.;
        if (dot(windowOut.zw,windowOut.zw)>.5) {
          vec2 offset = local.xz-windowOut.xy;
          if (dot(offset,windowOut.zw)>-.38 && abs(dot(offset,vec2(-windowOut.w,windowOut.z)))<4.3) {
            throatAxis = windowOut;
            route = windowPass;
            sill = 1.;
          }
        }
        if (dot(throatAxis.zw,throatAxis.zw)>.5) {
          vec2 dir = throatAxis.zw;
          vec2 offset = local.xz-throatAxis.xy;
          float along = dot(offset,dir);
          float across = dot(offset,vec2(-dir.y,dir.x));
          float emerge = smoothstep(-.25,1.9,reach-route.y);
          float spill = smoothstep(-.38,.45,along)*(1.-smoothstep(1.7,3.5,along))*emerge;
          float width = route.x+.42*max(0.,along);
          jet = spill*(1.-smoothstep(.68*width,width+.74,abs(across)));
          // The narrow stream widens after the jambs. Ambient air stays in
          // the corners until the curling front has travelled past them.
          float lateral = max(0.,abs(across)-width+.32*eddy.x);
          float crown = smoothstep(.4,1.85,local.y);
          float wake = smoothstep(-.32,.5,along)*(1.-smoothstep(2.6,4.3,abs(across)))
                     *(1.-smoothstep(2.,3.6,along));
          filling = wake*(.57*lateral+.32*crown)
                  + spill*(.15+.78*smoothstep(-.4,1.35,local.y)
                           +.55*smoothstep(.45,1.85,abs(across)))*(1.-smoothstep(.25,.86,age));
          // A second roll rises behind the leading puff. Keep the
          // turnover tied to the travel time through the actual passage.
          float overturn = smoothstep(.24,1.04,age-.055*route.y)*emerge;
          // The sill directs the initial stream above the floor. Entrained
          // air rolls underneath as the suspended front loses momentum.
          float elevated = sill*(1.-overturn);
          float stream = elevated*jet*(1.-smoothstep(.22,.82,abs(local.y-.36)));
          filling -= .42*stream;
          filling += elevated*wake*(1.45*(1.-smoothstep(-1.05,.2,local.y))
                                  +.73*smoothstep(.72,1.85,local.y)+.32*lateral);
          vec2 rel = vec2(along-.24-1.18*emerge+.33*overturn,
                          local.y+.55-.82*elevated-.81*emerge-.39*overturn)+eddy.xy*.58;
          float spin = (.75*emerge+.21*lift+.26*eddy.z)/(1.+dot(rel,rel));
          vec2 turn = 2.*spin*(vec2(rel.y,-rel.x)-spin*rel)/(1.+spin*spin);
          float feed = turn.x-.74*emerge*(1.-smoothstep(-.6,1.,local.y));
          turn.y -= .69*overturn*smoothstep(.18,1.42,along);
          bent = parcel+vec3(dir.x*feed,turn.y,dir.y*feed);
        }
        vec3 uv = (flow-diverted)*.151 + eddy*.103 + fineOffset;
        // Carry the fine rolls around the same ring as their parent
        // billows. Blend samples, not UVs, across the two flow cycles.
        vec3 detailUV = uv*4.24 - vec3(0.,.091,0.)*clock;
        vec3 alternate = uv-traceB.xzy*.056;
        uv -= traceA.xzy*.056;
        vec4 a1 = texture(noiseMap,uv);
        if (current.w>0.) {
          a1 = mix(a1,texture(noiseMap,alternate),current.z);
          a1 += (a1-vec4(.5,.5,.5,.68))*(1.03*contrast);
        }
        float f = texture(noiseMap,detailUV + (a1.rgb-.5)*.145).a;
        // Blend densities, not coordinates of two opposing rotations.
        // Otherwise the Jacobian collapses along the seam into streaks.
        float jetShade = .68;
        if (jet>.001) {
          vec3 throatUV = (bent-.36*diverted)*.18 + eddy*.084
                        + vec3(.014,-.118,.006)*clock;
          vec4 throat = texture(noiseMap,throatUV);
          jetShade = texture(noiseMap,throatUV+sunDir*.081).a;
          a1 = mix(a1,throat,jet);
          f = mix(f,texture(noiseMap,throatUV*3.21+(throat.rgb-.5)*.135).a,jet);
          flow = mix(flow,bent,jet);
        }
        float cloud = dot(vec3(a0.a,a1.a,f),vec3(.45,.34,.21));
        q -= (advection+.43*diverted)*vec3(.21,.302,.21);
        float roll = .16 + .16*(1.-lift) + .09*growth.w;
        vec3 deformed = q + eddy*.19 + (a1.rgb-.5)*.175
                      + (flow-parcel)*vec3(.21,.30,.21)*roll;
        // Draw the front out from the doorway and roll it back over the
        // incoming gas. Both the shadow and the density use this surface.
        deformed += jet*(bent-parcel)*vec3(.104,.155,.104);
        // Along the floor the low sheet feeds the rising curls. Suppress
        // isolated high-frequency puffs where the sheet thins out.
        float ground = 1.-smoothstep(-1.12,-.40,p.y);
        // The ground layer diffuses fine detail faster than the rising head.
        float low = 1.-smoothstep(-.46,1.46,p.y);
        // Keep the lit ridge coherent as the four larger rolls separate.
        float crest = smoothstep(.12,.57,q.y);
        deformed.y += crest*((.68-a0.a)*.62+eddy.y*.32);
        // Small rolls peel away from the rising lip. Use the same
        // displaced surface for the silhouette and the light probes.
        float lip = 0.;
        if (growth.w>0.) {
          lip = growth.w*smoothstep(-.18,.3,q.y);
          deformed += lip*((a1.rgb-.5)*.20 + eddy*.23);
          deformed.y += lip*(.71-a1.a)*.42;
          // Cut into the smooth spherical envelope between neighbouring
          // rolls, leaving the tips dense as they curl into the flow.
          float valley = lip*smoothstep(.37,.94,r);
          deformed.y += valley*(.19+.89*(.68-a0.a)-.52*eddy.x);
        }
        // During discharge, neighbouring parcels leave the canister at
        // different speeds. Sample their launch direction on a shell so
        // an advancing tuft stays attached to the roll that feeds it.
        float fringe = 0.;
        if (age<1.3 && r>.48) {
          float pulseEdge = rise*(1.-smoothstep(.48,1.3,age))
                          *smoothstep(.48,.81,r)*smoothstep(-.35,.18,q.y)*shelter;
          vec3 outward = q/r;
          vec3 shellUV = seed+outward*.60+eddy*.073+(a1.rgb-.5)*.048-vec3(0.,.10*age,0.);
          vec4 tuft = texture(noiseMap,shellUV);
          fringe = pulseEdge*(smoothstep(.44,.91,tuft.a+.32*tuft.y-.16+.22*(f-.68))-.59);
          deformed -= outward*(.29*fringe);
        }
        // Cooler air cuts down between the rising billows. Backtrace its
        // boundary with the same moving parcels as the internal folds, so
        // the shadow probes see the notches as the tips turn outwards.
        float crown = smoothstep(.18,.66,q.y)*smoothstep(.25,.85,age);
        float columns = crown*smoothstep(.73,1.38,age);
        // Adjacent rising rolls pull cooler air down between them. Tie
        // the troughs to their moving centres across the full column so
        // the next layer cannot fill every gap in the silhouette.
        float trough = 0.;
        if (columns>0.) {
          vec2 column = q.xz+.056*eddy.xz;
          float nearest = 1.;
          for (int j=0;j<4;j++) {
            vec2 dx = column-heads[j].xz;
            nearest = min(nearest,dot(dx,dx)+.395*(.4-heads[j].y));
          }
          trough = columns*smoothstep(.0,.24,nearest);
          deformed.y = mix(deformed.y,q.y+.12*eddy.y,.55*columns);
          deformed.y += .39*trough-.115*columns;
        }
        float notch = smoothstep(-.13,.14,.68-a1.a+.48*eddy.x-.28*eddy.z);
        deformed.y += crown*(.17*notch-.035+.13*(.68-f));
        deformed.xz += crown*(a1.xz-.5)*.23;
        float edge = plume(deformed) + (.68-cloud)*(.94-.38*low+.17*crest+.35*lip);
        // Keep each rising cap attached to its column. Fine curls
        // can peel from the outside while its stem stays continuous.
        edge = mix(edge,min(edge,.40+.52*trough+.26*notch),.86*columns);
        vec3 sheet = (q + eddy*.095 + vec3(0.,.32,0.))*vec3(.94,1.55,.96);
        // Clear the low sheet while cohesive lobes linger overhead.
        // As inflow dies the low sheet breaks first. Keep entrained
        // strands in the rising column, moving with the transported folds.
        float loft = smoothstep(-.38,1.48,local.y);
        float erosion = fade*(.46-.29*loft+.29*ground+(.68-cloud)*1.16
                            +(.68-a0.a)*.61+(.68-a1.a)*.39);
        edge = mix(edge,dot(sheet,sheet)+(.68-a0.a)*.37,ground*.89) + erosion;
        float density = (1.-smoothstep(.49,.78,edge)) * (.44+.78*cloud);
        // Clear cold gas faster than the elevated, lit filaments. Drive
        // the last pockets with the same eddies as the illumination.
        if (fade>0.) {
          float remnant = smoothstep(.45,.85,.59*a0.a+.41*a1.a);
          density *= mix(1.,(.19+1.32*loft)*(.49+1.03*remnant),fade*fade);
        }
        // During discharge, faster filaments reach the outer envelope
        // while ambient air cuts between them. Keep the core continuous.
        float rim = r+.113*crown*notch+.415*trough-.049*columns;
        if (growth.w>0.) {
          float seam = smoothstep(-.14,.16,.68-a0.a+.54*(.68-a1.a)+.32*eddy.z);
          rim += growth.w*smoothstep(-.38,.16,q.y)*(.24*seam);
        }
        // Keep positive offsets inside the ray bounds so an advancing
        // tip never exposes the hard cutoff of the volume.
        rim = max(r,rim-.30*fringe);
        density *= 1.-smoothstep(.89,1.02,rim);
        // Momentum is lost at a turn. A second, slower front fills the
        // sheltered wake after the initial free-air pulse has passed.
        float lag = smoothstep(.07,1.15,detour);
        float front = travel - .52*fringe + filling + (.67-f)*.56 + lag*1.85*(1.-smoothstep(.14,.73,age));
        density *= 1.-smoothstep(reach-.67,reach+.64,front);
        if (density < .003) discard;

        if (gap<1.25) {
          float breakup = (a0.a-.67)*.21 + (a1.a-.67)*.079 + (f-.67)*.042;
          float d = gap + clamp(breakup*(1.+.62*ring),-.21,.17);
          density *= smoothstep(.67,1.,d)*(1.+.36*ring);
        }
        density *= channel*(1.+.23*curl);
        flash += .12*spark;
        // Soften the intersection of shallow view slices with the floor.
        // Vary the skirt height with the advected folds, never screen noise.
        float hem = (a1.a-.68)*.48 + (f-.67)*.29 + eddy.y*.18;
        density *= smoothstep(-1.5,-.98,local.y + hem) * motion.w;
        // Estimate self-shadowing from the actual lobes along the sun ray.
        // A bump which protrudes beyond the next fold catches direct light.
        float shade = texture(noiseMap,uv + sunDir*.068).a;
        if (current.w>0.) {
          shade = mix(shade,texture(noiseMap,alternate+sunDir*.068).a,current.z);
          shade += (shade-.68)*(1.03*contrast);
        }
        shade = mix(shade,.4*.68+.6*jetShade,jet);
        vec3 lightStep = sunDir*vec3(.22,.31,.22);
        float blocker = plume(mix(deformed,q+.1*eddy,.55*low)+lightStep)
                      + (.68-shade)*(.57-.32*low);
        float transmission = smoothstep(.32,.88,blocker+.69*erosion);
        // The short ray through a forming plume transmits more sunlight.
        transmission += (1.-transmission)*growth.z*.53;
        float direct = directSun(field.g);
        float lit = direct * sunlight;
        // A roof or a second cloud can block the entire shaft.
        exposed = max(exposed,shaft*lit);
        // Sunlight reaches the inner face exposed by the blast.
        transmission = mix(transmission,1.,min(exposed,1.));
        float folds = (a1.a-shade)*.38 + (f-.67)*.15 + (a0.a-.67)*.24;
        folds *= 1.-.54*low;
        // Direct light follows the fine folds. Repeated scattering fills
        // their cavities according to depth below the broad sunward face.
        float facing = dot(deformed,sunDir)+.33*(a0.a-.68);
        float broad = smoothstep(-.44,.74,facing+.21*q.y+.15*(a0.a-.67));
        // The sunward lip intercepts light before it reaches a recessed
        // fold. Use the transported density difference along the light
        // ray, so the shade rolls with the plume even in full sun.
        float hollow = smoothstep(.015,.27,shade-cloud+.09*(.68-a0.a));
        float occlusion = hollow*(.51-.26*low)*(.95-.52*transmission)
                        * (1.-.67*growth.z)*(1.-min(exposed,1.));
        float sun = lit * clamp(.19+.77*transmission + folds*.72 + .15*q.y,0.,1.);
        float frontLit = smoothstep(-.15,.92,-sunAngle);
        float fill = (.24+.76*broad)*(.64+.36*frontLit);
        // Broad overhead occlusion follows the moving heads, independently
        // of the directional sunlight that grazes their fine detail.
        float roof = plume(deformed+vec3(0.,.37,0.)) + (.68-a0.a)*.52;
        float ambient = smoothstep(.36,.85,roof+.53*erosion)-.5;
        float sky = clamp(.35+.41*q.y+.13*r+folds*1.14
                        + (1.-direct)*(ambient*.36-.048),0.,1.)*(.22+.78*field.b);
        // Multiple scattering in shade and reflected light off the yard.
        float bounce = (1.-direct)*(.4+.6*field.b) * (.64-.33*q.y);
        float pocket = clamp(.41+.59*transmission+folds*.81,.2,1.);
        // Sunlit aerosol spills warm light into the adjacent shadow.
        // Exposed rolls pick up more of it than the cavities beneath them.
        float spill = field.a*sunlight*(.56+.87*pocket+.72*sky);
        // Nearby sunlit aerosol illuminates recessed surfaces even when
        // a crest completely hides the direct beam. Preserve the contrast
        // of backlit silhouettes and newly punched channels.
        float indirect = lit*frontLit*(1.-min(exposed,1.))*(.16+.29*broad);
        float beam = mix(sun*sun,fill*lit,.32+.32*frontLit)*(1.-occlusion);
        beam += indirect*max(0.,.72-beam);
        vec3 color = mix(vec3(.005,.009,.017),vec3(.058,.103,.176),sky)*(.54+.46*pocket)
                   + vec3(.637,.412,.211)*beam
                   + vec3(.237,.119,.048)*spill
                   + vec3(.008,.006,.004)*bounce*pocket
                   + vec3(.033,.016,.004)*low*(.24+.76*field.b)*pocket
                   + vec3(.05,.028,.012)*direct*sky;
        // Open shade receives amber light from the sunset horizon and
        // ground. Retain the cool zenith on the tops of exposed rolls.
        float skylit = (1.-direct)*field.b;
        float horizon = 1.-smoothstep(-.18,.82,q.y+.27*ambient);
        float yard = skylit*(.54+.46*horizon);
        color *= 1.-yard*vec3(.0,.18,.57);
        color += yard*vec3(.047,.014,.002)*(.28+.72*pocket)*(.38+.62*sky)
               *clamp(1.+1.45*folds+.31*ambient,.5,1.45);
        color += skylit*(sky-.42)*vec3(.019,.030,.045)*(1.-.64*horizon);
        color *= 1.-yard*vec3(0.,.09,.24);
        // Sample the moving canopy above each shaded roll. Follow both
        // transport phases so a pocket stays dark until its cap rolls off.
        // The lower sheet is already screened by the dense core.
        float visible = skylit*smoothstep(.0,1.35,p.y)*(1.-innerLight.x);
        if (visible>.001) {
          vec3 up = base+vec3(0.,0.,.054);
          float cap = texture(noiseMap,up-traceA*texelScale).a;
          if (current.w>0.) {
            cap = mix(cap,texture(noiseMap,up-traceB*texelScale).a,current.z);
            cap += (cap-.68)*(.95*contrast);
          }
          float relief = smoothstep(-.21,.21,a0.a-cap+.12*ambient+.28*folds);
          color *= 1.+visible*vec3(1.14,1.08,.95)*(relief-.55);
          color += visible*relief*vec3(.030,.010,.002);
        }
        color = max(vec3(0.),color);
        // Forward scattering peaks on sunlit, optically thin folds.
        float mu = max(0.,sunAngle);
        color += vec3(.37,.25,.14)*(mu*mu*mu*mu)*sun*transmission
               * (1.-smoothstep(.08,.79,density));
        // Let fresh shot channels and open edges retain their contrast.
        float diffusion = .81*smoothstep(.22,.92,density)*(1.-min(1.,exposed));
        vec3 scattered = vec3(.017,.028,.049)*(.53+.47*field.b)
                       + vec3(.064,.035,.013)*field.a;
        color += diffusion*((scattered-color)*innerLight.x+vec3(.132,.084,.043)*innerLight.y);
        // Keep the baked illumination fixed to the yard while moving
        // folds absorb more light along their dense inner edges.
        float extinction = smoothstep(.48,.90,(.68*cloud+.32*a1.a)*(1.-.46*fade));
        float scatterLamp = (.82-.53*extinction)*(.68+.32*clamp(edge+.45,0.,1.));
        if (dot(lampDir,lampDir)>.005) {
          vec3 probe = deformed+lampDir*vec3(.22,.31,.22);
          float open = smoothstep(.33,.83,plume(probe)+(.68-cloud)*.78+erosion);
          scatterLamp *= 1.+min(1.,length(lampDir))*(2.12*open-.66);
        }
        color += lampLight*scatterLamp;
        // The first moment points toward the lit side. Equal opposing
        // lights retain their energy even if their directions cancel.
        if (incident.w>.001) {
          vec3 toward = incident.xyz/incident.w;
          vec3 probe = deformed+clamp(toward,vec3(-1.),vec3(1.))*vec3(.17,.24,.17);
          float open = smoothstep(.36,.86,plume(probe)+(.68-cloud)*.78+erosion);
          float scatter = .52+.55*open+.26*(1.-extinction)+.18*curl;
          color += incident.w*scatter*vec3(1.,.39,.105);
        }
        color += flash * vec3(1.,.38,.09);
        gl_FragColor = vec4(color,1.-exp(-density * coverage * 23.0 / LAYERS));
        #include <colorspace_fragment>
      }`,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.userData.layers = layers;
  mesh.userData.bandSize = 2;
  mesh.userData.segments = mobile ? 14 : 24;
  return mesh;
}

// A single draw remains the fast path for an isolated cloud. In a shared
// volume, interleave layers instead of sorting whole translucent meshes
// by their centres (which flips the entire intersection when looking around).
function weave(mesh, active) {
  const {layers,bandSize} = mesh.userData;
  const material = mesh.material;
  if (active && !mesh.children.length) {
    const slice = slices(bandSize,mesh.userData.segments);
    for (let i=0;i<layers;i+=bandSize) {
      const part = i ? new THREE.Mesh(slice,material) : mesh;
      part.boundingSphere = new THREE.Sphere(new V(),5);
      part.onBeforeRender = () => {
        material.uniforms.band.value = i;
        material.uniformsNeedUpdate = true;
      };
      if (i) mesh.add(part);
    }
  }
  mesh.geometry.instanceCount = active ? bandSize : layers;
  for (const part of mesh.children) part.visible = active;
  if (!active && mesh.boundingSphere) {
    mesh.boundingSphere.center.set(0,0,0);
    mesh.boundingSphere.radius = 5;
  }
}

// Give each slice its own depth for the transparent pass, retaining
// normal depth sorting against tracers, explosions and unrelated clouds.
function sortBands(clouds,camera) {
  const m = camera.matrixWorld.elements;
  for (let i=0;i<clouds.length;i++) {
    const mesh = clouds[i];
    const join = mesh.material.uniforms.join.value;
    if (!join.w) continue;
    const count = mesh.userData.layers/mesh.userData.bandSize;
    // Use one depth ladder per connected volume. Sorting on each
    // interpolated centre flips every band at once on a small camera pan.
    const {anchor,span} = mesh.userData.cluster;
    for (let j=0;j<count;j++) {
      const bound = (j ? mesh.children[j-1] : mesh).boundingSphere;
      const z = span*((j+.5)*2/count-1)+i*.001;
      bound.center.copy(anchor).sub(mesh.position);
      bound.center.x += m[8]*z;
      bound.center.y += m[9]*z;
      bound.center.z += m[10]*z;
      bound.radius = 5+bound.center.length();
    }
  }
}

function spatialOrder(a,b) {
  return a.position.x-b.position.x || a.position.z-b.position.z || a.position.y-b.position.y
    || a.material.uniforms.age.value-b.material.uniforms.age.value;
}

function joinClouds(clouds) {
  if (!clouds.length) return;
  if (clouds.length===1) {
    clouds[0].material.uniforms.join.value.set(0,0,0,0);
    weave(clouds[0],false);
    return;
  }
  clouds.sort(spatialOrder);
  for (const mesh of clouds) {
    const age = mesh.material.uniforms.age.value;
    const group = mesh.userData.group ??= {anchor:new V()};
    group.anchor.set(0,0,0);
    group.mass = group.span = 0;
    mesh.userData.cluster = group;
    mesh.userData.mass = THREE.MathUtils.smoothstep(age,0,.51)*(1-THREE.MathUtils.smoothstep(age,11,14));
  }
  for (const mesh of clouds) {
    const join = mesh.material.uniforms.join.value.set(0,0,0,0);
    for (const other of clouds) {
      if (mesh===other) continue;
      const d = mesh.position.distanceTo(other.position);
      const weight = (1-THREE.MathUtils.smoothstep(d,6.4,9.9))
        * mesh.userData.mass*other.userData.mass;
      if (weight===0) continue;
      // A bridge plume can connect two previously separate groups.
      const from = other.userData.cluster, to = mesh.userData.cluster;
      if (from!==to) for (const member of clouds) {
        if (member.userData.cluster===from) member.userData.cluster = to;
      }
      join.x += weight*(other.position.x-mesh.position.x);
      join.y += weight*(other.position.y-mesh.position.y);
      join.z += weight*(other.position.z-mesh.position.z);
      join.w += weight;
    }
    const active = join.w>0;
    join.multiplyScalar(1/(1+join.w));
    weave(mesh,active);
  }
  // Weight the shared centre by plume age so ignition and expiry do
  // not abruptly move the sort bounds relative to other effects.
  for (const mesh of clouds) {
    const {cluster,mass} = mesh.userData;
    if (!mass) continue;
    cluster.mass += mass;
    cluster.anchor.lerp(mesh.position,mass/cluster.mass);
  }
  for (const mesh of clouds) {
    const {cluster,mass} = mesh.userData;
    cluster.span = Math.max(cluster.span,4.95+mass*mesh.position.distanceTo(cluster.anchor));
  }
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
        float radius = .32 + 2.84*(1.-exp(-19.*age));
        offset *= radius;
        offset += mat3(viewMatrix)*vec3(0.,radius*.22 + age*1.75,0.);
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
        // Angular variation on the outward impulse produces narrow jets.
        // Soot rises more slowly after the bright core has collapsed.
        vec3 dir = p/max(.001,r);
        float jet = texture(noiseMap,dir*.49).a;
        vec3 uv = p*.36 - vec3(.044,.28,.015)*age;
        vec4 curl = texture(noiseMap,uv);
        vec4 folds = texture(noiseMap,uv*2.9 + (curl.rgb-.5)*.19);
        float fuel = .62*curl.a + .38*folds.a;
        float spikes = smoothstep(.8,.97,jet)*(1.-smoothstep(.12,.32,age));
        float edge = r + (.67-fuel)*.76 - spikes*.42;
        float density = (1.-smoothstep(.84,1.,r))*(1.-smoothstep(.39,.72,edge))*(1.-smoothstep(.23,.6,age));
        if (density<.003) discard;
        float heat = 1.58 - 5.65*age - 1.31*r + (fuel-.67)*1.82 - spikes*.34;
        vec3 soot = mix(vec3(.012,.011,.012),vec3(.204,.169,.126),
          clamp(.35+.52*p.y + (.67-fuel)*.85 + age*.48,0.,1.));
        vec3 fire = mix(vec3(.97,.094,.006),vec3(1.,.55,.062),smoothstep(.05,.47,heat));
        fire = mix(fire,vec3(1.,.97,.77),smoothstep(.39,.78,heat));
        vec3 color = mix(soot,fire,smoothstep(-.03,.17,heat));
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
    this.clouds = [];
    const before = scene.onBeforeRender;
    scene.onBeforeRender = (renderer,scene,camera,target) => {
      before.call(scene,renderer,scene,camera,target);
      if (this.clouds.length>1) sortBands(this.clouds,camera);
    };
    this.holes = [];
    this.blasts = [];
    this.pathPool = [];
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
    this.clouds.length = 0;
    this.previousMask = 0;
    if (this.groundShade) this.world.smokeShadows.scale.value = 0;
    for (const shadow of this.world.smokeShadows.volumes) shadow.w = 0;
    for (const item of this.items) if (item) {
      item.phase = 0;
      if (item.pressure?.path) this.pathPool.push(item.pressure.path);
      item.pressure = null;
      if (item.trail) item.trail.mesh.visible = false;
      item.body.visible = item.effect.visible = false;
    }
    this.holes.length = this.blasts.length = 0;
  }

  warmUp(camera) {
    this.sunlight = sunVisibility(this.world.smokeObstacles,this.world.sunDirection,16);
    const projection = this.sunlight.projection;
    const sunGrid = new V();
    let sunDepth = null;
    if (projection) {
      const {depth,width,height,left,bottom,scale}=projection;
      sunDepth = new THREE.DataTexture(depth,width,height,THREE.RedFormat,THREE.FloatType);
      sunDepth.needsUpdate = true;
      sunGrid.set(left,bottom,scale);
    }
    const bounce = this.world.smokeMaterials && {
      materials:this.world.smokeMaterials, sun:this.world.sunDirection, sunlight:this.sunlight
    };
    const {data,directions:fieldDirections,nx,ny,nz,cell,ox,oy,oz} = lampField(this.world.smokeObstacles,this.world.smokeLights,bounce);
    const map = new THREE.Data3DTexture(data,nx,ny,nz);
    const directions = new THREE.Data3DTexture(fieldDirections,nx,ny,nz);
    for (const texture of [map,directions]) {
      texture.minFilter = texture.magFilter = THREE.LinearFilter;
      texture.unpackAlignment = 1;
      texture.needsUpdate = true;
    }
    this.lamps = {map, directions, sunDepth, sunGrid, origin:new V(ox-cell/2,oy-cell/2,oz-cell/2),
                  scale:new V(1/(nx*cell),1/(ny*cell),1/(nz*cell))};
    this.lamps.plumeGrid = new V();
    this.lamps.plumeMap = null;
    if (this.world.smokeShadows.ground) {
      const shade = this.groundShade = new GroundShade(this.sunlight,this.world.sunDirection);
      const projected = shade.projection;
      const plumeMap = this.lamps.plumeMap = new THREE.DataTexture(projected.data,projected.width,projected.height);
      plumeMap.minFilter = plumeMap.magFilter = THREE.LinearFilter;
      plumeMap.needsUpdate = true;
      this.lamps.plumeGrid.set(1/(projected.step*projected.width),1/(projected.step*projected.height),projected.offset);
      const texture = new THREE.DataTexture(shade.data,shade.side,shade.side,THREE.RedFormat);
      texture.minFilter = texture.magFilter = THREE.LinearFilter;
      texture.needsUpdate = true;
      const shadows = this.world.smokeShadows;
      shadows.ground.value = texture;
      if (shadows.projected) {
        shadows.projected.value = plumeMap;
        shadows.grid.value = this.lamps.plumeGrid;
      }
    }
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
      if (kind) {
        // Warm the voxel traversal before the first live detonation.
        const u = effect.material.uniforms;
        u.sunDir.value.copy(this.world.sunDirection).negate();
        const sample = new V(0,1.36,0);
        if (this.world.smokeLights.length) {
          sample.fromArray(this.world.smokeLights[0].p);
          sample.y=1.36;
        }
        const path = this.pressurePath({start:sample});
        u.firstPath.value = path;
        this.pathPool.push(path);
        smokeField(sample,this.world.smokeObstacles,this.sunlight,u.fillMap.value.image.data, u.outlet.value, u.passage.value, u.windowOut.value, u.windowPass.value);
        u.fillMap.value.needsUpdate = true;
      }
    }
  }

  create(kind) {
    const body = projectile(kind);
    const effect = kind ? volume(!!this.touch,this.world.smokeShadows,this.lamps,this.fx.glows.length) : fireball(!!this.touch);
    this.scene.add(body, effect);
    return { body, effect, phase: 0 };
  }

  // A first-person weapon and a remote avatar have different muzzle poses.
  // Drive the smoke from the actual hit ray, including corrected predictions.
  syncShots(info, rays) {
    const now = info[1];
    let changed = false;
    for (let i=this.holes.length-1;i>=0;i--) {
      const h = this.holes[i];
      const expired = (now-h.tick+1)/TICK_HZ >= h.life;
      if (h.tick>now || expired || h.shot>info[HEADER+h.slot*STRIDE+18]) this.holes.splice(i,1);
    }
    for (let slot=0;slot<info[0];slot++) {
      const at = HEADER+slot*STRIDE;
      const ray = rays+4*slot;
      const shot = info[at+18], tick = info[ray+3];
      if (!shot || !tick || tick>now) continue;
      const elapsed = (now-tick+1)/TICK_HZ;
      // Reject old shots before allocating a record, including short rays.
      const length = Math.hypot(info[at+19]-info[ray],info[at+20]-info[ray+1],info[at+21]-info[ray+2]);
      const life = WAKE_LIFE + Math.max(0,length-TRACER_LENGTH)/TRACER_SPEED;
      if (elapsed>=life) continue;
      let h = this.holes.find(item=>item.slot===slot && item.shot===shot);
      if (!h) {
        h = {slot,shot,start:new V(),direction:new V(),muzzle:new V(),impact:new V()};
        this.holes.push(h);
        changed = true;
      }
      if (tick!==h.tick) changed = true;
      h.tick = tick;
      h.start.fromArray(info,ray);
      h.direction.fromArray(info,at+19).sub(h.start);
      h.length = length;
      h.direction.multiplyScalar(1/(length || 1));
      h.life = life;
      h.hitWorld = info[at+22]===0;
      h.impact.copy(h.start).addScaledVector(h.direction,Math.max(0,length-.15));
      h.impactDelay = Math.max(0,length-TRACER_LENGTH)*TICK_HZ/TRACER_SPEED;
      // Keep the flash on the visible side of nearby cover.
      h.muzzle.copy(h.start).addScaledVector(h.direction,Math.min(.56,h.length*.7));
    }
    if (changed) {
      this.holes.sort((a,b)=>b.tick-a.tick || a.slot-b.slot);
      if (this.holes.length>MAX_WAKES) this.holes.length=MAX_WAKES;
    }
  }

  // Share one field across all clouds touched by a blast. No grid work
  // for isolated explosions, no new GPU allocations after pool warm-up.
  pressurePath(blast) {
    if (blast.path) return blast.path;
    const path = this.pathPool.pop() ?? new THREE.Data3DTexture(new Uint8Array(GRID**3),GRID,GRID,GRID);
    path.minFilter = path.magFilter = THREE.LinearFilter;
    path.format = THREE.RedFormat;
    path.unpackAlignment = 1;
    pressureField(blast.start,this.world.smokeObstacles,path.image.data);
    path.needsUpdate = true;
    return blast.path = path;
  }

  prepareSmoke(item, center) {
    // Rollback can move a predicted resting point before detonation.
    if (item.origin?.equals(center)) return;
    const u = item.effect.material.uniforms;
    item.origin = center.clone();
    u.center.value.copy(center);
    u.seed.value.copy(center).multiplyScalar(.057);
    u.sunDir.value.copy(this.world.sunDirection).negate();
    smokeField(center, this.world.smokeObstacles, this.sunlight, u.fillMap.value.image.data, u.outlet.value, u.passage.value, u.windowOut.value, u.windowPass.value);
    u.fillMap.value.needsUpdate = true;
  }

  update(info, local, dt) {
    const shadows = this.world.smokeShadows.volumes;
    for (const shadow of shadows) shadow.w = 0;
    let nShadows=0;

    const base = HEADER + info[0] * STRIDE;
    const mask = info[base + local * 9];
    // Solo practice has extra projectile records, all owned by the local player.
    // The last pair per player is the authoritative frag/smoke countdown.
    const timers = info.length - 2 * info[0];
    const rays = timers - 4 * info[0];
    const slots = (rays - base) / 11;
    const practice = info[0] === 1 && slots > 1;
    let thrown = (this.previousMask ?? 0) & ~mask;
    this.previousMask = mask;
    const me = HEADER + local * STRIDE;
    this.available = !info[3] && info[me + 6] === 0 && info[me + 14] === 0;
    this.ready = this.available && info[me + 31] === 0;
    if (!this.available || !((this.held || this.queued) & mask)) this.cancel();
    this.controls.forEach((el,i) => {
      const seconds = Math.ceil(info[timers + local * 2 + i] / TICK_HZ);
      el.classList.toggle('spent', !(mask & bits[i]));
      if (seconds > 0) {
        const label = seconds + 's';
        if (el.dataset.refill !== label) el.dataset.refill = label;
      } else if (el.hasAttribute('data-refill')) {
        el.removeAttribute('data-refill');
      }
    });
    // Rebuild from snapshot phases, even on a repeated frame or late join.
    this.blasts.length = 0;
    this.syncShots(info,rays);
    // Register every detonation before drawing any smoke, regardless of
    // player slot. The item indices still match the simulation's velocity array.
    this.clouds.length = 0;
    for (let i = 0; i < slots * 2; i++) {
      const kind = i < slots ? 0 : 1;
      const slot = i - kind*slots;
      const j = slot*2 + kind;
      const at = base + slot * 9 + 1 + kind * 4;
      const phase = info[at];
      if (!phase && !this.items[j]?.phase) continue;
      const item = this.items[j] ??= this.create(kind);
      const {body, effect} = item;
      const first = item.phase <= 0;
      const previous = item.phase;
      item.phase = phase;
      const own = practice || slot === local;
      item.flight = phase + (kind ? 90 : 108);
      body.visible = phase < 0;
      item.own = own;
      effect.visible = phase > 0 && (kind === 1 || phase <= 36);
      body.position.fromArray(info, at + 1);
      // A correction can cancel the throw or move the resting grenade.
      if (item.pressure && (!phase || !item.pressure.start.equals(body.position))) {
        if (item.pressure.path) this.pathPool.push(item.pressure.path);
        item.pressure = null;
      }
      if (!phase) continue;
      if (phase < 0) {
        const speed2 = info[base + slots * 9 + j];
        if (previous >= 0) {
          if (practice) {
            // Inventory never drops in practice. A new flight acknowledges release.
            thrown = bits[kind];
            if (this.queued === thrown) this.queued = 0;
          }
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
          // Spread stationary grenades' grid builds across the last fuse ticks.
          if (kind && phase >= -2 - slot % 5) {
            effect.position.copy(body.position);
            effect.position.y += 1.28;
            this.prepareSmoke(item, effect.position);
          } else if (!kind && phase >= -3 - slot % 5 && !item.pressure &&
                     this.items.some((c,k)=>k%2 && c?.phase>0 &&
                       c.effect.position.distanceToSquared(body.position)<12*12)) {
            item.pressure = {start:body.position.clone()};
            this.pressurePath(item.pressure);
          }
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
        if (first && age < .25) this.fx.explode(effect.position);
        const pressure = item.pressure ??= {start:body.position.clone()};
        pressure.age = age;
        pressure.left = PRESSURE_LIFE-age;
        if (pressure.left>0) this.blasts.push(pressure);
        effect.material.uniforms.age.value = age;
        continue;
      }
      const u = effect.material.uniforms;
      if (!this.clouds.length && this.groundShade) {
        let mutual=!!this.world.smokeShadows.projected;
        for (let k=slot+1;k<slots;k++) if (info[base+9*k+5]>0) { mutual=true; break; }
        this.groundShade.clear(mutual);
      }
      this.clouds.push(effect);
      const center = effect.position;
      center.y += 1.28;
      this.prepareSmoke(item, center);
      u.age.value = age;
      // A fast burst, then a slower outward roll. Share its timing with
      // the shadow and both shader stages, including close camera slices.
      const ramp = THREE.MathUtils.smoothstep;
      // The initial discharge accelerates as the rising core clears the
      // floor. Keep the slow tail unchanged once the billows settle.
      const impulse = age*(.72+.86*ramp(age,.16,.315));
      const tail = age+.10*ramp(age,.20,.38)*(1-ramp(age,.48,.92));
      const size = .78*(1-Math.exp(-6.8*impulse))+.22*(1-Math.exp(-2.3*tail));
      const rise = ramp(age,.035,.245);
      const jets = 1-ramp(age,.035,.205);
      const lift = rise*(1-ramp(age,.29,.76));
      u.growth.value.set(size,rise,jets,lift);
      // Density and both light probes follow the same four rising rolls.
      const strength = ramp(age,.36,1.5);
      const phaseA = age*1.14 + center.x*.41;
      const phaseB = age*1.57 + center.z*.27;
      const ax = strength*Math.cos(phaseA), ay = strength*Math.sin(phaseA);
      const bx = strength*Math.cos(phaseB), by = strength*Math.sin(phaseB);
      const heads = u.heads.value;
      heads[0].set(-.43-.073*ax,.02+.22*rise+.092*ay,.26+.046*by);
      heads[1].set(.37+.06*bx,.29+.12*rise+.073*by,-.09+.052*ay);
      heads[2].set(-.16+.06*ax,.22+.23*rise-.068*ay,-.36-.058*bx);
      heads[3].set(.18-.053*by,.05+.19*rise-.078*by,.45+.068*ax);
      // Each roll rises on the inside and spills over its own crest.
      // Stagger the crests so the crown stays broken after ignition.
      const overturn = ramp(age,.4,1.1)*(1-ramp(age,8,12));
      for (let j=0;j<4;j++) {
        const head = heads[j];
        const angle = (2.14-.16*j)*age + 2.4*j + center.x*.68-center.z*.31;
        const outward = 1-.21*overturn*Math.cos(angle);
        head.x *= outward;
        head.z *= outward;
        head.y += .127*overturn*Math.sin(angle);
      }
      if (age < .8) {
        const spin = (.46*Math.sin(center.x*1.7+center.z*.58)+.34)*(1-ramp(age,.08,.8));
        const c = Math.cos(spin), s = Math.sin(spin);
        for (const head of heads) head.set(head.x*c-head.z*s,head.y,head.z*c+head.x*s);
        // Short, staggered outward surges carry the rising column over
        // the skirt. The light probes and ground projection use these
        // same centres, including when an obstacle hides part of a roll.
        for (let j=0;j<4;j++) {
          const t = age-.048*j;
          const surge = ramp(t,.09,.27)*(1-ramp(t,.27,.64));
          heads[j].x *= 1+.48*surge;
          heads[j].z *= 1+.48*surge;
          heads[j].y += .13*surge;
        }
        heads[0].y += .24*lift;
        heads[1].x += .15*lift;
        heads[1].y -= .12*lift;
        heads[2].y -= .24*(1-ramp(age,.12,.36));
        heads[3].y += .21*ramp(age,.22,.51)*(1-ramp(age,.51,.8));
      }
      // Compact the transient lights for the vertex pass. Explosion light
      // is already carried by the pressure waves.
      const flashes = u.flashes.value;
      let active = 0;
      for (const h of this.holes) {
        if (active===flashes.length) break;
        const energy = 7-(info[1]-h.tick);
        const p = h.muzzle;
        if (energy<=0 || p.distanceToSquared(center)>64) continue;
        flashes[active++].set(p.x-center.x,p.y-center.y,p.z-center.z,.091*energy);
      }
      // The local particle pool can lag a tick or reuse a light slot.
      // Scatter the impact only when the shared tracer head arrives.
      for (const h of this.holes) {
        if (active===flashes.length) break;
        if (!h.hitWorld) continue;
        const elapsed = info[1]-h.tick+1-h.impactDelay;
        if (elapsed<=0 || elapsed>=4) continue;
        const p = h.impact;
        if (p.distanceToSquared(center)>64) continue;
        const energy = Math.min(3,4-elapsed);
        flashes[active++].set(p.x-center.x,p.y-center.y,p.z-center.z,.091*energy);
      }
      for (const light of this.fx.glows) {
        if (active===flashes.length) break;
        if (light.userData.shot || light.intensity<=0 || light.userData.fadeRate!==60) continue;
        const p = light.position;
        if (p.distanceToSquared(center)>64) continue;
        flashes[active++].set(p.x-center.x,p.y-center.y,p.z-center.z,.091*light.intensity);
      }
      if (active<flashes.length) flashes[active].w = 0;
      // Keep the two closest pressure fronts. A second impact must not
      // close the hole from the first one on the other side of this cloud.
      const [front, second] = u.waves.value;
      const times = u.waveTimes.value;
      front.set(0,0,0,0);
      second.set(0,0,0,0);
      times.set(0,0,0,0);
      u.firstPath.value = u.secondPath.value = null;
      let closestEdge = 6, nextEdge = 6;
      for (const h of this.blasts) {
        const elapsed = h.age;
        if (elapsed > age) continue;
        // Air first leaks back along the floor and the compressed rim.
        // Only then does the displaced core collapse into the opening.
        const rim = 1-.06*ramp(elapsed,.16,2.3);
        const radius = 6.35*ramp(elapsed,0,.11)*rim*ramp(h.left,0,1.49);
        const edge = center.distanceTo(h.start)-radius;
        if (edge>=nextEdge) continue;
        const recovery = THREE.MathUtils.smoothstep(elapsed,.32,2.13);
        const flash = 1.8*(1-THREE.MathUtils.smoothstep(elapsed,0,.17));
        const path = this.pressurePath(h);
        const firstWave = edge<closestEdge;
        if (firstWave) {
          nextEdge = closestEdge;
          closestEdge = edge;
          second.copy(front);
          u.secondPath.value = u.firstPath.value;
          u.firstPath.value = path;
          times.y = times.x;
          times.w = times.z;
          times.x = recovery;
          times.z = flash;
        } else {
          nextEdge = edge;
          u.secondPath.value = path;
          times.y = recovery;
          times.w = flash;
        }
        (firstWave ? front : second).set(h.start.x-center.x,h.start.y-center.y,h.start.z-center.z,radius);
      }
      // Share convection and extinction across the slices.
      const fade = ramp(age,11,14);
      const opacityAtAge = (1-fade)*ramp(age,0,.095);
      const pulse = 1-Math.exp(-5.3*age);
      // Offset the two backtraces by half a cycle. A trace is only
      // restarted while its weight is zero, bounding texture stretch.
      const flowAge = age-.75;
      const frequency = .36;
      const turns = flowAge*frequency + .23*center.x + .37*center.z;
      const cycle = turns-Math.floor(turns);
      const alt = cycle<.5 ? cycle+.5 : cycle-.5;
      const blend = ramp(Math.abs(2*cycle-1),0,1);
      const circulation = ramp(age,.48,1.55)*(1-.37*fade);
      u.current.value.set((cycle-.5)/frequency,(alt-.5)/frequency,blend,(1.31+.10*strength*overturn)*circulation);
      const clock = .72*pulse + .21*age + .401*Math.max(0,age-.84) - .14*Math.max(0,age-1.28);
      // Let the carrier keep moving while the ring loses energy at expiry.
      const carry = Math.max(0,clock-1.28);
      // Sustain a rising column after discharge, then let the
      // cooler outer rolls take over as the supply falls off.
      const elapsed = Math.max(0,age-1);
      const feed = elapsed*elapsed/(elapsed+.09)+.14*ramp(elapsed,0,.75);
      const updraft = .69*pulse+.31*clock+.82*fade+1.08*feed/(1+.17*feed);
      const breeze = .025*feed/(1+.14*feed);
      u.coarseOffset.value.set(.016*clock+.005*carry+breeze,.009*clock+.006*carry,-.066*updraft);
      u.fineOffset.value.set(.014*clock+.021*carry+2*breeze,-.093*updraft,.006*clock+.007*carry);
      u.motion.value.set(pulse,clock,1-Math.exp(-1.55*age),opacityAtAge*(1-.63*fade));
      const wind = .34*THREE.MathUtils.smoothstep(age,.45,10.5)+.94*fade;
      const drift = u.drift.value.set(wind,1.12*fade,-.42*wind,fade);
      // The projected mass already includes local clearing and recovery.
      // Never drop the entire shadow when the blast reaches the centre.
      let channel=-1;
      if (nShadows<shadows.length && opacityAtAge>.001) {
        channel=nShadows++;
        shadows[channel].set(center.x+.54*drift.x,body.position.y+1.28*size+.54*drift.y,
                             center.z+.54*drift.z,1);
      }
      this.groundShade?.add(center,u.fillMap.value.image.data,u.growth.value,drift,heads,
                            u.motion.value.w,front.w ? u : null,channel,
                            u.windowPass.value[0] ? u : null,age);
      let count = 0;
      for (const h of this.holes) {
        if (count === MAX_WAKES) break;
        if (h.length<.001) continue;
        const elapsed = (info[1]-h.tick+1)/TICK_HZ;
        if (elapsed>age || elapsed<=0) continue;
        const a = h.start, d = h.direction;
        const x=center.x-a.x, y=center.y-a.y, z=center.z-a.z;
        const along = Math.max(0,Math.min(x*d.x+y*d.y+z*d.z,h.length));
        if ((x-d.x*along)**2+(y-d.y*along)**2+(z-d.z*along)**2>30) continue;
        // A long shot can outlive its passage through this cloud. Only
        // submit while the moving wake overlaps its conservative bounds.
        const tip = TRACER_LENGTH + TRACER_SPEED*elapsed;
        if (along-6>tip || (elapsed>=WAKE_LIFE && along+6<tip-TRACER_SPEED*WAKE_LIFE)) continue;
        u.cuts.value[count].set(-x,-y,-z,elapsed);
        u.tracks.value[count++].set(d.x,d.y,d.z,h.length);
      }
      while (count < MAX_WAKES) u.cuts.value[count++].w = 0;
    }
    if (this.groundShade) {
      const {ground,scale} = this.world.smokeShadows;
      scale.value = this.clouds.length ? 1/SHADE_SPAN : 0;
      if (this.clouds.length) {
        this.groundShade.finish();
        if (this.groundShade.mutual) this.lamps.plumeMap.needsUpdate = true;
        ground.value.needsUpdate = true;
      }
    }
    joinClouds(this.clouds);
    return thrown;
  }
}
