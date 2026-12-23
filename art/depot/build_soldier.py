"""Pose the rigged Tripo soldier with its rifle and reduce the skeleton to what the game animates.

  blender --background --python art/depot/build_soldier.py -- <folder with the decoded Tripo GLBs>

Run build_weapons.py first (the rifle comes from web/models/rifle.glb). Body and clothes are
Tripo's; this script only poses them, so the rest pose is already "weapon shouldered".
Output: origin at the body center (feet at y -0.9), facing -Z, bones hips, upper, thigh/shin/foot.
Every bone's rest orientation is the identity, so clients can set plain X rotations.
"""
import sys
from math import radians
from pathlib import Path
from shutil import copyfile

import bpy
from mathutils import Matrix, Vector

ROOT = Path(__file__).resolve().parents[2]
SOURCE = Path(sys.argv[sys.argv.index("--") + 1])
SCALE = 1.76
FEET = -0.9
RIFLE_SCALE = 0.92
RIFLE_AT = Vector((0.095, 0.30, 0.53))


class Poser:
    def __init__(self, rig):
        self.rig = rig
        self.rest = {b.name: b.matrix_local.to_3x3() for b in rig.data.bones}

    def bone(self, name):
        return self.rig.pose.bones["mixamorig:" + name]

    def turn(self, name, axis, degrees):
        bone = self.bone(name)
        head = bone.head.copy()
        rotation = Matrix.Rotation(radians(degrees), 4, Vector(axis))
        bone.matrix = Matrix.Translation(head) @ rotation @ Matrix.Translation(-head) @ bone.matrix
        bpy.context.view_layer.update()

    def aim(self, name, target):
        bone = self.bone(name)
        head = bone.head.copy()
        rotation = (bone.tail - head).rotation_difference(Vector(target) - head).to_matrix().to_4x4()
        bone.matrix = Matrix.Translation(head) @ rotation @ Matrix.Translation(-head) @ bone.matrix
        bpy.context.view_layer.update()

    def carried(self, name, rest_vector):
        """Where a direction of the rest pose points now, carried along by the bone."""
        bone = self.bone(name)
        return bone.matrix.to_3x3().normalized() @ self.rest[bone.name].inverted() @ Vector(rest_vector)

    def limb(self, upper, lower, target, pole):
        """Two-bone reach: the middle joint bends toward `pole`."""
        a, b = self.bone(upper).length, (self.bone(lower).tail - self.bone(lower).head).length
        start = self.bone(upper).head.copy()
        reach = Vector(target) - start
        distance = min(reach.length, (a + b) * .995)
        along = reach.normalized()
        bend = (Vector(pole) - along * Vector(pole).dot(along)).normalized()
        x = (a * a - b * b + distance * distance) / (2 * distance)
        self.aim(upper, start + along * x + bend * max(a * a - x * x, 0) ** .5)
        self.aim(lower, start + along * distance)
        print(upper, "reach", round(reach.length, 3), "of", round(a + b, 3))

    def palm(self, side, normal):
        """Roll the hand so its palm faces `normal`; the forearm takes half of the twist."""
        for name, share in (("ForeArm", .5), ("Hand", 1)):
            bone = self.bone(side + name)
            axis = (bone.tail - bone.head).normalized()
            now, want = self.carried(side + name, (0, 0, -1)), Vector(normal)
            now, want = (now - axis * now.dot(axis)).normalized(), (want - axis * want.dot(axis)).normalized()
            angle = now.angle(want) * (1 if now.cross(want).dot(axis) > 0 else -1)
            self.turn(side + name, axis, angle * 57.29578 * share)

    def grip(self, side, degrees, thumb):
        sign = -1 if side == "Left" else 1
        for finger in ("Index", "Middle", "Ring", "Pinky"):
            for joint in (1, 2, 3):
                name = f"{side}Hand{finger}{joint}"
                self.turn(name, self.carried(name, Vector((sign, 0, 0)).cross(Vector((0, 0, -1)))), degrees)
        for joint in (1, 2, 3):
            name = f"{side}HandThumb{joint}"
            self.turn(name, self.carried(name, (0, sign, 0)), thumb)


def load_soldier():
    bpy.ops.import_scene.gltf(filepath=str(SOURCE / "soldier_rig.glb"))
    rig = next(o for o in bpy.data.objects if o.type == "ARMATURE")
    body = next(o for o in bpy.data.objects if o.type == "MESH" and o.parent == rig)
    for other in [o for o in bpy.data.objects if o not in (rig, body)]:
        bpy.data.objects.remove(other)
    # Tripo faces +X with Z up; the game's forward (-Z in glTF) is Blender's +Y.
    fit = Matrix.Translation((0, 0, FEET)) @ Matrix.Scale(SCALE, 4) @ Matrix.Rotation(radians(90), 4, "Z")
    for obj in (body, rig):
        obj.data.transform(fit @ obj.matrix_world)
    for obj in (rig, body):
        obj.matrix_parent_inverse = Matrix.Identity(4)
        obj.matrix_world = Matrix.Identity(4)
    bpy.context.view_layer.update()
    return rig, body


def pose(rig):
    p = Poser(rig)
    for side, sx in (("Left", -1), ("Right", 1)):
        p.limb(side + "UpLeg", side + "Leg", (sx * .115, -.02 + sx * -.03, FEET + .115), (sx * .12, 1, 0))
        foot = p.bone(side + "Foot")
        p.aim(side + "Foot", foot.head + Vector((sx * .02, .12, -.076)))
    # Bladed stance: the support shoulder leads, the spine leans into the weapon.
    for name in ("Spine", "Spine1", "Spine2"):
        p.turn(name, (0, 0, 1), -11)
        p.turn(name, (1, 0, 0), -3)
    p.turn("Neck", (0, 0, 1), 14)
    p.turn("Head", (0, 0, 1), 16)
    p.turn("Head", (0, 1, 0), 8)
    p.turn("LeftShoulder", (0, 0, 1), -14)
    grip = RIFLE_AT + RIFLE_SCALE * Vector((0, -.098, -.115))
    guard = RIFLE_AT + RIFLE_SCALE * Vector((0, .25, -.03))
    p.limb("RightArm", "RightForeArm", grip + Vector((.035, -.085, -.005)), (.55, -.2, -1))
    p.limb("LeftArm", "LeftForeArm", guard + Vector((-.045, -.085, -.06)), (-.35, 0, -1))
    p.aim("RightHand", grip + Vector((.03, .02, .01)))
    p.aim("LeftHand", guard + Vector((-.02, .02, -.035)))
    p.palm("Right", (-1, 0, 0))
    p.palm("Left", (.5, 0, 1))
    p.grip("Right", 52, 18)
    p.grip("Left", 42, 12)


def bake(rig, body):
    """Make the pose the rest pose: apply the deformation, then drop the 65-bone rig."""
    joints = {n: rig.pose.bones["mixamorig:" + n].head.copy() for n in (
        "LeftUpLeg", "LeftLeg", "LeftFoot", "RightUpLeg", "RightLeg", "RightFoot", "Spine1")}
    bpy.context.view_layer.objects.active = body
    for modifier in [m.name for m in body.modifiers]:
        bpy.ops.object.modifier_apply(modifier=modifier)
    body.parent = None
    body.matrix_world = Matrix.Identity(4)
    bpy.data.objects.remove(rig)
    return joints


def skeleton(joints):
    data = bpy.data.armatures.new("soldier")
    rig = bpy.data.objects.new("soldier", data)
    bpy.context.collection.objects.link(rig)
    bpy.context.view_layer.objects.active = rig
    bpy.ops.object.mode_set(mode="EDIT")
    def add(name, head, parent=None):
        bone = data.edit_bones.new(name)
        # Straight up with no roll becomes an identity rotation in glTF.
        bone.head, bone.tail, bone.roll = head, Vector(head) + Vector((0, 0, .1)), 0
        bone.parent = parent
        return bone
    hips = add("hips", (0, 0, 0))
    add("upper", (0, joints["Spine1"].y, .25), hips)
    for side, short in (("Left", "L"), ("Right", "R")):
        thigh = add("thigh" + short, joints[side + "UpLeg"], hips)
        shin = add("shin" + short, joints[side + "Leg"], thigh)
        add("foot" + short, joints[side + "Foot"], shin)
    bpy.ops.object.mode_set(mode="OBJECT")
    return rig


def target_weights(name):
    """Which game bones a Mixamo bone's weight goes to."""
    name = name.split(":")[-1]
    for side, short in (("Left", "L"), ("Right", "R")):
        if name == side + "UpLeg":
            return {"thigh" + short: 1}
        if name == side + "Leg":
            return {"shin" + short: 1}
        if name.startswith((side + "Foot", side + "Toe")):
            return {"foot" + short: 1}
    return {"Hips": {"hips": 1}, "Spine": {"hips": .65, "upper": .35}, "Spine1": {"upper": .8, "hips": .2}}.get(
        name, {"upper": 1})


def reskin(obj, rig):
    old = {g.index: target_weights(g.name) for g in obj.vertex_groups}
    weights = []
    for vertex in obj.data.vertices:
        total = {}
        for g in vertex.groups:
            for bone, share in old[g.group].items():
                total[bone] = total.get(bone, 0) + g.weight * share
        weights.append(total or {"upper": 1})
    obj.vertex_groups.clear()
    bind(obj, rig, weights)


def bind(obj, rig, weights):
    groups = {b.name: obj.vertex_groups.new(name=b.name) for b in rig.data.bones}
    for index, total in enumerate(weights):
        amount = sum(total.values())
        for bone, weight in total.items():
            groups[bone].add([index], weight / amount, "REPLACE")
    obj.parent = rig
    obj.modifiers.new("rig", "ARMATURE").object = rig


def bands(body, zones):
    """Player-color bands: a copy of the sleeve surface inside each zone, lifted 4 mm off it."""
    band = body.copy()
    band.data = body.data.copy()
    band.name = band.data.name = "band"
    bpy.context.collection.objects.link(band)
    import bmesh
    mesh = bmesh.new()
    mesh.from_mesh(band.data)
    for center, axis, _, half in zones:
        for side in (-half, half):
            near = [f for f in mesh.faces if (f.calc_center_median() - center).length < .16]
            geometry = near + list({e for f in near for e in f.edges}) + list({v for f in near for v in f.verts})
            bmesh.ops.bisect_plane(mesh, geom=geometry, plane_co=center + axis * side, plane_no=axis)
    def inside(face):
        for center, axis, radius, half in zones:
            offset = face.calc_center_median() - center
            if abs(offset.dot(axis)) < half and (offset - axis * offset.dot(axis)).length < radius:
                return True
        return False
    bmesh.ops.delete(mesh, geom=[f for f in mesh.faces if not inside(f)], context="FACES")
    mesh.normal_update()
    for vertex in mesh.verts:
        vertex.co += vertex.normal * .004
    mesh.to_mesh(band.data)
    mesh.free()
    material = bpy.data.materials.new("band")
    band.data.materials.clear()
    band.data.materials.append(material)
    return band


def rifle():
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=str(ROOT / "web/models/rifle.glb"))
    parts = [o for o in bpy.data.objects if o not in before and o.type == "MESH"]
    bpy.ops.object.select_all(action="DESELECT")
    for part in parts:
        part.select_set(True)
    gun = bpy.context.view_layer.objects.active = parts[0]
    bpy.ops.object.join()
    gun.name = gun.data.name = "gun"
    reduce = gun.modifiers.new("reduce", "DECIMATE")
    reduce.ratio = 6000 / len(gun.data.polygons)
    bpy.ops.object.modifier_apply(modifier="reduce")
    gun.data.transform(Matrix.Translation(RIFLE_AT) @ Matrix.Scale(RIFLE_SCALE, 4) @ gun.matrix_world)
    gun.matrix_world = Matrix.Identity(4)
    for node in gun.data.materials[0].node_tree.nodes:
        if node.type == "TEX_IMAGE" and node.image.size[0] > 512:
            node.image.scale(512, 512)
    return gun


def main():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    rig, body = load_soldier()
    pose(rig)
    arm = {s: (rig.pose.bones[f"mixamorig:{s}Arm"].head.copy(), rig.pose.bones[f"mixamorig:{s}Arm"].tail.copy())
           for s in ("Left", "Right")}
    joints = bake(rig, body)
    body.name = body.data.name = "body"
    zones = [(a.lerp(b, .62), (b - a).normalized(), .085, .022) for a, b in arm.values()]
    band = bands(body, zones)
    game_rig = skeleton(joints)
    reskin(body, game_rig)
    reskin(band, game_rig)
    gun = rifle()
    bind(gun, game_rig, [{"upper": 1}] * len(gun.data.vertices))
    for obj in (body, band, gun):
        print("soldier", obj.name, len(obj.data.polygons), [round(v, 3) for v in obj.dimensions])
    path = ROOT / "web/models/soldier.glb"
    # Half-size secondary maps: the difference does not show, the download is much smaller.
    for image in bpy.data.images:
        if image.name.endswith(("_rm", "_normal")) and image.size[0] > 1024:
            image.scale(1024, 1024)
    bpy.ops.export_scene.gltf(filepath=str(path), export_format="GLB", export_image_format="JPEG",
                              export_image_quality=78, export_animations=False)
    copyfile(path, ROOT / "godot/models/soldier.glb")


if __name__ == "__main__":
    if not bpy.app.background:
        raise RuntimeError("Run in a separate background Blender process")
    main()
