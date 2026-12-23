# First-person weapon view: a rifle, pistol and gloved arms attached to the camera, from `models/`
# (built from chamfered boxes and cylinders at low quality); recoil, sway, walk bob, aiming, magazine reload and weapon draw animations.
# Does not touch the simulation; only draws the state given by `main.gd`.
#
# The weapon is drawn with a narrower field of view than the scene (`VIEW_FOV`); the shader
# scales x and y in view space (see `viewmodel.gdshader`).
class_name SkirmishWeaponView
extends Node3D

const VIEWMODEL := preload("res://viewmodel.gdshader")
const VIEW_FOV := 52.0

## Weapon position relative to the camera when hip-firing and aiming (per weapon).
const HIP := [Vector3(0.108, -0.112, -0.48), Vector3(0.09, -0.1, -0.48)]
const AIM := [Vector3(0.0, -0.0795, -0.3), Vector3(0.0, -0.066, -0.36)]
## The same, for the detailed models: their sights sit higher and the rifle is longer.
const MODEL_HIP := [Vector3(0.135, -0.177, -0.414), Vector3(0.098, -0.104, -0.405)]
const MODEL_TURN := [Vector3(0.025, 0.1, -0.055), Vector3(0.02, 0.16, -0.08)]
const MODEL_AIM := [Vector3(0.0, -0.1325, -0.2), Vector3(0.0, -0.0625, -0.46)]
const MAGAZINE_REST := [Vector3(0, -0.05, -0.04), Vector3(0, -0.06, 0.045)]

## Use the detailed models; set before adding to the tree.
var detailed := false
var weapon := 0
var aim := 0.0
var _guns: Array[Node3D] = []
var _magazines: Array[Node3D] = []
var _muzzles: Array[Node3D] = []
var _flashes: Array[Node3D] = []
var _bolts: Array[Node3D] = []
var _support: Array[MeshInstance3D] = []
var _trigger: Array[MeshInstance3D] = []
var _motion: Array = []
var _pose := PackedFloat32Array()
var _flash_light: OmniLight3D
var _flash_time := 0.0
var _recoil := Vector3.ZERO      # yaw (x), pitch up (y), back (z)
var _recoil_velocity := Vector3.ZERO
var _sway := Vector2.ZERO
var _bob_phase := 0.0
var _bob := 0.0
var _lowered := 1.0               # 1 = weapon lowered, 0 = ready
var _shown_weapon := 0
var _land := 0.0
var _bolt := 0.0
## Sprint pose (weapon turns sideways): blends smoothly; dropped immediately on fire.
var _sprint := 0.0
var _fire_hold := 0.0
var _fov_scale := 1.0
var _materials := {}


func _mat(name: String) -> ShaderMaterial:
	if _materials.has(name):
		return _materials[name]
	# Color, metallic, roughness, grain.
	var specs := {
		"metal": [Color(0.15, 0.16, 0.175), 0.6, 0.4, 0.5],
		"dark": [Color(0.065, 0.068, 0.075), 0.45, 0.48, 0.4],
		"polymer": [Color(0.115, 0.12, 0.115), 0.0, 0.68, 0.8],
		"tan": [Color(0.44, 0.37, 0.26), 0.0, 0.62, 0.7],
		"steel": [Color(0.42, 0.43, 0.45), 0.75, 0.28, 0.3],
		"glove": [Color(0.085, 0.085, 0.09), 0.0, 0.82, 0.9],
		"sleeve": [Color(0.2, 0.22, 0.16), 0.0, 0.9, 1.0],
		"brass": [Color(0.78, 0.58, 0.22), 0.9, 0.3, 0.2],
		"lens": [Color(0.02, 0.05, 0.07), 0.9, 0.05, 0.0],
	}
	var s: Array = specs[name]
	var material := ShaderMaterial.new()
	material.shader = VIEWMODEL
	material.set_shader_parameter("albedo", s[0])
	material.set_shader_parameter("metallic", s[1])
	material.set_shader_parameter("roughness", s[2])
	material.set_shader_parameter("grain", s[3])
	_materials[name] = material
	return material


func _part(parent: Node3D, mesh: Mesh, material: Material, at: Vector3, rot: Vector3 = Vector3.ZERO) -> MeshInstance3D:
	var instance := MeshInstance3D.new()
	instance.mesh = mesh
	instance.material_override = material
	instance.position = at
	instance.rotation_degrees = rot
	instance.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	instance.gi_mode = GeometryInstance3D.GI_MODE_DISABLED
	# The shader moves vertices, so the culling box is unreliable; always draw.
	instance.extra_cull_margin = 4.0
	parent.add_child(instance)
	return instance


func _box(parent: Node3D, material: String, size: Vector3, at: Vector3, rot: Vector3 = Vector3.ZERO, bevel: float = 0.0035) -> MeshInstance3D:
	return _part(parent, SkirmishShapes.chamfer_box(size, bevel), _mat(material), at, rot)


## Cylinder with its axis along z.
func _tube(parent: Node3D, material: String, radius: float, length: float, at: Vector3, sides: int = 20) -> MeshInstance3D:
	var mesh := CylinderMesh.new()
	mesh.top_radius = radius
	mesh.bottom_radius = radius
	mesh.height = length
	mesh.radial_segments = sides
	mesh.rings = 1
	return _part(parent, mesh, _mat(material), at, Vector3(90, 0, 0))


func _ready() -> void:
	_guns = [_build_rifle(), _build_pistol()]
	_guns[1].visible = false
	if detailed:
		_use_models()
	_flash_light = OmniLight3D.new()
	_flash_light.light_color = Color(1.0, 0.72, 0.38)
	_flash_light.omni_range = 6.0
	_flash_light.light_energy = 0.0
	_flash_light.position = Vector3(0.15, -0.05, -1.0)
	_flash_light.light_volumetric_fog_energy = 0.0
	add_child(_flash_light)


## Replaces the box-built weapons with the detailed models, keeping the animated nodes.
func _use_models() -> void:
	var arms: Node = load("res://models/arms.glb").instantiate()
	_motion = load("res://models/reload.json").data
	_pose.resize(19)
	for index in 2:
		var gun := _guns[index]
		var bolt := _bolts[index]
		var magazine := _magazines[index]
		for child in gun.get_children():
			if child not in [bolt, magazine, _muzzles[index], _flashes[index]]:
				child.free()
		for child in bolt.get_children() + magazine.get_children():
			child.free()
		var model: Node = load("res://models/%s.glb" % ["rifle", "pistol"][index]).instantiate()
		_adopt(model, "body", gun)
		_adopt(model, "magazine", magazine).position -= MAGAZINE_REST[index]
		if index == 1:
			_adopt(model, "slide", bolt)
		var prefix := "rifle" if index == 0 else "pistol"
		_trigger.append(_adopt(arms, prefix + "R", gun))
		_support.append(_adopt(arms, prefix + "L", gun))
		model.free()
		var at := Vector3(0, 0.064, -0.463) if index == 0 else Vector3(0, 0.043, -0.144)
		_muzzles[index].position = at
		_flashes[index].position = at + Vector3(0, 0, -0.02)
	arms.free()
	var dot := SphereMesh.new()
	dot.radius = 0.0011
	dot.height = 0.0022
	_part(_guns[0], dot, _emissive(Color(1.0, 0.055, 0.025), 5.0), Vector3(0, 0.1325, -0.087))


## Copies a mesh of a glTF scene into the weapon, with the viewmodel projection.
func _adopt(model: Node, part: String, parent: Node3D, tint := 1.0, metal := 1.0, rough := 1.0) -> MeshInstance3D:
	var source := model.find_child(part, true, false) as MeshInstance3D
	var maps := source.mesh.surface_get_material(0) as StandardMaterial3D
	var material := ShaderMaterial.new()
	material.shader = preload("res://viewmodel_textured.gdshader")
	material.set_shader_parameter("paint", maps.albedo_texture)
	material.set_shader_parameter("packed_rm", maps.roughness_texture)
	material.set_shader_parameter("relief", maps.normal_texture)
	material.set_shader_parameter("tint", tint)
	material.set_shader_parameter("metal", metal)
	material.set_shader_parameter("rough", rough)
	return _part(parent, source.mesh, material, source.position, source.rotation_degrees)


func _emissive(color: Color, energy: float) -> ShaderMaterial:
	var material := ShaderMaterial.new()
	material.shader = preload("res://viewmodel_dot.gdshader")
	material.set_shader_parameter("emission", color)
	material.set_shader_parameter("emission_energy", energy)
	return material


## Muzzle flash: two crossed planes and a camera-facing glow; additive.
func _build_flash(parent: Node3D, at: Vector3, size: float) -> Node3D:
	var flash := Node3D.new()
	flash.position = at
	var shader := Shader.new()
	shader.code = """
shader_type spatial;
render_mode unshaded, blend_add, cull_disabled, depth_test_disabled, shadows_disabled;
global uniform float viewmodel_fov_scale;
uniform float streak = 0.0;
void vertex() {
	vec4 view = MODELVIEW_MATRIX * vec4(VERTEX, 1.0);
	view.xy *= viewmodel_fov_scale;
	POSITION = PROJECTION_MATRIX * view;
}
void fragment() {
	vec2 d = UV - 0.5;
	// Star-shaped glow: hot white at the center, orange at the tips.
	float r = length(d * vec2(1.0, mix(1.0, 2.6, streak)));
	float core = smoothstep(0.5, 0.0, r);
	float spikes = pow(max(0.0, 1.0 - abs(d.x * d.y) * 60.0), 3.0) * smoothstep(0.5, 0.1, length(d));
	float a = clamp(core * core * 1.6 + spikes * 0.5 * (1.0 - streak), 0.0, 1.0);
	ALBEDO = mix(vec3(1.0, 0.42, 0.1), vec3(1.0, 0.92, 0.75), core) * a * 2.2;
	ALPHA = a;
}
"""
	# Two parts: a flame tongue extending forward from the muzzle and a camera-facing star glow.
	for i in 2:
		var material := ShaderMaterial.new()
		material.shader = shader
		material.set_shader_parameter("streak", 1.0 if i == 0 else 0.0)
		material.render_priority = 10
		var quad := QuadMesh.new()
		quad.size = Vector2(size * 1.6, size * 0.9) if i == 0 else Vector2(size * 1.3, size * 1.3)
		var instance := _part(flash, quad, material, Vector3.ZERO)
		if i == 0:
			# The plane extends along the barrel axis and faces the camera.
			instance.rotation_degrees = Vector3(0, 80, 0)
			instance.position = Vector3(0, 0, -size * 0.5)
	flash.visible = false
	parent.add_child(flash)
	return flash


## Arm: gloved hand and a sleeve from hand to elbow.
func _build_arm(parent: Node3D, hand: Vector3, elbow: Vector3, grip_rot: Vector3) -> void:
	_box(parent, "glove", Vector3(0.05, 0.05, 0.09), hand, grip_rot, 0.012)
	var dir := (elbow - hand).normalized()
	var arm := CapsuleMesh.new()
	arm.radius = 0.034
	arm.height = hand.distance_to(elbow)
	var instance := _part(parent, arm, _mat("sleeve"), hand + dir * (arm.height * 0.5 + 0.025))
	# The capsule's axis (local Y) runs from hand to elbow.
	instance.basis = Basis(Quaternion(Vector3.UP, dir))
	_box(parent, "glove", Vector3(0.072, 0.072, 0.03), hand + dir * 0.06, Vector3.ZERO, 0.012).basis = Basis(Quaternion(Vector3.BACK, dir))


func _build_rifle() -> Node3D:
	var gun := Node3D.new()
	add_child(gun)
	# Upper and lower receiver.
	_box(gun, "metal", Vector3(0.044, 0.046, 0.25), Vector3(0, 0.02, 0.01))
	_box(gun, "dark", Vector3(0.04, 0.04, 0.16), Vector3(0, -0.018, 0.04))
	_box(gun, "dark", Vector3(0.036, 0.055, 0.06), Vector3(0, -0.04, -0.04))                  # magazine well
	_box(gun, "dark", Vector3(0.002, 0.02, 0.06), Vector3(0.0225, 0.022, 0.0), Vector3.ZERO, 0.0) # ejection port
	_box(gun, "steel", Vector3(0.006, 0.014, 0.05), Vector3(0.022, 0.022, 0.0))
	_box(gun, "metal", Vector3(0.012, 0.012, 0.02), Vector3(0.026, 0.01, 0.07))               # forward assist
	# Handguard: cooling slots on the sides, grip underneath.
	_box(gun, "tan", Vector3(0.05, 0.054, 0.3), Vector3(0, 0.018, -0.265), Vector3.ZERO, 0.006)
	for i in 6:
		for sx in [-1.0, 1.0]:
			_box(gun, "dark", Vector3(0.003, 0.011, 0.03), Vector3(sx * 0.0245, 0.022, -0.15 - i * 0.045), Vector3.ZERO, 0.0)
	_box(gun, "dark", Vector3(0.03, 0.02, 0.09), Vector3(0, -0.018, -0.22))
	_box(gun, "polymer", Vector3(0.028, 0.075, 0.032), Vector3(0, -0.06, -0.2), Vector3(10, 0, 0), 0.008)  # vertical grip
	# Barrel and flash hider.
	_tube(gun, "steel", 0.0095, 0.2, Vector3(0, 0.018, -0.5))
	_tube(gun, "dark", 0.0155, 0.065, Vector3(0, 0.018, -0.615), 14)
	for i in 3:
		_tube(gun, "steel", 0.0165, 0.006, Vector3(0, 0.018, -0.595 - i * 0.02), 14)
	_box(gun, "dark", Vector3(0.022, 0.026, 0.03), Vector3(0, 0.03, -0.43))                   # gas block
	# Top rail and its teeth.
	_box(gun, "dark", Vector3(0.02, 0.008, 0.5), Vector3(0, 0.047, -0.14), Vector3.ZERO, 0.002)
	for i in 14:
		_box(gun, "metal", Vector3(0.023, 0.005, 0.01), Vector3(0, 0.052, 0.09 - i * 0.035), Vector3.ZERO, 0.0015)
	# Red dot sight: base, frame, glass and dot.
	_box(gun, "dark", Vector3(0.03, 0.014, 0.065), Vector3(0, 0.06, -0.02))
	for sx in [-1.0, 1.0]:
		_box(gun, "dark", Vector3(0.005, 0.038, 0.05), Vector3(sx * 0.0165, 0.0845, -0.02), Vector3.ZERO, 0.002)
	_box(gun, "dark", Vector3(0.038, 0.005, 0.05), Vector3(0, 0.1045, -0.02), Vector3.ZERO, 0.002)
	_box(gun, "metal", Vector3(0.012, 0.012, 0.012), Vector3(0.024, 0.07, -0.02))            # adjustment knob
	var dot := SphereMesh.new()
	dot.radius = 0.0013
	dot.height = 0.0026
	_part(gun, dot, _emissive(Color(1.0, 0.12, 0.06), 16.0), Vector3(0, 0.0795, -0.02))
	# Backup front sight.
	_box(gun, "dark", Vector3(0.014, 0.016, 0.014), Vector3(0, 0.058, -0.39))
	# Grip, trigger and trigger guard.
	_box(gun, "polymer", Vector3(0.032, 0.1, 0.042), Vector3(0, -0.082, 0.1), Vector3(-16, 0, 0), 0.009)
	_box(gun, "dark", Vector3(0.006, 0.006, 0.065), Vector3(0, -0.058, 0.04))
	_box(gun, "dark", Vector3(0.006, 0.03, 0.006), Vector3(0, -0.045, 0.01))
	_box(gun, "steel", Vector3(0.005, 0.022, 0.008), Vector3(0, -0.042, 0.045), Vector3(-15, 0, 0), 0.0015)
	# Stock: tube, body, butt plate.
	_tube(gun, "dark", 0.014, 0.17, Vector3(0, 0.02, 0.215), 14)
	_box(gun, "polymer", Vector3(0.036, 0.062, 0.14), Vector3(0, 0.004, 0.25), Vector3.ZERO, 0.008)
	_box(gun, "polymer", Vector3(0.04, 0.105, 0.022), Vector3(0, -0.012, 0.325), Vector3.ZERO, 0.007)
	_box(gun, "tan", Vector3(0.03, 0.016, 0.08), Vector3(0, 0.04, 0.24))                     # cheek rest
	# Charging handle: cycles back and forth on fire.
	var bolt := Node3D.new()
	gun.add_child(bolt)
	_box(bolt, "steel", Vector3(0.016, 0.01, 0.028), Vector3(0.03, 0.03, -0.045))
	_bolts.append(bolt)
	# Magazine: separate node, drops during reload.
	var magazine := Node3D.new()
	magazine.position = MAGAZINE_REST[0]
	gun.add_child(magazine)
	_box(magazine, "dark", Vector3(0.027, 0.085, 0.05), Vector3(0, -0.055, -0.006), Vector3(10, 0, 0), 0.004)
	_box(magazine, "dark", Vector3(0.027, 0.065, 0.05), Vector3(0, -0.118, -0.024), Vector3(20, 0, 0), 0.004)
	_box(magazine, "tan", Vector3(0.03, 0.014, 0.054), Vector3(0, -0.15, -0.037), Vector3(20, 0, 0), 0.003)
	_magazines.append(magazine)
	var muzzle := Node3D.new()
	muzzle.position = Vector3(0, 0.018, -0.65)
	gun.add_child(muzzle)
	_muzzles.append(muzzle)
	_flashes.append(_build_flash(gun, Vector3(0, 0.018, -0.67), 0.13))
	# Arms: right hand on the grip, left hand on the vertical grip.
	_build_arm(gun, Vector3(0.002, -0.088, 0.108), Vector3(0.11, -0.2, 0.42), Vector3(-16, 0, 0))
	_build_arm(gun, Vector3(-0.004, -0.07, -0.2), Vector3(-0.2, -0.22, 0.16), Vector3(10, 0, 0))
	return gun


func _build_pistol() -> Node3D:
	var gun := Node3D.new()
	add_child(gun)
	# Slide is a separate node: cycles back and forth on fire.
	var slide := Node3D.new()
	gun.add_child(slide)
	_box(slide, "metal", Vector3(0.03, 0.036, 0.2), Vector3(0, 0.03, -0.03), Vector3.ZERO, 0.005)
	for i in 6:
		for sx in [-1.0, 1.0]:
			_box(slide, "dark", Vector3(0.002, 0.026, 0.004), Vector3(sx * 0.0152, 0.032, 0.025 + i * 0.008), Vector3.ZERO, 0.0)
	_box(slide, "dark", Vector3(0.006, 0.01, 0.006), Vector3(0, 0.052, -0.12), Vector3.ZERO, 0.001)   # front sight
	for sx in [-1.0, 1.0]:
		_box(slide, "dark", Vector3(0.007, 0.01, 0.008), Vector3(sx * 0.009, 0.052, 0.06), Vector3.ZERO, 0.001)  # rear sight
	var dot := SphereMesh.new()
	dot.radius = 0.0016
	dot.height = 0.0032
	_part(slide, dot, _emissive(Color(0.3, 1.0, 0.4), 9.0), Vector3(0, 0.058, -0.12))
	_bolts.append(slide)
	_box(gun, "polymer", Vector3(0.028, 0.03, 0.17), Vector3(0, 0.0, -0.02), Vector3.ZERO, 0.005)
	_box(gun, "dark", Vector3(0.02, 0.012, 0.05), Vector3(0, -0.02, -0.08))                             # accessory rail
	_box(gun, "polymer", Vector3(0.03, 0.115, 0.05), Vector3(0, -0.064, 0.045), Vector3(-14, 0, 0), 0.01)
	_box(gun, "dark", Vector3(0.006, 0.006, 0.055), Vector3(0, -0.034, -0.012))
	_box(gun, "dark", Vector3(0.006, 0.024, 0.006), Vector3(0, -0.024, -0.038))
	_box(gun, "steel", Vector3(0.005, 0.018, 0.007), Vector3(0, -0.022, -0.004), Vector3(-12, 0, 0), 0.0015)
	_tube(gun, "steel", 0.0075, 0.03, Vector3(0, 0.03, -0.135), 12)
	var magazine := Node3D.new()
	magazine.position = MAGAZINE_REST[1]
	gun.add_child(magazine)
	_box(magazine, "dark", Vector3(0.024, 0.11, 0.036), Vector3(0, 0, 0), Vector3(-14, 0, 0), 0.004)
	_box(magazine, "tan", Vector3(0.028, 0.012, 0.042), Vector3(0, -0.057, 0.014), Vector3(-14, 0, 0), 0.003)
	_magazines.append(magazine)
	var muzzle := Node3D.new()
	muzzle.position = Vector3(0, 0.03, -0.155)
	gun.add_child(muzzle)
	_muzzles.append(muzzle)
	_flashes.append(_build_flash(gun, Vector3(0, 0.03, -0.165), 0.085))
	_build_arm(gun, Vector3(0.0, -0.078, 0.062), Vector3(0.1, -0.2, 0.4), Vector3(-14, 0, 0))
	_build_arm(gun, Vector3(-0.026, -0.09, 0.05), Vector3(-0.2, -0.22, 0.34), Vector3(-14, 20, 0))
	return gun


## Where the muzzle appears in the world (start point of the bullet tracer). Since the weapon is
## drawn with a narrower field of view, this computes the on-screen position, not the actual one.
func muzzle_position() -> Vector3:
	var camera := get_parent() as Node3D
	var local := camera.global_transform.affine_inverse() * _muzzles[_shown_weapon].global_position
	local.x *= _fov_scale
	local.y *= _fov_scale
	return camera.global_transform * local


func fire() -> void:
	var heavy := 1.0 if _shown_weapon == 0 else 1.6
	var ads := lerpf(1.0, 0.4, aim)
	_recoil_velocity += Vector3(randf_range(-0.7, 0.7) * ads, 1.5 * heavy * ads, 2.8 * heavy * ads)
	_bolt = 1.0
	# The weapon must face forward when firing: the sprint pose is dropped instantly and stays off briefly.
	_sprint = 0.0
	_fire_hold = 0.45
	var flash := _flashes[_shown_weapon]
	flash.visible = true
	flash.get_child(1).rotation.z = randf() * TAU
	flash.scale = Vector3.ONE * randf_range(0.75, 1.25)
	_flash_time = 0.04
	_flash_light.light_energy = 1.3


## Trigger held: the sprint pose is dropped the same frame (so the first shot leaves a forward-facing barrel).
func hold_fire() -> void:
	_sprint = 0.0
	_fire_hold = maxf(_fire_hold, 0.2)


func land(strength: float) -> void:
	_land = clampf(strength, 0.0, 1.0)


## `camera_fov`: scene camera field of view; `speed`: horizontal speed; `reload`: 0..1 reload
## progress (0 = not reloading); `look`: mouse movement this frame (radians).
func update(delta: float, camera_fov: float, new_weapon: int, aiming: bool, speed: float, grounded: bool, sprinting: bool, reload: float, look: Vector2, empty := false) -> void:
	weapon = new_weapon
	# When aiming, the weapon's field of view also narrows a bit (the sight comes closer).
	_fov_scale = tan(deg_to_rad(camera_fov) * 0.5) / tan(deg_to_rad(lerpf(VIEW_FOV, VIEW_FOV * 0.78, aim)) * 0.5)
	RenderingServer.global_shader_parameter_set("viewmodel_fov_scale", _fov_scale)
	# On weapon switch, the old one lowers first, then the new one rises.
	if weapon != _shown_weapon:
		_lowered = move_toward(_lowered, 1.0, delta * 7.0)
		if _lowered >= 1.0:
			_guns[_shown_weapon].visible = false
			_shown_weapon = weapon
			_guns[_shown_weapon].visible = true
	else:
		_lowered = move_toward(_lowered, 0.0, delta * 5.0)
	var want_aim := 1.0 if aiming and reload <= 0.0 and weapon == _shown_weapon else 0.0
	aim = lerpf(aim, want_aim, 1.0 - exp(-delta * 16.0))

	# Recoil spring: recovers quickly.
	_recoil_velocity += (-_recoil * 210.0 - _recoil_velocity * 23.0) * delta
	_recoil += _recoil_velocity * delta
	_bolt = move_toward(_bolt, 0.0, delta * 16.0)
	_bolts[_shown_weapon].position.z = sin(_bolt * PI) * (0.03 if _shown_weapon == 0 else 0.035)

	# Sway: the weapon lags behind the view.
	_sway = _sway.lerp(Vector2(clampf(-look.x * 1.4, -0.05, 0.05), clampf(look.y * 1.4, -0.04, 0.04)), 1.0 - exp(-delta * 12.0))
	var moving := clampf(speed / 5.6, 0.0, 1.4) if grounded else 0.0
	_bob = lerpf(_bob, moving, 1.0 - exp(-delta * 8.0))
	_bob_phase += delta * (5.5 + speed * 1.15)
	_land = move_toward(_land, 0.0, delta * 4.0)
	var bob_scale := lerpf(1.0, 0.15, aim)
	var bob := Vector3(cos(_bob_phase) * 0.006, -absf(sin(_bob_phase)) * 0.007, 0.0) * _bob * bob_scale

	var gun := _guns[_shown_weapon]
	var hip: Vector3 = (MODEL_HIP if detailed else HIP)[_shown_weapon]
	var base := hip.lerp((MODEL_AIM if detailed else AIM)[_shown_weapon], aim)
	_fire_hold = maxf(_fire_hold - delta, 0.0)
	var want_sprint := 1.0 if sprinting and grounded and aim < 0.2 and reload <= 0.0 and _fire_hold <= 0.0 else 0.0
	_sprint = lerpf(_sprint, want_sprint, 1.0 - exp(-delta * (9.0 if want_sprint > 0.0 else 22.0)))
	var sprint := _sprint
	gun.position = base + bob + Vector3(_sway.x * 0.2, _sway.y * 0.2 - _land * 0.025 - _lowered * 0.2, _recoil.z * 0.02 + sprint * 0.03)
	var rot := Vector3(_recoil.y * 0.03 + _sway.y * 0.5 - _lowered * 0.9, _recoil.x * 0.012 + _sway.x * 0.6, _sway.x * 0.9 + cos(_bob_phase) * 0.01 * _bob * bob_scale)
	if detailed:
		rot += MODEL_TURN[_shown_weapon] * (1.0 - aim)
	rot += Vector3(-0.18, 0.55, 0.15) * sprint * (1.0 - aim)

	# Reload: the weapon tilts and lowers; the magazine drops and a new one is inserted.
	var magazine := _magazines[_shown_weapon]
	var rest: Vector3 = MAGAZINE_REST[_shown_weapon]
	if detailed:
		var frames: Array = _motion[_shown_weapon]
		var time := (reload if weapon == _shown_weapon else 0.0) * (frames.size() - 1)
		var frame := mini(floori(time), frames.size() - 2)
		for k in _pose.size():
			_pose[k] = lerpf(frames[frame][k], frames[frame + 1][k], time - frame)
		gun.position += Vector3(_pose[0], _pose[1], _pose[2])
		rot += Vector3(_pose[3], _pose[4], _pose[5])
		magazine.position = rest + Vector3(_pose[6], _pose[7], _pose[8])
		magazine.rotation = Vector3(_pose[9], _pose[10], _pose[11])
		# Rotate around the magazine pivot while maintaining contact with its surface.
		var left := _support[_shown_weapon]
		left.basis = magazine.basis
		left.position = magazine.position - left.basis * rest + Vector3(_pose[12], _pose[13], _pose[14])
		left.set_blend_shape_value(0, _pose[15])
		left.set_blend_shape_value(1, _pose[16])
		_trigger[_shown_weapon].set_blend_shape_value(0, _pose[17])
		if _shown_weapon == 1 and empty and reload > 0.0:
			_bolts[1].position.z = _pose[18] * 0.031
	elif reload > 0.0:
		var t := reload
		var tilt := smoothstep(0.0, 0.14, t) * (1.0 - smoothstep(0.84, 1.0, t))
		rot += Vector3(0.3, 0.12, -0.55) * tilt
		gun.position += Vector3(0.015, -0.035, 0.02) * tilt
		# 0.15–0.45 magazine drops, 0.45–0.7 new one comes up from below.
		var drop := smoothstep(0.15, 0.4, t) * (1.0 - smoothstep(0.5, 0.72, t))
		magazine.position = rest + Vector3(0, -0.2, 0.03) * drop
		magazine.visible = not (t > 0.38 and t < 0.5)
		# Charging motion at the end.
		var rack := smoothstep(0.8, 0.86, t) * (1.0 - smoothstep(0.9, 0.97, t))
		_bolts[_shown_weapon].position.z = rack * 0.035
		gun.position += Vector3(0, 0, 0.012) * rack
	else:
		magazine.position = rest
		magazine.visible = true
	gun.rotation = rot

	if _flash_time > 0.0:
		_flash_time -= delta
		if _flash_time <= 0.0:
			for flash in _flashes:
				flash.visible = false
	_flash_light.light_energy = move_toward(_flash_light.light_energy, 0.0, delta * 50.0)
