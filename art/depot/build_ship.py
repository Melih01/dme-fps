"""Normalize the Tripo cargo ship to the unit box the level places props with.

  blender --background --python art/depot/build_ship.py -- <folder with the decoded Tripo GLBs>
"""
import sys
from pathlib import Path
from shutil import copyfile

import bpy
from mathutils import Matrix, Vector

ROOT = Path(__file__).resolve().parents[2]
SOURCE = Path(sys.argv[sys.argv.index("--") + 1])


def main():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=str(SOURCE / "ship.glb"))
    ship = next(o for o in bpy.data.objects if o.type == "MESH")
    ship.data.transform(ship.matrix_world)
    ship.parent = None
    ship.matrix_world = Matrix.Identity(4)
    for other in [o for o in bpy.data.objects if o != ship]:
        bpy.data.objects.remove(other)
    low = Vector([min(v.co[i] for v in ship.data.vertices) for i in range(3)])
    high = Vector([max(v.co[i] for v in ship.data.vertices) for i in range(3)])
    size = high - low
    print("ship", len(ship.data.polygons), "proportions", [round(v / size.x, 4) for v in size])
    ship.data.transform(Matrix.Diagonal([1 / v for v in size]).to_4x4() @ Matrix.Translation(-(low + high) / 2))
    ship.name = ship.data.name = "ship"
    path = ROOT / "web/models/ship.glb"
    bpy.ops.export_scene.gltf(filepath=str(path), export_format="GLB", export_image_format="JPEG",
                              export_image_quality=78)
    copyfile(path, ROOT / "godot/models/ship.glb")


if __name__ == "__main__":
    if not bpy.app.background:
        raise RuntimeError("Run in a separate background Blender process")
    main()
