# Shot effects: bullet tracer, impact sparks and dust, bullet hole, hit sparks.
# All pooled; no new nodes are created per frame.
class_name SkirmishEffects
extends Node3D

const TRACER_SPEED := 260.0
const TRACER_LENGTH := 7.0
const DECALS := 48

var _tracers: Array[MeshInstance3D] = []
var _tracer_state: Array = []   # [start, end, traveled, length] or null
var _sparks: Array[CPUParticles3D] = []
var _dust: Array[CPUParticles3D] = []
var _blood: Array[CPUParticles3D] = []
var _decals: Array[MeshInstance3D] = []
var _next := {"spark": 0, "dust": 0, "blood": 0, "decal": 0}
var _glow: Array[OmniLight3D] = []
var _next_glow := 0


func _ready() -> void:
	var tracer_material := StandardMaterial3D.new()
	tracer_material.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	tracer_material.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	tracer_material.blend_mode = BaseMaterial3D.BLEND_MODE_ADD
	tracer_material.albedo_color = Color(2.6, 1.9, 1.0, 0.9)
	tracer_material.cull_mode = BaseMaterial3D.CULL_DISABLED
	for i in 24:
		var mesh := BoxMesh.new()
		mesh.size = Vector3(0.022, 0.022, 1.0)
		var tracer := MeshInstance3D.new()
		tracer.mesh = mesh
		tracer.material_override = tracer_material
		tracer.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		tracer.visible = false
		add_child(tracer)
		_tracers.append(tracer)
		_tracer_state.append(null)

	for i in 16:
		_sparks.append(_particles(Color(3.0, 1.9, 0.7), 14, 0.35, 7.0, 0.06, 14.0, false))
		_dust.append(_particles(Color(0.42, 0.39, 0.35, 0.3), 6, 0.8, 1.5, 0.2, 0.6, true))
	for i in 8:
		_blood.append(_particles(Color(2.2, 0.35, 0.2), 16, 0.4, 4.5, 0.075, 10.0, false))
	for i in 6:
		var light := OmniLight3D.new()
		light.light_color = Color(1.0, 0.7, 0.35)
		light.omni_range = 3.5
		light.light_energy = 0.0
		add_child(light)
		_glow.append(light)

	# Bullet hole: small dark disc stuck to the surface.
	var gradient := Gradient.new()
	gradient.set_color(0, Color(0.02, 0.02, 0.02, 0.95))
	gradient.set_color(1, Color(0.05, 0.05, 0.05, 0.0))
	gradient.add_point(0.45, Color(0.04, 0.04, 0.04, 0.8))
	var texture := GradientTexture2D.new()
	texture.gradient = gradient
	texture.fill = GradientTexture2D.FILL_RADIAL
	texture.fill_from = Vector2(0.5, 0.5)
	texture.fill_to = Vector2(1.0, 0.5)
	texture.width = 32
	texture.height = 32
	var hole := StandardMaterial3D.new()
	hole.albedo_texture = texture
	hole.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	hole.roughness = 0.9
	hole.cull_mode = BaseMaterial3D.CULL_DISABLED
	for i in DECALS:
		var quad := QuadMesh.new()
		quad.size = Vector2(0.16, 0.16)
		var decal := MeshInstance3D.new()
		decal.mesh = quad
		decal.material_override = hole
		decal.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		decal.visible = false
		add_child(decal)
		_decals.append(decal)


func _particles(color: Color, amount: int, lifetime: float, speed: float, size: float, gravity: float, soft: bool) -> CPUParticles3D:
	var p := CPUParticles3D.new()
	p.emitting = false
	p.one_shot = true
	p.explosiveness = 0.95
	p.amount = amount
	p.lifetime = lifetime
	p.direction = Vector3(0, 0, -1)
	p.spread = 55.0 if not soft else 35.0
	p.initial_velocity_min = speed * 0.35
	p.initial_velocity_max = speed
	p.gravity = Vector3(0, -gravity, 0)
	p.scale_amount_min = size * 0.5
	p.scale_amount_max = size
	p.damping_min = 1.0 if soft else 0.0
	p.damping_max = 2.5 if soft else 0.5
	var quad := QuadMesh.new()
	quad.size = Vector2(1, 1)
	p.mesh = quad
	var material := StandardMaterial3D.new()
	material.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	material.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	material.billboard_mode = BaseMaterial3D.BILLBOARD_PARTICLES
	material.vertex_color_use_as_albedo = true
	# Without this, billboards ignore the particle size and every spark is a 1 m square.
	material.billboard_keep_scale = true
	var gradient := Gradient.new()
	gradient.set_color(0, Color(1, 1, 1, 1))
	gradient.set_color(1, Color(1, 1, 1, 0))
	var texture := GradientTexture2D.new()
	texture.gradient = gradient
	texture.fill = GradientTexture2D.FILL_RADIAL
	texture.fill_from = Vector2(0.5, 0.5)
	texture.fill_to = Vector2(1.0, 0.5)
	texture.width = 32
	texture.height = 32
	material.albedo_texture = texture
	if soft:
		var growth := Curve.new()
		growth.add_point(Vector2(0, 0.4))
		growth.add_point(Vector2(1, 1.6))
		p.scale_amount_curve = growth
	else:
		material.blend_mode = BaseMaterial3D.BLEND_MODE_ADD
	p.material_override = material
	var fade := Gradient.new()
	fade.set_color(0, color)
	fade.set_color(1, Color(color.r, color.g, color.b, 0.0))
	p.color_ramp = fade
	p.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	add_child(p)
	return p


func _take(pool: Array, key: String) -> Node3D:
	var node: Node3D = pool[_next[key]]
	_next[key] = (_next[key] + 1) % pool.size()
	return node


func _burst(p: CPUParticles3D, at: Vector3, normal: Vector3) -> void:
	p.global_position = at
	# Particles emit along −z: −z must face the surface normal.
	var up := Vector3.UP if absf(normal.y) < 0.95 else Vector3.RIGHT
	p.global_basis = Basis.looking_at(normal, up)
	p.restart()
	p.emitting = true


func tracer(from: Vector3, to: Vector3) -> void:
	var length := from.distance_to(to)
	if length < 1.5:
		return
	for i in _tracers.size():
		if _tracer_state[i] == null:
			_tracer_state[i] = [from, to, 0.0, length]
			_tracers[i].visible = true
			_place_tracer(i)
			return


func _place_tracer(i: int) -> void:
	var s: Array = _tracer_state[i]
	var dir: Vector3 = (s[1] - s[0]) / s[3]
	var head: float = minf(s[2] + TRACER_LENGTH, s[3])
	var tail: float = minf(s[2], s[3])
	var tracer := _tracers[i]
	var up := Vector3.UP if absf(dir.y) < 0.95 else Vector3.RIGHT
	tracer.global_transform = Transform3D(Basis.looking_at(dir, up), s[0] + dir * (head + tail) * 0.5)
	tracer.scale = Vector3(1, 1, maxf(head - tail, 0.01))


## Impact on a static surface: sparks, dust and a hole.
func impact(at: Vector3, normal: Vector3) -> void:
	_burst(_take(_sparks, "spark"), at + normal * 0.02, normal)
	_burst(_take(_dust, "dust"), at + normal * 0.05, normal)
	var decal: MeshInstance3D = _take(_decals, "decal")
	var up := Vector3.UP if absf(normal.y) < 0.95 else Vector3.RIGHT
	decal.global_transform = Transform3D(Basis.looking_at(-normal, up), at + normal * 0.012)
	decal.rotate_object_local(Vector3(0, 0, 1), randf() * TAU)
	decal.scale = Vector3.ONE * randf_range(0.7, 1.2)
	decal.visible = true
	var light := _glow[_next_glow]
	_next_glow = (_next_glow + 1) % _glow.size()
	light.global_position = at + normal * 0.15
	light.light_energy = 1.6


## Player hit: a short red-orange spark burst.
func flesh(at: Vector3, toward: Vector3) -> void:
	_burst(_take(_blood, "blood"), at, toward)


func clear_decals() -> void:
	for decal in _decals:
		decal.visible = false


func _process(delta: float) -> void:
	for i in _tracers.size():
		if _tracer_state[i] == null:
			continue
		_tracer_state[i][2] += TRACER_SPEED * delta
		if _tracer_state[i][2] >= _tracer_state[i][3]:
			_tracer_state[i] = null
			_tracers[i].visible = false
		else:
			_place_tracer(i)
	for light in _glow:
		light.light_energy = move_toward(light.light_energy, 0.0, delta * 14.0)
