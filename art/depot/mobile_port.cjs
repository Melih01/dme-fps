// Node 22, @gltf-transform/core 4.5.1 and meshoptimizer 1.2.0.
// Distant silhouettes need only base colour, normals and a small triangle budget.
const {NodeIO} = require('@gltf-transform/core');
const {MeshoptSimplifier: opt} = require('meshoptimizer');

async function build() {
  await opt.ready;
  const io = new NodeIO();
  for (const [name, triangles] of [['crane', 950], ['ship', 1500]]) {
    const doc = await io.read('web/models/' + name + '.glb');
    const root = doc.getRoot();
    for (const mat of root.listMaterials()) {
      mat.setNormalTexture(null).setMetallicRoughnessTexture(null).setMetallicFactor(0).setRoughnessFactor(1);
    }
    for (const texture of root.listTextures()) {
      if (!root.listMaterials().some(mat => mat.getBaseColorTexture() === texture)) texture.dispose();
    }
    for (const mesh of root.listMeshes()) for (const prim of mesh.listPrimitives()) {
      const indices = prim.getIndices();
      const [result] = opt.simplifyWithAttributes(new Uint32Array(indices.getArray()),
        prim.getAttribute('POSITION').getArray(), 3, prim.getAttribute('TEXCOORD_0').getArray(),
        2, [.002, .002], null, 3 * triangles, .06, ['Permissive']);
      const [remap, used] = opt.compactMesh(result);
      for (const attr of prim.listAttributes()) {
        const src = attr.getArray(), size = attr.getElementSize();
        const dst = new src.constructor(used * size);
        for (let i = 0; i < remap.length; i++) {
          if (remap[i] < used) dst.set(src.subarray(i * size, (i + 1) * size), remap[i] * size);
        }
        attr.setArray(dst);
      }
      indices.setArray(new Uint16Array(result));
      console.log(name, used, result.length / 3);
    }
    await io.write('web/models/' + name + '-mobile.glb', doc);
  }
}
build().catch(err => { console.error(err); process.exitCode = 1; });
