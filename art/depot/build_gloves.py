"""Build the viewmodel hands in gun coordinates. Run with Blender 5.1 --background --python."""
from math import cos, sin, pi
from pathlib import Path
from shutil import copyfile
import json

import bpy
import numpy as np
from mathutils import Vector as V

ROOT = Path(__file__).resolve().parents[2]
LEATHER, FABRIC, RUBBER, CUFF, SLEEVE, THREAD, TAB, PALM = range(8)


def textile():
    """Eight fabric swatches with a shared tangent normal and roughness atlas."""
    rng = np.random.default_rng(439)
    n = 256
    y, x = np.indices((n, n))
    maps = np.ones((3, n*2, n*4, 4), dtype=np.float32)
    palette = [(51,49,44), (75,72,61), (38,39,37), (49,50,43),
               (80,86,61), (162,143,105), (188,109,37), (61,58,49)]
    for i, color in enumerate(palette):
        fiber = rng.normal(size=x.shape)
        weave = np.cos(x*1.33+y*.22)*np.cos(y*1.52)
        grain = fiber*.075
        if i in (FABRIC, SLEEVE, CUFF):
            grain += .095*weave + .035*np.cos(x*.43+y*.51)
        if i == RUBBER:
            grain += .06*np.cos(x*.8)
        if i == PALM:
            grain += .14*np.sign(np.sin((x+y)*.48)*np.sin((x-y)*.48))
        if i == SLEEVE:
            grain += .1*np.sin(x*.067+np.sin(y*.08)) + .08*np.cos(y*.17+x*.08)
        tile = maps[:, i//4*n:i//4*n+n, i%4*n:i%4*n+n, :3]
        tile[0] = (1+grain[:,:,None])*np.array(color)/255
        tile[1,:,:,1] = np.clip([.53,.81,.59,.77,.86,.65,.71,.68][i]+grain*.44, .3,.97)
        tile[1,:,:,2] = 0
        dy, dx = np.gradient(grain)
        tile[2] = np.stack([.5-dx*.68,.5-dy*.68,np.ones_like(dx)], axis=-1)
    mat = bpy.data.materials.new("Field glove")
    mat.use_nodes = True
    tree = mat.node_tree
    bsdf = tree.nodes.get("Principled BSDF")
    for i, label in enumerate(("Textile", "Packed", "Surface")):
        image = bpy.data.images.new(label, n*4, n*2, alpha=False)
        if i:
            image.colorspace_settings.name = "Non-Color"
        image.pixels.foreach_set(maps[i].ravel())
        image.update()
        image.pack()
        node = tree.nodes.new("ShaderNodeTexImage")
        node.image = image
        link = tree.links.new
        if i == 0:
            link(node.outputs[0], bsdf.inputs["Base Color"])
        elif i == 1:
            separate = tree.nodes.new("ShaderNodeSeparateColor")
            link(node.outputs[0], separate.inputs[0])
            link(separate.outputs[1], bsdf.inputs["Roughness"])
            link(separate.outputs[2], bsdf.inputs["Metallic"])
        else:
            normal = tree.nodes.new("ShaderNodeNormalMap")
            link(node.outputs[0], normal.inputs[0])
            link(normal.outputs[0], bsdf.inputs["Normal"])
    return mat


class Glove:
    # Coordinates below are millimetres in the client axes. Convert once at export.
    def __init__(self):
        self.points, self.faces, self.uvs, self.shade = [], [], [], []

    def loft(self, path, widths, depths, axis, material, sides=16, power=1, folds=0, shade=None):
        """Elliptical sections with a fixed reference axis for corresponding pose vertices."""
        start = len(self.points)
        path = list(map(V, path))
        for i, p in enumerate(path):
            t = (path[min(i+1,len(path)-1)]-path[max(i-1,0)]).normalized()
            b = t.cross(V(axis)).normalized()
            a = b.cross(t)
            for j in range(sides):
                angle = j*2*pi/sides
                def curve(c):
                    return np.sign(c)*abs(c)**power
                wrinkle = 1+folds*(.061*sin(3*angle+i*1.56)+.043*cos(5*angle-i*.64))
                v = p + (a*(widths[i]*curve(cos(angle)))+b*(depths[i]*curve(sin(angle))))*wrinkle
                v += t*(folds*(9*sin(2*angle+i*.33)+4*sin(4*angle-i*.4)))
                self.points.append((v.x*.001,-v.z*.001,v.y*.001))
                self.shade.append(shade[i] if shade else 1.)
        def face(indices, coords, tile):
            self.faces.append(indices)
            self.uvs.append([((tile%4+.035+.93*u)/4,(tile//4+.035+.93*v)/2) for u,v in coords])
        for i in range(len(path)-1):
            for j in range(sides):
                k = start+i*sides
                a,b = k+j,k+(j+1)%sides
                u,v = j/sides,(j+1)/sides
                h,l = i/(len(path)-1),(i+1)/(len(path)-1)
                tile = material(i,j) if callable(material) else material
                face((a,b,b+sides,a+sides),[(u,h),(v,h),(v,l),(u,l)],tile)
        for end in (0,len(path)-1):
            order = list(range(sides))
            if not end:
                order.reverse()
            for k in range(1,sides-1):
                tri = [order[0],order[k],order[k+1]]
                face([start+end*sides+j for j in tri],
                     [(.5+.44*cos(j*2*pi/sides),.5+.44*sin(j*2*pi/sides)) for j in tri],
                     material if not callable(material) else LEATHER)

    def pad(self, a, b, axis, width, depth, mat):
        a,b = V(a),V(b)
        small = width < 1
        f = [.55,1,1,.55] if small else [.06,.8,1,1,.8,.06]
        ts = (0,.12,.88,1) if small else (0,.05,.19,.81,.95,1)
        self.loft([a.lerp(b,t) for t in ts],
                  [width*v for v in f], [depth*v for v in f], axis, mat, 5 if small else 12,.58)

    def digit(self, points, radius, axis):
        # MCP, proximal and distal joints, rounded fingertip and two stitched flex zones.
        p = list(map(V,points))
        rings, radii, shade = [],[],[]
        for i, t, r, occlusion in (
                (0,0,1.12,.61),(0,.34,1.07,.94),(0,.81,1,1),(0,.96,.91,.65),
                (1,.05,.99,.93),(1,.28,1.02,1),(1,.77,.94,.98),(1,.97,.86,.64),
                (2,.1,.92,.87),(2,.52,.91,1),(2,.78,.83,1),(2,.94,.56,.92),(2,1,.18,.85)):
            rings.append(p[i].lerp(p[i+1],t))
            radii.append(r*radius)
            shade.append(occlusion)
        def panel(i,j):
            if i in (2,3,6,7) or i>=9:
                return LEATHER
            return FABRIC if 7<=j<14 else PALM
        self.loft(rings,radii,[r*1.06 for r in radii],axis,panel,16,.82,shade=shade)

    def sleeve(self, wrist, elbow, side):
        d = (elbow-wrist).normalized()
        out = V((side,0,0))
        a = (out-d*out.dot(d)).normalized()
        b = d.cross(a)
        def at(t):
            return wrist+d*t
        lengths = [27,34,40,48,54,60,71,84,91,96,111,126,132,144,162,181,198,226,255,300,360,430]
        radii = [32,38,40,43,42,37,44,48,45,41,47,49,42,47,51,49,54,55,58,58,62,63]
        self.loft([at(t+4) for t in lengths],radii,[r*1.06 for r in radii],out,SLEEVE,32,
                  folds=1,shade=[.45,.8,.96,1,.87,.5,.8,1,.9,.63,.82,1,.62,.84,1,.94,.9,1,1,1,1,1])
        widths=[30,34,36,38,38,37,38,38,37,38,39,38,35]
        self.loft([at(t) for t in (-17,-12,-6,-3,0,2,5,21,23,25,28,32,36)],
                  widths,[r*.89 for r in widths],out,
                  lambda i,j: RUBBER if i in (3,4,8,9) else CUFF,28,.88,
                  shade=[.46,.7,.95,1,.85,.68,.95,1,.68,.89,1,.95,.56])
        self.pad(at(12)+a*36-b*22,at(12)+a*36+b*22,d,12,4,LEATHER)
        # Overlapping cuff binding and contrasting rows of short lock stitches.
        for h in (0,25):
            self.loft([at(h+j) for j in (-1,0,1,2)], [37,39,39,37],[33,35,35,33],out,RUBBER,32,.88)
            for k in range(22):
                angle=k*2*pi/22
                normal=a*cos(angle)+b*sin(angle)
                tangent=b*cos(angle)-a*sin(angle)
                p=at(h+.5)+a*39.6*cos(angle)+b*35.5*sin(angle)
                self.pad(p-tangent*2.7,p+tangent*2.7,normal,.45,.4,THREAD)
        self.pad(at(12)+a*40-b*15,at(12)+a*40+b*15,d,6,1.7,RUBBER)
        for i in range(-3,4):
            self.pad(at(7)+a*41.7+b*i*3,at(17)+a*41.7+b*i*3,b,.8,.65,TAB if i==-3 else CUFF)
        for t in (4,20):
            for i in range(-4,5):
                p=at(t)+a*39.6+b*i*3.6
                self.pad(p-b*1.12,p+b*1.12,d,.39,.47,THREAD)

    def palm(self,wrist,elbow,knuckles,axis,side):
        end=sum(knuckles,V())*.25
        direction=(end-wrist).normalized()
        axis=V(axis)
        outside=direction.cross(axis).normalized()
        if outside.x*side<0:
            outside.negate()
        centers=[wrist.lerp(end,t) for t in (-.09,.04,.24,.48,.73,.91,1,1.09)]
        self.loft(centers,[29,32,35,39,41,40,38,33],[23,25,24,22,19,17,14,8],axis,
                  FABRIC,24,.78,shade=[.55,.7,.95,1,1,.9,.77,.52])
        across = outside.cross(direction)
        if across.dot(axis)<0:
            across.negate()
        for i in range(4):
            origin=wrist.lerp(end,.69)+outside*(14 if i in (0,3) else 17)+across*(1.5-i)*16
            self.pad(origin-direction*12,origin+direction*11,across,8.1,5.3,RUBBER)
            self.pad(origin-direction*8+outside*4,origin+direction*7+outside*4,across,5.7,2,LEATHER)
        for i in (-1,1):
            p=wrist.lerp(end,.42)+outside*18+across*i*19
            self.pad(p-direction*16,p+direction*12,across,2,2.8,LEATHER)
        self.sleeve(wrist,elbow,side)


def pose(rifle,right,mag=False,release=False):
    glove=Glove()
    if right:
        center=V((0,-35,82 if rifle else 19))
        wrist=center+V((21,-10,55))
        elbow=wrist+V((127,-147,246))
        width=V((0,1,-.35 if rifle else -.24)).normalized()
        def point(x,h,z):
            return center+width*h+V((-x,0,z))
        thumb=[(5,4,42),(-13,18,32),(-22,26,10),(-24,23,-12)]
        glove.loft([wrist, center+V((8,-4,41)), center+V((-5,6,32)), center+V((-14,16,26))],
                   [27,27,23,13],[26,24,20,11],width,LEATHER,20,.92)
    elif mag:
        # Grip the lower half of the rifle magazine or cup the pistol base plate.
        center=V((0,-95,-92) if rifle else (0,-110,24))
        wrist=center+V((-55,-28,51))
        elbow=wrist+V((-201,-186,173))
        width=V((0,1,0))
        def point(x,h,z):
            return center+V((x,h,z))
        thumb=[(-24,-6,36),(-19,18,40),(-9,32,36),(10,34,32)]
    elif rifle:
        center=V((0,63,-313))
        wrist=V((-42,-5,-260))
        elbow=V((-232,-158,68))
        width=V((0,0,-1))
        def point(x,h,z):
            return center+V((x,z,-h))
        thumb=[(-34,-26,33),(-32,-3,8),(-28,11,-20),(-20,18,-47)]
    else:
        center=V((0,-43,15))
        wrist=V((-43,-38,57))
        elbow=V((-222,-167,302))
        width=V((0,1,-.25)).normalized()
        def point(x,h,z):
            return center+width*h+V((x,0,z))
        thumb=[(-40,-8,49),(-39,18,23),(-37,29,-6),(-30,36,-39)]
    knuckles=[]
    for i in range(4):
        h=27-i*18
        if right and i==0:
            # The index rests along the receiver outside the guard during reload.
            if release:
                points=[point(-25,32,4),point(-27,43,-29),point(-24,47,-49),point(-21,48,-69)]
            else:
                points=[point(-25,31,6),point(-28,40,-22),point(-17,37,-42),point(5,36,-41)]
        else:
            span=33 if mag and rifle else (32 if not right and not rifle and not mag else 23)
            wide=34 if not right and not rifle and not mag else 24
            if mag and not rifle:
                h=22-i*16
                span=22
            if release and not right:
                points=[point(-wide,h,0),point(-wide+3,h,-29),point(-wide+11,h,-49),point(-wide+23,h,-66)]
            else:
                points=[point(-wide,h,-4),point(-wide+10,h,-span-5),
                        point(14,h-1,-span-5),point(wide-2,h-3,9-i*3)]
        knuckles.append(points[0])
        glove.digit(points,[9.45,9.8,9.3,8.3][i],width)
    if not right:
        glove.loft([wrist, wrist.lerp(center+V(thumb[1]),.6),center+V(thumb[0]),center+V(thumb[1])],
                   [22,18,16,10],[18,18,15,9],(1,0,0),LEATHER,16)
    glove.digit([center+V(v) for v in thumb],11.7,(1,0,0))
    glove.palm(wrist,elbow,knuckles,width,1 if right else -1)
    return glove


def build(name,base,targets,material):
    data=bpy.data.meshes.new(name)
    data.from_pydata(base.points,[],base.faces)
    data.update()
    uv=data.uv_layers.new()
    uv.data.foreach_set("uv",np.asarray([pair for face in base.uvs for pair in face],dtype=np.float32).ravel())
    color=data.color_attributes.new(name="Contact", type="FLOAT_COLOR",domain="POINT")
    for k,value in enumerate(base.shade):
        color.data[k].color=(value,value,value,1)
    data.color_attributes.active_color_index=0
    data.color_attributes.render_color_index=0
    for face in data.polygons:
        face.use_smooth=True
    data.materials.append(material)
    obj=bpy.data.objects.new(name,data)
    bpy.context.collection.objects.link(obj)
    obj.shape_key_add(name="Basis")
    for label,shape in targets:
        assert shape.faces==base.faces
        key=obj.shape_key_add(name=label,from_mix=False)
        key.value=0
        key.data.foreach_set("co",np.array(shape.points,dtype=np.float32).ravel())


def motion(t, rifle):
    '''One normalized reload. Input comes from simulation ticks, never a client-side timer.'''
    def ease(a,b):
        u=min(1,max(0,(t-a)/(b-a)))
        return u*u*(3-2*u)

    def pulse(a,b,c,d):
        return ease(a,b)-ease(c,d)

    lift=pulse(0,.24,.76,1)
    turn=pulse(.04,.29,.72,.98)
    reach=pulse(.01,.219,.764,.978)
    free=pulse(.012,.102,.153,.236)+pulse(.757,.812,.846,.946)
    # Withdraw along the well, then sweep down past the lower edge of the camera.
    pull=pulse(.247,.376,.61,.74)
    out=pulse(.334,.464,.487,.637)
    seat=pulse(.704,.744,.75,.79)
    rebound=pulse(.744,.778,.78,.842)
    press=seat-.56*rebound
    off_axis=pulse(.365,.465,.50,.600)
    take=sin(pi*ease(.017,.22))
    return_arc=sin(pi*ease(.767,.966))
    arc=take+return_arc
    # Gun translation and YXZ Euler angles, magazine travel about its rest pivot,
    # support-hand clearance, shape weights, then the empty-pistol slide lock.
    shift=pulse(.33,.496,.59,.73)
    return [(.015 if rifle else .029)*lift+.011*shift, (.117 if rifle else .076)*lift+.009*press-.014*shift,
            .032*lift-.013*pull, (.18 if rifle else .135)*lift+.032*press-.044*shift,
            .21*turn-.038*shift, (-.72 if rifle else -.51)*turn+.065*pull+.048*shift,
            -.079*out-.047*pulse(.47,.54,.54,.62), -(.086 if rifle else .088)*pull-.39*out+.002*seat,
            (.009 if rifle else .018)*pull+.037*out,
            -.22*off_axis, .14*off_axis, .19*off_axis,
            -.079*arc,-(.074 if rifle else .051)*arc,.009*arc,
            reach*(1-free), reach*free,pulse(.0,.11,.86,.985),
            pulse(0,.076,.79,.834)]


def export_motion():
    path=ROOT/"web/models/reload.json"
    frames=[[[round(v,6) for v in motion(i/120,rifle)] for i in range(121)] for rifle in (True,False)]
    path.write_text(json.dumps(frames,separators=(",",":")),encoding="ascii")
    copyfile(path,ROOT/"godot/models/reload.json")


def generate():
    if not bpy.app.background:
        raise RuntimeError("Use a fresh Blender background process")
    bpy.ops.wm.read_factory_settings(use_empty=True)
    export_motion()
    mat=textile()
    for rifle,name in [(True,"rifle"),(False,"pistol")]:
        build(name+"R",pose(rifle,True),[("Index",pose(rifle,True,release=True))],mat)
        build(name+"L",pose(rifle,False),[("Carry",pose(rifle,False,mag=True)),
              ("Open",pose(rifle,False,mag=True,release=True))],mat)
    path=ROOT/"web/models/arms.glb"
    bpy.ops.export_scene.gltf(filepath=str(path),export_format="GLB",export_image_format="JPEG",
                              export_image_quality=90,export_vertex_color='ACTIVE',export_tangents=True,
                              export_morph=True,export_morph_normal=True,export_animations=False)
    copyfile(path,ROOT/"godot/models/arms.glb")


if __name__=="__main__":
    generate()
