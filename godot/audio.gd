# Sounds: all generated procedurally at startup (no audio files). Local sounds play flat; opponents'
# gunshots and footsteps play in 3D.
class_name SkirmishAudio
extends Node3D

const RATE := 32000

var _streams := {}
var _flat: Array[AudioStreamPlayer] = []
var _spatial: Array[AudioStreamPlayer3D] = []
var _next_flat := 0
var _next_spatial := 0
var _ambience: AudioStreamPlayer
var _rng := RandomNumberGenerator.new()


func _ready() -> void:
	_rng.seed = 12345
	_streams["rifle"] = _shot(0.42, 150.0, 55.0, 26.0, 0.9)
	_streams["pistol"] = _shot(0.3, 230.0, 90.0, 38.0, 0.7)
	_streams["rifle_far"] = _shot(0.6, 110.0, 50.0, 14.0, 0.5)
	_streams["step"] = _step()
	_streams["land"] = _thud(0.16, 70.0, 0.8)
	_streams["hurt"] = _thud(0.22, 95.0, 1.0)
	_streams["hit"] = _blip([1900.0], 0.05, 0.5)
	_streams["headshot"] = _blip([2600.0, 3400.0], 0.09, 0.55)
	_streams["kill"] = _blip([880.0, 1320.0], 0.2, 0.5)
	_streams["death"] = _thud(0.5, 55.0, 1.0)
	_streams["respawn"] = _blip([520.0, 780.0, 1040.0], 0.3, 0.3)
	_streams["reload"] = _clicks([0.0, 0.28, 0.62], 0.75)
	_streams["swap"] = _clicks([0.0, 0.12], 0.25)
	_streams["empty"] = _clicks([0.0], 0.08)
	_streams["impact"] = _ricochet()
	for i in 12:
		var player := AudioStreamPlayer.new()
		add_child(player)
		_flat.append(player)
	for i in 12:
		var player := AudioStreamPlayer3D.new()
		player.unit_size = 9.0
		player.max_distance = 90.0
		player.attenuation_model = AudioStreamPlayer3D.ATTENUATION_INVERSE_DISTANCE
		player.attenuation_filter_cutoff_hz = 9000.0
		add_child(player)
		_spatial.append(player)
	_ambience = AudioStreamPlayer.new()
	_ambience.stream = _wind()
	_ambience.volume_db = -22.0
	add_child(_ambience)
	_ambience.play()


func _wav(samples: PackedFloat32Array, loop: bool = false) -> AudioStreamWAV:
	var data := PackedByteArray()
	data.resize(samples.size() * 2)
	for i in samples.size():
		data.encode_s16(i * 2, int(clampf(samples[i], -1.0, 1.0) * 32000.0))
	var wav := AudioStreamWAV.new()
	wav.format = AudioStreamWAV.FORMAT_16_BITS
	wav.mix_rate = RATE
	wav.stereo = false
	wav.data = data
	if loop:
		wav.loop_mode = AudioStreamWAV.LOOP_FORWARD
		wav.loop_end = samples.size()
	return wav


## Gunshot: sharp noise burst + falling bass thump + short echo tail.
func _shot(length: float, bass_from: float, bass_to: float, decay: float, crack: float) -> AudioStreamWAV:
	var n := int(length * RATE)
	var out := PackedFloat32Array()
	out.resize(n)
	var low := 0.0
	var phase := 0.0
	for i in n:
		var t := float(i) / RATE
		var noise := _rng.randf_range(-1.0, 1.0)
		low = lerpf(low, noise, 0.25)
		var body := low * exp(-t * decay) * 0.9
		var snap := noise * exp(-t * 160.0) * crack
		var freq := lerpf(bass_from, bass_to, minf(t / 0.12, 1.0))
		phase += TAU * freq / RATE
		var thump := sin(phase) * exp(-t * 17.0) * 0.9
		var tail := low * exp(-t * 5.0) * 0.16
		out[i] = tanh((body + snap + thump + tail) * 1.6) * 0.8
	# Echo: delayed, attenuated copies.
	for delay in [0.045, 0.1]:
		var d := int(delay * RATE)
		for i in range(d, n):
			out[i] += out[i - d] * 0.2
	return _wav(out)


func _step() -> AudioStreamWAV:
	var n := int(0.09 * RATE)
	var out := PackedFloat32Array()
	out.resize(n)
	var low := 0.0
	for i in n:
		var t := float(i) / RATE
		low = lerpf(low, _rng.randf_range(-1.0, 1.0), 0.12)
		out[i] = low * exp(-t * 55.0) * 1.4 + sin(TAU * 85.0 * t) * exp(-t * 70.0) * 0.5
	return _wav(out)


func _thud(length: float, freq: float, gain: float) -> AudioStreamWAV:
	var n := int(length * RATE)
	var out := PackedFloat32Array()
	out.resize(n)
	var low := 0.0
	for i in n:
		var t := float(i) / RATE
		low = lerpf(low, _rng.randf_range(-1.0, 1.0), 0.06)
		out[i] = (sin(TAU * freq * t * (1.0 - t * 0.8)) * 0.8 + low * 0.7) * exp(-t * 14.0 / length * 0.3 - t * 9.0) * gain
	return _wav(out)


func _blip(tones: Array, length: float, gain: float) -> AudioStreamWAV:
	var n := int(length * RATE)
	var out := PackedFloat32Array()
	out.resize(n)
	var each := length / tones.size()
	for i in n:
		var t := float(i) / RATE
		var k := mini(int(t / each), tones.size() - 1)
		var local := t - k * each
		out[i] = sin(TAU * float(tones[k]) * t) * exp(-local * 26.0) * minf(local * 900.0, 1.0) * gain
	return _wav(out)


func _clicks(times: Array, length: float) -> AudioStreamWAV:
	var n := int(length * RATE)
	var out := PackedFloat32Array()
	out.resize(n)
	for start in times:
		var s := int(float(start) * RATE)
		var low := 0.0
		for i in range(s, mini(s + int(0.06 * RATE), n)):
			var t := float(i - s) / RATE
			low = lerpf(low, _rng.randf_range(-1.0, 1.0), 0.5)
			out[i] += (low * exp(-t * 120.0) + sin(TAU * 2400.0 * t) * exp(-t * 90.0) * 0.4) * 0.6
	return _wav(out)


func _ricochet() -> AudioStreamWAV:
	var n := int(0.12 * RATE)
	var out := PackedFloat32Array()
	out.resize(n)
	for i in n:
		var t := float(i) / RATE
		out[i] = (_rng.randf_range(-1.0, 1.0) * exp(-t * 60.0) * 0.7 + sin(TAU * (2800.0 - 9000.0 * t) * t) * exp(-t * 30.0) * 0.25)
	return _wav(out)


## Ambience: slowly swelling low wind hum (looped).
func _wind() -> AudioStreamWAV:
	var seconds := 6.0
	var n := int(seconds * RATE)
	var out := PackedFloat32Array()
	out.resize(n)
	var low := 0.0
	var lower := 0.0
	for i in n:
		var t := float(i) / RATE
		low = lerpf(low, _rng.randf_range(-1.0, 1.0), 0.02)
		lower = lerpf(lower, low, 0.01)
		var swell := 0.6 + 0.4 * sin(TAU * t / seconds) * sin(TAU * 2.0 * t / seconds + 1.0)
		out[i] = (low * 0.6 + lower * 2.5) * swell
	# Loop seam: blend the start into the end.
	var blend := int(0.4 * RATE)
	for i in blend:
		var k := float(i) / blend
		out[n - blend + i] = lerpf(out[n - blend + i], out[i], k)
	return _wav(out, true)


func play(name: String, volume_db: float = 0.0, pitch: float = 1.0) -> void:
	var player := _flat[_next_flat]
	_next_flat = (_next_flat + 1) % _flat.size()
	player.stream = _streams[name]
	player.volume_db = volume_db
	player.pitch_scale = pitch
	player.play()


func play_at(name: String, at: Vector3, volume_db: float = 0.0, pitch: float = 1.0) -> void:
	var player := _spatial[_next_spatial]
	_next_spatial = (_next_spatial + 1) % _spatial.size()
	player.stream = _streams[name]
	player.global_position = at
	player.volume_db = volume_db
	player.pitch_scale = pitch
	player.play()
