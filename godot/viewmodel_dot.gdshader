// Draw luminous sight dots after opaque reflections to avoid reflecting them on the hood.
shader_type spatial;
render_mode unshaded, depth_draw_never;
uniform vec3 emission : source_color;
uniform float emission_energy;
global uniform float viewmodel_fov_scale;

void vertex() {
	vec4 view = MODELVIEW_MATRIX * vec4(VERTEX, 1.0);
	view.xy *= viewmodel_fov_scale;
	POSITION = PROJECTION_MATRIX * view;
	POSITION.z = mix(POSITION.z, POSITION.w, 0.9);
}

void fragment() {
	ALBEDO = emission * emission_energy;
	ALPHA = 1.0;
}
