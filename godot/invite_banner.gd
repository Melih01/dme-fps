# Match invite notification: a banner that slides down from the top of the screen ("X invited you
# to a match", Play / Not now). Visible in both the menu and in game (main.gd adds it on top).
# Invites come from the server (`social_json().invites`); the banner goes away when the server drops the invite.
class_name SkirmishInviteBanner
extends PanelContainer

signal accepted(id: String)
signal declined(id: String)

## Invite lifetime on the server (platform::social::INVITE_MS).
const INVITE_SECONDS := 30.0

var safe_area: SkirmishSafeArea
var mobile_layout := false
## Sender id of the invite being shown (empty if none).
var current := ""
var play_button: Button
var _title: Label
var _timer: Label
var _left := 0.0
## Answered invites: not shown again until the server drops them from the list.
var _answered := {}
var _shown := 0.0


func _ready() -> void:
	mouse_filter = Control.MOUSE_FILTER_STOP
	var style := StyleBoxFlat.new()
	style.bg_color = Color("29303d")
	style.border_color = Color("f0d39a")
	style.set_border_width_all(2)
	style.set_corner_radius_all(18)
	style.shadow_color = Color(0, 0, 0, 0.45)
	style.shadow_size = 14
	style.content_margin_left = 20
	style.content_margin_right = 14
	style.content_margin_top = 12
	style.content_margin_bottom = 12
	add_theme_stylebox_override("panel", style)
	var row := HBoxContainer.new()
	row.add_theme_constant_override("separation", 14)
	add_child(row)
	var icon := Label.new()
	icon.text = "✦"
	icon.add_theme_font_size_override("font_size", 34)
	icon.add_theme_color_override("font_color", Color("f0d39a"))
	icon.vertical_alignment = VERTICAL_ALIGNMENT_CENTER
	row.add_child(icon)
	var texts := VBoxContainer.new()
	texts.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	texts.alignment = BoxContainer.ALIGNMENT_CENTER
	texts.add_theme_constant_override("separation", 0)
	row.add_child(texts)
	_title = Label.new()
	_title.text_overrun_behavior = TextServer.OVERRUN_TRIM_ELLIPSIS
	_title.add_theme_font_size_override("font_size", 24 if mobile_layout else 20)
	texts.add_child(_title)
	_timer = Label.new()
	_timer.add_theme_font_size_override("font_size", 18 if mobile_layout else 15)
	_timer.add_theme_color_override("font_color", Color("969ba5"))
	texts.add_child(_timer)
	var height := 60.0 if mobile_layout else 46.0
	var later := _button(row, "Not now", height)
	later.pressed.connect(func(): declined.emit(current); _hide())
	play_button = _button(row, "Play", height)
	play_button.custom_minimum_size.x = 150 if mobile_layout else 120
	for state in ["normal", "hover", "pressed"]:
		var box := StyleBoxFlat.new()
		box.bg_color = Color("e7b563") if state != "hover" else Color("f4cb80")
		box.set_corner_radius_all(12)
		box.content_margin_left = 18
		box.content_margin_right = 18
		play_button.add_theme_stylebox_override(state, box)
	for key in ["font_color", "font_hover_color", "font_pressed_color"]:
		play_button.add_theme_color_override(key, Color("1c2028"))
	play_button.pressed.connect(func(): accepted.emit(current); _hide())
	visible = false
	if safe_area != null:
		safe_area.changed.connect(_place)
	get_viewport().size_changed.connect(_place)


func _button(parent: Control, text: String, height: float) -> Button:
	var button := Button.new()
	button.text = text
	button.focus_mode = Control.FOCUS_NONE
	button.custom_minimum_size.y = height
	button.add_theme_font_size_override("font_size", 24 if mobile_layout else 18)
	for state in ["normal", "hover", "pressed"]:
		var box := StyleBoxFlat.new()
		box.bg_color = {"normal": Color("333947"), "hover": Color("3f4757"), "pressed": Color("282e39")}[state]
		box.border_color = Color("515764")
		box.set_border_width_all(1)
		box.set_corner_radius_all(12)
		box.content_margin_left = 18
		box.content_margin_right = 18
		button.add_theme_stylebox_override(state, box)
	button.add_theme_color_override("font_color", Color("c6c8cb"))
	parent.add_child(button)
	return button


## Shows the server's invite list: the first invite is shown in the banner; a newer one replaces it when it arrives.
func show_invites(invites: Array) -> void:
	var ids := invites.map(func(f): return str(f["id"]))
	for id in _answered.keys():
		if not ids.has(id):
			_answered.erase(id)
	invites = invites.filter(func(f): return not _answered.has(str(f["id"])))
	if not current.is_empty() and ids.has(current):
		return
	if invites.is_empty():
		_hide()
		return
	var invite: Dictionary = invites[invites.size() - 1]
	current = str(invite["id"])
	_title.text = "%s invited you to a match" % invite["name"]
	_left = INVITE_SECONDS
	_shown = 0.0
	visible = true
	_place()
	print("SOCIAL invite from %s" % invite["name"])


func _hide() -> void:
	if not current.is_empty():
		_answered[current] = true
	current = ""
	visible = false


func _place() -> void:
	var view := get_viewport().get_visible_rect().size
	var insets := safe_area.insets if safe_area != null else Vector4.ZERO
	var width := minf(view.x - insets.x - insets.z - 24.0, 760.0)
	size = Vector2(width, 0)
	reset_size()
	size.x = width
	var left := insets.x + (view.x - insets.x - insets.z - width) / 2.0
	# Slides down: reaches its place from the top within the first 0.25 s.
	var top := maxf(12.0, insets.y + 10.0)
	var t := clampf(_shown / 0.25, 0.0, 1.0)
	position = Vector2(left, lerpf(-size.y - 10.0, top, 1.0 - pow(1.0 - t, 3.0)))


func _process(delta: float) -> void:
	if not visible:
		return
	_shown += delta
	_left = maxf(0.0, _left - delta)
	_timer.text = "Tap Play to start · expires in %ds" % ceili(_left)
	if _shown <= 0.3:
		_place()
	if _left <= 0.0:
		_hide()
