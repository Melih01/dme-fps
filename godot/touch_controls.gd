# Touch controls: a movement stick on the left (appears where first touched), drag-to-look and
# buttons on the right (fire, aim, jump, reload, swap weapon). Dragging a finger while holding
# fire also turns the view, so aim can be corrected while firing.
class_name SkirmishTouch
extends Control

signal pause_pressed

const BTN_JUMP := 1
const BTN_FIRE := 2
const BTN_RELOAD := 4
const BTN_AIM := 16
const BTN_SWAP := 32
const STICK_RADIUS := 90.0
## Buttons: name → [center relative to the bottom-right corner, radius, button bit, label].
const LAYOUT := {
	"fire": [Vector2(-150, -160), 66.0, BTN_FIRE, "FIRE"],
	"aim": [Vector2(-300, -100), 46.0, BTN_AIM, "AIM"],
	"jump": [Vector2(-72, -300), 46.0, BTN_JUMP, "JUMP"],
	"reload": [Vector2(-262, -250), 40.0, BTN_RELOAD, "RELOAD"],
	"swap": [Vector2(-170, -350), 40.0, BTN_SWAP, "SWAP"],
}

var safe_area: SkirmishSafeArea
## Movement axis: x right (+), y back (+); length 1 when the stick is fully pushed.
var move := Vector2.ZERO
var sprinting := false
var buttons := 0
var _look := Vector2.ZERO
var _stick_touch := -1
var _stick_origin := Vector2.ZERO
var _stick_now := Vector2.ZERO
var _look_touch := -1
var _held := {}            # touch → button name
var _aim_on := false
## Tapping the score strip at the top toggles the scoreboard.
var scores_on := false
var _font: Font


func _ready() -> void:
	set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
	mouse_filter = Control.MOUSE_FILTER_IGNORE
	var font := SystemFont.new()
	font.font_names = PackedStringArray(["Avenir Next Condensed", "Roboto Condensed", "sans-serif"])
	font.font_weight = 700
	_font = font


func _area() -> Vector2:
	return get_viewport_rect().size


func _center(name: String) -> Vector2:
	var insets := safe_area.insets if safe_area != null else Vector4.ZERO
	return _area() + LAYOUT[name][0] - Vector2(insets.z, insets.w)


func _pause_center() -> Vector2:
	var insets := safe_area.insets if safe_area != null else Vector4.ZERO
	return Vector2(_area().x - 46.0 - insets.z, 44.0 + insets.y)


## Returns and clears the look movement accumulated this frame (UI units).
func take_look() -> Vector2:
	var look := _look
	_look = Vector2.ZERO
	return look


func _input(event: InputEvent) -> void:
	if not visible:
		return
	if event is InputEventScreenTouch:
		if event.pressed:
			_press(event.index, event.position)
		else:
			_release(event.index)
	elif event is InputEventScreenDrag:
		if event.index == _stick_touch:
			_stick_now = event.position
			_update_move()
		elif event.index == _look_touch or (_held.has(event.index) and _held[event.index] == "fire"):
			_look += event.relative
	queue_redraw()


func _press(index: int, pos: Vector2) -> void:
	if pos.distance_to(_pause_center()) < 40.0:
		pause_pressed.emit()
		return
	if absf(pos.x - _area().x * 0.5) < 170.0 and pos.y < 80.0:
		scores_on = not scores_on
		return
	for name in LAYOUT:
		if pos.distance_to(_center(name)) <= LAYOUT[name][1] + 12.0:
			_held[index] = name
			if name == "aim":
				_aim_on = not _aim_on
			_update_buttons()
			return
	if pos.x < _area().x * 0.45:
		if _stick_touch < 0:
			_stick_touch = index
			_stick_origin = pos
			_stick_now = pos
			_update_move()
	elif _look_touch < 0:
		_look_touch = index


func _release(index: int) -> void:
	if index == _stick_touch:
		_stick_touch = -1
		move = Vector2.ZERO
		sprinting = false
	if index == _look_touch:
		_look_touch = -1
	if _held.has(index):
		_held.erase(index)
		_update_buttons()


func _update_buttons() -> void:
	buttons = BTN_AIM if _aim_on else 0
	for name in _held.values():
		if name != "aim":
			buttons |= LAYOUT[name][2]


func _update_move() -> void:
	var offset := (_stick_now - _stick_origin) / STICK_RADIUS
	move = offset.limit_length(1.0)
	var reach := move.length()
	if sprinting:
		sprinting = reach > 0.66 and move.y < -0.45
	else:
		sprinting = reach >= 0.9 and move.y <= -0.72
	if sprinting:
		move = move.normalized()


## Clears held state when leaving the match or dying.
func reset() -> void:
	_stick_touch = -1
	_look_touch = -1
	_held.clear()
	_aim_on = false
	scores_on = false
	move = Vector2.ZERO
	sprinting = false
	buttons = 0
	_look = Vector2.ZERO
	queue_redraw()


func _draw() -> void:
	if _stick_touch >= 0:
		draw_circle(_stick_origin, STICK_RADIUS, Color(1, 1, 1, 0.08))
		draw_arc(_stick_origin, STICK_RADIUS, 0.0, TAU, 48, Color(1, 1, 1, 0.3), 2.0, true)
		draw_circle(_stick_origin + move * STICK_RADIUS, 38.0, Color(1, 1, 1, 0.32))
	else:
		var hint := Vector2(170.0 + (safe_area.insets.x if safe_area != null else 0.0), _area().y - 170.0)
		draw_arc(hint, STICK_RADIUS * 0.8, 0.0, TAU, 48, Color(1, 1, 1, 0.14), 2.0, true)
		draw_circle(hint, 30.0, Color(1, 1, 1, 0.1))
	for name in LAYOUT:
		var at := _center(name)
		var radius: float = LAYOUT[name][1]
		var down: bool = name in _held.values() or (name == "aim" and _aim_on)
		var color := Color(1.0, 0.72, 0.3) if name == "fire" else Color(1, 1, 1)
		draw_circle(at, radius, Color(color.r, color.g, color.b, 0.42 if down else 0.14))
		draw_arc(at, radius, 0.0, TAU, 40, Color(color.r, color.g, color.b, 0.9 if down else 0.45), 2.5, true)
		var text: String = LAYOUT[name][3]
		var size_px := 20 if name == "fire" else 14
		var width := _font.get_string_size(text, HORIZONTAL_ALIGNMENT_LEFT, -1, size_px).x
		draw_string(_font, at + Vector2(-width * 0.5, size_px * 0.35), text, HORIZONTAL_ALIGNMENT_LEFT, -1, size_px, Color(1, 1, 1, 0.9))
	# Pause button: two bars in the top right.
	var p := _pause_center()
	draw_circle(p, 26.0, Color(0, 0, 0, 0.35))
	draw_rect(Rect2(p + Vector2(-9, -10), Vector2(6, 20)), Color(1, 1, 1, 0.8))
	draw_rect(Rect2(p + Vector2(3, -10), Vector2(6, 20)), Color(1, 1, 1, 0.8))
