// A single shader for every map surface: procedural detail and tiled asphalt.
// Box local coordinates are in meters (meshes are built at real size), so patterns appear at the same
// scale regardless of box size and stay axis-aligned on rotated boxes.
shader_type spatial;

uniform vec3 base_color : source_color = vec3(0.5);
uniform vec3 alt_color : source_color = vec3(0.4);
uniform float roughness_base : hint_range(0.0, 1.0) = 0.8;
uniform float metallic_base : hint_range(0.0, 1.0) = 0.0;
uniform float noise_scale = 1.0;
// Corrugated sheet: sine grooves along the surface's long axis.
uniform float corrugation : hint_range(0.0, 1.0) = 0.0;
uniform float corrugation_freq = 22.0;
// Distance between panel seams (meters); 0 = no seams.
uniform float panel = 0.0;
uniform float dirt : hint_range(0.0, 1.0) = 0.3;
// Puddles (floor): smooth, reflective patches.
uniform sampler2D asphalt : source_color, filter_linear_mipmap_anisotropic, repeat_enable;
uniform bool steel = false;
uniform float wet : hint_range(0.0, 1.0) = 0.0;
uniform float speckle : hint_range(0.0, 1.0) = 0.0;
// Yellow-black hazard stripes.
uniform float stripes : hint_range(0.0, 1.0) = 0.0;
uniform float bump : hint_range(0.0, 2.0) = 0.25;
uniform vec3 emission_color : source_color = vec3(0.0);
uniform float emission_energy = 0.0;

varying vec3 world_pos;
varying vec3 local_pos;
varying vec3 local_normal;

float hash(vec2 p) {
	p = fract(p * vec2(123.34, 456.21));
	p += dot(p, p + 45.32);
	return fract(p.x * p.y);
}

float value_noise(vec2 p) {
	vec2 i = floor(p);
	vec2 f = fract(p);
	vec2 u = f * f * (3.0 - 2.0 * f);
	return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}

float fbm(vec2 p) {
	float sum = 0.0;
	float amp = 0.5;
	for (int i = 0; i < 4; i++) {
		sum += amp * value_noise(p);
		p = p * 2.03 + vec2(17.1, 9.7);
		amp *= 0.5;
	}
	return sum;
}

void vertex() {
	local_pos = VERTEX;
	local_normal = NORMAL;
	world_pos = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
}

void fragment() {
	// 2D coordinates based on the surface's dominant local axis, and their local tangents.
	vec3 an = abs(local_normal);
	vec2 uv;
	vec3 tu;
	vec3 tv;
	bool top = false;
	if (an.y > an.x && an.y > an.z) {
		uv = local_pos.xz;
		tu = vec3(1.0, 0.0, 0.0);
		tv = vec3(0.0, 0.0, 1.0);
		top = true;
	} else if (an.x > an.z) {
		uv = local_pos.zy;
		tu = vec3(0.0, 0.0, 1.0);
		tv = vec3(0.0, 1.0, 0.0);
	} else {
		uv = local_pos.xy;
		tu = vec3(1.0, 0.0, 0.0);
		tv = vec3(0.0, 1.0, 0.0);
	}
	// Position-based offset so objects don't share the same pattern.
	vec2 seed = MODEL_MATRIX[3].xz * 0.37 + MODEL_MATRIX[3].y * 1.7;
	vec2 p = uv * noise_scale + seed;

	float n1 = fbm(p);
	float n2 = fbm(p * 4.3 + 7.0);
	vec3 albedo = mix(base_color, alt_color, smoothstep(0.25, 0.75, n1)) * (0.88 + 0.24 * n2);
	float rough = roughness_base * (0.9 + 0.2 * n2);
	float metal = metallic_base;
	vec3 normal_shift = vec3(0.0);

	// Fine surface roughness: the gradient of the noise.
	float e = 0.04;
	float hx = fbm((uv + vec2(e, 0.0)) * noise_scale * 3.0 + seed) - fbm((uv - vec2(e, 0.0)) * noise_scale * 3.0 + seed);
	float hy = fbm((uv + vec2(0.0, e)) * noise_scale * 3.0 + seed) - fbm((uv - vec2(0.0, e)) * noise_scale * 3.0 + seed);
	normal_shift -= (tu * hx + tv * hy) * bump * 1.2;

	if (speckle > 0.0) {
		float dots = smoothstep(0.66, 0.78, value_noise(uv * 38.0 + seed));
		albedo *= 1.0 - speckle * 0.3 * dots;
		albedo += speckle * 0.05 * smoothstep(0.8, 0.9, value_noise(uv * 61.0 + 3.0));
	}

	if (corrugation > 0.0 && !top) {
		float phase = uv.x * corrugation_freq;
		normal_shift -= tu * cos(phase) * corrugation * 0.9;
		albedo *= 0.86 + 0.14 * sin(phase);
	} else if (corrugation > 0.0 && local_normal.y > 0.5) {
		// Diamond-pattern tread plate on the top face.
		float phase = (uv.x + uv.y) * corrugation_freq;
		float phase2 = (uv.x - uv.y) * corrugation_freq;
		normal_shift -= (tu + tv) * cos(phase) * corrugation * 0.35 + (tu - tv) * cos(phase2) * corrugation * 0.35;
	}

	if (panel > 0.0) {
		vec2 cell = abs(fract(uv / panel + 0.5) - 0.5) * panel;
		float seam = 1.0 - smoothstep(0.012, 0.035, min(cell.x, cell.y));
		albedo *= 1.0 - 0.6 * seam;
		rough = mix(rough, 0.95, seam);
		metal *= 1.0 - seam;
	}

	if (stripes > 0.0) {
		float band = step(0.5, fract((uv.x + uv.y) * 1.3));
		albedo = mix(albedo, mix(vec3(0.9, 0.62, 0.08), vec3(0.03), band) * (0.8 + 0.3 * n2), stripes);
	}

	// Dirt: dust near the ground, streaks on vertical surfaces.
	if (dirt > 0.0 && !top) {
		float low = smoothstep(1.4, 0.0, world_pos.y) * (0.5 + 0.8 * n1);
		float streak = smoothstep(0.55, 0.8, fbm(vec2(uv.x * 2.6 + seed.x, uv.y * 0.25)));
		float grime = clamp((low + streak * 0.5) * dirt, 0.0, 0.85);
		albedo = mix(albedo, vec3(0.2, 0.16, 0.12) * (0.6 + 0.6 * n2), grime);
		rough = mix(rough, 0.95, grime);
		metal *= 1.0 - grime;
	}

	if (steel && !top) {
		float oxide = texture(asphalt, uv * vec2(0.27, 0.54)).r;
		float seam = abs(fract(uv.x / 1.25 + 0.5) - 0.5) * 1.25;
		float rust = smoothstep(0.54, 0.78, n2 + oxide);
		albedo = mix(albedo, vec3(0.25, 0.075, 0.019), rust * 0.78);
		albedo *= (0.62 + 4.2 * oxide) * mix(0.38, 1.0, smoothstep(0.002, 0.009, seam));
		rough = mix(rough, 0.88, rust);
		vec2 offset = vec2(seam - 0.046, abs(uv.y) - 0.102);
		float bolt = 1.0 - smoothstep(0.015, 0.022, length(offset));
		albedo = mix(albedo, vec3(0.36, 0.32, 0.24), bolt);
		normal_shift += (tu * offset.x + tv * offset.y) * 22.0 * bolt;
	}
	if (wet > 0.0 && top) {
		vec3 grit = texture(asphalt, uv * 0.19).rgb;
		albedo = grit * (0.45 + n1) * (0.7 + n2 * 0.5);
		float pool = fbm(uv * 0.38 + 3.1) + 0.10 * (n2 - 0.5) - 0.28 * grit.r;
		pool += 0.085 * (value_noise(uv * 3.2) + value_noise(uv * 13.0) - 1.0);
		float track = abs(abs(uv.x + 0.18 * sin(uv.y * 0.42)) - 1.06);
		float rubber = (1.0 - smoothstep(0.11, 0.17, track)) * smoothstep(0.3, 0.68, n2);
		albedo *= 1.0 - 0.44 * rubber;
		pool += 0.036 * rubber;
		float puddle = smoothstep(0.48, 0.56, pool) * wet;
		float damp = smoothstep(0.38, 0.6, pool) * wet;
		albedo *= 1.0 - 0.45 * damp;
		rough = mix(rough, 0.11, puddle);
		rough = mix(rough, 0.45, damp * (1.0 - puddle));
		normal_shift *= 1.0 - puddle;
		// Faded lane markings on the floor.
		float lane = (1.0 - smoothstep(0.06, 0.09, abs(abs(uv.x) - 12.0))) * step(0.35, fract(uv.y / 4.0));
		lane += 1.0 - smoothstep(0.06, 0.09, abs(abs(uv.y) - 18.5));
		lane += (1.0 - smoothstep(0.045, 0.07, abs(abs(uv.x) - 2.3))) * step(0.15, fract(uv.y / 3.5));
		lane += (1.0 - smoothstep(0.046, 0.075, abs(uv.x))) * step(0.34, fract(uv.y / 2.8));
		lane *= smoothstep(0.015, 0.09, grit.r + 0.1 * (n2 - 0.5));
		albedo = mix(albedo, vec3(0.86, 0.49, 0.095), clamp(lane, 0.0, 1.0) * 0.66 * (0.4 + n1) * (1.0 - 0.65 * puddle));
	}

	vec3 n = normalize(local_normal + normal_shift);
	NORMAL = normalize((VIEW_MATRIX * MODEL_MATRIX * vec4(n, 0.0)).xyz);
	ALBEDO = albedo;
	ROUGHNESS = clamp(rough, 0.03, 1.0);
	METALLIC = clamp(metal, 0.0, 1.0);
	EMISSION = emission_color * emission_energy;
}
