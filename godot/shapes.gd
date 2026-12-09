# Procedural meshes. `chamfer_box`: a box with chamfered edges; the chamfers catch the light and keep
# boxes from looking like "computer cubes".
class_name SkirmishShapes
extends RefCounted

static var _cache := {}


## Box of size `size` with edges chamfered by `bevel` (faces are flat shaded).
static func chamfer_box(size: Vector3, bevel: float) -> ArrayMesh:
	var key := "%.4f,%.4f,%.4f,%.4f" % [size.x, size.y, size.z, bevel]
	if _cache.has(key):
		return _cache[key]
	var h := size * 0.5
	var b := minf(bevel, minf(h.x, minf(h.y, h.z)) * 0.8)
	# Plain arrays so the lambdas capture a reference, not a value; packed at the end.
	var vertices := []
	var normals := []
	# Adds a triangle with winding matching the given normal (in Godot, front faces are clockwise).
	var tri := func(p0: Vector3, p1: Vector3, p2: Vector3, n: Vector3) -> void:
		if (p2 - p0).cross(p1 - p0).dot(n) < 0.0:
			var t := p1
			p1 = p2
			p2 = t
		vertices.append_array([p0, p1, p2])
		normals.append_array([n, n, n])
	var quad := func(p0: Vector3, p1: Vector3, p2: Vector3, p3: Vector3, n: Vector3) -> void:
		tri.call(p0, p1, p2, n)
		tri.call(p0, p2, p3, n)
	var point := func(axis_values: Array) -> Vector3:
		return Vector3(axis_values[0], axis_values[1], axis_values[2])
	# Six faces.
	for a in 3:
		var u := (a + 1) % 3
		var v := (a + 2) % 3
		for s in [-1.0, 1.0]:
			var corners := []
			for c in [[-1.0, -1.0], [1.0, -1.0], [1.0, 1.0], [-1.0, 1.0]]:
				var p := [0.0, 0.0, 0.0]
				p[a] = s * h[a]
				p[u] = c[0] * (h[u] - b)
				p[v] = c[1] * (h[v] - b)
				corners.append(point.call(p))
			var n := [0.0, 0.0, 0.0]
			n[a] = s
			quad.call(corners[0], corners[1], corners[2], corners[3], point.call(n))
	if b > 0.0:
		# Twelve edges.
		for pair in [[0, 1, 2], [1, 2, 0], [0, 2, 1]]:
			var a: int = pair[0]
			var c: int = pair[1]
			var e: int = pair[2]
			for sa in [-1.0, 1.0]:
				for sc in [-1.0, 1.0]:
					var pts := []
					for spec in [[0.0, b, -1.0], [0.0, b, 1.0], [b, 0.0, 1.0], [b, 0.0, -1.0]]:
						var p := [0.0, 0.0, 0.0]
						p[a] = sa * (h[a] - spec[0])
						p[c] = sc * (h[c] - spec[1])
						p[e] = spec[2] * (h[e] - b)
						pts.append(point.call(p))
					var n := [0.0, 0.0, 0.0]
					n[a] = sa
					n[c] = sc
					quad.call(pts[0], pts[1], pts[2], pts[3], (point.call(n) as Vector3).normalized())
		# Eight corners.
		for sx in [-1.0, 1.0]:
			for sy in [-1.0, 1.0]:
				for sz in [-1.0, 1.0]:
					tri.call(
						Vector3(sx * h.x, sy * (h.y - b), sz * (h.z - b)),
						Vector3(sx * (h.x - b), sy * h.y, sz * (h.z - b)),
						Vector3(sx * (h.x - b), sy * (h.y - b), sz * h.z),
						Vector3(sx, sy, sz).normalized())
	var arrays := []
	arrays.resize(Mesh.ARRAY_MAX)
	arrays[Mesh.ARRAY_VERTEX] = PackedVector3Array(vertices)
	arrays[Mesh.ARRAY_NORMAL] = PackedVector3Array(normals)
	var mesh := ArrayMesh.new()
	mesh.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES, arrays)
	_cache[key] = mesh
	return mesh
