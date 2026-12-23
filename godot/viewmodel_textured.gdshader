// Detailed first-person models: the same projection as `viewmodel.gdshader` (narrower field of view,
// depth compressed toward the camera) with the glTF texture maps.
shader_type spatial;
render_mode cull_back;

uniform sampler2D paint : source_color, filter_linear_mipmap_anisotropic;
uniform sampler2D packed_rm : filter_linear_mipmap_anisotropic;
uniform sampler2D relief : hint_normal, filter_linear_mipmap_anisotropic;
// Multipliers of the maps; weapons are darker and duller than their source textures.
uniform float tint = 1.0;
uniform float metal = 1.0;
uniform float rough = 1.0;
global uniform float viewmodel_fov_scale;

void vertex() {
	vec4 view = MODELVIEW_MATRIX * vec4(VERTEX, 1.0);
	view.xy *= viewmodel_fov_scale;
	POSITION = PROJECTION_MATRIX * view;
	// Reversed depth (near = 1): blending toward w moves the surface closer to the camera.
	POSITION.z = mix(POSITION.z, POSITION.w, 0.9);
}

void fragment() {
	ALBEDO = texture(paint, UV).rgb * tint * COLOR.rgb;
	vec3 orm = texture(packed_rm, UV).rgb;
	ROUGHNESS = clamp(orm.g * rough, 0.05, 1.0);
	METALLIC = orm.b * metal;
	// Red holds baked occlusion (white in maps without it): recesses lose sky light and some sun.
	AO = orm.r;
	AO_LIGHT_AFFECT = 0.35;
	NORMAL_MAP = texture(relief, UV).rgb;
}
