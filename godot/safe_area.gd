# Insets for the screen's safe area (notch, camera hole, rounded corners, iOS home indicator),
# in UI (canvas) units.
#
# On phones `DisplayServer.get_display_safe_area()` returns screen pixels; since the project uses
# "canvas_items" scaling, they are converted to UI units. When the device rotates (e.g. the notch moves
# from left to right in landscape) the window size may not change, so the value is re-read periodically
# and `changed` is emitted when it changes.
#
# There is no safe area on desktop (the screen's usable area is unrelated to the window); for testing,
# pass `--safe-area left,top,right,bottom` (UI units).
class_name SkirmishSafeArea
extends Node

signal changed

## Insets: x left, y top, z right, w bottom.
var insets := Vector4.ZERO
var _forced := Vector4(-1, -1, -1, -1)
var _poll := 0.0


func _ready() -> void:
	var arg := ""
	var args := OS.get_cmdline_user_args()
	var at := args.find("--safe-area")
	if at >= 0 and at + 1 < args.size():
		arg = args[at + 1]
	var parts := arg.split(",")
	if parts.size() == 4:
		_forced = Vector4(float(parts[0]), float(parts[1]), float(parts[2]), float(parts[3]))
	get_viewport().size_changed.connect(_update)
	_update()


func _process(delta: float) -> void:
	_poll += delta
	if _poll >= 0.25:
		_poll = 0.0
		_update()


func _measure() -> Vector4:
	if _forced.x >= 0.0:
		return _forced
	if not OS.has_feature("mobile"):
		return Vector4.ZERO
	var window := Vector2(DisplayServer.window_get_size())
	var safe := DisplayServer.get_display_safe_area()
	if window.x <= 0.0 or window.y <= 0.0 or safe.size.x <= 0 or safe.size.y <= 0:
		return Vector4.ZERO
	var scale := get_viewport().get_visible_rect().size / window
	return Vector4(
		maxf(safe.position.x, 0.0) * scale.x,
		maxf(safe.position.y, 0.0) * scale.y,
		maxf(window.x - safe.end.x, 0.0) * scale.x,
		maxf(window.y - safe.end.y, 0.0) * scale.y).round()


func _update() -> void:
	var next := _measure()
	if next != insets:
		insets = next
		print("SAFE AREA left=%d top=%d right=%d bottom=%d" % [insets.x, insets.y, insets.z, insets.w])
		changed.emit()
