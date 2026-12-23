shader_type sky;

uniform sampler2D panorama : source_color, filter_linear_mipmap;
void sky() {
    vec3 d = EYEDIR;
    vec3 sun = normalize(vec3(0.39, 0.265, 1.0));
    float angle = atan(d.x * sun.z - d.z * sun.x, dot(d.xz, sun.xz));
    float height = 0.505 + asin(clamp(d.y, 0.0, 1.0)) * 0.55;
    vec3 clouds = texture(panorama, vec2(0.5 + angle / 6.283185, 1.0 - min(0.98, height))).rgb;
    float seam_u = 0.24 + (angle - sign(angle) * 3.141593) / 6.283185;
    vec3 back = texture(panorama, vec2(seam_u, 1.0 - min(0.98, height))).rgb;
    clouds = mix(clouds, back, smoothstep(2.62, 3.12, abs(angle)));
    float glare = max(dot(d, sun), 0.0);
    vec3 light = mix(pow(clouds, vec3(1.13)), vec3(0.65, 0.38, 0.22), 0.045) * 1.2;
    light += vec3(1.0, 0.53, 0.17) * (pow(glare, 8700.0) * 36.0 + pow(glare, 105.0) * 1.35);
    COLOR = mix(vec3(0.18, 0.11, 0.09), light, smoothstep(-0.2, 0.04, d.y));
}
