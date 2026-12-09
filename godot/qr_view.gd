# Draws the QR code for a text (modules are generated in Rust by `SkirmishClient.qr_matrix`). A 4-module
# white quiet zone is left around the edge; colors are black and white so cameras can read it.
class_name SkirmishQrView
extends Control

var _modules := PackedByteArray()
var _side := 0


func set_modules(modules: PackedByteArray) -> void:
	_modules = modules
	_side = int(round(sqrt(modules.size())))
	queue_redraw()


func _draw() -> void:
	if _side == 0:
		return
	var total := _side + 8
	var cell := floorf(minf(size.x, size.y) / total)
	var extent := cell * total
	var origin := ((size - Vector2(extent, extent)) / 2.0).floor()
	draw_rect(Rect2(origin, Vector2(extent, extent)), Color.WHITE)
	for y in _side:
		for x in _side:
			if _modules[y * _side + x] == 1:
				draw_rect(Rect2(origin + Vector2(x + 4, y + 4) * cell, Vector2(cell, cell)), Color.BLACK)
