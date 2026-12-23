"""Regenerate Depot hardware with Blender 5.1 --background --python art/depot/build_fittings.py."""
from itertools import product
from math import pi
from pathlib import Path
from shutil import copyfile

import bmesh
import bpy
from mathutils import Matrix, Vector

ROOT = Path(__file__).resolve().parents[2]
STEEL = (.145, .132, .116)
CAST = (.055, .049, .044)
ZINC = (.38, .35, .31)
SIGNS = (-1, 1)


class Hardware:
    def __init__(self):
        self.mesh = bmesh.new()
        self.color = self.mesh.verts.layers.float_color.new("Color")

    def part(self, center, size, color, bevel=0, bolt_axis=None):
        mesh = self.mesh
        if bolt_axis is None:
            verts = bmesh.ops.create_cube(mesh, size=1)["verts"]
        else:
            rotation = Vector((0, 0, 1)).rotation_difference(Vector(bolt_axis))
            verts = bmesh.ops.create_cone(mesh, segments=6, radius1=.5, radius2=.5,
                                          depth=1, cap_ends=True, matrix=rotation.to_matrix().to_4x4())["verts"]
        bmesh.ops.transform(mesh, verts=verts, matrix=Matrix.Translation(center) @ Matrix.Diagonal((*size, 1)))
        for v in verts:
            v[self.color] = (*color, 1)
        if bevel:
            edges = {e for v in verts for e in v.link_edges}
            bmesh.ops.bevel(mesh, geom=list(edges), offset=bevel, segments=1, affect='EDGES')

    def export(self, name, dimensions):
        data = bpy.data.meshes.new(name)
        # Work in metres, then match each Tripo mesh's normalized bounding box.
        for v in self.mesh.verts:
            v.co = [a / b for a, b in zip(v.co, dimensions)]
        self.mesh.normal_update()
        self.mesh.to_mesh(data)
        self.mesh.free()
        data.color_attributes.active_color_index = 0
        data.color_attributes.render_color_index = 0
        mat = bpy.data.materials.new("Weathered metal")
        mat.use_nodes = True
        mat.use_backface_culling = True
        inputs = mat.node_tree.nodes.get("Principled BSDF").inputs
        inputs["Base Color"].default_value = (1, 1, 1, 1)
        inputs["Metallic"].default_value = .47
        inputs["Roughness"].default_value = .41
        data.materials.append(mat)
        obj = bpy.data.objects.new(name, data)
        bpy.context.collection.objects.link(obj)
        bpy.ops.object.select_all(action='DESELECT')
        obj.select_set(True)
        bpy.context.view_layer.objects.active = obj
        path = ROOT / 'web' / 'models' / (name + '.glb')
        bpy.ops.export_scene.gltf(filepath=str(path), use_selection=True, export_format='GLB',
                                  export_vertex_color='ACTIVE')
        copyfile(path, ROOT / 'godot' / 'models' / path.name)
        bpy.data.objects.remove(obj, do_unlink=True)


def crate():
    kit = Hardware()
    for x, y, z in product(SIGNS, repeat=3):
        kit.part((x*.444, y*.444, z*.443), (.118, .118, .112), CAST, .006)
        for offset in (.414, .475):
            kit.part((x*.506, y*offset, z*.445), (.012, .019, .019), ZINC, bolt_axis=(1, 0, 0))
            kit.part((x*offset, y*.506, z*.445), (.019, .012, .019), ZINC, bolt_axis=(0, 1, 0))
    kit.export("crate_fittings", (1, 1, 1))


def container():
    kit = Hardware()
    for x, y in product(SIGNS, repeat=2):
        kit.part((x*2.935, y*1.135, 0), (.14, .14, 2.3), CAST, .012)
        for z in SIGNS:
            kit.part((x*2.92, y*1.12, z*1.22), (.19, .19, .16), STEEL, .012)
            kit.part((x*3.018, y*1.12, z*1.22), (.008, .098, .05), (.012,)*3)
        for dy in (.21, .86):
            kit.part((x*3.035, y*dy, 0), (.042, .042, 2.39), ZINC, bolt_axis=(0, 0, 1))
            for z in (-1.13, -.36, .51, 1.13):
                kit.part((x*2.992, y*dy, z), (.142, .092, .062), STEEL)
            kit.part((x*3.06, y*(dy+.165), -.29), (.032, .38, .048), ZINC)
        for z in (-.87, 0, .87):
            kit.part((x*3.008, y*1.015, z), (.084, .259, .088), STEEL, .009)
    kit.export("container_fittings", (6, 2.4, 2.6))


def barrier():
    kit = Hardware()
    for x, y in product(SIGNS, repeat=2):
        # The rear face already has raised housings in the Tripo mesh.
        depth = .302 if y > 0 else .284
        # The face projection reverses on the other side. The lenses are asymmetric.
        cx = x * (1.455 if x == y else 1.334)
        kit.part((cx, y*(depth-.022), .359), (.358, .044, .114), CAST, .007)
        kit.part((cx, y*(depth+.004), .359), (.266, .015, .067), (.76, .008, .006), .005)
        for side in SIGNS:
            kit.part((cx+side*.153, y*(depth+.002), .359), (.014, .007, .014), ZINC, bolt_axis=(0, 1, 0))
    kit.export("barrier_fittings", (4, .6, 1.1))


if __name__ == "__main__":
    if not bpy.app.background:
        raise RuntimeError("Run in a separate background Blender process")
    crate()
    container()
    barrier()
