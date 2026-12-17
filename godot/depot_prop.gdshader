// Preserve the original glTF maps while adding wear in object space.
shader_type spatial;
uniform sampler2D paint : source_color, filter_linear_mipmap_anisotropic;
uniform sampler2D packed_rm : filter_linear_mipmap;
uniform sampler2D relief : hint_normal, filter_linear_mipmap;
uniform sampler2D grit : source_color, filter_linear_mipmap_anisotropic, repeat_enable;
uniform bool timber = false;
varying vec3 local;
varying vec3 detail;

void vertex() {
	local = VERTEX;
	vec3 p = VERTEX * vec3(length(MODEL_MATRIX[0].xyz), length(MODEL_MATRIX[1].xyz), length(MODEL_MATRIX[2].xyz));
	vec3 face = abs(NORMAL);
	vec2 patch_uv = face.y > max(face.x, face.z) ? p.xz : (face.x > face.z ? p.zy : p.xy);
	detail = vec3(patch_uv, (MODEL_MATRIX * vec4(VERTEX, 1.0)).y);
}

void fragment() {
	vec3 diffuse = texture(paint, UV).rgb * COLOR.rgb;
	float grain = texture(grit, detail.xy * 0.55).r;
	float patina = texture(grit, detail.xy * 0.12).r;
	diffuse *= clamp(0.68 + grain * 2.4 + patina * 1.5, 0.63, 1.55);
	if (timber && abs(local.y) < 0.39) {
		vec2 uv = abs(local.x) > abs(local.z) ? local.zy : local.xy;
		uv.x *= abs(local.x) > abs(local.z) ? -sign(local.x) : sign(local.z);
		float fibres = texture(grit, uv * vec2(1.75, 0.11)).r;
		diffuse *= clamp(0.84 + 2.25 * fibres, 0.8, 1.4);
		float wear = smoothstep(0.025, 0.11, grain + 0.3 * patina);
		float stripe = step(abs(uv.x + 0.28), 0.036) * step(abs(uv.y), 0.36);
		diffuse = mix(diffuse, vec3(0.74, 0.35, 0.035), stripe * wear);
		vec2 mark = vec2(abs(uv.x + 0.135) - 0.034, uv.y - 0.21);
		float shaft = step(abs(mark.x), 0.012) * step(abs(mark.y), 0.044);
		float tip = step(0.032, mark.y) * step(mark.y + 1.5 * abs(mark.x), 0.075);
		float line = step(abs(uv.x + 0.135), 0.068) * step(abs(mark.y + 0.06), 0.008);
		diffuse *= 1.0 - 0.9 * max(line, max(shaft, tip)) * wear;
	}
	ALBEDO = diffuse * mix(0.49, 1.0, smoothstep(0.0, 0.38, detail.z));
	vec2 rm = texture(packed_rm, UV).gb;
	ROUGHNESS = rm.x;
	METALLIC = rm.y;
	NORMAL_MAP = texture(relief, UV).rgb;
}
