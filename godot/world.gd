# Map visuals: meshes from the boxes in `level.json`, lights, sky and atmosphere.
#
# Collision lives in the simulation (Rust); the `StaticBody3D`s here are for presentation only:
# rays are cast to find the normal of the surface a tracer hits (for decal and spark direction).
class_name SkirmishWorld
extends Node3D

const SURFACE := preload("res://surface.gdshader")

## Material name → shader parameters.
const MATERIALS := {
	"ground": {"base_color": Color(0.15, 0.15, 0.16), "alt_color": Color(0.23, 0.22, 0.2), "roughness_base": 0.9, "noise_scale": 0.55, "wet": 1.0, "speckle": 0.5, "dirt": 0.0, "bump": 0.5},
	"wall": {"base_color": Color(0.46, 0.44, 0.41), "alt_color": Color(0.34, 0.33, 0.32), "roughness_base": 0.88, "noise_scale": 0.7, "panel": 3.0, "dirt": 0.75, "speckle": 0.4},
	"trim": {"base_color": Color(0.1, 0.1, 0.11), "alt_color": Color(0.06, 0.06, 0.07), "roughness_base": 0.7, "stripes": 0.85, "dirt": 0.5},
	"deck": {"base_color": Color(0.27, 0.29, 0.31), "alt_color": Color(0.2, 0.21, 0.23), "roughness_base": 0.42, "metallic_base": 0.75, "noise_scale": 1.6, "panel": 1.25, "dirt": 0.3, "corrugation": 0.5, "corrugation_freq": 38.0},
	"steel": {"steel": true, "base_color": Color(0.35, 0.32, 0.29), "alt_color": Color(0.20, 0.16, 0.13), "roughness_base": 0.5, "metallic_base": 0.68, "noise_scale": 2.0, "dirt": 0.35},
	"ramp": {"base_color": Color(0.3, 0.31, 0.33), "alt_color": Color(0.22, 0.23, 0.24), "roughness_base": 0.45, "metallic_base": 0.7, "noise_scale": 1.5, "corrugation": 0.55, "corrugation_freq": 34.0, "dirt": 0.3},
	"barrier": {"base_color": Color(0.45, 0.43, 0.4), "alt_color": Color(0.35, 0.34, 0.32), "roughness_base": 0.9, "noise_scale": 1.2, "dirt": 0.8, "speckle": 0.5},
	"container_red": {"base_color": Color(0.5, 0.1, 0.07), "alt_color": Color(0.36, 0.08, 0.06), "roughness_base": 0.5, "metallic_base": 0.35, "corrugation": 0.75, "dirt": 0.6},
	"container_blue": {"base_color": Color(0.07, 0.2, 0.42), "alt_color": Color(0.06, 0.14, 0.3), "roughness_base": 0.5, "metallic_base": 0.35, "corrugation": 0.75, "dirt": 0.6},
	"container_teal": {"base_color": Color(0.06, 0.34, 0.33), "alt_color": Color(0.05, 0.25, 0.25), "roughness_base": 0.5, "metallic_base": 0.35, "corrugation": 0.75, "dirt": 0.6},
	"container_yellow": {"base_color": Color(0.62, 0.42, 0.06), "alt_color": Color(0.48, 0.31, 0.05), "roughness_base": 0.5, "metallic_base": 0.35, "corrugation": 0.75, "dirt": 0.6},
	"crate": {"base_color": Color(0.3, 0.33, 0.2), "alt_color": Color(0.24, 0.27, 0.16), "roughness_base": 0.62, "metallic_base": 0.1, "noise_scale": 1.2, "panel": 0.5, "dirt": 0.5},
	"plaster": {"base_color": Color(0.46, 0.42, 0.37), "alt_color": Color(0.36, 0.33, 0.29), "roughness_base": 0.92, "noise_scale": 0.9, "dirt": 0.7, "speckle": 0.25},
	"roof": {"base_color": Color(0.16, 0.17, 0.19), "alt_color": Color(0.11, 0.12, 0.13), "roughness_base": 0.55, "metallic_base": 0.5, "corrugation": 0.6, "corrugation_freq": 16.0, "dirt": 0.4},
	"lamp": {"base_color": Color(1.0, 0.85, 0.6), "alt_color": Color(1.0, 0.85, 0.6), "emission_color": Color(1.0, 0.72, 0.42), "emission_energy": 9.0, "dirt": 0.0},
	"skyline": {"base_color": Color(0.035, 0.04, 0.055), "alt_color": Color(0.02, 0.025, 0.035), "roughness_base": 0.95, "dirt": 0.0, "bump": 0.0},
}

## Edge bevel per material (meters); unlisted ones get 3 cm.
const BEVELS := {"ground": 0.0, "wall": 0.05, "trim": 0.0, "deck": 0.025, "steel": 0.02, "ramp": 0.02, "barrier": 0.07,
	"crate": 0.04, "plaster": 0.02, "roof": 0.03, "lamp": 0.015,
	"container_red": 0.045, "container_blue": 0.045, "container_teal": 0.045, "container_yellow": 0.045}

var environment: Environment
var sun: DirectionalLight3D
## Visual quality: 0 low (phone), 1 medium, 2 high (default), 3 ultra (adds SSIL).
var quality := 2
var spawns: Array = []
var _materials := {}
var _meshes := {}


func _material(name: String) -> ShaderMaterial:
	if not _materials.has(name):
		var material := ShaderMaterial.new()
		material.shader = SURFACE
		for key in MATERIALS[name]:
			material.set_shader_parameter(key, MATERIALS[name][key])
		if name in ["ground", "steel"]:
			material.set_shader_parameter("asphalt", preload("res://models/asphalt.jpg"))
		_materials[name] = material
	return _materials[name]


func _prop_mesh(path: String) -> Mesh:
	var scene := load(path) as PackedScene
	if not scene:
		return null
	var root := scene.instantiate()
	var source := root.find_child("*", true, false) as MeshInstance3D
	var mesh := source.mesh if source else null
	root.free()
	return mesh


func build(level_quality: int) -> void:
	quality = level_quality
	var level: Dictionary = JSON.parse_string(FileAccess.get_file_as_string("res://level.json"))
	spawns = level["spawns"]
	_build_environment()
	var body := StaticBody3D.new()
	body.name = "LevelBody"
	add_child(body)
	var replaced := {}
	if quality > 0:
		var groups: Dictionary = level["props"].duplicate()
		if quality >= 2:
			for source in level.get("fittings", []):
				groups[source + "_fittings"] = groups[source].filter(func(item): return item.box >= 0)
		for key in groups:
			var fitting: bool = key.ends_with("_fittings")
			var mesh := _prop_mesh("res://models/%s.glb" % key)
			if not mesh:
				continue
			var items: Array = groups[key]
			var batch := MultiMeshInstance3D.new()
			var multi := MultiMesh.new()
			multi.transform_format = MultiMesh.TRANSFORM_3D
			multi.use_colors = not fitting
			multi.mesh = mesh
			multi.instance_count = items.size()
			var mat := mesh.surface_get_material(0).duplicate() as StandardMaterial3D
			mat.vertex_color_use_as_albedo = true
			if key == "lamp":
				mat.emission_enabled = true
				mat.emission_texture = mat.albedo_texture
				mat.emission = Color(1.0, 0.8, 0.6)
				mat.emission_energy_multiplier = 4.0
			if fitting or key in ["lamp", "crane", "ship", "ground"]:
				batch.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
			batch.multimesh = multi
			if fitting or key == "lamp":
				batch.material_override = mat
			elif key in ["crane", "ship"]:
				var distant := ShaderMaterial.new()
				distant.shader = preload("res://depot_distant.gdshader")
				distant.set_shader_parameter("paint", mat.albedo_texture)
				distant.set_shader_parameter("packed_rm", mat.roughness_texture)
				distant.set_shader_parameter("relief", mat.normal_texture)
				distant.set_shader_parameter("to_sun", sun.basis.z)
				batch.material_override = distant
			else:
				var detail := ShaderMaterial.new()
				detail.shader = preload("res://depot_prop.gdshader")
				detail.set_shader_parameter("paint", mat.albedo_texture)
				detail.set_shader_parameter("packed_rm", mat.roughness_texture)
				detail.set_shader_parameter("relief", mat.normal_texture)
				detail.set_shader_parameter("grit", preload("res://models/asphalt.jpg"))
				detail.set_shader_parameter("repair", key == "ground")
				if quality >= 2 and level["faces"].has(key):
					var face: Dictionary = level["faces"][key]
					var axis := ["front", "sides", "top"].find(face.axis) + 1
					detail.set_shader_parameter("projection", axis)
					detail.set_shader_parameter("face_image", load("res://models/%s-face.jpg" % key))
					detail.set_shader_parameter("gain", face.gain)
					for row in ["top", "bottom"]:
						var v: Array = face[row]
						detail.set_shader_parameter(row + "_row", Vector4(v[0], v[1], v[2], v[3]))
				batch.material_override = detail
			batch.name = key
			for i in items.size():
				var item: Dictionary = items[i]
				var pos: Array = item.p
				var q: Array = item.q
				var size: Array = item.size
				var at := Transform3D(Basis(Quaternion(q[0], q[1], q[2], q[3])), Vector3(pos[0], pos[1], pos[2]))
				multi.set_instance_transform(i, at.scaled_local(Vector3(size[0], size[1], size[2])))
				if not fitting:
					multi.set_instance_color(i, Color.html(item.color).srgb_to_linear())
					replaced[int(item.box)] = true
			add_child(batch)
	for index in level["boxes"].size():
		var b: Dictionary = level["boxes"][index]
		var half := Vector3(b["h"][0], b["h"][1], b["h"][2])
		var at := Transform3D(Basis(Quaternion(b["q"][0], b["q"][1], b["q"][2], b["q"][3])), Vector3(b["p"][0], b["p"][1], b["p"][2]))
		if not replaced.has(index):
			var instance := MeshInstance3D.new()
			instance.transform = at
			if b["m"] == "wall" and quality > 0:
				instance.scale = Vector3(0.62, 1, 1) if half.x < half.z else Vector3(1, 1, 0.62)
			instance.mesh = SkirmishShapes.chamfer_box(half * 2.0, BEVELS.get(b["m"], 0.03))
			instance.material_override = _material(b["m"])
			instance.gi_mode = GeometryInstance3D.GI_MODE_STATIC
			if b["m"] == "lamp":
				instance.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
			add_child(instance)
		if b["solid"]:
			var shape := CollisionShape3D.new()
			var box := BoxShape3D.new()
			box.size = half * 2.0
			shape.shape = box
			shape.transform = at
			body.add_child(shape)
	var shadowed := 0
	for l in level["lights"]:
		var light := OmniLight3D.new()
		light.position = Vector3(l["p"][0], l["p"][1], l["p"][2])
		light.light_color = Color(l["color"][0], l["color"][1], l["color"][2])
		light.omni_range = l["range"]
		light.light_energy = l["energy"] * (1.0 if quality > 0 else 0.8)
		light.omni_attenuation = 1.4
		light.light_volumetric_fog_energy = 1.5
		# Shadows on only a few lights: the pole lamps contribute the most.
		if quality >= 2 and l["range"] >= 12.0 and shadowed < 6:
			light.shadow_enabled = true
			light.shadow_blur = 1.5
			shadowed += 1
		light.distance_fade_enabled = quality < 2
		light.distance_fade_begin = 30.0
		light.distance_fade_length = 10.0
		add_child(light)
	if quality == 0:
		_build_skyline()


## Sunset: low, warm sun; cool sky fill; light volumetric fog.
func _build_environment() -> void:
	var sky_material := ShaderMaterial.new()
	sky_material.shader = preload("res://depot_sky.gdshader")
	sky_material.set_shader_parameter("panorama", preload("res://models/sunset.jpg"))
	var sky := Sky.new()
	sky.sky_material = sky_material
	environment = Environment.new()
	environment.background_mode = Environment.BG_SKY
	environment.sky = sky
	environment.ambient_light_source = Environment.AMBIENT_SOURCE_SKY
	environment.ambient_light_sky_contribution = 1.0
	environment.ambient_light_energy = 0.85
	environment.reflected_light_source = Environment.REFLECTION_SOURCE_SKY
	environment.tonemap_mode = Environment.TONE_MAPPER_AGX
	environment.tonemap_exposure = 1.2
	environment.tonemap_white = 8.0
	environment.glow_enabled = true
	environment.glow_intensity = 0.35
	environment.glow_bloom = 0.08
	environment.glow_hdr_threshold = 1.6
	environment.glow_blend_mode = Environment.GLOW_BLEND_MODE_SCREEN
	environment.adjustment_enabled = true
	environment.adjustment_contrast = 1.02
	environment.adjustment_saturation = 1.1
	environment.fog_enabled = true
	environment.fog_light_color = Color(0.72, 0.62, 0.58)
	environment.fog_density = 0.0025
	environment.fog_sun_scatter = 0.12
	environment.fog_aerial_perspective = 0.4
	environment.fog_sky_affect = 0.25
	if quality >= 1:
		environment.ssao_enabled = true
		environment.ssao_radius = 1.4
		environment.ssao_intensity = 2.2
		environment.ssao_power = 1.6
		environment.ssr_enabled = true
		environment.ssr_max_steps = 56
		environment.ssr_fade_in = 0.2
		environment.ssr_fade_out = 2.0
		environment.ssr_depth_tolerance = 0.3
		environment.volumetric_fog_enabled = true
		environment.volumetric_fog_density = 0.0028
		environment.volumetric_fog_albedo = Color(0.95, 0.85, 0.78)
		environment.volumetric_fog_anisotropy = 0.45
		environment.volumetric_fog_length = 70.0
		environment.volumetric_fog_ambient_inject = 0.35
		environment.volumetric_fog_sky_affect = 0.3
	if quality >= 3:
		environment.ssil_enabled = true
		environment.ssil_radius = 4.0
		environment.ssil_intensity = 1.1
	if quality >= 2:
		environment.sdfgi_enabled = true
		environment.sdfgi_cascades = 4
		environment.sdfgi_min_cell_size = 0.25
		environment.sdfgi_use_occlusion = true
		environment.sdfgi_bounce_feedback = 0.45
		environment.sdfgi_energy = 1.1
		environment.sdfgi_read_sky_light = true
	var world_environment := WorldEnvironment.new()
	world_environment.environment = environment
	add_child(world_environment)

	sun = DirectionalLight3D.new()
	# Sun from the southwest, 14° above the horizon: long shadows fall across the central platform.
	sun.rotation_degrees = Vector3(-13.87, 21.31, 0.0)
	sun.light_color = Color(1.0, 0.8, 0.6)
	sun.light_energy = 3.6
	sun.light_angular_distance = 1.2
	sun.light_volumetric_fog_energy = 0.45
	sun.shadow_enabled = true
	sun.shadow_blur = 1.2
	sun.directional_shadow_mode = DirectionalLight3D.SHADOW_PARALLEL_4_SPLITS if quality > 0 else DirectionalLight3D.SHADOW_PARALLEL_2_SPLITS
	sun.directional_shadow_max_distance = 70.0
	sun.directional_shadow_blend_splits = true
	add_child(sun)
	# Fill light: near-neutral, shadowless light from opposite the sun; keeps shaded surfaces and
	# players readable.
	var fill := DirectionalLight3D.new()
	fill.rotation_degrees = Vector3(-38.0, -52.0, 0.0)
	fill.light_color = Color(0.78, 0.78, 0.86)
	fill.light_energy = 0.68
	fill.light_specular = 0.2
	fill.shadow_enabled = false
	fill.light_volumetric_fog_energy = 0.0
	add_child(fill)


## Skyline beyond the walls: warehouses, silos, a crane; only for a sense of depth.
func _build_skyline() -> void:
	var rng := RandomNumberGenerator.new()
	rng.seed = 7
	var material := _material("skyline")
	var beacon := StandardMaterial3D.new()
	beacon.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	beacon.albedo_color = Color(1.0, 0.12, 0.08)
	beacon.emission_enabled = true
	beacon.emission = Color(1.0, 0.1, 0.05)
	beacon.emission_energy_multiplier = 6.0
	var window := StandardMaterial3D.new()
	window.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	window.albedo_color = Color(1.0, 0.75, 0.4)
	window.emission_enabled = true
	window.emission = Color(1.0, 0.7, 0.35)
	window.emission_energy_multiplier = 2.5
	for i in 26:
		var angle := TAU * i / 26.0 + rng.randf_range(-0.08, 0.08)
		var radius := rng.randf_range(44.0, 78.0)
		var size := Vector3(rng.randf_range(8.0, 22.0), rng.randf_range(9.0, 30.0), rng.randf_range(8.0, 20.0))
		var instance := MeshInstance3D.new()
		if i % 5 == 2:
			var silo := CylinderMesh.new()
			silo.top_radius = size.x * 0.3
			silo.bottom_radius = size.x * 0.3
			silo.height = size.y
			instance.mesh = silo
		else:
			var block := BoxMesh.new()
			block.size = size
			instance.mesh = block
		instance.position = Vector3(cos(angle) * radius, size.y * 0.5 - 1.0, sin(angle) * radius)
		instance.rotation.y = rng.randf_range(0.0, TAU)
		instance.material_override = material
		instance.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		add_child(instance)
		# Red warning light on top, a few lit windows on the facade.
		if size.y > 18.0:
			var lamp := MeshInstance3D.new()
			var dot := SphereMesh.new()
			dot.radius = 0.35
			dot.height = 0.7
			lamp.mesh = dot
			lamp.material_override = beacon
			lamp.position = instance.position + Vector3(0.0, size.y * 0.5 + 0.6, 0.0)
			add_child(lamp)
		if i % 5 != 2:
			for w in rng.randi_range(2, 6):
				var pane := MeshInstance3D.new()
				var quad := BoxMesh.new()
				quad.size = Vector3(0.9, 0.6, 0.9)
				pane.mesh = quad
				pane.material_override = window
				var inward := -Vector3(cos(angle), 0.0, sin(angle))
				pane.position = instance.position + inward * (minf(size.x, size.z) * 0.5) \
					+ Vector3(rng.randf_range(-3.0, 3.0), rng.randf_range(-size.y * 0.3, size.y * 0.4), rng.randf_range(-3.0, 3.0))
				add_child(pane)
	# Crane: two legs, one boom.
	for part in [[Vector3(-34, 16, -52), Vector3(1.6, 32, 1.6)], [Vector3(-22, 16, -52), Vector3(1.6, 32, 1.6)], [Vector3(-20, 33, -52), Vector3(46, 2.2, 2.4)]]:
		var instance := MeshInstance3D.new()
		var block := BoxMesh.new()
		block.size = part[1]
		instance.mesh = block
		instance.position = part[0]
		instance.material_override = material
		instance.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		add_child(instance)


## Casts a ray against the visual collision body: {position, normal} or an empty dictionary.
func raycast(from: Vector3, to: Vector3) -> Dictionary:
	var query := PhysicsRayQueryParameters3D.create(from, to)
	return get_world_3d().direct_space_state.intersect_ray(query)
