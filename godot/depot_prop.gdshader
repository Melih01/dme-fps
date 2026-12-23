// Preserve the original glTF maps while adding wear in object space.
shader_type spatial;
uniform sampler2D paint : source_color, filter_linear_mipmap_anisotropic;
uniform sampler2D packed_rm : filter_linear_mipmap;
uniform sampler2D relief : hint_normal, filter_linear_mipmap;
uniform sampler2D grit : source_color, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2D face_image : source_color, filter_linear_mipmap_anisotropic;
uniform vec4 top_row;
uniform vec4 bottom_row;
uniform float gain;
uniform bool repair = false;
uniform int projection = 0; // 1 = front/back, 2 = all sides, 3 = top
varying vec3 local;
varying vec3 detail;

void vertex() {
	local = VERTEX;
	vec3 size = vec3(length(MODEL_MATRIX[0].xyz), length(MODEL_MATRIX[1].xyz), length(MODEL_MATRIX[2].xyz));
	vec3 p = VERTEX * size;
	vec3 face = abs(NORMAL);
	vec2 patch_uv = face.y > max(face.x, face.z) ? p.xz : (face.x > face.z ? p.zy : p.xy);
	detail = vec3(patch_uv, (MODEL_MATRIX * vec4(VERTEX, 1.0)).y);
	// A MultiMesh multiplies normals by the instance matrix as is; undo that for stretched boxes.
	NORMAL = normalize(NORMAL / (size * size));
}

void fragment() {
	vec3 diffuse = texture(paint, UV).rgb * COLOR.rgb;
	float grain = texture(grit, detail.xy * 0.55).r;
	float patina = texture(grit, detail.xy * 0.12).r;
	diffuse *= clamp(0.68 + grain * 2.4 + patina * 1.5, 0.63, 1.55);
	if (projection > 0) {
		vec3 a = abs(local);
		vec2 panel = vec2(local.x * sign(local.z), -local.y);
		float edge = a.z - max(a.x, a.y);
		if (projection == 2 && a.x > a.z) {
			panel.x = -local.z * sign(local.x);
			edge = a.x - max(a.z, a.y);
		} else if (projection == 3) {
			panel = local.xz;
			edge = local.y - max(a.x, a.z);
		}
		vec4 row = mix(top_row, bottom_row, clamp(panel.y + 0.5, 0.0, 1.0));
		vec2 coord = mix(row.xy, row.zw, clamp(panel.x + 0.5, 0.0, 1.0));
		vec3 pigment = texture(face_image, coord).rgb * gain * COLOR.rgb;
		diffuse = mix(diffuse, pigment, 0.91 * smoothstep(-0.008, 0.04, edge));
	}
	if (repair) {
		ALBEDO = mix(diffuse, texture(grit, detail.xy * 0.24).rgb * 1.25 * COLOR.rgb, 0.81);
	} else {
		ALBEDO = diffuse * mix(0.49, 1.0, smoothstep(0.0, 0.38, detail.z));
	}
	vec2 rm = texture(packed_rm, UV).gb;
	ROUGHNESS = rm.x;
	METALLIC = rm.y;
	NORMAL_MAP = texture(relief, UV).rgb;
}
