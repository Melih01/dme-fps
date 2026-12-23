"""Hand-modelled carbine for the first-person view, built from measured parts.

`build()` creates two objects, `body` and `magazine`, in the gun's space (meters, muzzle toward
+Y, Z up, the sight window where the aiming pose looks) and returns them with the hand markers.
It runs inside Blender. `finish_weapons.py` calls it in a background process, and it can be
executed in an open Blender to look at the model.

Dimensions follow an AR-15 pattern carbine with a 10.5 inch barrel. Coordinates in the part
functions are relative to the bore axis (b = height above it) and the front face of the receiver
(y = 0); `SHIFT` moves the result into the gun's space.
"""
from math import cos, pi, radians, sin

import bmesh
import bpy
from mathutils import Matrix, Vector

MATERIALS = ("aluminium", "steel", "polymer", "tan", "grip")
SHIFT = Vector((0, .117, .064))
SIGHT = (-.030, .0685)       # y, b of the sight window's center
GRIP = (-.196, -.098)        # y, b of the middle of the pistol grip


class Parts:
    """Collects finished part meshes into one mesh with a material slot per `MATERIALS` entry."""

    def __init__(self, name):
        self.name = name
        self.mesh = bmesh.new()
        self.scratch = []

    def add(self, mesh, material, bevel=.0006, segments=2, cutters=()):
        """Take ownership of bmesh `mesh`: cut, bevel its hard edges and append it."""
        bmesh.ops.recalc_face_normals(mesh, faces=mesh.faces)
        data = bpy.data.meshes.new("part")
        mesh.to_mesh(data)
        mesh.free()
        obj = bpy.data.objects.new("part", data)
        bpy.context.scene.collection.objects.link(obj)
        holders = []
        for cutter in cutters:
            bmesh.ops.recalc_face_normals(cutter, faces=cutter.faces)
            cut = bpy.data.meshes.new("cutter")
            cutter.to_mesh(cut)
            cutter.free()
            holder = bpy.data.objects.new("cutter", cut)
            bpy.context.scene.collection.objects.link(holder)
            holders.append(holder)
            modifier = obj.modifiers.new("cut", "BOOLEAN")
            modifier.object = holder
            modifier.solver = "EXACT"
        if bevel:
            modifier = obj.modifiers.new("bevel", "BEVEL")
            modifier.width = bevel
            modifier.segments = segments
            if material in ("steel", "aluminium") and "wear" in MATERIALS:
                for name in MATERIALS:
                    data.materials.append(bpy.data.materials[name])
                modifier.material = MATERIALS.index("wear")
            modifier.limit_method = "ANGLE"
            modifier.angle_limit = radians(32)
        result = bpy.data.meshes.new_from_object(obj.evaluated_get(bpy.context.evaluated_depsgraph_get()))
        index = MATERIALS.index(material)
        part = bmesh.new()
        part.from_mesh(result)
        for face in part.faces:
            if not face.material_index:
                face.material_index = index
        merged = bpy.data.meshes.new("merged")
        self.mesh.to_mesh(merged)
        part.to_mesh(result)
        part.free()
        self.mesh.free()
        self.mesh = bmesh.new()
        self.mesh.from_mesh(merged)
        self.mesh.from_mesh(result)
        for block in (result, merged, data, *[h.data for h in holders]):
            self.scratch.append(block)
        for item in (obj, *holders):
            bpy.data.objects.remove(item)

    def finish(self, materials):
        for vertex in self.mesh.verts:
            vertex.co += SHIFT
        bmesh.ops.triangulate(self.mesh, faces=self.mesh.faces)
        data = bpy.data.meshes.new(self.name)
        self.mesh.to_mesh(data)
        self.mesh.free()
        for block in self.scratch:
            bpy.data.meshes.remove(block)
        for material in materials:
            data.materials.append(material)
        obj = bpy.data.objects.new(self.name, data)
        bpy.context.scene.collection.objects.link(obj)
        return obj


def side(points, half, x=0):
    """Outline in (y, b), extruded across the gun from x - half to x + half."""
    mesh = bmesh.new()
    face = mesh.faces.new([mesh.verts.new((x - half, y, b)) for y, b in points])
    top = bmesh.ops.extrude_face_region(mesh, geom=[face])["geom"]
    bmesh.ops.translate(mesh, verts=[v for v in top if isinstance(v, bmesh.types.BMVert)], vec=(half * 2, 0, 0))
    return mesh


def section(points, y0, y1):
    """Cross-section in (x, b), extruded along the gun from y0 to y1."""
    mesh = bmesh.new()
    face = mesh.faces.new([mesh.verts.new((x, y0, b)) for x, b in points])
    top = bmesh.ops.extrude_face_region(mesh, geom=[face])["geom"]
    bmesh.ops.translate(mesh, verts=[v for v in top if isinstance(v, bmesh.types.BMVert)], vec=(0, y1 - y0, 0))
    return mesh


def box(x, y, b):
    return section([(x[0], b[0]), (x[1], b[0]), (x[1], b[1]), (x[0], b[1])], y[0], y[1])


def tube(radius, start, end, segments=32):
    """Closed cylinder between two points (x, y, b)."""
    start, end = Vector(start), Vector(end)
    mesh = bmesh.new()
    bmesh.ops.create_cone(mesh, cap_ends=True, segments=segments, radius1=radius, radius2=radius,
                          depth=(end - start).length)
    turn = (end - start).to_track_quat("Z", "Y").to_matrix().to_4x4()
    bmesh.ops.transform(mesh, matrix=Matrix.Translation((start + end) / 2) @ turn, verts=mesh.verts)
    return mesh


def octagon(half, low, high, corner):
    """Cross-section in (x, b): a rectangle with cut corners."""
    return [(-half + corner, high), (half - corner, high), (half, high - corner), (half, low + corner),
            (half - corner, low), (-half + corner, low), (-half, low + corner), (-half, high - corner)]


def join(*meshes):
    """Several bmeshes as one (for a cutter made of many pieces)."""
    target = bmesh.new()
    for mesh in meshes:
        data = bpy.data.meshes.new("piece")
        mesh.to_mesh(data)
        mesh.free()
        target.from_mesh(data)
        bpy.data.meshes.remove(data)
    return target


def receiver(parts):
    # Upper: flat sides, shoulders up to the rail.
    upper = [(-.0165, -.012), (.0165, -.012), (.0165, .013), (.0125, .0225), (-.0125, .0225), (-.0165, .013)]
    port = box((.0155, .03), (-.118, -.048), (-.006, .011))
    parts.add(section(upper, -.2005, 0), "aluminium", .0009, cutters=[port])
    parts.add(tube(.0172, (0, 0, 0), (0, .007, 0)), "steel", .0005)
    # Lower with the buffer tower at the rear.
    lower = [(-.005, -.012), (-.005, -.050), (-.080, -.046), (-.150, -.046), (-.155, -.050), (-.192, -.050),
             (-.203, -.036), (-.217, -.030), (-.217, .019), (-.2005, .019), (-.2005, -.012)]
    parts.add(side(lower, .0118), "aluminium", .0009)
    well = [(-.005, -.014), (-.003, -.081), (-.076, -.073), (-.080, -.050), (-.080, -.014)]
    opening = box((-.012, .012), (-.0715, -.0065), (-.2, -.040))
    parts.add(side(well, .0142), "aluminium", .0011, cutters=[opening])
    parts.add(tube(.0195, (0, -.217, 0), (0, -.2005, 0)), "aluminium", .0007)
    # Trigger and guard.
    guard = [(-.074, -.062), (-.074, -.073), (-.087, -.077), (-.144, -.074),
             (-.171, -.061), (-.171, -.049), (-.160, -.049), (-.158, -.060),
             (-.142, -.069), (-.089, -.072), (-.079, -.069), (-.079, -.062)]
    parts.add(side(guard, .006), "aluminium", .00075)
    trigger = [(-.113, -.045), (-.106, -.045), (-.108, -.055), (-.112, -.0635), (-.1155, -.064), (-.114, -.055)]
    parts.add(side(trigger, .003), "steel", .0008)
    # Charging handle.
    parts.add(box((-.0045, .0045), (-.2045, -.19), (.0135, .0215)), "aluminium", .0005)
    parts.add(box((-.022, .022), (-.2135, -.2045), (.0118, .0222)), "aluminium", .0012)
    parts.add(box((-.0245, -.016), (-.2115, -.198), (.014, .020)), "steel", .0006)
    # Right side: brass deflector, forward assist, port hinge, magazine release.
    parts.add(side([(-.142, -.004), (-.122, -.004), (-.122, .012), (-.134, .012)], .0028, .0178), "aluminium", .0007)
    parts.add(tube(.0072, (.014, -.158, .003), (.0215, -.176, .003)), "aluminium", .0006)
    parts.add(tube(.0052, (.0215, -.176, .003), (.026, -.187, .003)), "steel", .0006)
    parts.add(tube(.0017, (.0168, -.118, -.009), (.0168, -.048, -.009), 12), "steel", 0)
    parts.add(box((.0165, .0182), (-.116, -.050), (-.0085, .0085)), "aluminium", .0004)
    parts.add(tube(.0046, (.0118, -.087, -.027), (.0152, -.087, -.027), 20), "steel", .0005)
    parts.add(box((.0118, .0142), (-.097, -.078), (-.0335, -.0205)), "aluminium", .0005)
    # Left side: bolt catch, selector, magazine catch.
    parts.add(box((-.0158, -.0118), (-.066, -.053), (-.038, -.013)), "steel", .0006)
    parts.add(box((-.0182, -.0142), (-.070, -.049), (-.0225, -.0115)), "steel", .0009)
    parts.add(tube(.0056, (-.0118, -.158, -.027), (-.0148, -.158, -.027), 24), "steel", .0005)
    parts.add(box((-.0168, -.0146), (-.160, -.136), (-.0297, -.0243)), "steel", .0007)
    parts.add(box((-.0150, -.0142), (-.094, -.072), (-.031, -.0245)), "steel", .0003)
    # Pins through the lower, both sides.
    for y, b, radius in ((-.013, -.022, .0032), (-.192, -.021, .0032), (-.118, -.026, .0021), (-.141, -.020, .0021)):
        parts.add(tube(radius, (-.0126, y, b), (.0126, y, b), 16), "steel", .0003)


def rail(parts, start, end):
    """Accessory rail: a base strip and dovetailed teeth at the standard 10 mm pitch."""
    parts.add(box((-.0078, .0078), (start, end), (.0220, .0265)), "aluminium", .0003)
    tooth = [(-.0106, .0300), (.0106, .0300), (.0106, .0283), (.0078, .0262), (-.0078, .0262), (-.0106, .0283)]
    pieces = []
    y = start + .002
    while y + .0048 <= end:
        pieces.append(section(tooth, y, y + .0048))
        y += .010
    parts.add(join(*pieces), "aluminium", .0003, 1)


def barrel(parts):
    parts.add(tube(.0092, (0, .005, 0), (0, .292, 0)), "steel", .0004)
    parts.add(tube(.0125, (0, .180, 0), (0, .206, 0)), "steel", .0006)
    # Muzzle brake with three ports a side and a crush washer behind it.
    ports = [box((-.03, .03), (y, y + .0045), (-.0035, .0035)) for y in (.312, .3215, .331)]
    bore = tube(.0042, (0, .30, 0), (0, .36, 0), 20)
    parts.add(tube(.0112, (0, .292, 0), (0, .346, 0)), "steel", .0008, cutters=[join(*ports), bore])
    parts.add(tube(.0122, (0, .2885, 0), (0, .2925, 0)), "steel", .0004)


def handguard(parts):
    shell = octagon(.0205, -.0285, .0225, .012)
    slots = []
    for index in range(5):
        y = .030 + index * .041
        slots.append(box((-.05, .05), (y, y + .031), (-.0065, .0005)))
        slots.append(box((-.0035, .0035), (y, y + .031), (-.05, -.01)))
        for angle in (45, -45):
            cutter = box((-.0035, .0035), (y, y + .031), (-.05, .05))
            turn = Matrix.Translation((0, 0, -.003)) @ Matrix.Rotation(radians(angle), 4, "Y") @ Matrix.Translation((0, 0, .003))
            bmesh.ops.transform(cutter, matrix=turn, verts=cutter.verts)
            slots.append(cutter)
    inside = tube(.0162, (0, -.01, -.003), (0, .26, -.003))
    parts.add(section(shell, .008, .246), "aluminium", .0008, cutters=[inside, join(*slots)])
    parts.add(section(octagon(.0212, -.0292, .0225, .0124), .006, .016), "aluminium", .0006)
    for y in (.011,):
        for x in (-.0213, .0213):
            parts.add(tube(.0026, (x - .0008, y, -.016), (x + .0008, y, -.016), 12), "steel", .0002)
            parts.add(tube(.0026, (x - .0008, y, .006), (x + .0008, y, .006), 12), "steel", .0002)


def stock(parts):
    parts.add(tube(.0148, (0, -.405, 0), (0, -.217, 0)), "aluminium", .0006)
    parts.add(tube(.0188, (0, -.233, 0), (0, -.2215, 0), 24), "steel", .0007)
    parts.add(box((-.0195, .0195), (-.2215, -.2185), (-.031, .0205)), "steel", .0008)
    body = [(-.262, .015), (-.445, .015), (-.452, .011), (-.452, -.088), (-.445, -.095), (-.424, -.095),
            (-.300, -.031), (-.262, -.024)]
    window = side([(-.335, -.024), (-.428, -.024), (-.428, -.073)], .05)
    parts.add(side(body, .0205), "tan", .0028, 3, cutters=[window])
    parts.add(section(octagon(.0215, .002, .024, .008), -.438, -.266), "grip", .0018, 3)
    # Thin overmould with rounded shoulders and a seam along the cheek rest.
    pad = [(-.015, .021), (-.012, .025), (.012, .025), (.015, .021)]
    parts.add(section(pad, -.423, -.311), "grip", .00085, 3)
    # Recessed fasteners and a narrow moulding line below the cheek pad.
    for sign in (-1, 1):
        for y in (-.283, -.418):
            parts.add(tube(.0038, (sign*.021, y, .010), (sign*.022, y, .010), 20), "polymer", .00035)
            parts.add(tube(.0023, (sign*.0219, y, .010), (sign*.0223, y, .010), 16), "steel", .00016)
            parts.add(tube(.0012, (sign*.0222, y, .010), (sign*.0224, y, .010), 6), "grip", 0)
    parts.add(box((-.02095,.02095), (-.432,-.272), (.0017,.0032)), "polymer", .0004)
    for i in range(6):
        y = -.27 - i*.006
        parts.add(box((-.012,.012), (y-.0025,y), (.023,.0246)), "grip", .0004)
    parts.add(box((-.007, .007), (-.33, -.285), (-.036, -.027)), "tan", .0012)
    # Rubber butt pad.
    parts.add(side([(-.451, .016), (-.459, .012), (-.459, -.090), (-.451, -.094)], .0195), "grip", .0022, 3)


def grip(parts):
    outline = [(-.150, -.048), (-.190, -.048), (-.200, -.040), (-.207, -.044), (-.201, -.062), (-.236, -.140),
               (-.240, -.151), (-.200, -.151), (-.196, -.140), (-.166, -.076), (-.150, -.062)]
    parts.add(side(outline, .0135), "grip", .0052, 4)


def optic(parts):
    """Open reflex sight: a clamped base and a hooded window on the line of sight."""
    y, b = SIGHT
    parts.add(box((-.017, .017), (y - .034, y + .030), (.0300, .0470)), "aluminium", .0012)
    parts.add(box((-.0185, .0185), (y - .034, y - .020), (.0470, .0505)), "aluminium", .0010)
    opening = section(octagon(.0162, b - .0165, b + .0165, .0040), y - .05, y + .05)
    parts.add(section(octagon(.0205, b - .0215, b + .0220, .0065), y - .020, y + .020), "aluminium", .0011,
              cutters=[opening])
    # Clamp knob, battery cap and the two brightness buttons.
    parts.add(tube(.0068, (-.017, y, .0385), (-.0255, y, .0385), 10), "steel", .0008)
    parts.add(tube(.0062, (.017, y - .014, .0385), (.0215, y - .014, .0385), 24), "aluminium", .0006)
    for x in (-.007, .007):
        parts.add(box((x - .004, x + .004), (y - .0352, y - .034), (.0345, .0425)), "polymer", .0005)


def sights(parts):
    """Folded back-up sights on the rail."""
    for y in (-.196, .205):
        parts.add(box((-.0108, .0108), (y, y + .013), (.0300, .0335)), "steel", .0006)
        parts.add(box((-.0075, .0075), (y + .001, y + .034), (.0300, .0372)), "steel", .0010)
        parts.add(tube(.0024, (-.0118, y + .0065, .0335), (.0118, y + .0065, .0335), 12), "steel", .0003)
        for sign in (-1, 1):
            x = sign * .009
            parts.add(side([(y, .032), (y+.001, .039), (y+.005, .041),
                            (y+.012, .041), (y+.021, .032)], .0018, x), "aluminium", .0005)
            parts.add(tube(.003, (x, y+.007, .036), (sign*.012, y+.007, .036), 20), "steel", .00025)
        parts.add(tube(.0034, (-.009, y+.007, .036), (.009, y+.007, .036), 20), "polymer", .0003)


def magazine():
    parts = Parts("magazine")
    body = [(-.0700, -.035), (-.0695, -.100), (-.0640, -.150), (-.0560, -.196),
            (.0060, -.196), (-.0020, -.150), (-.0075, -.100), (-.0080, -.035)]
    recess = box((-.009,.009),(-.067,-.011),(-.046,-.032))
    parts.add(side(body, .0111), "tan", .001, 3, cutters=[recess])
    parts.add(box((-.0088,.0088),(-.066,-.012),(-.047,-.042)), "grip", .0007)
    for sign in (-1, 1):
        lip = [(sign*x,z) for x,z in ((.011,-.040),(.011,-.034),(.007,-.032),
                                      (.006,-.0335),(.009,-.0355),(.009,-.040))]
        parts.add(section(lip, -.068, -.031), "steel", .00035)
        x = sign*.0043
        z = -.038 if sign == 1 else -.040
        parts.add(tube(.0041,(x,-.065,z),(x,-.026,z),16), "steel", .0004)
        parts.add(tube(.0025,(x,-.026,z),(x,-.014,z),12), "steel", .0015)
    parts.add(box((-.0116,.0116),(-.070,-.008),(-.092,-.087)), "polymer", .00065)
    for y in (-.058, -.038, -.018):
        parts.add(box((-.0115,.0115),(y-.002,y+.002),(-.086,-.048)), "tan", .00038)
    panel = [(-.0655, -.106), (-.0605, -.150), (-.0540, -.186), (.0015, -.186), (-.0050, -.150), (-.0105, -.106)]
    parts.add(side(panel, .0118), "texture" if "texture" in MATERIALS else "grip", .0008)
    for b in (-.121, -.136, -.151, -.166):
        lean = (b + .106) * -.14
        parts.add(box((-.0124, .0124), (-.058 + lean, -.012 + lean), (b - .0022, b + .0022)), "tan", .0006)
    parts.add(side([(-.0600, -.194), (-.0585, -.2045), (.0105, -.2045), (.0095, -.194)], .0126), "grip", .0014, 3)
    return parts


def build(optic_builder=optic):
    materials = [bpy.data.materials.get(name) or bpy.data.materials.new(name) for name in MATERIALS]
    parts = Parts("body")
    receiver(parts)
    rail(parts, -.199, .245)
    barrel(parts)
    handguard(parts)
    stock(parts)
    grip(parts)
    optic_builder(parts)
    sights(parts)
    body = parts.finish(materials)
    loose = magazine().finish(materials)
    y, b = GRIP
    return {"body": body, "magazine": loose,
            "handR": (0, y + SHIFT.y, b + SHIFT.z), "handL": (-.004, .205 + SHIFT.y, -.0285 + SHIFT.z - .032),
            "muzzle": (0, .346 + SHIFT.y, SHIFT.z), "sight": (0, SIGHT[0] + SHIFT.y, SIGHT[1] + SHIFT.z)}
