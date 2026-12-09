// First-person weapon: depth is compressed toward the camera so the weapon doesn't clip into walls
// when standing against them. Lighting uses the real position; only the depth value changes.
shader_type spatial;
render_mode cull_back;

uniform vec3 albedo : source_color = vec3(0.1);
uniform float metallic : hint_range(0.0, 1.0) = 0.8;
uniform float roughness : hint_range(0.0, 1.0) = 0.4;
uniform vec3 emission : source_color = vec3(0.0);
uniform float emission_energy = 0.0;
// Slight tone variation across the surface (painted metal, polymer texture).
uniform float grain : hint_range(0.0, 1.0) = 0.3;
// The weapon is drawn with a narrower field of view than the scene (so it doesn't stretch at wide FOVs):
// x and y in view space are scaled by this factor. Written every frame by `weapon_view.gd`.
global uniform float viewmodel_fov_scale;

varying vec3 local_pos;

float hash(vec3 p) {
	p = fract(p * 0.3183099 + 0.1);
	p *= 17.0;
	return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}

void vertex() {
	local_pos = VERTEX;
	vec4 view = MODELVIEW_MATRIX * vec4(VERTEX, 1.0);
	view.xy *= viewmodel_fov_scale;
	POSITION = PROJECTION_MATRIX * view;
	// Reversed depth (near = 1): blending toward w moves the surface closer to the camera.
	POSITION.z = mix(POSITION.z, POSITION.w, 0.9);
}

void fragment() {
	float n = hash(floor(local_pos * 900.0));
	ALBEDO = albedo * (1.0 - grain * 0.25 * n);
	METALLIC = metallic;
	ROUGHNESS = clamp(roughness + grain * 0.15 * (n - 0.5), 0.05, 1.0);
	EMISSION = emission * emission_energy;
}
