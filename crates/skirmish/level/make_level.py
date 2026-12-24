#!/usr/bin/env python3
"""Generates the Skirmish map: "Depot", a freight depot yard at sunset.

This file is the single source; it writes four outputs:
  crates/skirmish/level/skirmish.level   collision shapes (embedded by the simulation)
  crates/skirmish/level/spawns.in        spawn points (pulled in by Rust via `include!`)
  godot/level.json                       boxes for the visuals (with material names), lights, spawn points
  web/level.json                         the same, for the browser client

  python3 crates/skirmish/level/make_level.py

The map is point-symmetric about the center: (x, z) ↔ (−x, −z). Boxes are added with `box(...)`,
symmetric pairs with `pair(...)`. The order is part of the simulation; adding boxes or changing
the order changes the `content_id` (old clients are rejected).
"""
import json
import math
import os

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
boxes = []   # (material, center, half extents, quaternion, collides)
lights = []  # (position, color, range, energy)
spawns = []  # (x, y, z, yaw)


def quat(axis, degrees):
    a = math.radians(degrees) / 2.0
    s = math.sin(a)
    return (axis[0] * s, axis[1] * s, axis[2] * s, math.cos(a))


def box(mat, c, h, yaw=0.0, roll=0.0, solid=True):
    """`yaw`: degrees around the Y axis; `roll`: degrees around the Z axis (ramps)."""
    q = quat((0, 0, 1), roll) if roll else quat((0, 1, 0), yaw)
    boxes.append((mat, tuple(c), tuple(h), q, solid))


def pair(mat, c, h, yaw=0.0, roll=0.0, solid=True):
    box(mat, c, h, yaw, roll, solid)
    box(mat, (-c[0], c[1], -c[2]), h, yaw, -roll if roll else 0.0, solid)


def light(p, color, rng, energy):
    lights.append((tuple(p), color, rng, energy))


def light_pair(p, color, rng, energy):
    light(p, color, rng, energy)
    light((-p[0], p[1], -p[2]), color, rng, energy)


WARM = [1.0, 0.72, 0.42]
COOL = [0.45, 0.85, 1.0]

# --- Ground and perimeter walls -----------------------------------------------------------------
box("ground", (0, -0.5, 0), (26, 0.5, 26))
box("wall", (0, 3.5, -25.5), (26, 3.5, 0.5))
box("wall", (0, 3.5, 25.5), (26, 3.5, 0.5))
box("wall", (-25.5, 3.5, 0), (0.5, 3.5, 25))
box("wall", (25.5, 3.5, 0), (0.5, 3.5, 25))
# Dark strip along the base of the walls (visual only).
for z in (-24.95, 24.95):
    box("trim", (0, 0.5, z), (25, 0.5, 0.06), solid=False)
for x in (-24.95, 24.95):
    box("trim", (x, 0.5, 0), (0.06, 0.5, 25), solid=False)

# --- Central platform: a deck open underneath, reached by two ramps --------------------------
DECK_Y = 2.4
box("deck", (0, DECK_Y - 0.15, 0), (5, 0.15, 4))
for sx in (-1, 1):
    for sz in (-1, 1):
        box("steel", (sx * 4.5, (DECK_Y - 0.3) / 2, sz * 3.5), (0.3, (DECK_Y - 0.3) / 2, 0.3))
# Cover walls along the north and south edges of the deck; open in the middle.
for sz in (-1, 1):
    for sx in (-1, 1):
        box("barrier", (sx * 3.25, DECK_Y + 0.5, sz * 3.85), (1.75, 0.5, 0.15))
# Crate in the middle of the deck: cover for fights up top.
box("crate", (0, DECK_Y + 0.5, 0), (0.6, 0.5, 0.6), yaw=20)
# Ramps: east and west. Run 7 m, rise 2.4 m.
RUN = 7.0
ANGLE = math.degrees(math.atan2(DECK_Y, RUN))
LENGTH = math.hypot(RUN, DECK_Y)
# The center is lowered by half the thickness so the ramp's top surface ends flush with the deck.
pair("ramp", (5 + RUN / 2 + 0.05, DECK_Y / 2 - 0.16, 0), (LENGTH / 2, 0.15, 1.6), roll=-ANGLE)
# Low railing along the ramp edges (visual + cover).
for sz in (-1, 1):
    pair("steel", (5 + RUN / 2 + 0.05, DECK_Y / 2 + 0.25, sz * 1.68), (LENGTH / 2, 0.28, 0.06), roll=-ANGLE)

# --- Containers (2.4 × 2.6 × 6 m) -----------------------------------------------------------
def container(mat, x, z, yaw, y=0.0):
    pair(mat, (x, y + 1.3, z), (3.0, 1.3, 1.2), yaw=yaw)


container("container_red", -13.5, -7.0, 90)
container("container_blue", -16.5, 4.5, 0)
container("container_teal", -5.5, -15.5, 0)
container("container_yellow", -6.5, 13.5, 90)
container("container_blue", -19.5, -14.5, 90)
# Second tier: a container on top of the red one.
container("container_yellow", -13.5, -7.0, 90, y=2.6)

# --- Crates: 1 m cubes; some are steps for climbing onto containers -------------------------
def crate(x, z, y=0.0, yaw=0.0, size=0.5):
    pair("crate", (x, y + size, z), (size, size, size), yaw=yaw)


crate(-11.4, -7.0)                   # step next to the red container
crate(-11.4, -5.9, yaw=12)
crate(-11.4, -7.0, y=1.0, yaw=8)
crate(-9.0, 3.0, yaw=30)
crate(-3.0, -9.5, yaw=15)
crate(-3.0, -9.5, y=1.0, yaw=40, size=0.4)
crate(-20.5, 9.0, yaw=5)
crate(-19.3, 9.3, yaw=50)
crate(-10.5, 19.0, yaw=20)
crate(8.5, -5.5, yaw=10)
crate(2.5, 8.5, yaw=35)

# --- Concrete barriers (1.1 m): cover without crouching -------------------------------------
# Keep both concrete ends outside the ramp rails (outer edge at 1.74 m).
pair("barrier", (-9.5, 0.55, -4.25), (0.3, 0.55, 2.2))
pair("barrier", (1.5, 0.55, -12.0), (2.2, 0.55, 0.3))
pair("barrier", (-15.0, 0.55, 12.5), (2.0, 0.55, 0.3), yaw=35)
pair("barrier", (-2.0, 0.55, 19.0), (0.3, 0.55, 1.8))

# --- Corner buildings: northeast and southwest; two doors, a window, a roof -----------------
def building(cx, cz, s):
    """`s`: +1 or −1 (directions are flipped in the symmetric copy). Building 8 × 8 m, walls 0.25, ceiling 3.4 m."""
    H, T, W = 1.7, 0.25, 4.0
    def b(mat, dx, y, dz, hx, hy, hz):
        box(mat, (cx + s * dx, y, cz + s * dz), (hx, hy, hz))
    # Wall facing the center (−x·s direction): door in the middle (1.4 m), lintel above.
    b("plaster", -W + T / 2, H, -2.35, T / 2, H, 1.65)
    b("plaster", -W + T / 2, H, 2.35, T / 2, H, 1.65)
    b("plaster", -W + T / 2, 2.9, 0, T / 2, 0.5, 0.7)
    # Other wall facing the center (+z·s direction): door to one side.
    b("plaster", -1.2, H, W - T / 2, 2.8, H, T / 2)
    b("plaster", 3.3, H, W - T / 2, 0.7, H, T / 2)
    b("plaster", 2.1, 2.9, W - T / 2, 0.5, 0.5, T / 2)
    # Back walls: one with a window (1.1 m sill, lintel above).
    b("plaster", W - T / 2, H, 0, T / 2, H, W)
    b("plaster", -2.4, H, -W + T / 2, 1.6, H, T / 2)
    b("plaster", 2.4, H, -W + T / 2, 1.6, H, T / 2)
    b("plaster", 0, 0.55, -W + T / 2, 0.8, 0.55, T / 2)
    b("plaster", 0, 2.9, -W + T / 2, 0.8, 0.5, T / 2)
    # Roof, and a crate used as a table inside.
    b("roof", 0, 2 * H + 0.15, 0, W + 0.3, 0.15, W + 0.3)
    b("crate", 1.6, 0.5, -1.4, 0.5, 0.5, 0.5)
    light((cx, 2.9, cz), COOL, 7.0, 0.7)


building(17.5, -17.5, 1)
building(-17.5, 17.5, -1)

# --- Lights: pole lamps (visual pole, no collision) and under the deck ---------------------
def lamp(x, z):
    for sx in (1, -1):
        box("steel", (sx * x, 2.6, sx * z), (0.07, 2.6, 0.07), solid=False)
        box("lamp", (sx * x, 5.25, sx * z), (0.35, 0.06, 0.2), solid=False)
        light((sx * x, 5.0, sx * z), WARM, 14.0, 3.0)


lamp(-10.0, -11.0)
lamp(-12.0, 9.5)
lamp(11.0, 21.0)
lamp(22.0, 2.0)
light_pair((0, DECK_Y - 0.65, 3.0), WARM, 6.0, 3.4)
light_pair((-13.5, 6.2, -7.0), COOL, 7.0, 1.2)

# --- Spawn points (feet at y = 0; yaw: facing direction, 0 = −z, increases to the left) ----
def spawn(x, z, y=0.0):
    yaw = math.degrees(math.atan2(-(0 - x), -(0 - z))) % 360.0  # faces the center
    spawns.append((x, y, z, yaw))


for x, z in [(-21.5, -21.5), (21.5, 21.5), (0.0, -22.0), (0.0, 22.0), (-22.0, 0.5), (22.0, -0.5),
             (17.5, -17.5), (-17.5, 17.5), (9.5, 9.5), (-9.5, -9.5)]:
    spawn(x, z)

# --- Validation: no spawn point may be inside any (unrotated) box ---------------------------
for sx, sy, sz, _ in spawns:
    for mat, c, h, q, solid in boxes:
        if not solid or mat == "ground" or mat == "roof":
            continue
        r = max(h[0], h[2]) if abs(q[3]) < 0.9999 else None
        hx, hz = (r, r) if r else (h[0], h[2])
        if abs(sx - c[0]) < hx + 0.5 and abs(sz - c[2]) < hz + 0.5 and c[1] - h[1] < sy + 1.9:
            raise SystemExit(f"spawn point ({sx}, {sz}) is inside {mat} box: {c}")


def fmt(v):
    text = f"{v:.5f}".rstrip("0").rstrip(".")
    return "0" if text in ("-0", "") else text


with open(os.path.join(ROOT, "crates/skirmish/level/skirmish.level"), "w", newline="\n") as f:
    f.write("# Generated by crates/skirmish/level/make_level.py; do not edit by hand.\nlevel 1\n")
    for mat, c, h, q, solid in boxes:
        if solid:
            f.write("box " + " ".join(fmt(v) for v in (*c, *q, *h)) + "\n")

with open(os.path.join(ROOT, "crates/skirmish/level/spawns.in"), "w") as f:
    f.write("// Generated by crates/skirmish/level/make_level.py; do not edit by hand.\n[\n")
    for x, y, z, yaw in spawns:
        f.write(f"    [{x:.3f}, {y:.3f}, {z:.3f}, {math.radians(yaw):.5f}],\n")
    f.write("]\n")

# Render-only instances. Keep the simulation boxes, including solid cover behind railings.
props = {}
white = "ffffff"
paint = {"container_red": "cd5031", "container_teal": "53a7a3",
         "container_blue": "497fac", "container_yellow": "ffbb45"}


def prop(name, p, size, q=(0, 0, 0, 1), color=white, replaces=-1):
    props.setdefault(name, []).append({
        "p": [round(v, 5) for v in p], "size": [round(v, 5) for v in size],
        "q": [round(v, 6) for v in q], "color": color, "box": replaces})


for i, (m, p, h, q, solid) in enumerate(boxes):
    size = [2 * v for v in h]
    if m in paint:
        prop("container", p, size, q, paint[m], i)
    elif m in ("crate", "barrier", "deck", "ramp", "lamp"):
        if h[2] > h[0]:
            size.reverse()
            q = quat((0, 1, 0), 90)
        if m == "lamp":
            size = [0.78, 0.4, 0.32]
            q = quat((0, 1, 0), math.degrees(math.atan2(-p[0], -p[2])))
        prop(m, p, size, q, white, i)
    elif m == "steel" and solid:
        if h[1] > 1:
            prop("column", p, size, q, white, i)
        else:
            # Preserve the solid ramp curb behind the open rail.
            at = (p[0], p[1] + 0.14, p[2])
            prop("rail", at, (size[0], 0.83, 0.18), q)
    elif m == "wall":
        # Inset a continuous backing behind the concrete panels to close narrow seams.
        for j in range(8):
            u = (j - 3.5) * 6.25
            x_wall = h[0] < h[2]
            center = p[0] if x_wall else p[2]
            inset = center - math.copysign(0.44, center)
            at = (inset, 3.5, u) if x_wall else (u, 3.5, inset)
            yaw = (90 if x_wall else 0) + (180 if p[0] + p[2] > 0 else 0)
            prop("wall", at, (6.46, 7, 0.23), quat((0, 1, 0), yaw))

# Cover the underside joints and support the deck's edges. Visual only.
# Seat the side rails on stringers and fill the horizontal joint at the crest.
for side in (-1, 1):
    box("steel", (side * 4.98, 2.225, 0), (0.14, 0.145, 1.7), solid=False)
    for z in (-1.59, 1.59):
        box("steel", (side * (5 + RUN / 2 + 0.05), DECK_Y / 2 - 0.09, z),
            (LENGTH / 2, 0.19, 0.115), roll=-side * ANGLE, solid=False)
for z in (-3.88, 3.88):
    box("steel", (0, 2.21, z), (5, 0.185, 0.11), solid=False)
    for y in (2.04, 2.38):
        box("steel", (0, y, z), (5, 0.025, 0.13), solid=False)
for x in (-4.5, -2, 0, 2, 4.5):
    box("steel", (x, 2.13, 0), (0.09, 0.085, 3.8), solid=False)

# Patched asphalt at the loading bays sits flush with the continuous wet road.
for sign in (-1, 1):
    for j, (x, z) in enumerate([(-16.5, 7.5), (-11.5, -10), (-5.5, -13), (-9, 13.5)]):
        prop("ground", (sign * x, -0.012, sign * z), (5, 0.044, 2.8),
             quat((0, 1, 0), 90 if j % 2 else 0), "aea9a3")

# A row of lights under the bridge and safety rails along the outside of the port.
for sign in (-1, 1):
    for x in (-3.25, 3.25):
        prop("rail", (x, 3.50, sign * 3.85), (3.48, 0.30, 0.12))
    for x in (-3, 0, 3):
        prop("lamp", (x, 1.99, sign * 3.55), (0.72, 0.18, 0.2), quat((0, 1, 0), 90 - sign * 90))
    for x in (-21, -17, 15, 19):
        prop("rail", (x, 7.49, sign * 25.4), (4, 1, 0.16))
    for x, z, height, yaw in [(-27, 53, 26, 16), (5, 67, 28, 172), (35, 73, 23, 32), (58, -6, 24, 92)]:
        prop("crane", (sign * x, height / 2, sign * z), (height, height, height * 0.38),
             quat((0, 1, 0), yaw + (180 if sign < 0 else 0)), "877765")
    # Cargo ship at the quay (art/depot/build_ship.py), seen over the stern between two cranes.
    prop("ship", (sign * -35, 24, sign * 110), (95, 26.6, 18.6),
         quat((0, 1, 0), 172 + (180 if sign < 0 else 0)))
    for j in range(8):
        prop("container", (sign * (j * 6.2 - 22), 7.6 + (j % 3) * 0.55, sign * 34),
             (6, 2.6, 2.4), color=list(paint.values())[j % 4])


# Pixel corners of the flat faces in the isolated references sent to Tripo.
# The shader samples inside these quads, leaving bevels to the original PBR atlas.
def face(axis, width, height, top, bottom, gain):
    def uv(row):
        return [round(value / extent, 6) for value, extent in zip(row, (width, height) * 2)]
    return {"axis": axis, "top": uv(top), "bottom": uv(bottom), "gain": gain}


faces = {
    "crate": face("sides", 1254, 1254, (26, 183, 970, 228), (35, 1147, 957, 1222), 0.80),
    "barrier": face("front", 1774, 887, (31, 94, 1606, 244), (43, 627, 1576, 851), 0.95),
    "container": face("front", 1672, 941, (27, 174, 1294, 87), (26, 766, 1297, 878), 0.90),
    "wall": face("front", 1536, 1024, (34, 94, 1428, 226), (28, 946, 1433, 841), 0.86),
    "deck": face("top", 1254, 1254, (418, 383, 1219, 488), (35, 622, 892, 805), 1.0),
    "ramp": face("top", 1774, 887, (26, 450, 1442, 155), (386, 682, 1745, 314), 1.0),
}

level_json = json.dumps({
        "faces": faces,
        "fittings": ["crate", "container", "barrier"],
        "props": props,
        "boxes": [{"m": m, "p": [round(v, 5) for v in c], "h": [round(v, 5) for v in h],
                   "q": [round(v, 6) for v in q], "solid": solid} for m, c, h, q, solid in boxes],
        "lights": [{"p": list(p), "color": col, "range": rng, "energy": e} for p, col, rng, e in lights],
        "spawns": [[round(v, 4) for v in s] for s in spawns],
    }, separators=(",", ":"))
# The same file is written for both clients: Godot and the browser (Three.js).
for target in ("godot", "web"):
    os.makedirs(os.path.join(ROOT, target), exist_ok=True)
    with open(os.path.join(ROOT, target, "level.json"), "w") as f:
        f.write(level_json)

print(f"{sum(1 for b in boxes if b[4])} collision boxes, {len(boxes)} visual boxes, {len(lights)} lights, {len(spawns)} spawn points")
