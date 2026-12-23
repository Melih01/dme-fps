# Opponent appearance: a skinned soldier from `models/soldier.glb` (built from boxes and spheres at
# low quality). Placed at the body center; the upper body tilts with the view pitch and the legs swing with speed. Each player has its own accent color.
class_name SkirmishAvatar
extends Node3D

const COLORS := [Color(0.2, 0.75, 1.0), Color(1.0, 0.5, 0.15), Color(0.95, 0.25, 0.75), Color(0.55, 1.0, 0.25)]

## Use the detailed model; set once from the quality level.
static var detailed := false

var slot := 0
var dying := 0.0
var _skeleton: Skeleton3D
var _upper: Node3D
var _legs: Array[Node3D] = []
var _muzzle: Node3D
var _flash: MeshInstance3D
var _flash_light: OmniLight3D
var _flash_time := 0.0
var _phase := 0.0
var _stride := 0.0
var _recoil := 0.0
var _body: Node3D


func _material(color: Color, roughness: float, metallic: float = 0.0) -> StandardMaterial3D:
	var material := StandardMaterial3D.new()
	material.albedo_color = color
	material.roughness = roughness
	material.metallic = metallic
	# Very slight self-illumination so the silhouette stays visible even in shadow.
	material.emission_enabled = true
	material.emission = color
	material.emission_energy_multiplier = 0.12
	return material


func _box(parent: Node3D, material: Material, size: Vector3, at: Vector3, rot: Vector3 = Vector3.ZERO, bevel: float = 0.02) -> MeshInstance3D:
	var instance := MeshInstance3D.new()
	instance.mesh = SkirmishShapes.chamfer_box(size, bevel)
	instance.material_override = material
	instance.position = at
	instance.rotation_degrees = rot
	parent.add_child(instance)
	return instance


func setup(player_slot: int) -> void:
	slot = player_slot
	_body = Node3D.new()
	add_child(_body)
	if detailed:
		_build_soldier()
	else:
		_build_boxes()
	_build_flash()


func _build_soldier() -> void:
	var model: Node3D = load("res://models/soldier.glb").instantiate()
	_body.add_child(model)
	_skeleton = model.find_children("*", "Skeleton3D", true, false)[0]
	for mesh: MeshInstance3D in model.find_children("*", "MeshInstance3D", true, false):
		var material := mesh.mesh.surface_get_material(0).duplicate() as StandardMaterial3D
		material.emission_enabled = true
		if material.albedo_texture:
			# Very slight self-illumination so the silhouette stays visible even in shadow.
			material.emission_texture = material.albedo_texture
			material.emission = Color.WHITE
			material.emission_operator = BaseMaterial3D.EMISSION_OP_MULTIPLY
			material.emission_energy_multiplier = 0.1
		else:
			# Arm bands in the player's color.
			var accent: Color = COLORS[slot % COLORS.size()]
			material.albedo_color = accent
			material.emission = accent
			material.emission_energy_multiplier = 1.1
			mesh.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		mesh.material_override = material
		# The pose changes every frame; the rest-pose bounds would cull a toppled body.
		mesh.extra_cull_margin = 2.0
	var chest := BoneAttachment3D.new()
	_skeleton.add_child(chest)
	chest.bone_name = "upper"
	_muzzle = Node3D.new()
	_muzzle.position = Vector3(0.095, 0.547, -0.82) - _skeleton.get_bone_global_rest(_skeleton.find_bone("upper")).origin
	chest.add_child(_muzzle)


## Bends a bone around its X axis; every bone of the model rests unrotated.
func _bend(bone: String, angle: float) -> void:
	_skeleton.set_bone_pose_rotation(_skeleton.find_bone(bone), Quaternion(Vector3.RIGHT, angle))


func _build_boxes() -> void:
	var accent: Color = COLORS[slot % COLORS.size()]
	var cloth := _material(Color(0.3, 0.32, 0.25), 0.9)
	var armor := _material(Color(0.17, 0.18, 0.2).lerp(accent, 0.12), 0.55, 0.15)
	var dark := _material(Color(0.09, 0.095, 0.1), 0.6, 0.2)
	var gun_metal := _material(Color(0.1, 0.105, 0.115), 0.4, 0.6)
	var glow := StandardMaterial3D.new()
	glow.albedo_color = accent
	glow.emission_enabled = true
	glow.emission = accent
	glow.emission_energy_multiplier = 4.0
	glow.roughness = 0.4

	# Legs: swing from the hip (y = −0.05).
	for sx in [-1.0, 1.0]:
		var hip := Node3D.new()
		hip.position = Vector3(sx * 0.1, -0.05, 0.0)
		_body.add_child(hip)
		_box(hip, cloth, Vector3(0.16, 0.44, 0.19), Vector3(0, -0.22, 0), Vector3.ZERO, 0.04)
		_box(hip, cloth, Vector3(0.135, 0.4, 0.155), Vector3(0, -0.6, 0.01), Vector3.ZERO, 0.035)
		_box(hip, dark, Vector3(0.145, 0.1, 0.27), Vector3(0, -0.8, -0.04), Vector3.ZERO, 0.03)
		_box(hip, armor, Vector3(0.15, 0.13, 0.06), Vector3(0, -0.41, -0.085), Vector3.ZERO, 0.02)  # knee pad
		_box(hip, dark, Vector3(0.05, 0.16, 0.1), Vector3(sx * 0.1, -0.16, 0.0))                     # holster / pouch
		_legs.append(hip)
	_box(_body, cloth, Vector3(0.36, 0.18, 0.23), Vector3(0, 0.02, 0), Vector3.ZERO, 0.04)
	_box(_body, dark, Vector3(0.38, 0.055, 0.25), Vector3(0, 0.085, 0))                             # belt
	for i in 3:
		_box(_body, dark, Vector3(0.085, 0.1, 0.05), Vector3(-0.11 + i * 0.11, 0.045, -0.135))      # magazine pouches

	# Upper body: tilts forward/back from chest height (y = 0.25).
	_upper = Node3D.new()
	_upper.position = Vector3(0, 0.25, 0)
	_body.add_child(_upper)
	_box(_upper, cloth, Vector3(0.41, 0.4, 0.23), Vector3(0, 0.07, 0), Vector3.ZERO, 0.05)
	_box(_upper, armor, Vector3(0.34, 0.32, 0.29), Vector3(0, 0.09, 0.0), Vector3.ZERO, 0.04)        # vest
	_box(_upper, armor, Vector3(0.28, 0.3, 0.11), Vector3(0, 0.1, 0.18), Vector3.ZERO, 0.03)         # backpack
	_box(_upper, glow, Vector3(0.05, 0.22, 0.012), Vector3(0, 0.11, 0.24), Vector3.ZERO, 0.0)        # accent stripe on the back
	_box(_upper, glow, Vector3(0.2, 0.025, 0.012), Vector3(0, 0.2, -0.149), Vector3.ZERO, 0.0)       # accent stripe on the chest
	for sx in [-1.0, 1.0]:
		_box(_upper, armor, Vector3(0.14, 0.12, 0.21), Vector3(sx * 0.25, 0.25, 0.0), Vector3.ZERO, 0.035)
		_box(_upper, glow, Vector3(0.012, 0.07, 0.13), Vector3(sx * 0.322, 0.25, 0.0), Vector3.ZERO, 0.0)  # shoulder marker
	# Neck, head, helmet, visor.
	_box(_upper, dark, Vector3(0.1, 0.08, 0.1), Vector3(0, 0.3, 0.0))
	var head := SphereMesh.new()
	head.radius = 0.108
	head.height = 0.23
	var head_instance := MeshInstance3D.new()
	head_instance.mesh = head
	head_instance.material_override = dark
	head_instance.position = Vector3(0, 0.44, -0.005)
	_upper.add_child(head_instance)
	var helmet := SphereMesh.new()
	helmet.radius = 0.132
	helmet.height = 0.17
	helmet.is_hemisphere = true
	var helmet_instance := MeshInstance3D.new()
	helmet_instance.mesh = helmet
	helmet_instance.material_override = armor
	helmet_instance.position = Vector3(0, 0.45, 0.005)
	_upper.add_child(helmet_instance)
	_box(_upper, armor, Vector3(0.275, 0.03, 0.285), Vector3(0, 0.455, 0.0), Vector3.ZERO, 0.012)     # helmet rim
	for sx in [-1.0, 1.0]:
		_box(_upper, dark, Vector3(0.03, 0.09, 0.08), Vector3(sx * 0.125, 0.43, 0.01))                # ear protector
	_box(_upper, glow, Vector3(0.16, 0.036, 0.02), Vector3(0, 0.425, -0.105), Vector3.ZERO, 0.0)      # visor
	# Arms hold the rifle forward: upper arm and forearm.
	_box(_upper, cloth, Vector3(0.105, 0.11, 0.3), Vector3(0.235, 0.14, -0.1), Vector3(25, -8, 0), 0.035)
	_box(_upper, cloth, Vector3(0.09, 0.09, 0.28), Vector3(0.16, 0.1, -0.3), Vector3(-8, -38, 0), 0.03)
	_box(_upper, cloth, Vector3(0.105, 0.11, 0.3), Vector3(-0.235, 0.14, -0.12), Vector3(22, 12, 0), 0.035)
	_box(_upper, cloth, Vector3(0.09, 0.09, 0.32), Vector3(-0.13, 0.09, -0.36), Vector3(-6, 42, 0), 0.03)
	_box(_upper, dark, Vector3(0.08, 0.08, 0.09), Vector3(0.07, 0.085, -0.43))                       # hands
	_box(_upper, dark, Vector3(0.08, 0.08, 0.09), Vector3(0.06, 0.1, -0.62))
	# Rifle.
	_box(_upper, gun_metal, Vector3(0.05, 0.075, 0.42), Vector3(0.07, 0.16, -0.4), Vector3.ZERO, 0.012)
	_box(_upper, _material(Color(0.4, 0.34, 0.24), 0.65), Vector3(0.056, 0.06, 0.26), Vector3(0.07, 0.165, -0.66), Vector3.ZERO, 0.012)
	_box(_upper, gun_metal, Vector3(0.024, 0.024, 0.2), Vector3(0.07, 0.17, -0.88), Vector3.ZERO, 0.006)
	_box(_upper, gun_metal, Vector3(0.034, 0.14, 0.055), Vector3(0.07, 0.065, -0.44), Vector3(14, 0, 0), 0.008)
	_box(_upper, gun_metal, Vector3(0.04, 0.045, 0.045), Vector3(0.07, 0.22, -0.42), Vector3.ZERO, 0.008)
	_box(_upper, gun_metal, Vector3(0.042, 0.075, 0.2), Vector3(0.07, 0.15, -0.1), Vector3.ZERO, 0.012)
	_muzzle = Node3D.new()
	_muzzle.position = Vector3(0.07, 0.17, -1.0)
	_upper.add_child(_muzzle)


func _build_flash() -> void:
	var quad := QuadMesh.new()
	quad.size = Vector2(0.5, 0.5)
	var flash_material := StandardMaterial3D.new()
	flash_material.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	flash_material.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	flash_material.blend_mode = BaseMaterial3D.BLEND_MODE_ADD
	flash_material.billboard_mode = BaseMaterial3D.BILLBOARD_ENABLED
	flash_material.albedo_color = Color(1.8, 1.3, 0.8)
	var gradient := Gradient.new()
	gradient.set_color(0, Color(1, 0.95, 0.8, 1))
	gradient.set_color(1, Color(1, 0.4, 0.1, 0))
	var texture := GradientTexture2D.new()
	texture.gradient = gradient
	texture.fill = GradientTexture2D.FILL_RADIAL
	texture.fill_from = Vector2(0.5, 0.5)
	texture.fill_to = Vector2(1.0, 0.5)
	texture.width = 32
	texture.height = 32
	flash_material.albedo_texture = texture
	_flash = MeshInstance3D.new()
	_flash.mesh = quad
	_flash.material_override = flash_material
	_flash.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	_flash.visible = false
	_muzzle.add_child(_flash)
	_flash_light = OmniLight3D.new()
	_flash_light.light_color = Color(1.0, 0.7, 0.35)
	_flash_light.omni_range = 8.0
	_flash_light.light_energy = 0.0
	_flash_light.light_volumetric_fog_energy = 0.0
	_muzzle.add_child(_flash_light)


func muzzle_position() -> Vector3:
	return _muzzle.global_position


func fire() -> void:
	_flash.visible = true
	_flash.scale = Vector3.ONE * randf_range(0.8, 1.3)
	_flash_time = 0.05
	_flash_light.light_energy = 1.8
	_recoil = 1.0


## Death on hit: the body topples backward, then sinks into the ground and hides.
func die() -> void:
	dying = 0.0001


func revive() -> void:
	dying = 0.0
	visible = true
	_body.rotation = Vector3.ZERO
	_body.position = Vector3.ZERO


## `at`: body center; `yaw`/`pitch`: view direction; `speed`: horizontal speed.
func update(delta: float, at: Vector3, yaw: float, pitch: float, speed: float, grounded: bool) -> void:
	if dying > 0.0:
		dying += delta
		var fall := smoothstep(0.0, 0.45, dying)
		_body.rotation.x = fall * 1.45
		_body.position.y = -fall * 0.55 - smoothstep(2.0, 3.0, dying) * 0.6
		if dying > 3.0:
			visible = false
		_flash.visible = false
		_flash_light.light_energy = 0.0
		return
	position = at
	rotation.y = yaw
	_recoil = move_toward(_recoil, 0.0, delta * 9.0)
	var lean := clampf(pitch, -1.1, 1.1) * 0.85 + _recoil * 0.05
	if _skeleton:
		_bend("upper", lean)
	else:
		_upper.rotation.x = lean
	_stride = lerpf(_stride, clampf(speed / 5.5, 0.0, 1.3) if grounded else 0.25, 1.0 - exp(-delta * 10.0))
	_phase += delta * (4.0 + speed * 1.5)
	for i in 2:
		var swing := _phase + PI * i
		var thigh := sin(swing) * (0.6 if _skeleton else 0.75) * _stride if grounded else 0.35 - 0.5 * i
		if not _skeleton:
			_legs[i].rotation.x = thigh
			continue
		# The knee folds while the leg travels forward; the foot stays roughly level.
		var knee := -(0.15 + 0.85 * maxf(0.0, cos(swing))) * _stride if grounded else -0.6
		var side := "LR"[i]
		_bend("thigh" + side, thigh)
		_bend("shin" + side, knee)
		_bend("foot" + side, -(thigh + knee) * 0.55)
	_body.position.y = absf(sin(_phase)) * 0.03 * _stride
	if _flash_time > 0.0:
		_flash_time -= delta
		if _flash_time <= 0.0:
			_flash.visible = false
	_flash_light.light_energy = move_toward(_flash_light.light_energy, 0.0, delta * 70.0)
