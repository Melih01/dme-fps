// Run from the repository root with Node 22, @gltf-transform/core 4.5.1 and meshoptimizer 1.2.0.
// Only mobile variants are written. Keep desktop source meshes and PBR images intact.
const {NodeIO} = require('@gltf-transform/core');
const {MeshoptSimplifier: opt} = require('meshoptimizer');

function reduce(prim, hands) {
  const position = prim.getAttribute('POSITION');
  const count = position.getCount();
  const indices = prim.getIndices();
  const targets = prim.listTargets();
  const features = [prim.getAttribute('NORMAL'), prim.getAttribute('TEXCOORD_0'),
    prim.getAttribute('TANGENT'), ...targets.map(target => target.getAttribute('POSITION'))];
  // Penalize changes in shading, UVs, tangent handedness and finger motion.
  const weights = [.06, .06, .06, .5, .5, .015, .015, .015, .015, ...targets.flatMap(() => [2, 2, 2])];
  const attrs = new Float32Array(count * weights.length);
  let offset = 0;
  for (const feature of features) {
    const size = feature.getElementSize();
    const data = feature.getArray();
    for (let i = 0; i < count; i++) attrs.set(data.subarray(i * size, (i + 1) * size), i * weights.length + offset);
    offset += size;
  }
  const [result, error] = opt.simplifyWithAttributes(new Uint32Array(indices.getArray()), position.getArray(), 3,
    attrs, weights.length, weights, null, 3 * Math.floor(indices.getCount() * (hands ? .55 : .48) / 3), hands ? .0025 : .002);
  const [remap, used] = opt.compactMesh(result);
  if (used > 65535) throw new Error('Expected 16-bit mobile geometry');
  // Identical vertex ordering across every morph key, including finger and thumb poses.
  for (const attr of [prim, ...targets].flatMap(part => part.listAttributes())) {
    const src = attr.getArray();
    const size = attr.getElementSize();
    const dst = new src.constructor(used * size);
    for (let i = 0; i < count; i++) {
      if (remap[i] < used) dst.set(src.subarray(i * size, (i + 1) * size), remap[i] * size);
    }
    attr.setArray(dst);
  }
  indices.setArray(new Uint16Array(result));
  // The original pistol has zero tangents at a few degenerate UVs.
  const normals = prim.getAttribute('NORMAL').getArray();
  const tangents = prim.getAttribute('TANGENT').getArray();
  for (let i = 0; i < used; i++) {
    const j = i * 4;
    if (Math.hypot(tangents[j], tangents[j + 1], tangents[j + 2]) > 0) continue;
    const [x, y, z] = normals.subarray(i * 3, i * 3 + 3);
    const axis = Math.abs(x) < .9 ? [0, z, -y] : [-z, 0, x];
    const length = Math.hypot(...axis);
    tangents.set(axis.map(value => value / length), j);
  }
  console.log(count, '->', used, 'vertices,', result.length / 3, 'triangles, error', error.toFixed(5));
}

async function build() {
  await opt.ready;
  const io = new NodeIO();
  for (const name of ['arms', 'rifle', 'pistol']) {
    const doc = await io.read('web/models/' + name + '.glb');
    for (const mesh of doc.getRoot().listMeshes()) {
      console.log(name, mesh.getName());
      for (const prim of mesh.listPrimitives()) reduce(prim, name === 'arms');
    }
    await io.write('web/models/' + name + '-mobile.glb', doc);
  }
}
build().catch(err => { console.error(err); process.exitCode = 1; });
