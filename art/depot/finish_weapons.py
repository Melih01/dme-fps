"""Blender 5.1 background build of the two first-person weapons. No network or source GLBs."""
import sys
from pathlib import Path
from shutil import copyfile

import bpy
import bmesh
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).parent))
import model_rifle as model
from model_rifle import Parts, box, join, octagon, section, side, tube

# Slots shared with model_rifle. The final tile is assigned by the bevel modifier.
model.MATERIALS = (*model.MATERIALS, "ink", "texture", "wear")


def substance_atlas(folder, name):
    """Pack local Designer renders into the gun's two-row PBR atlas."""
    n = 512

    def read(asset, channel):
        path = folder / (asset + "_" + channel + ".png")
        image = bpy.data.images.load(str(path), check_existing=False)
        try:
            # Preserve the authored sRGB bytes for paint and raw data for all other maps.
            image.colorspace_settings.name = "Non-Color"
            if tuple(image.size) != (1024, 1024):
                raise ValueError(f"Expected 1024px Substance render at {path}")
            raw = np.empty(1024*1024*4, dtype=np.float32)
            image.pixels.foreach_get(raw)
            return raw.reshape(n, 2, n, 2, 4).mean(axis=(1, 3))[:, :, :3]
        finally:
            bpy.data.images.remove(image)

    def surface(asset):
        color = read(asset, "basecolor")
        # Neutralise the preset dye while retaining local changes in pigment.
        density = color / np.maximum(.04, color.mean(axis=(0, 1)))
        rough = read(asset, "roughness")[:, :, 0]
        metal = read(asset, "metallic")[:, :, 0]
        normal = read(asset, "normal")[:, :, :2]*2-1
        height = read(asset, "height")[:, :, 0]
        return density, rough-rough.mean(), metal, normal-normal.mean(axis=(0, 1)), height-height.mean()

    anodic = surface("anodized_aluminium")
    scratch = surface("aluminium_scratched")
    steel = surface("sandblasted_steel")
    plastic = surface("plastic_base")
    rubber = surface("used_scratched_rubber")
    grip = surface("plastic_grip")
    maps = np.ones((3, n*2, n*4, 4), dtype=np.float32)

    def tile(index, src, tint, roughness, strength, bump, abrasion=0, edge=False):
        density, variation, metallic, slope, height = src
        # Use the actual oxide breaks and abrasion as masks for bare metal and oil.
        chips = np.clip((scratch[1]-.041)*10 + np.maximum(0, steel[1]-.07)*2, 0, 1)
        wear = np.clip(chips*abrasion, 0, 1)
        color = density * (np.array(tint)/255)
        if abrasion:
            color *= np.clip(1 + (scratch[0]-1)*1.1 + rubber[1][:,:,None]*1.65, .48, 1.6)
            color += wear[:,:,None] * np.array([.36,.365,.36])
            slope = slope + scratch[3]*2.6
            variation = variation + .86*scratch[1] + .72*rubber[1]
        if edge:
            # Exposed edges are interrupted by areas of surviving finish.
            color *= np.clip(.74 + 2.4*rubber[4][:,:,None], .39, 1.28)
        if index in (2, 3):
            color *= np.clip(1 + rubber[4][:,:,None]*1.12 + (grip[0]-1)*1.25, .45, 1.6)
            variation = variation + .98*grip[1] + rubber[1]*.42
            slope = slope + 1.12*grip[3]
        if index == 4:
            # Soft moulded stipple, in surface coordinates so it follows the cheek pad.
            if name == "rifle":
                y, x = np.indices(height.shape, dtype=np.float32)
                u, v = (x+y)*(.105*np.pi), (x-y)*(.105*np.pi)
                dots = ((1+np.cos(u))*(1+np.cos(v))*.25)**2
                dy, dx = np.gradient(dots)
                slope = .28*slope + .48*grip[3] - .92*np.stack([dx,dy], axis=-1)
                color = np.clip(color, .075, .19) * (.78 + .32*dots[:,:,None])
                variation = .45*variation + .09 - .11*dots
                height = height*.25
            else:
                slope = slope + grip[3]
        # Image rows in Blender run upwards. Reconstruct the tangent normal after blending.
        dy, dx = np.gradient(height)
        slope = slope*bump - np.stack([dx,dy], axis=-1)*.55
        normal = np.dstack([slope, np.ones_like(height)])
        normal /= np.linalg.norm(normal, axis=-1, keepdims=True)
        area = maps[:, index//4*n:index//4*n+n, index%4*n:index%4*n+n, :3]
        area[0] = np.clip(color, 0, 1)
        area[1,:,:,1] = np.clip(roughness + strength*variation - .13*wear, .21, .92)
        area[1,:,:,2] = np.clip(metallic*(.77 if index==0 else .94)+.15*wear, 0, 1)
        area[2] = normal*.5+.5

    tile(0, anodic if name=="rifle" else steel, (48,58,68) if name=="rifle" else (62,69,78),
         .43, 1.6, 1.87, .2)
    tile(1, steel, (105,109,114), .34, 1.24, 2.1, .16)
    tile(2, plastic, (44,47,45), .66, 1.43, 2.35)
    tile(3, plastic, (114,95,68), .58, 1.16, 1.86)
    tile(4, rubber, (39,38,36), .68, 1.1, 1.35)
    tile(5, plastic, (223,215,187), .52, .4, .3)
    tile(6, grip, (68,64,55), .66, 1.8, 3.15)
    tile(7, anodic if name=="rifle" else steel, (66,74,83), .4, 1.3, 1.6, .2)
    return maps


def coating(name):
    maps = substance_atlas(SOURCE, name)
    n = maps.shape[1]//2

    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    mat.use_backface_culling = True
    nodes, link = mat.node_tree.nodes, mat.node_tree.links.new
    bsdf = nodes.get("Principled BSDF")
    for k, suffix in enumerate(("paint", "orm", "relief")):
        img = bpy.data.images.new(name+"_"+suffix, n*4, n*2, alpha=False)
        if k:
            img.colorspace_settings.name = "Non-Color"
        img.pixels.foreach_set(maps[k].ravel())
        img.update()
        img.pack()
        tex = nodes.new("ShaderNodeTexImage")
        tex.image = img
        if k == 0:
            link(tex.outputs[0], bsdf.inputs["Base Color"])
        elif k == 1:
            separate = nodes.new("ShaderNodeSeparateColor")
            link(tex.outputs[0], separate.inputs[0])
            link(separate.outputs[1], bsdf.inputs["Roughness"])
            link(separate.outputs[2], bsdf.inputs["Metallic"])
        else:
            normal = nodes.new("ShaderNodeNormalMap")
            link(tex.outputs[0], normal.inputs["Color"])
            link(normal.outputs[0], bsdf.inputs["Normal"])
    return mat


def project(obj, mat):
    # Project each flat island onto its finish tile. Keep coordinates continuous across
    # coplanar triangles and leave a border for mip filtering.
    data = obj.data
    mesh = bmesh.new()
    mesh.from_mesh(data)
    pitch = .102
    for axis in (1, 2):
        direction = Vector((0,0,0))
        direction[axis] = 1
        for step in range(-3, 6):
            bmesh.ops.bisect_plane(mesh, geom=[*mesh.verts, *mesh.edges, *mesh.faces],
                                   plane_co=direction*(step*pitch-.041),
                                   plane_no=direction, dist=.000001)
    bmesh.ops.triangulate(mesh, faces=mesh.faces)
    mesh.normal_update()
    for edge in mesh.edges:
        edge.smooth = edge.calc_face_angle(3.14) < .57
    for face in mesh.faces:
        face.smooth = True
    mesh.to_mesh(data)
    mesh.free()
    # Blender text meshes carry a generated layer. glTF samples the first layer.
    while data.uv_layers:
        data.uv_layers.remove(data.uv_layers[0])
    uv = data.uv_layers.new()
    for face in data.polygons:
        k = face.material_index
        axis = max(range(3), key=lambda i: abs(face.normal[i]))
        u, v = [(1, 2), (0, 2), (1, 0)][axis]
        for loop in face.loop_indices:
            p = data.vertices[data.loops[loop].vertex_index].co
            def coord(i):
                t = (p[i]+.041)/pitch
                return .04 + .92*abs(t%2-1)
            uv.data[loop].uv = ((k%4+coord(u))/4, (k//4+coord(v))/2)
        face.material_index = 0
    data.materials.clear()
    data.materials.append(mat)


SIZE = 2048
# Per finish tile: how much an exposed edge wears, and whether bare metal shows there.
WEAR = ((1, 1), (1, 1), (.55, 0), (.55, 0), (.3, 0), (0, 0), (.45, 0), (1, 1))


def layout(objects):
    """Second UV layer in which every face has its own texels, shared by the gun's parts."""
    for obj in bpy.data.objects:
        obj.select_set(obj in objects)
    bpy.context.view_layer.objects.active = objects[0]
    for obj in objects:
        obj.data.uv_layers.active = obj.data.uv_layers.new(name="unique")
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.uv.smart_project(angle_limit=1.15, island_margin=0, area_weight=0)
    # Reserve more texels for the loose magazine shown close to the reload camera.
    if objects[0].data.materials[0].name == "rifle":
        bpy.ops.object.mode_set(mode="OBJECT")
        for loop in objects[1].data.uv_layers["unique"].data:
            loop.uv *= 1.55
        bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.uv.select_all(action="SELECT")
    bpy.ops.uv.pack_islands(margin=.003, rotate=True, shape_method="CONCAVE")
    bpy.ops.object.mode_set(mode="OBJECT")
    # The packer leaves part of the square empty: grow the layout to its edges.
    layers = [obj.data.uv_layers["unique"].data for obj in objects]
    used = max(max(loop.uv) for layer in layers for loop in layer)
    for layer in layers:
        for loop in layer:
            loop.uv = loop.uv * (.997/used)
    print("layout filled from", round(used, 3))


def capture(objects, mat):
    """Bake what the tiled finish cannot know into the unique layout: the tiles themselves, which
    tile each texel shows, how open the surface is, where its outer edges are, and noise that
    does not repeat along the gun."""
    nodes, link = mat.node_tree.nodes, mat.node_tree.links.new
    tiles = nodes.new("ShaderNodeUVMap")
    tiles.uv_map = "UVMap"
    sources = [n for n in nodes if n.type == "TEX_IMAGE"]
    for node in sources:
        link(tiles.outputs[0], node.inputs[0])
    next(n for n in nodes if n.type == "NORMAL_MAP").uv_map = "UVMap"
    output = next(n for n in nodes if n.type == "OUTPUT_MATERIAL")
    shader = output.inputs[0].links[0].from_socket
    glow = nodes.new("ShaderNodeEmission")
    target = nodes.new("ShaderNodeTexImage")
    nodes.active = target
    # Rounds every edge a little more than its modelled bevel, so edges catch the light.
    rounded = nodes.new("ShaderNodeBevel")
    rounded.samples = 8
    rounded.inputs["Radius"].default_value = .0006
    link(next(n for n in nodes if n.type == "NORMAL_MAP").outputs[0], rounded.inputs["Normal"])
    link(rounded.outputs[0], nodes.get("Principled BSDF").inputs["Normal"])

    def new(kind, *inputs):
        node = nodes.new("ShaderNode" + kind)
        for index, value in enumerate(inputs):
            if hasattr(value, "is_linked"):
                link(value, node.inputs[index])
            elif value is not None:
                node.inputs[index].default_value = value
        return node

    def math(operation, *inputs):
        node = new("Math", *inputs)
        node.operation = operation
        return node.outputs[0]

    def noise(scale, stretch, detail):
        where = new("Mapping")
        where.inputs["Scale"].default_value = stretch
        link(new("NewGeometry").outputs["Position"], where.inputs[0])
        node = new("TexNoise")
        link(where.outputs[0], node.inputs["Vector"])
        node.inputs["Scale"].default_value = scale
        node.inputs["Detail"].default_value = detail
        return node.outputs[0]

    open_air = new("AmbientOcclusion")
    open_air.samples, open_air.only_local = 12, True
    open_air.inputs["Distance"].default_value = .028
    crevice = new("AmbientOcclusion")
    crevice.samples, crevice.only_local = 8, True
    crevice.inputs["Distance"].default_value = .006
    visibility = open_air.outputs["AO"]
    if mat.name == "rifle":
        # Only the fixed housing receives contact shadows from other objects.
        # The moving magazine must not carry a dark imprint out of the well.
        objects[0].pass_index = 1
        housing = nodes.new("ShaderNodeObjectInfo").outputs["Object Index"]
        contact = new("AmbientOcclusion")
        contact.samples = 12
        contact.inputs["Distance"].default_value = .012
        occlusion = math("MULTIPLY", housing, math("SUBTRACT", 1.0, contact.outputs["AO"]))
        visibility = math("MINIMUM", visibility, math("SUBTRACT", 1.0, occlusion))
    # Looking into the solid: the back of the adjoining face is close only at an outer edge.
    solid = new("AmbientOcclusion")
    solid.samples, solid.only_local, solid.inside = 12, True, True
    solid.inputs["Distance"].default_value = .0016
    coords = new("SeparateXYZ", tiles.outputs[0])
    column = math("FLOOR", math("MULTIPLY", coords.outputs[0], 4.0))
    row = math("FLOOR", math("MULTIPLY", coords.outputs[1], 2.0))
    tile = math("DIVIDE", math("ADD", math("ADD", column, math("MULTIPLY", row, 4.0)), .5), 8.0)
    passes = {
        "paint": (sources[0].outputs[0], 1),
        "orm": (sources[1].outputs[0], 1),
        "relief": (None, 24),
        "shape": (new("CombineXYZ", visibility, math("SUBTRACT", 1.0, solid.outputs["AO"]),
                      crevice.outputs["AO"]).outputs[0], 40),
        "grain": (new("CombineXYZ", noise(14, (1, 1, 1), 3), noise(260, (1, 1, 1), 5),
                      noise(520, (1, .035, 1), 2)).outputs[0], 1),
        "tile": (new("CombineXYZ", tile, tile, tile).outputs[0], 1),
    }
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    bake = scene.render.bake
    bake.use_selected_to_active, bake.use_clear, bake.margin, bake.margin_type = False, True, 10, "EXTEND"
    for obj in bpy.data.objects:
        obj.select_set(obj in objects)
    bpy.context.view_layer.objects.active = objects[0]
    found = {}
    for kind, (value, samples) in passes.items():
        image = bpy.data.images.new("bake_" + kind, SIZE, SIZE, alpha=False, float_buffer=True)
        image.colorspace_settings.name = "Non-Color"
        target.image = image
        scene.cycles.samples = samples
        if value is None:
            link(shader, output.inputs[0])
        else:
            link(value, glow.inputs[0])
            link(glow.outputs[0], output.inputs[0])
        bpy.ops.object.bake(type="EMIT" if value is not None else "NORMAL")
        raw = np.empty(SIZE*SIZE*4, dtype=np.float32)
        image.pixels.foreach_get(raw)
        found[kind] = raw.reshape(SIZE, SIZE, 4)[:, :, :3].copy()
        bpy.data.images.remove(image)
    return found


def soften(image, radius):
    for axis in (0, 1):
        image = sum(np.roll(image, step, axis) for step in range(-radius, radius+1)) / (radius*2+1)
    return image


def weather(found):
    """Final maps: the tiled finish, worn through on outer edges, dusty and dull in the recesses,
    with occlusion and a finish that varies along the gun."""
    paint, orm = found["paint"], found["orm"]
    open_air = soften(found["shape"][:, :, 0], 1)
    edge = soften(found["shape"][:, :, 1], 1)
    crevice = soften(found["shape"][:, :, 2], 1)
    broad, fine, streak = (found["grain"][:, :, i] for i in range(3))
    kind = np.clip((found["tile"][:, :, 0]*8).astype(int), 0, 7)
    strength, bare = (np.array(WEAR, dtype=np.float32)[kind][:, :, i] for i in range(2))

    # Edges lose their finish where the gun is handled, in broken patches rather than a line.
    wear = np.clip((edge*1.5 + (fine-.5)*1.5 + (broad-.5)*.9 - .8)*3.2, 0, 1)
    wear *= np.clip(open_air*2.4-.7, 0, 1) * strength
    dust = np.clip((1-open_air)*1.5 - .2 + (broad-.5)*.5, 0, 1) * np.clip(1.25-crevice*.25, 0, 1)
    dust = dust**1.3 * (kind != 5)

    color = paint * (.66 + .34*crevice[:, :, None]) * (1 + (broad[:, :, None]-.5)*.2)
    scuffed = np.where(bare[:, :, None] > 0, np.array([.5, .5, .49]), color*1.9 + .025)
    color = color + (scuffed-color) * wear[:, :, None] * .9
    color = color + (np.array([.03, .027, .024])-color) * dust[:, :, None] * .5
    rough = orm[:, :, 1] + (broad-.5)*.2 + (streak-.5)*.07
    rough = rough + (np.where(bare > 0, .27, rough*.72) - rough) * wear
    rough = rough + (.9-rough) * dust*.75
    metal = orm[:, :, 2]
    metal = (metal + (bare-metal)*wear) * (1-dust*.55)
    # Moulded grain of the polymer parts and the blasted finish of the metal, per texel so that
    # it stays sharp, and the step where worn finish sits lower than the coat around it.
    grain = soften(np.random.default_rng(5).random((SIZE, SIZE), dtype=np.float32), 1)
    depth = np.array((.5, .45, .8, .7, .9, 0, 1.5, .3), dtype=np.float32)[kind] * (1-wear*.7) * (1-dust*.5)
    rough = rough + (grain-.5)*.22*depth
    slope = found["relief"][:, :, :2]*2-1
    rise, run = np.gradient(grain*depth*.9 - soften(wear, 1)*1.6)
    slope = slope - np.stack([run, rise], axis=-1)
    normal = np.dstack([slope, np.sqrt(np.clip(1-(slope**2).sum(axis=-1), .05, 1))])
    normal /= np.linalg.norm(normal, axis=-1, keepdims=True)
    packed = np.dstack([np.clip(open_air*.85+crevice*.15, 0, 1), np.clip(rough, .16, .95), np.clip(metal, 0, 1)])
    return np.clip(color, 0, 1), packed, normal*.5+.5


def finish(objects, name, maps):
    """Replace the tiled finish with the baked maps on the unique layout."""
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    mat.use_backface_culling = True
    nodes, link = mat.node_tree.nodes, mat.node_tree.links.new
    bsdf = nodes.get("Principled BSDF")
    # The glTF exporter reads occlusion from a group of this name.
    group = bpy.data.node_groups.new("glTF Material Output", "ShaderNodeTree")
    group.interface.new_socket("Occlusion", in_out="INPUT", socket_type="NodeSocketFloat")
    settings = nodes.new("ShaderNodeGroup")
    settings.node_tree = group
    for k, suffix in enumerate(("paint", "orm", "relief")):
        img = bpy.data.images.new(name+"_"+suffix, SIZE, SIZE, alpha=False)
        if k:
            img.colorspace_settings.name = "Non-Color"
        img.pixels.foreach_set(np.dstack([maps[k], np.ones((SIZE, SIZE, 1))]).astype(np.float32).ravel())
        img.update()
        img.pack()
        tex = nodes.new("ShaderNodeTexImage")
        tex.image = img
        if k == 0:
            link(tex.outputs[0], bsdf.inputs["Base Color"])
        elif k == 1:
            separate = nodes.new("ShaderNodeSeparateColor")
            link(tex.outputs[0], separate.inputs[0])
            link(separate.outputs[0], settings.inputs[0])
            link(separate.outputs[1], bsdf.inputs["Roughness"])
            link(separate.outputs[2], bsdf.inputs["Metallic"])
        else:
            normal = nodes.new("ShaderNodeNormalMap")
            link(tex.outputs[0], normal.inputs["Color"])
            link(normal.outputs[0], bsdf.inputs["Normal"])
    for obj in objects:
        obj.data.uv_layers.remove(obj.data.uv_layers["UVMap"])
        obj.data.materials.clear()
        obj.data.materials.append(mat)


def stamp(parts, text, pos, size, facing):
    curve = bpy.data.curves.new("stamp", "FONT")
    curve.body = text
    curve.size = size
    curve.align_x = 'CENTER'
    curve.align_y = 'CENTER'
    curve.resolution_u = 3
    obj = bpy.data.objects.new("stamp", curve)
    bpy.context.collection.objects.link(obj)
    data = bpy.data.meshes.new_from_object(obj.evaluated_get(bpy.context.evaluated_depsgraph_get()))
    mesh = bmesh.new()
    mesh.from_mesh(data)
    for v in mesh.verts:
        x, y, _ = v.co
        v.co = Vector(pos) + Vector((0,-x,y) if facing == "left" else (x,0,y))
    parts.add(mesh, "ink", 0)
    bpy.data.objects.remove(obj, do_unlink=True)
    bpy.data.meshes.remove(data)
    bpy.data.curves.remove(curve)


def detail(parts):
    model.optic(parts)
    stamp(parts, "VX   /   04", (-.01662,-.115,.004), .008, "left")
    stamp(parts, "R 1", (0,-.0641,.045), .0026, "back")
    for y in (-.14,-.087):
        parts.add(tube(.0035,(-.0164,y,.005),(-.0171,y,.005),20), "steel", .00025)
        parts.add(tube(.0017,(-.0171,y,.005),(-.0172,y,.005),6), "grip", 0)
    for sign in (-1,1):
        x = sign*.008
        parts.add(tube(.0021,(x,-.217,.017),(x,-.213,.017),20), "aluminium", .00025)
        parts.add(tube(.0011,(x,-.2171,.017),(x,-.217,.017),6), "grip", 0)
    # Shadow line between the mount and the optic housing.
    parts.add(box((-.014,.014),(-.050,-.010),(.045,.049)), "polymer", .0006)
    # Fine ribs on the cap, sight controls and a recessed ring around the glass.
    y, b = model.SIGHT
    rim = section(octagon(.019, b-.019, b+.019, .005), y-.021, y-.019)
    hole = section(octagon(.0161, b-.0164, b+.0164, .004), y-.023, y-.017)
    parts.add(rim, "steel", .00024, cutters=[hole])
    for x in (-.007, .007):
        parts.add(box((x-.0022, x+.0022), (y-.03535, y-.0351), (.0381, .0389)), "ink", .00005)
    parts.add(box((.0066, .0074), (y-.03539, y-.0351), (.0363, .0407)), "ink", .00005)
    for sign in (-1, 1):
        for dy in (-.012, .012):
            center = (sign*.0206, y+dy, b-.012)
            parts.add(tube(.0021, center, (sign*.0214, y+dy, b-.012), 16), "steel", .0002)
            parts.add(tube(.001, (sign*.0213, y+dy, b-.012), (sign*.02145, y+dy, b-.012), 6), "grip", 0)
    for i in range(6):
        z = .013 + i*.0015
        parts.add(box((-.020, .020), (-.214, -.213), (z, z+.00054)), "steel", .00015, 1)
    for i in range(3):
        parts.add(box((-.005, .005), (-.183+i*.005, -.181+i*.005), (.0370, .0376)), "aluminium", .00015)


def sidearm():
    model.SHIFT = Vector((0, 0, 0))
    mats = [bpy.data.materials.new(m) for m in model.MATERIALS]
    body, slide, mag = Parts("body"), Parts("slide"), Parts("magazine")
    body.add(side([(-.038,.0245),(-.035,.030),(.119,.030),(.117,.013),(.046,.011),
                   (.024,.003),(-.022,.001),(-.031,.017)], .014), "polymer", .002, 3)
    body.add(side([(-.025,.018),(.018,.009),(-.002,-.076),(-.050,-.076),
                   (-.049,-.065),(-.025,-.004)], .0148), "grip", .004, 4)
    body.add(side([(-.026,.001),(.008,-.006),(-.005,-.067),(-.043,-.067)], .0153), "texture", .001)
    body.add(side([(.005,-.018),(.038,-.018),(.048,-.013),(.048,.017),
                   (.044,.017),(.044,-.009),(.037,-.014),(.006,-.014)], .006), "polymer", .001)
    body.add(side([(.021,.011),(.024,.011),(.020,-.004),(.024,-.011),(.019,-.010),(.016,-.004)], .003), "steel")
    mag.add(side([(-.05,-.073),(-.002,-.073),(.001,-.084),(-.05,-.084)], .016), "polymer", .0018)
    # The sliding insert used to be a plain placeholder attached by the clients.
    mag.add(side([(-.04,-.079),(-.022,.006),(.004,.006),(-.013,-.079)], .0105), "steel", .0017, 3)
    mag.add(side([(-.023,.002),(-.022,.007),(.004,.007),(.005,.002)], .011), "aluminium", .0005)
    for sign in (-1,1):
        for i in range(6):
            y, z = -.014-i*.002, -.004-i*.01
            mag.add(tube(.00165,(sign*.0104,y,z),(sign*.0107,y,z),12), "grip", 0)
        mag.add(side([(-.009,-.006),(-.007,-.006),(-.020,-.067),(-.022,-.067)], .0006,sign*.0104), "steel", .0003)
    for sign in (-1,1):
        for y in (-.015, .026):
            body.add(tube(.0026, (0,y,.021), (sign*.0146,y,.021), 16), "steel", .0002)
        body.add(side([(-.007,.025),(.011,.025),(.008,.020),(-.007,.020)], .0015, sign*.014), "steel")
    # Machined slide with cut serrations, an inset port and a recessed back plate.
    grooves = []
    for i in range(12):
        y = -.026+i*.004 if i<7 else .095+(i-7)*.004
        for sign in (-1,1):
            grooves.append(side([(y,.029),(y+.002,.029),(y+.007,.054),(y+.005,.054)], .003, sign*.017))
    port = box((-.006, .025), (.031,.075), (.039,.059))
    slide.add(section(octagon(.015,.0296,.055,.004), -.031,.142), "aluminium", .00055,
              cutters=[join(*grooves),port])
    slide.add(box((-.0065,.0138),(.0315,.0745),(.036,.0546)), "steel", .00055)
    slide.add(section(octagon(.009,.031,.048,.002),-.0324,-.030), "polymer", .0005)
    for i in range(7):
        z = .033+i*.002
        slide.add(box((-.007,.007),(-.0328,-.032),(z,z+.0006)), "steel", .00013, 1)
    slide.add(tube(.0077,(0,.139,.043),(0,.144,.043)), "steel", .0004)
    slide.add(tube(.005,(0,.144,.043),(0,.1442,.043)), "grip", 0)
    for sign in (-1,1):
        slide.add(section([(sign*x,z) for x,z in [(.0026,.054),(.0026,.0625),(.009,.0625),
                          (.012,.059),(.012,.054)]],-.024,-.014), "steel", .00038)
        x = sign*.0057
        slide.add(tube(.0013,(x,-.0242,.0596),(x,-.024,.0596),16), "ink", 0)
    slide.add(box((-.0017,.0017),(.123,.134),(.054,.0625)), "steel", .00026)
    slide.add(tube(.00124,(0,.1228,.0605),(0,.123,.0605),16), "ink", 0)
    stamp(slide, "VX - 9", (-.01512,.027,.043), .009, "left")
    stamp(slide, "SKIRMISH", (-.01512,.065,.043), .0046, "left")
    return {"body":body.finish(mats), "slide":slide.finish(mats), "magazine":mag.finish(mats),
            "handR":(0,-.03,-.047), "handL":(-.012,-.014,-.063)}


def generate(name):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    rifle = name == "rifle"
    parts = model.build(detail) if rifle else sidearm()
    mat = coating(name)
    objects = [parts[key] for key in ("body", "magazine", "slide") if key in parts]
    for obj in objects:
        project(obj, mat)
        print(name, obj.name, len(obj.data.polygons))
    layout(objects)
    found = capture(objects, mat)
    color, packed, normal = weather(found)
    to_srgb = np.where(color < .0031308, color*12.92, 1.055*np.maximum(color, 1e-6)**(1/2.4)-.055)
    finish(objects, name, (to_srgb, packed, normal))
    for key in ("handR", "handL"):
        obj = bpy.data.objects.new(key, None)
        bpy.context.collection.objects.link(obj)
        obj.location = parts[key]
        obj.rotation_euler = ((-.32,0,0) if key == "handR" else (-.18,0,-.49)) if rifle else (-.14,0,0)
    path = ROOT/"web/models"/(name+".glb")
    bpy.ops.export_scene.gltf(filepath=str(path), export_format="GLB", export_image_format="JPEG",
                              export_image_quality=95 if rifle else 90, export_tangents=True)
    copyfile(path, ROOT/"godot/models"/path.name)


if __name__ == "__main__":
    if not bpy.app.background:
        raise RuntimeError("Use a separate Blender background process")
    SOURCE = Path(sys.argv[sys.argv.index("--")+1])
    for weapon in sys.argv[sys.argv.index("--")+2:] or ("rifle", "pistol"):
        if weapon not in ("rifle", "pistol"):
            raise ValueError(weapon)
        generate(weapon)
