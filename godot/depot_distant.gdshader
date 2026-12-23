// Cranes and ships beyond the walls: the glTF maps behind their own aerial haze, so the silhouettes
// fade into the sunset glow (the same curve as `addHaze` in the browser client).
shader_type spatial;
render_mode fog_disabled;

uniform sampler2D paint : source_color, filter_linear_mipmap_anisotropic;
uniform sampler2D packed_rm : filter_linear_mipmap;
uniform sampler2D relief : hint_normal, filter_linear_mipmap;
// Horizontal direction toward the sun.
uniform vec3 to_sun = vec3(0.0, 0.0, 1.0);

void vertex() {
	// A MultiMesh multiplies normals by the instance matrix as is; undo that for stretched models.
	vec3 size = vec3(length(MODEL_MATRIX[0].xyz), length(MODEL_MATRIX[1].xyz), length(MODEL_MATRIX[2].xyz));
	NORMAL = normalize(NORMAL / (size * size));
}

void fragment() {
	vec3 ray = normalize((INV_VIEW_MATRIX * vec4(VERTEX, 0.0)).xyz);
	float air = (1.0 - exp(-length(VERTEX) * 0.0088)) * mix(1.0, 0.72, smoothstep(0.08, 0.34, ray.y));
	float facing = 0.5 + 0.5 * dot(normalize(ray.xz), normalize(to_sun.xz));
	vec2 rm = texture(packed_rm, UV).gb;
	ALBEDO = texture(paint, UV).rgb * COLOR.rgb * 0.5 * (1.0 - air);
	SPECULAR = 0.5 * (1.0 - air);
	ROUGHNESS = rm.x;
	METALLIC = rm.y * (1.0 - air);
	NORMAL_MAP = texture(relief, UV).rgb;
	EMISSION = mix(vec3(0.30, 0.215, 0.235), vec3(0.43, 0.215, 0.135), facing * facing) * 0.9 * air;
}
