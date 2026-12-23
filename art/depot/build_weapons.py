"""Turn the high-detail Tripo weapons into game meshes for the first-person view.

  blender --background --python art/depot/build_weapons.py -- <folder with the decoded Tripo GLBs>

The sources are exported from Tripo Studio (model IDs in README.md) and decoded with glTF
Transform. The guns arrive as 1.5 million triangles with 4K maps: far too heavy to ship, and
their UVs are thousands of tiny scraps. Each is reduced to a game mesh, its moving parts are cut
loose, it is unwrapped again into large islands, and base color, roughness/metallic and the
tangent-space normal map are baked from the source onto that layout. Output space is the gun's:
meters, Y up, muzzle toward -Z in glTF.
"""
import sys
from math import radians
from pathlib import Path
from shutil import copyfile

import bmesh
import bpy
from mathutils import Matrix, Vector

ROOT = Path(__file__).resolve().parents[2]
SOURCE = Path(sys.argv[sys.argv.index("--") + 1])


def load(name):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=str(SOURCE / (name + ".glb")))
    obj = next(o for o in bpy.data.objects if o.type == "MESH")
    obj.data.transform(obj.matrix_world)
    obj.parent = None
    obj.matrix_world = Matrix.Identity(4)
    for other in [o for o in bpy.data.objects if o != obj]:
        bpy.data.objects.remove(other)
    return obj


def reduce(source, triangles):
    """Game mesh of `source`: welded, without its UV seams (they would steer the reduction)."""
    low = source.copy()
    low.data = source.data.copy()
    low.name = "body"
    bpy.context.collection.objects.link(low)
    low.data.materials.clear()
    while low.data.uv_layers:
        low.data.uv_layers.remove(low.data.uv_layers[0])
    mesh = bmesh.new()
    mesh.from_mesh(low.data)
    bmesh.ops.remove_doubles(mesh, verts=mesh.verts, dist=1e-6)
    mesh.to_mesh(low.data)
    mesh.free()
    modifier = low.modifiers.new("reduce", "DECIMATE")
    modifier.ratio = triangles / len(low.data.polygons)
    bpy.context.view_layer.objects.active = low
    bpy.ops.object.modifier_apply(modifier="reduce")
    return low


def unwrap(obj):
    """Box layout: each face is projected along the axis it faces most, at true size, so a gun's
    sides, top and underside become a few large islands with one texel density. Faces whose
    neighbours mostly face another way join them, which removes the scraps."""
    mesh = bmesh.new()
    mesh.from_mesh(obj.data)
    layer = mesh.loops.layers.uv.verify()

    def axis(normal):
        index = max(range(3), key=lambda i: abs(normal[i]))
        return index * 2 + (normal[index] < 0)

    side = {face: axis(face.normal) for face in mesh.faces}
    for _ in range(6):
        changed = {}
        for face in mesh.faces:
            votes = {}
            for edge in face.edges:
                for other in edge.link_faces:
                    if other is not face:
                        votes[side[other]] = votes.get(side[other], 0) + 1
            best = max(votes, key=votes.get, default=side[face])
            # Only where the projection stays usable: not onto a plane the face is nearly edge-on to.
            if best != side[face] and votes[best] >= 2 and abs(face.normal[best // 2]) > .25:
                changed[face] = best
        side.update(changed)
    for face in mesh.faces:
        u, v = [i for i in range(3) if i != side[face] // 2]
        for loop in face.loops:
            loop[layer].uv = (loop.vert.co[u], loop.vert.co[v])
    for edge in mesh.edges:
        edge.seam = len(edge.link_faces) == 2 and side[edge.link_faces[0]] != side[edge.link_faces[1]]
    mesh.to_mesh(obj.data)
    mesh.free()


def bake(source, parts, name, size=2048, cage=.0016):
    """Unwrap `parts` into one shared layout and bake the source's maps onto it."""
    for obj in bpy.data.objects:
        obj.select_set(obj in parts)
    bpy.context.view_layer.objects.active = parts[0]
    for obj in parts:
        mesh = bmesh.new()
        mesh.from_mesh(obj.data)
        bmesh.ops.remove_doubles(mesh, verts=mesh.verts, dist=1e-6)
        bmesh.ops.triangulate(mesh, faces=mesh.faces)
        for face in mesh.faces:
            face.smooth = True
        for edge in mesh.edges:
            edge.smooth = len(edge.link_faces) == 2 and edge.calc_face_angle(0) < radians(38)
        mesh.to_mesh(obj.data)
        mesh.free()
    for obj in parts:
        unwrap(obj)
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.uv.select_all(action="SELECT")
    bpy.ops.uv.pack_islands(margin=.0012, rotate=True, shape_method="CONCAVE")
    bpy.ops.object.mode_set(mode="OBJECT")

    images = {}
    for kind, pixels, fill in (("basecolor", size, (.03, .03, .03, 1)), ("normal", size, (.5, .5, 1, 1)),
                               ("rm", size // 2, (1, .6, .2, 1))):
        image = bpy.data.images.new(name + "_" + kind, pixels, pixels, alpha=False)
        image.generated_color = fill
        if kind != "basecolor":
            image.colorspace_settings.name = "Non-Color"
        images[kind] = image
    material = bpy.data.materials.new(name)
    material.use_nodes = True
    nodes, links = material.node_tree.nodes, material.node_tree.links
    shader = nodes["Principled BSDF"]
    targets = {}
    for kind, image in images.items():
        targets[kind] = nodes.new("ShaderNodeTexImage")
        targets[kind].image = image
    links.new(targets["basecolor"].outputs["Color"], shader.inputs["Base Color"])
    channels = nodes.new("ShaderNodeSeparateColor")
    links.new(targets["rm"].outputs["Color"], channels.inputs["Color"])
    links.new(channels.outputs["Green"], shader.inputs["Roughness"])
    links.new(channels.outputs["Blue"], shader.inputs["Metallic"])
    bump = nodes.new("ShaderNodeNormalMap")
    links.new(targets["normal"].outputs["Color"], bump.inputs["Color"])
    links.new(bump.outputs["Normal"], shader.inputs["Normal"])
    for obj in parts:
        obj.data.materials.clear()
        obj.data.materials.append(material)

    # The source's own maps, found by the suffix Tripo gives them.
    tree = source.data.materials[0].node_tree
    maps = {kind: next(n for n in tree.nodes if n.type == "TEX_IMAGE" and n.image.name.endswith(kind))
            for kind in images}
    output = next(n for n in tree.nodes if n.type == "OUTPUT_MATERIAL")
    surface = output.inputs["Surface"].links[0].from_socket
    glow = tree.nodes.new("ShaderNodeEmission")

    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = 1
    settings = scene.render.bake
    settings.use_selected_to_active = True
    settings.use_clear = False
    settings.cage_extrusion = cage
    settings.max_ray_distance = cage * 3
    settings.margin = 12
    for kind in ("basecolor", "rm", "normal"):
        if kind == "normal":
            tree.links.new(surface, output.inputs["Surface"])
        else:
            tree.links.new(maps[kind].outputs["Color"], glow.inputs["Color"])
            tree.links.new(glow.outputs["Emission"], output.inputs["Surface"])
        nodes.active = targets[kind]
        for obj in parts:
            for other in bpy.data.objects:
                other.select_set(other in (obj, source))
            bpy.context.view_layer.objects.active = obj
            bpy.ops.object.bake(type="NORMAL" if kind == "normal" else "EMIT")
    print(name, "islands baked", [(o.name, len(o.data.polygons)) for o in parts])
    bpy.data.objects.remove(source)


def split(obj, name, planes):
    """Move the geometry inside all `planes` (point, outward normal) to a new object, closing cuts."""
    part = obj.copy()
    part.data = obj.data.copy()
    part.name = name
    bpy.context.collection.objects.link(part)
    for target, keep_inside in ((part, True), (obj, False)):
        mesh = bmesh.new()
        mesh.from_mesh(target.data)
        for point, normal in planes:
            geometry = mesh.verts[:] + mesh.edges[:] + mesh.faces[:]
            bmesh.ops.bisect_plane(mesh, geom=geometry, plane_co=point, plane_no=normal)
        inside = [f for f in mesh.faces if all(
            (f.calc_center_median() - Vector(p)).dot(Vector(n)) < 0 for p, n in planes)]
        chosen = set(inside)
        bmesh.ops.delete(mesh, geom=[f for f in mesh.faces if (f in chosen) != keep_inside], context="FACES")
        # Close only the fresh cut; small open seams of the source stay as they are.
        rim = [e for e in mesh.edges if e.is_boundary and any(
            all(abs((v.co - Vector(p)).dot(Vector(n))) < 1e-5 for v in e.verts) for p, n in planes)]
        bmesh.ops.holes_fill(mesh, edges=rim, sides=0)
        mesh.to_mesh(target.data)
        mesh.free()
    return part


def place(objects, matrix):
    for obj in objects:
        obj.data.transform(matrix)
        if matrix.determinant() < 0:
            obj.data.flip_normals()


def export(name, objects, quality=86, tangents=True):
    for obj in objects:
        low = [min(v.co[i] for v in obj.data.vertices) for i in range(3)]
        high = [max(v.co[i] for v in obj.data.vertices) for i in range(3)]
        print(name, obj.name, len(obj.data.polygons), [round(v, 3) for v in low], [round(v, 3) for v in high])
    path = ROOT / "web/models" / (name + ".glb")
    bpy.ops.export_scene.gltf(filepath=str(path), export_format="GLB", export_image_format="JPEG",
                              export_image_quality=quality, export_tangents=tangents)
    copyfile(path, ROOT / "godot/models" / path.name)


def marker(name, at, rotation=(0, 0, 0)):
    """Empty that tells the clients where an arm from arms.glb attaches."""
    empty = bpy.data.objects.new(name, None)
    empty.location = at
    empty.rotation_euler = [radians(v) for v in rotation]
    bpy.context.collection.objects.link(empty)
    return empty


def rifle():
    source = load("rifle_hd")
    gun = reduce(source, 46000)
    # The magazine below the slanted lip of its well and ahead of the trigger guard.
    magazine = split(gun, "magazine", [((0, 0, .235), (.25, 0, 1)), ((.084, 0, .215), (1, 0, -.172))])
    # The source's muzzle points to -X. The sight window goes where the aiming pose looks.
    scale = .857
    to_gun = (Matrix.Rotation(radians(-90), 4, "Z") @ Matrix.Scale(scale, 4)
              @ Matrix.Translation((-.06 - .087 / scale, 0, -.478 + .132 / scale)))
    place([source, gun, magazine], to_gun)
    bake(source, [gun, magazine], "rifle")
    # Shooting hand on the pistol grip; support hand cups the handguard from below, its elbow
    # turned out so the sleeve clears the magazine.
    marker("handR", (0, -.086, -.135), (-20, 0, 0))
    marker("handL", (-.004, .31, -.052), (-10, 0, -28))
    export("rifle", [gun, magazine])


def pistol():
    source = load("pistol_hd")
    gun = reduce(source, 26000)
    # Slide above the frame rails and ahead of the hammer; the base plate under the grip.
    slide = split(gun, "slide", [((0, 0, .555), (0, 0, -1)), ((0, .305, .58), (0, .96, -.28))])
    magazine = split(gun, "magazine", [((0, 0, .072), (0, 0, 1)), ((0, .405, 0), (0, 1, 0))])
    # The source's muzzle points to -Y: turn it, then put the sights and the muzzle where the
    # game's aiming pose expects them.
    scale = .21
    to_gun = (Matrix.Rotation(radians(180), 4, "Z") @ Matrix.Scale(scale, 4)
              @ Matrix.Translation((0, .49 - .143 / scale, -.705 + .061 / scale)))
    place([source, gun, slide, magazine], to_gun)
    bake(source, [gun, slide, magazine], "pistol", cage=.0007)
    marker("handR", (0, -.03, -.047), (-8, 0, 0))
    marker("handL", (-.012, -.014, -.063), (-8, 0, 0))
    export("pistol", [gun, slide, magazine])


def arms():
    """One Tripo arm gripping a rod -> a right and a mirrored left arm, origin inside the fist."""
    arm = load("arm2")
    arm.name = "armR"
    # Rod axis to the origin, hand toward +Y (the source points to -Y).
    arm.data.transform(Matrix.Scale(.27, 4) @ Matrix.Rotation(radians(180), 4, "Z")
                       @ Matrix.Translation((.049, .369, -.375)))
    # Remove the rod where it leaves the fist; the weapon's grip takes its place.
    mesh = bmesh.new()
    mesh.from_mesh(arm.data)
    rod = [v for v in mesh.verts if v.co.xy.length < .0085 and not -.047 < v.co.z < .042]
    bmesh.ops.delete(mesh, geom=rod, context="VERTS")
    mesh.to_mesh(arm.data)
    mesh.free()
    # Lengthen the sleeve so its end stays off screen, and bend the wrist: elbow down and out.
    wrist = Vector((0, -.062, 0))
    for vertex in arm.data.vertices:
        co = vertex.co
        if co.y < -.1:
            co.y = -.1 + (co.y + .1) * 1.9
        bend = min(max((wrist.y - co.y) / .05, 0), 1)
        bend = bend * bend * (3 - 2 * bend)
        turn = Matrix.Rotation(radians(16 * bend), 3, "Z") @ Matrix.Rotation(radians(46 * bend), 3, "X")
        vertex.co = wrist + turn @ (co - wrist)
    modifier = arm.modifiers.new("reduce", "DECIMATE")
    modifier.ratio = .7
    bpy.context.view_layer.objects.active = arm
    bpy.ops.object.modifier_apply(modifier="reduce")
    left = arm.copy()
    left.data = arm.data.copy()
    left.name = "armL"
    bpy.context.collection.objects.link(left)
    left.data.transform(Matrix.Scale(-1, 4, (1, 0, 0)))
    left.data.flip_normals()
    for image in bpy.data.images:
        if image.name.endswith("_rm") and image.size[0] > 1024:
            image.scale(1024, 1024)
    export("arms", [arm, left], quality=78, tangents=False)


if __name__ == "__main__":
    if not bpy.app.background:
        raise RuntimeError("Run in a separate background Blender process")
    only = sys.argv[sys.argv.index("--") + 2:]
    for build in (rifle, pistol, arms):
        if not only or build.__name__ in only:
            build()
