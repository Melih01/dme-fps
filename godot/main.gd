# Skirmish main script: feeds input to the simulation and renders its state.
#
# Game rules live in Rust (`crates/skirmish`); this is presentation only. Look direction is
# local and written into the input every frame via `set_aim`; the camera position comes from the
# simulated capsule (`views()`, interpolated between ticks). Events such as shots, hits and deaths
# are inferred from counter increments in `game_info()` (see `SkirmishBinding`).
extends Node3D

const HEADER := 8
const STRIDE := 32
const EYE := 0.7
const BTN_JUMP := 1
const BTN_FIRE := 2
const BTN_RELOAD := 4
const BTN_SPRINT := 8
const BTN_AIM := 16
const BTN_SWAP := 32
const PITCH_LIMIT := 1.5
const TICK_HZ := 60.0
const CERT_PATH := "res://server.cert.der"
const ADDR_PATH := "res://server.addr"
const SETTINGS_PATH := "user://settings.cfg"
const STATE_NAMES := ["idle", "offline", "connecting", "syncing", "online", "rejected", "lobby", "lobby rejected"]

var client: SkirmishClient
var world: SkirmishWorld
var camera: Camera3D
var weapon: SkirmishWeaponView
var hud: SkirmishHud
var fx: SkirmishEffects
var sfx: SkirmishAudio
var menu: Control

var yaw := 0.0
var pitch := 0.0
var sensitivity := 0.0022
## Touch look: radians per UI unit.
var touch_sensitivity := 0.0042
var quality := 2
var volume := 0.8
## Quality chosen in settings; applied on next launch.
var _wanted_quality := 2
var mobile := false

var _avatars := {}
var _seen := {}             # slot → last seen counters
var _view_pos := {}         # view id → [position, rotation]
var _look := Vector2.ZERO   # mouse motion this frame (radians)
var _climb := 0.0
var _punch := Vector2.ZERO
var _punch_velocity := Vector2.ZERO
var _fov := 78.0
var _step_distance := 0.0
var _was_grounded := true
var _fall_speed := 0.0
var _last_eye := Vector3(0, 3, 0)
var _death_time := 0.0
var _playing := false
var _faced_spawn := false
var _local_alive := true
var _elapsed := 0.0
var _quit_after := 0.0
var _shot_path := ""
var _shot_at := 0.0
var _autoplay := false
var _shots := ""
var _last_status := 0.0
var _pause: Control
var _layer: CanvasLayer
var _touch: SkirmishTouch
var _status: Label
var _safe_area: SkirmishSafeArea
var _banner: SkirmishInviteBanner
var _profile := "default"
var _server_cert := CERT_PATH
var _server_address := ""
var _online := false
var _from_room := false


func _arg(name: String) -> String:
	var args := OS.get_cmdline_user_args()
	var at := args.find(name)
	return args[at + 1] if at >= 0 and at + 1 < args.size() else ""


func _ready() -> void:
	mobile = OS.has_feature("mobile")
	quality = 0 if mobile else 2
	if not _arg("--quality").is_empty():
		quality = int(_arg("--quality"))
	_load_settings()
	_wanted_quality = quality
	_apply_volume()
	client = SkirmishClient.new()
	client.name = "Client"
	add_child(client)
	world = SkirmishWorld.new()
	add_child(world)
	world.build(quality)
	fx = SkirmishEffects.new()
	add_child(fx)
	sfx = SkirmishAudio.new()
	add_child(sfx)
	camera = Camera3D.new()
	camera.fov = _fov
	camera.near = 0.03
	camera.far = 300.0
	camera.position = Vector3(18, 9, 24)
	add_child(camera)
	camera.look_at(Vector3(0, 1.5, 0))
	camera.make_current()
	weapon = SkirmishWeaponView.new()
	weapon.detailed = quality > 0
	SkirmishAvatar.detailed = quality > 0
	camera.add_child(weapon)
	weapon.visible = false
	_layer = CanvasLayer.new()
	add_child(_layer)
	hud = SkirmishHud.new()
	_layer.add_child(hud)
	_safe_area = SkirmishSafeArea.new()
	add_child(_safe_area)
	if DisplayServer.is_touchscreen_available() or OS.get_cmdline_user_args().has("--touch"):
		_touch = SkirmishTouch.new()
		_touch.safe_area = _safe_area
		_touch.visible = false
		_touch.pause_pressed.connect(_open_pause)
		_layer.add_child(_touch)
		hud.touch = true
	_status = Label.new()
	_status.set_anchors_and_offsets_preset(Control.PRESET_CENTER)
	_status.grow_horizontal = Control.GROW_DIRECTION_BOTH
	_status.add_theme_font_size_override("font_size", 26)
	_status.visible = false
	_layer.add_child(_status)
	_build_pause(_layer)
	if quality == 0:
		# Phone: the 3D scene renders at reduced resolution; the UI stays at full resolution.
		get_viewport().scaling_3d_scale = 0.7

	_quit_after = float(_arg("--quit-after")) if not _arg("--quit-after").is_empty() else 0.0
	_shot_path = _arg("--shot")
	_shot_at = float(_arg("--shot-at")) if not _arg("--shot-at").is_empty() else 2.0
	_autoplay = OS.get_cmdline_user_args().has("--autoplay")
	_shots = _arg("--shots")
	if not _arg("--profile").is_empty():
		_profile = _arg("--profile")
	if not _arg("--quic").is_empty():
		_server_cert = _arg("--quic")
	_server_address = _arg("--server")
	if _server_address.is_empty() and FileAccess.file_exists("user://server.addr"):
		_server_address = FileAccess.get_file_as_string("user://server.addr").strip_edges()
	if _server_address.is_empty() and FileAccess.file_exists(ADDR_PATH):
		_server_address = FileAccess.get_file_as_string(ADDR_PATH).strip_edges()
	var offline := _arg("--offline")
	var direct := _arg("--connect")
	if not offline.is_empty():
		start_offline(int(offline))
	elif not direct.is_empty():
		# Directly to a match server (no lobby); for tests.
		_online = true
		if _arg("--quic").is_empty():
			client.connect_to_server(direct)
		else:
			client.connect_quic(direct, FileAccess.get_file_as_bytes(_server_cert))
		_begin()
	elif not _arg("--lobby").is_empty():
		_show_menu()
		if _join_lobby(_arg("--lobby")):
			menu.visible = false
			_begin()
	else:
		_show_menu()
		if not _arg("--drive-social").is_empty():
			_drive_social(_arg("--drive-social"), _arg("--code-file"))


func _show_menu() -> void:
	if menu != null:
		menu.visible = true
		return
	var social := SkirmishSocialMenu.new()
	social.client = client
	social.certificate = FileAccess.get_file_as_bytes(_server_cert) if FileAccess.file_exists(_server_cert) else PackedByteArray()
	social.address = _server_address
	social.profile = _profile
	social.safe_area = _safe_area
	social.mobile_layout = mobile or OS.get_cmdline_user_args().has("--touch")
	social.skip_welcome = not _arg("--drive-social").is_empty() or not _arg("--lobby").is_empty()
	social.solo_requested.connect(func():
		menu.visible = false
		start_offline(1))
	social.quick_requested.connect(func():
		if _join_lobby(social.address):
			menu.visible = false
			_begin())
	social.invite_accepted.connect(func():
		if _playing:
			leave_match())
	menu = social
	_layer.add_child(menu)
	# The invite banner sits on top of everything: visible both in the menu and in game.
	_banner = SkirmishInviteBanner.new()
	_banner.safe_area = _safe_area
	_banner.mobile_layout = social.mobile_layout
	_banner.accepted.connect(social.accept_invite)
	_banner.declined.connect(social.decline_invite)
	social.banner = _banner
	_layer.add_child(_banner)


## Quick match: joins the lobby queue; the bridge connects automatically when a match opens.
func _join_lobby(address: String) -> bool:
	var cert := FileAccess.get_file_as_bytes(_server_cert) if FileAccess.file_exists(_server_cert) else PackedByteArray()
	if cert.is_empty():
		menu._say("Server certificate not found: %s" % _server_cert)
		return false
	if not client.connect_lobby(address, cert, "guest".to_utf8_buffer() + menu.secret, 2):
		menu._say("Invalid address: %s" % address)
		return false
	_online = true
	return true


## When the room's match opens, the bridge connects to it automatically: the menu closes and the
## game starts. When the match ends (the room reopens), we return to the menu.
func _follow_room() -> void:
	if menu == null:
		return
	var state := client.state()
	if menu.visible and menu.room_playing() and state >= 2 and state <= 4:
		_from_room = true
		_online = true
		menu.visible = false
		_begin()
		print("SOCIAL match joined")
	elif _from_room and _playing and not menu.room_playing():
		print(_status_line("SOCIAL match over"))
		leave_match()
	# Room member names map to slots in order (the match is opened in member order).
	if _playing and _from_room and menu.in_room():
		var names := []
		for m in menu.snapshot["room"]["members"]:
			names.append(str(m["name"]))
		hud.names = names


## If the match server rejected the connection, return to the menu and show the reason.
func _check_rejected() -> void:
	if client.state() != 5 or menu == null or not _playing:
		return
	var reason := client.reject_reason()
	print("MATCH rejected reason=%d" % reason)
	var text := "The match server refused to connect."
	if reason == 1:
		text = "This app is out of date. Update it to play online."
	elif reason == 2:
		text = "That match is full."
	leave_match()
	menu._say(text)


## `--drive-social host|guest`: drives the menu by pressing buttons (test): two clients become
## friends, one creates a room, the other joins, the host starts the match; `--autoplay` input plays it.
func _drive_social(role: String, code_file: String) -> void:
	var social: SkirmishSocialMenu = menu
	while not social.is_ready():
		await get_tree().process_frame
	print("SOCIAL ready name=%s code=%s" % [social.snapshot["name"], social.snapshot["code"]])
	if role == "host":
		# The guest finds the host by searching for its name.
		var file := FileAccess.open(code_file, FileAccess.WRITE)
		file.store_string(social.snapshot["name"])
		file.close()
		while social.accept_buttons.is_empty():
			await get_tree().process_frame
		social.accept_buttons.values()[0].pressed.emit()
		while social.snapshot["friends"].is_empty():
			await get_tree().process_frame
		print("SOCIAL friends with %s" % social.snapshot["friends"][0]["name"])
		social._room_name.text = "Test room"
		social._room_size.select(0)
		social.create_button.pressed.emit()
		while not social.in_room() or social.snapshot["room"]["members"].size() < 2 or social.start_button == null:
			await get_tree().process_frame
		print("SOCIAL room full")
		social.start_button.pressed.emit()
	else:
		while not FileAccess.file_exists(code_file) or FileAccess.get_file_as_string(code_file).strip_edges().is_empty():
			await get_tree().create_timer(0.2).timeout
		var host_name := FileAccess.get_file_as_string(code_file).strip_edges()
		social._friend_name.text = host_name.substr(0, host_name.length() - 1)
		social.search_now()
		while social.search_add_buttons.is_empty():
			await get_tree().process_frame
		print("SOCIAL found %s" % social.snapshot["search"][0]["name"])
		social.search_add_buttons.values()[0].pressed.emit()
		while social.friend_join_buttons.is_empty():
			await get_tree().process_frame
		social.friend_join_buttons.values()[0].pressed.emit()
		while not social.in_room():
			await get_tree().process_frame
		print("SOCIAL joined room id=%d" % social.snapshot["room"]["id"])
	while not _from_room:
		await get_tree().process_frame
	print(_status_line("SOCIAL playing"))


## Settings are stored in `user://settings.cfg`: mouse and touch sensitivity, volume, quality.
func _load_settings() -> void:
	var config := ConfigFile.new()
	if config.load(SETTINGS_PATH) != OK:
		return
	sensitivity = clampf(config.get_value("input", "mouse", sensitivity), 0.0005, 0.008)
	touch_sensitivity = clampf(config.get_value("input", "touch", touch_sensitivity), 0.001, 0.012)
	volume = clampf(config.get_value("audio", "volume", volume), 0.0, 1.0)
	if _arg("--quality").is_empty():
		quality = clampi(config.get_value("video", "quality", quality), 0, 3)


func _save_settings() -> void:
	var config := ConfigFile.new()
	config.set_value("input", "mouse", sensitivity)
	config.set_value("input", "touch", touch_sensitivity)
	config.set_value("audio", "volume", volume)
	config.set_value("video", "quality", _wanted_quality)
	config.save(SETTINGS_PATH)


func _apply_volume() -> void:
	AudioServer.set_bus_volume_db(0, linear_to_db(maxf(volume, 0.0001)))
	AudioServer.set_bus_mute(0, volume <= 0.001)


func _build_pause(layer: CanvasLayer) -> void:
	_pause = PanelContainer.new()
	_pause.set_anchors_and_offsets_preset(Control.PRESET_CENTER)
	_pause.grow_horizontal = Control.GROW_DIRECTION_BOTH
	_pause.grow_vertical = Control.GROW_DIRECTION_BOTH
	_pause.visible = false
	var panel := StyleBoxFlat.new()
	panel.bg_color = Color(0.04, 0.055, 0.075, 0.92)
	panel.border_color = Color(1.0, 0.72, 0.3, 0.9)
	panel.border_width_top = 3
	panel.set_corner_radius_all(10)
	panel.set_content_margin_all(26)
	_pause.add_theme_stylebox_override("panel", panel)
	var box := VBoxContainer.new()
	box.add_theme_constant_override("separation", 12)
	box.custom_minimum_size.x = 380
	_pause.add_child(box)
	var title := Label.new()
	title.text = "PAUSED"
	title.add_theme_font_size_override("font_size", 30)
	box.add_child(title)

	var slider := func(text: String, low: float, high: float, value: float, changed: Callable) -> void:
		var row := HBoxContainer.new()
		row.add_theme_constant_override("separation", 12)
		box.add_child(row)
		var label := Label.new()
		label.text = text
		label.custom_minimum_size.x = 150
		label.add_theme_color_override("font_color", Color(0.75, 0.8, 0.86))
		row.add_child(label)
		var control := HSlider.new()
		control.min_value = low
		control.max_value = high
		control.step = (high - low) / 100.0
		control.value = value
		control.size_flags_horizontal = Control.SIZE_EXPAND_FILL
		control.custom_minimum_size.y = 36
		control.value_changed.connect(func(v: float) -> void:
			changed.call(v)
			_save_settings())
		row.add_child(control)
	if _touch != null:
		slider.call("Look sensitivity", 0.0015, 0.01, touch_sensitivity, func(v: float) -> void: touch_sensitivity = v)
	else:
		slider.call("Mouse sensitivity", 0.0006, 0.006, sensitivity, func(v: float) -> void: sensitivity = v)
	slider.call("Volume", 0.0, 1.0, volume, func(v: float) -> void:
		volume = v
		_apply_volume())
	var quality_row := HBoxContainer.new()
	quality_row.add_theme_constant_override("separation", 12)
	box.add_child(quality_row)
	var quality_label := Label.new()
	quality_label.text = "Graphics"
	quality_label.custom_minimum_size.x = 150
	quality_label.add_theme_color_override("font_color", Color(0.75, 0.8, 0.86))
	quality_row.add_child(quality_label)
	var picker := OptionButton.new()
	for name in ["Low", "Medium", "High", "Ultra"]:
		picker.add_item(name)
	picker.select(quality)
	picker.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	picker.custom_minimum_size.y = 40
	quality_row.add_child(picker)
	var note := Label.new()
	note.text = "Graphics changes apply the next time the game starts."
	note.add_theme_font_size_override("font_size", 13)
	note.add_theme_color_override("font_color", Color(0.6, 0.65, 0.7))
	note.visible = false
	box.add_child(note)
	picker.item_selected.connect(func(index: int) -> void:
		_wanted_quality = index
		note.visible = index != quality
		_save_settings())

	for entry in [["Resume", _resume], ["Leave match", leave_match], ["Quit game", func(): get_tree().quit()]]:
		var button := Button.new()
		button.text = entry[0]
		button.custom_minimum_size = Vector2(260, 50)
		button.pressed.connect(entry[1])
		if entry[0] == "Resume":
			var accent := StyleBoxFlat.new()
			accent.bg_color = Color(0.91, 0.71, 0.39)
			accent.set_corner_radius_all(8)
			button.add_theme_stylebox_override("normal", accent)
			var hover := accent.duplicate()
			hover.bg_color = Color(0.96, 0.8, 0.5)
			button.add_theme_stylebox_override("hover", hover)
			button.add_theme_stylebox_override("pressed", accent)
			for key in ["font_color", "font_hover_color", "font_pressed_color"]:
				button.add_theme_color_override(key, Color(0.09, 0.1, 0.12))
		box.add_child(button)
	layer.add_child(_pause)


func start_offline(players: int) -> void:
	client.start_offline(maxi(players, 1), 7)
	_begin()


## Match started (offline or online): reset the HUD and capture the mouse.
func _begin() -> void:
	_playing = true
	_faced_spawn = false
	_seen.clear()
	for avatar in _avatars.values():
		avatar.queue_free()
	_avatars.clear()
	fx.clear_decals()
	weapon.visible = true
	hud.playing = true
	if _touch != null:
		_touch.reset()
		_touch.visible = true
	elif not _autoplay:
		Input.mouse_mode = Input.MOUSE_MODE_CAPTURED


func leave_match() -> void:
	client.stop()
	_online = false
	_from_room = false
	_playing = false
	hud.playing = false
	weapon.visible = false
	_pause.visible = false
	_status.visible = false
	if _touch != null:
		_touch.visible = false
	Input.mouse_mode = Input.MOUSE_MODE_VISIBLE
	if menu != null:
		menu.visible = true


func _resume() -> void:
	_pause.visible = false
	if _touch != null:
		_touch.visible = true
	else:
		Input.mouse_mode = Input.MOUSE_MODE_CAPTURED


func _open_pause() -> void:
	_pause.visible = true
	if _touch != null:
		_touch.reset()
		_touch.visible = false
	Input.mouse_mode = Input.MOUSE_MODE_VISIBLE


func _unhandled_input(event: InputEvent) -> void:
	if not _playing:
		return
	if event is InputEventMouseMotion and Input.mouse_mode == Input.MOUSE_MODE_CAPTURED:
		var scale := sensitivity * lerpf(1.0, 0.55, weapon.aim)
		_look += Vector2(event.relative.x, event.relative.y) * scale
	elif event is InputEventKey and event.pressed and not event.echo and event.keycode == KEY_ESCAPE:
		if _pause.visible:
			_resume()
		else:
			_open_pause()
	elif event is InputEventMouseButton and event.pressed and Input.mouse_mode != Input.MOUSE_MODE_CAPTURED and not _pause.visible and _touch == null:
		Input.mouse_mode = Input.MOUSE_MODE_CAPTURED


func _key(code: Key) -> bool:
	return Input.is_physical_key_pressed(code)


## Input for this frame: movement axis and button mask.
func _read_input() -> Array:
	if _autoplay:
		return _auto_input()
	if _touch != null:
		if _pause.visible:
			return [Vector2.ZERO, 0]
		_look += _touch.take_look() * touch_sensitivity * lerpf(1.0, 0.5, weapon.aim)
		var held := _touch.buttons
		# Sprint when the stick is pushed fully forward.
		if _touch.move.y < -0.92:
			held |= BTN_SPRINT
		return [_touch.move, held]
	if Input.mouse_mode != Input.MOUSE_MODE_CAPTURED:
		return [Vector2.ZERO, 0]
	var move := Vector2(float(_key(KEY_D)) - float(_key(KEY_A)), float(_key(KEY_S)) - float(_key(KEY_W)))
	var buttons := 0
	if _key(KEY_SPACE):
		buttons |= BTN_JUMP
	if Input.is_mouse_button_pressed(MOUSE_BUTTON_LEFT):
		buttons |= BTN_FIRE
	if Input.is_mouse_button_pressed(MOUSE_BUTTON_RIGHT):
		buttons |= BTN_AIM
	if _key(KEY_R):
		buttons |= BTN_RELOAD
	if _key(KEY_SHIFT):
		buttons |= BTN_SPRINT
	if _key(KEY_Q) or _key(KEY_1) or _key(KEY_2):
		buttons |= BTN_SWAP
	return [move, buttons]


## Test driver. "hunt": turns to the nearest opponent, closes in and fires (in offline mode the other
## players get the same input). Default: walks forward, turns slowly, fires intermittently.
func _auto_input() -> Array:
	var info := client.game_info()
	if _arg("--autoplay") == "hunt" and info.size() >= HEADER + 2 * STRIDE:
		var local := clampi(client.local_slot(), 0, int(info[0]) - 1)
		var me := HEADER + local * STRIDE
		var best := -1
		var best_d := INF
		for slot in int(info[0]):
			var at := HEADER + slot * STRIDE
			if slot == local or info[at + 6] > 0.0:
				continue
			var d := Vector3(info[at] - info[me], info[at + 1] - info[me + 1], info[at + 2] - info[me + 2]).length()
			if d < best_d:
				best_d = d
				best = slot
		if best >= 0:
			var at := HEADER + best * STRIDE
			var to := Vector3(info[at] - info[me], info[at + 1] + 0.2 - info[me + 1] - EYE, info[at + 2] - info[me + 2])
			var want_yaw := atan2(-to.x, -to.z)
			var want_pitch := atan2(to.y, Vector2(to.x, to.z).length()) - info[me + 17]
			_look.x = -wrapf(want_yaw - yaw, -PI, PI) * 0.25
			_look.y = -(want_pitch - pitch) * 0.25
			var aligned := absf(wrapf(want_yaw - yaw, -PI, PI)) < 0.05
			var fire := BTN_FIRE if aligned and int(_elapsed * 6.0) % 2 == 0 else 0
			return [Vector2(0.0, -1.0 if best_d > 9.0 else 0.0), fire]
	# "--autoplay sun": stands still facing the sun (for checking glare).
	if _arg("--autoplay") == "sun":
		_look = Vector2(-wrapf(deg_to_rad(128.0 + 180.0) - yaw, -PI, PI) * 0.2, -(0.25 - pitch) * 0.2)
		return [Vector2.ZERO, 0]
	_look.x += 0.004
	var buttons := BTN_FIRE if int(_elapsed * 2.0) % 3 != 0 else 0
	return [Vector2(0.3, -1.0), buttons | (BTN_JUMP if int(_elapsed) % 4 == 3 else 0)]


func _process(delta: float) -> void:
	_elapsed += delta
	_follow_room()
	_check_rejected()
	if _playing:
		_play(delta)
	else:
		var fixed := _arg("--view")
		if not fixed.is_empty():
			# Debug: fixed camera "x,y,z,targetx,targety,targetz".
			var v := fixed.split_floats(",")
			camera.position = Vector3(v[0], v[1], v[2])
			camera.look_at(Vector3(v[3], v[4], v[5]))
		else:
			# Slowly orbiting overview behind the menu.
			var angle := _elapsed * 0.05
			camera.position = Vector3(cos(angle) * 30.0, 11.0, sin(angle) * 30.0)
			camera.look_at(Vector3(0, 1.5, 0))
	# Debug: "--pause-at seconds" opens the pause menu (for screenshots).
	if not _arg("--pause-at").is_empty() and _playing and not _pause.visible and _elapsed >= float(_arg("--pause-at")) and _elapsed - delta < float(_arg("--pause-at")):
		_open_pause()
	if not _shot_path.is_empty() and _elapsed >= _shot_at:
		get_viewport().get_texture().get_image().save_png(_shot_path)
		print("SHOT saved %s" % _shot_path)
		_shot_path = ""
	# Debug: "--shots prefix" saves a screenshot every second.
	if not _shots.is_empty() and int(_elapsed) != int(_elapsed - delta):
		get_viewport().get_texture().get_image().save_png("%s%02d.png" % [_shots, int(_elapsed)])
	if _elapsed - _last_status >= 1.0:
		_last_status = _elapsed
		if _autoplay or _quit_after > 0.0:
			print(_status_line("SKIRMISH STATUS"))
	if _quit_after > 0.0 and _elapsed >= _quit_after:
		print(_status_line("SKIRMISH RESULT"))
		get_tree().quit()


func _status_line(prefix: String) -> String:
	var info := client.game_info()
	var line := "%s state=%d slot=%d fps=%d" % [prefix, client.state(), client.local_slot(), Engine.get_frames_per_second()]
	if info.size() >= HEADER:
		var players := int(info[0])
		line += " tick=%d players=%d" % [info[1], players]
		for slot in players:
			var at := HEADER + slot * STRIDE
			line += " p%d[hp=%d k=%d d=%d shots=%d hits=%d]" % [slot, info[at + 5], info[at + 9], info[at + 10], info[at + 18], info[at + 23]]
	var stats := client.net_stats()
	if stats.size() >= 10:
		line += " rtt=%d checksums=%d desync=%d rollbacks=%d" % [stats[0], stats[6], stats[7], stats[4]]
	return line


func _play(delta: float) -> void:
	var info := client.game_info()
	var input := _read_input()
	yaw = wrapf(yaw - _look.x, 0.0, TAU)
	pitch = clampf(pitch - _look.y, -PITCH_LIMIT, PITCH_LIMIT)
	var look := _look
	_look = Vector2.ZERO
	client.set_aim(yaw, pitch)
	client.set_input(input[0].x, input[0].y, input[1])
	if info.size() < HEADER:
		# Match not started yet: connecting or queued.
		hud.playing = false
		weapon.visible = false
		_status.visible = true
		var state := client.state()
		_status.text = "Waiting for players…" if state == 6 else ("Connecting…" if state != 5 and state != 7 else "Connection refused")
		return
	if _status.visible:
		_status.visible = false
		hud.playing = true
	var players := int(info[0])
	var local := clampi(client.local_slot(), 0, players - 1)

	# Views: interpolated position and orientation of living players.
	_view_pos.clear()
	var views := client.views()
	for i in range(0, views.size(), 9):
		_view_pos[int(views[i])] = [Vector3(views[i + 2], views[i + 3], views[i + 4]), Quaternion(views[i + 5], views[i + 6], views[i + 7], views[i + 8])]

	var me := HEADER + local * STRIDE
	var alive := info[me + 6] <= 0.0
	var view_id := int(info[me + 30])
	if alive and _view_pos.has(view_id):
		_last_eye = _view_pos[view_id][0] + Vector3(0, EYE, 0)
	# Face the map center on first spawn and on every respawn.
	if alive and (not _faced_spawn or not _local_alive):
		_faced_spawn = true
		yaw = wrapf(atan2(info[me], info[me + 2]), 0.0, TAU)
		pitch = 0.0
		if not _local_alive:
			sfx.play("respawn", -8.0)
	if not alive and _local_alive:
		_death_time = 0.0
	_local_alive = alive

	_events(info, players, local)
	_update_avatars(delta, info, players, local)
	_update_camera(delta, info, me, alive, input[1], look)
	_update_hud(info, players, local, me, alive)
	# Debug: "--view-avatar slot" places the camera in front of that player.
	var watch := _arg("--view-avatar")
	if not watch.is_empty() and _avatars.has(int(watch)):
		var avatar: SkirmishAvatar = _avatars[int(watch)]
		var front := -avatar.global_basis.z
		camera.position = avatar.global_position + front * 2.6 + avatar.global_basis.x * 1.2 + Vector3(0, 0.5, 0)
		camera.look_at(avatar.global_position + Vector3(0, 0.15, 0))
		camera.fov = 50.0
		weapon.visible = false


## Derives events from counter increments: shots, hits, damage, deaths.
func _events(info: PackedFloat32Array, players: int, local: int) -> void:
	for slot in players:
		var at := HEADER + slot * STRIDE
		var now := {"shots": int(info[at + 18]), "hits": int(info[at + 23]), "deaths": int(info[at + 10]), "damage": int(info[at + 25]), "kills": int(info[at + 9])}
		if not _seen.has(slot):
			_seen[slot] = now
			continue
		var before: Dictionary = _seen[slot]
		var body := Vector3(info[at], info[at + 1], info[at + 2])
		# Shots: draw at most a few tracers (backlog after a stall is skipped).
		var shots: int = now["shots"] - before["shots"]
		if shots > 0 and shots < 6:
			var end := Vector3(info[at + 19], info[at + 20], info[at + 21])
			var kind := int(info[at + 22])
			var pistol := int(info[at + 11]) == 1
			var start: Vector3
			if slot == local:
				weapon.fire()
				start = weapon.muzzle_position()
				sfx.play("pistol" if pistol else "rifle", -5.0, randf_range(0.96, 1.04))
				var kick := 1.0 if not pistol else 1.4
				_punch_velocity += Vector2(randf_range(-0.5, 0.5), 1.0) * kick * lerpf(1.0, 0.6, weapon.aim)
			else:
				var avatar: SkirmishAvatar = _avatars.get(slot)
				start = avatar.muzzle_position() if avatar != null else body + Vector3(0, EYE, 0)
				if avatar != null:
					avatar.fire()
				sfx.play_at("pistol" if pistol else "rifle", start, 2.0, randf_range(0.94, 1.03))
			fx.tracer(start, end)
			var dir := (end - start).normalized()
			if kind == 0:
				var hit := world.raycast(end - dir * 0.4, end + dir * 0.4)
				var normal: Vector3 = hit.get("normal", -dir)
				fx.impact(hit.get("position", end), normal)
				if slot != local or start.distance_to(end) < 25.0:
					sfx.play_at("impact", end, -6.0, randf_range(0.8, 1.3))
			elif kind == 1 or kind == 2:
				fx.flesh(end, -dir)
		if slot == local and now["hits"] > before["hits"]:
			var head := int(info[at + 24]) == 2
			var killed: bool = now["kills"] > before["kills"]
			hud.hit(head, killed)
			sfx.play("kill" if killed else ("headshot" if head else "hit"), -4.0)
		if slot == local and now["damage"] > before["damage"]:
			var attacker := clampi(int(info[at + 26]), 0, players - 1)
			var from := HEADER + attacker * STRIDE
			var to := Vector3(info[from] - info[at], 0.0, info[from + 2] - info[at + 2])
			# Attacker direction relative to view: 0 ahead, positive to the right.
			var angle := wrapf(atan2(-to.x, -to.z) - yaw, -PI, PI)
			hud.damage(-angle, float(now["damage"] - before["damage"]))
			sfx.play("hurt", -3.0)
			_punch_velocity += Vector2(randf_range(-1.5, 1.5), randf_range(-1.0, 1.5))
		if now["deaths"] > before["deaths"]:
			var killer := clampi(int(info[at + 27]), 0, players - 1)
			hud.kill_feed(killer, slot, info[at + 28] > 0.0)
			if slot == local:
				sfx.play("death", -2.0)
				hud.killer_name = hud.player_name(killer) if killer != local else ""
				hud.killer_color = hud.player_color(killer)
			elif _avatars.has(slot):
				_avatars[slot].die()
				sfx.play_at("death", _avatars[slot].global_position, 0.0)
			if killer == local and slot != local:
				hud.banner("ELIMINATED  %s" % hud.player_name(slot))
		_seen[slot] = now


func _update_avatars(delta: float, info: PackedFloat32Array, players: int, local: int) -> void:
	for slot in players:
		if slot == local:
			continue
		var at := HEADER + slot * STRIDE
		var avatar: SkirmishAvatar = _avatars.get(slot)
		if avatar == null:
			avatar = SkirmishAvatar.new()
			add_child(avatar)
			avatar.setup(slot)
			avatar.visible = false
			_avatars[slot] = avatar
		var view_id := int(info[at + 30])
		var alive := info[at + 6] <= 0.0
		if alive and _view_pos.has(view_id):
			if avatar.dying > 0.0 or not avatar.visible:
				avatar.revive()
			var entry: Array = _view_pos[view_id]
			var euler: Vector3 = (entry[1] as Quaternion).get_euler(EULER_ORDER_YXZ)
			var moving: float = info[at + 29]
			avatar.update(delta, entry[0], euler.y, euler.x, moving, info[at + 8] > 0.0)
			# Opponent footsteps.
			if moving > 3.0 and info[at + 8] > 0.0 and fmod(_elapsed * (1.6 + moving * 0.22) + slot * 0.37, 1.0) < delta * (1.6 + moving * 0.22):
				sfx.play_at("step", entry[0] - Vector3(0, 0.9, 0), -4.0, randf_range(0.85, 1.1))
		else:
			avatar.update(delta, avatar.position, avatar.rotation.y, 0.0, 0.0, true)


func _update_camera(delta: float, info: PackedFloat32Array, me: int, alive: bool, buttons: int, look: Vector2) -> void:
	# Recoil: the simulated climb is applied to the aim (bullets go where you see), plus a
	# short-lived visual kick on top.
	_climb = lerpf(_climb, info[me + 17], 1.0 - exp(-delta * 28.0))
	_punch_velocity += (-_punch * 160.0 - _punch_velocity * 18.0) * delta
	_punch += _punch_velocity * delta
	var speed: float = info[me + 29]
	var grounded: bool = info[me + 8] > 0.0
	var aiming := buttons & BTN_AIM != 0
	# No sprint pose while the trigger is held (the weapon doesn't tilt away).
	var sprinting := buttons & BTN_SPRINT != 0 and speed > 6.0 and buttons & BTN_FIRE == 0
	if buttons & BTN_FIRE != 0:
		weapon.hold_fire()
	var reload_total: float = maxf(info[me + 15], 1.0)
	var reload := 0.0 if info[me + 14] <= 0.0 else clampf(1.0 - info[me + 14] / reload_total, 0.001, 1.0)

	if alive:
		camera.position = _last_eye
		camera.rotation = Vector3(pitch + _climb + _punch.y * 0.012, yaw + _punch.x * 0.008, _punch.x * 0.006)
		weapon.visible = true
		weapon.update(delta, camera.fov, int(info[me + 11]), aiming, speed, grounded, sprinting, reload, look, info[me + 12] == 0)
		# Footsteps and landing.
		if grounded:
			_step_distance += speed * delta
			if _step_distance > (2.1 if not sprinting else 2.5):
				_step_distance = 0.0
				sfx.play("step", -13.0, randf_range(0.85, 1.1))
			if not _was_grounded:
				var impact := clampf(_fall_speed / 9.0, 0.2, 1.0)
				weapon.land(impact)
				_punch_velocity.y -= impact * 2.0
				sfx.play("land", -10.0 + impact * 6.0)
			_fall_speed = 0.0
		else:
			_fall_speed += 20.0 * delta
		_was_grounded = grounded
		var target_fov := 78.0
		if weapon.aim > 0.01:
			target_fov = lerpf(78.0, 52.0 if int(info[me + 11]) == 0 else 64.0, weapon.aim)
		elif sprinting:
			target_fov = 84.0
		_fov = lerpf(_fov, target_fov, 1.0 - exp(-delta * 14.0))
		camera.fov = _fov
	else:
		# Death camera: rises from where you fell and turns toward the killer.
		_death_time += delta
		weapon.visible = false
		var rise := smoothstep(0.0, 1.2, _death_time)
		camera.position = _last_eye + Vector3(0, -0.9 + rise * 2.6, 0) - Basis(Vector3.UP, yaw) * Vector3(0, 0, -1) * rise * 2.4
		var players := int(info[0])
		var killer := clampi(int(info[me + 27]), 0, players - 1)
		var target := _last_eye + Vector3(0, -0.6, 0)
		var from := HEADER + killer * STRIDE
		if from != me and info[from + 6] <= 0.0:
			target = target.lerp(Vector3(info[from], info[from + 1] + 0.4, info[from + 2]), 0.5 * rise)
		if camera.position.distance_to(target) > 0.1:
			camera.look_at(target)
		camera.fov = lerpf(camera.fov, 70.0, 1.0 - exp(-delta * 6.0))


func _update_hud(info: PackedFloat32Array, players: int, local: int, me: int, alive: bool) -> void:
	hud.local_slot = local
	hud.alive = alive
	hud.hp = int(info[me + 5])
	hud.ammo = int(info[me + 12])
	hud.magazine = int(info[me + 13])
	hud.weapon = int(info[me + 11])
	var reload_total: float = maxf(info[me + 15], 1.0)
	hud.reload = 0.0 if info[me + 14] <= 0.0 else clampf(1.0 - info[me + 14] / reload_total, 0.001, 1.0)
	var speed: float = info[me + 29]
	hud.spread = clampf(info[me + 16] * 0.75 + speed / 7.6 * 0.5 + (0.0 if info[me + 8] > 0.0 else 0.9), 0.0, 1.6)
	hud.aim = weapon.aim
	hud.respawn_seconds = info[me + 6] / TICK_HZ
	hud.protect = info[me + 7] / TICK_HZ
	hud.time_left = info[2] / TICK_HZ
	hud.intermission = info[3] / TICK_HZ
	hud.winner = int(info[5])
	hud.frag_limit = int(info[6])
	hud.show_scores = _key(KEY_TAB) or (_touch != null and _touch.scores_on)
	hud.fps = int(Engine.get_frames_per_second())
	var stats := client.net_stats()
	hud.ping = int(stats[0]) if stats.size() >= 10 and client.state() == 4 else -1
	var scores := []
	for slot in players:
		var at := HEADER + slot * STRIDE
		scores.append([int(info[at + 9]), int(info[at + 10]), info[at + 6] <= 0.0])
	hud.scores = scores
