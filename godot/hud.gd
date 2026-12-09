# In-game HUD: crosshair, hit marker, damage direction, health, ammo, kill feed, timer and score,
# scoreboard, death and end-of-round screens. All drawn in `_draw`; state is supplied by `main.gd`.
class_name SkirmishHud
extends Control

const COLORS := [Color(0.2, 0.75, 1.0), Color(1.0, 0.5, 0.15), Color(0.95, 0.25, 0.75), Color(0.55, 1.0, 0.25)]
const WEAPON_NAMES := ["VX-9 RIFLE", "M11 SIDEARM"]
const WHITE := Color(0.95, 0.97, 1.0)
const DIM := Color(0.95, 0.97, 1.0, 0.55)
const PANEL := Color(0.03, 0.045, 0.06, 0.62)
const ACCENT := Color(1.0, 0.72, 0.3)
const RED := Color(1.0, 0.25, 0.2)

var font: Font
var bold: Font

# State written by `main.gd` every frame.
var playing := false
var alive := true
var hp := 100
var ammo := 30
var magazine := 30
var weapon := 0
var reload := 0.0            # 0..1; 0 = not reloading
var spread := 0.0            # crosshair spread (0..1)
var aim := 0.0               # 0 hip, 1 aimed
var respawn_seconds := 0.0
var killer_name := ""
var killer_color := WHITE
var time_left := 0.0
var frag_limit := 25
var local_slot := 0
var scores: Array = []       # per slot: [kills, deaths, alive]
var show_scores := false
var intermission := 0.0
var winner := 0
var ping := -1
var fps := 0
var protect := 0.0
var names: Array = []
var touch := false

var _hit := 0.0
var _hit_kill := false
var _hit_head := false
var _damage: Array = []      # [angle (screen, radians), time left]
var _hurt := 0.0
var _feed: Array = []        # [killer, victim, headshot, time left]
var _banner := ""
var _banner_time := 0.0
var _vignette: ColorRect


func _ready() -> void:
	set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
	mouse_filter = Control.MOUSE_FILTER_IGNORE
	var regular := SystemFont.new()
	regular.font_names = PackedStringArray(["Avenir Next Condensed", "DIN Condensed", "Bahnschrift", "Roboto Condensed", "Arial Narrow", "sans-serif"])
	regular.font_weight = 500
	font = regular
	var heavy := SystemFont.new()
	heavy.font_names = regular.font_names
	heavy.font_weight = 700
	bold = heavy
	# Vignette and damage flash: full-screen shader.
	_vignette = ColorRect.new()
	_vignette.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
	_vignette.mouse_filter = Control.MOUSE_FILTER_IGNORE
	var shader := Shader.new()
	shader.code = """
shader_type canvas_item;
uniform float hurt = 0.0;
uniform float low = 0.0;
uniform float dead = 0.0;
void fragment() {
	vec2 d = UV - 0.5;
	float r = dot(d, d) * 2.2;
	float edge = smoothstep(0.25, 1.05, r);
	float pulse = 0.5 + 0.5 * sin(TIME * 5.0);
	vec3 tint = mix(vec3(0.0), vec3(0.75, 0.02, 0.0), clamp(hurt + low * (0.45 + 0.3 * pulse), 0.0, 1.0));
	float alpha = edge * (0.42 + 0.5 * clamp(hurt + low * 0.7, 0.0, 1.0)) + dead * 0.35;
	// Subtle film grain.
	float grain = fract(sin(dot(UV * 917.0 + TIME, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
	COLOR = vec4(tint + grain * 0.04, clamp(alpha + grain * 0.02, 0.0, 1.0));
}
"""
	var material := ShaderMaterial.new()
	material.shader = shader
	_vignette.material = material
	_vignette.show_behind_parent = true
	add_child(_vignette)


func player_name(slot: int) -> String:
	if slot == local_slot:
		return "YOU"
	if slot < names.size() and not str(names[slot]).is_empty():
		return str(names[slot]).to_upper()
	return "PLAYER %d" % (slot + 1)


func player_color(slot: int) -> Color:
	return COLORS[slot % COLORS.size()]


func hit(head: bool, kill: bool) -> void:
	_hit = 0.28 if not kill else 0.5
	_hit_head = head
	_hit_kill = kill


## `angle`: attacker direction on screen (0 = ahead, positive = right), in radians.
func damage(angle: float, amount: float) -> void:
	_damage.append([angle, 1.1])
	_hurt = minf(_hurt + amount / 60.0, 1.0)


func kill_feed(killer: int, victim: int, head: bool) -> void:
	_feed.append([killer, victim, head, 5.0])
	if _feed.size() > 5:
		_feed.pop_front()


func banner(text: String) -> void:
	_banner = text
	_banner_time = 2.2


func _process(delta: float) -> void:
	_hit = maxf(_hit - delta, 0.0)
	_hurt = maxf(_hurt - delta * 1.4, 0.0)
	_banner_time = maxf(_banner_time - delta, 0.0)
	for entry in _damage:
		entry[1] -= delta
	_damage = _damage.filter(func(entry): return entry[1] > 0.0)
	for entry in _feed:
		entry[3] -= delta
	_feed = _feed.filter(func(entry): return entry[3] > 0.0)
	var material: ShaderMaterial = _vignette.material
	material.set_shader_parameter("hurt", _hurt if playing else 0.0)
	material.set_shader_parameter("low", clampf((35.0 - hp) / 35.0, 0.0, 1.0) if playing and alive else 0.0)
	material.set_shader_parameter("dead", 1.0 if playing and not alive else 0.0)
	queue_redraw()


func _text(at: Vector2, text: String, size: int, color: Color, align: HorizontalAlignment = HORIZONTAL_ALIGNMENT_LEFT, heavy: bool = true, width: float = -1.0) -> void:
	var f := bold if heavy else font
	var origin := at
	if align == HORIZONTAL_ALIGNMENT_CENTER and width < 0.0:
		origin.x -= f.get_string_size(text, HORIZONTAL_ALIGNMENT_LEFT, -1, size).x * 0.5
	elif align == HORIZONTAL_ALIGNMENT_RIGHT and width < 0.0:
		origin.x -= f.get_string_size(text, HORIZONTAL_ALIGNMENT_LEFT, -1, size).x
	# Dark shadow for legibility.
	draw_string(f, origin + Vector2(1.5, 1.5), text, HORIZONTAL_ALIGNMENT_LEFT, -1, size, Color(0, 0, 0, 0.55 * color.a))
	draw_string(f, origin, text, HORIZONTAL_ALIGNMENT_LEFT, -1, size, color)


func _panel(rect: Rect2, color: Color = PANEL) -> void:
	draw_rect(rect, color)
	draw_rect(Rect2(rect.position, Vector2(3, rect.size.y)), Color(ACCENT.r, ACCENT.g, ACCENT.b, 0.9))


func _draw() -> void:
	if not playing:
		return
	var s := get_viewport_rect().size
	var center := s * 0.5
	if intermission > 0.0:
		_draw_scores(center, true)
		return
	if alive:
		_draw_crosshair(center)
	_draw_damage(center)
	_draw_status(s)
	_draw_top(s)
	_draw_feed(s)
	if not alive:
		_text(center + Vector2(0, -70), "ELIMINATED", 54, RED, HORIZONTAL_ALIGNMENT_CENTER)
		if not killer_name.is_empty():
			_text(center + Vector2(0, -30), "by " + killer_name, 26, killer_color, HORIZONTAL_ALIGNMENT_CENTER)
		_text(center + Vector2(0, 30), "Respawning in %.1f" % respawn_seconds, 26, WHITE, HORIZONTAL_ALIGNMENT_CENTER, false)
		var w := 260.0
		draw_rect(Rect2(center + Vector2(-w * 0.5, 46), Vector2(w, 4)), Color(1, 1, 1, 0.18))
		draw_rect(Rect2(center + Vector2(-w * 0.5, 46), Vector2(w * clampf(1.0 - respawn_seconds / 3.0, 0.0, 1.0), 4)), ACCENT)
	elif protect > 0.0:
		_text(center + Vector2(0, 110), "SPAWN PROTECTION", 18, Color(0.5, 0.9, 1.0, 0.8), HORIZONTAL_ALIGNMENT_CENTER)
	if _banner_time > 0.0:
		var a := clampf(_banner_time / 0.4, 0.0, 1.0)
		_text(center + Vector2(0, 150), _banner, 30, Color(ACCENT.r, ACCENT.g, ACCENT.b, a), HORIZONTAL_ALIGNMENT_CENTER)
	if show_scores:
		_draw_scores(center, false)


func _draw_crosshair(center: Vector2) -> void:
	var fade := 1.0 - aim
	var gap := 5.0 + spread * 26.0
	var length := 8.0
	var color := Color(1, 1, 1, 0.9 * fade)
	var shadow := Color(0, 0, 0, 0.5 * fade)
	if fade > 0.02 and reload <= 0.0:
		for dir in [Vector2(1, 0), Vector2(-1, 0), Vector2(0, 1), Vector2(0, -1)]:
			var a: Vector2 = center + dir * gap
			var b: Vector2 = center + dir * (gap + length)
			draw_line(a, b, shadow, 4.0)
			draw_line(a, b, color, 2.0)
		draw_circle(center, 1.6, color)
	if reload > 0.0:
		# Reload ring.
		draw_arc(center, 22.0, -PI * 0.5, -PI * 0.5 + TAU, 40, Color(1, 1, 1, 0.18), 3.0, true)
		draw_arc(center, 22.0, -PI * 0.5, -PI * 0.5 + TAU * reload, 40, ACCENT, 3.0, true)
		_text(center + Vector2(0, 52), "RELOADING", 16, DIM, HORIZONTAL_ALIGNMENT_CENTER)
	if _hit > 0.0:
		var t := _hit / (0.5 if _hit_kill else 0.28)
		var hit_color := RED if _hit_kill else (ACCENT if _hit_head else WHITE)
		hit_color.a = clampf(t * 1.5, 0.0, 1.0)
		var inner := 7.0 + (1.0 - t) * 5.0
		var outer := inner + (11.0 if _hit_kill else 8.0)
		for dir in [Vector2(1, 1), Vector2(-1, 1), Vector2(1, -1), Vector2(-1, -1)]:
			var d: Vector2 = dir.normalized()
			draw_line(center + d * inner, center + d * outer, Color(0, 0, 0, 0.5 * hit_color.a), 5.0)
			draw_line(center + d * inner, center + d * outer, hit_color, 2.6)


func _draw_damage(center: Vector2) -> void:
	for entry in _damage:
		var a: float = entry[0] - PI * 0.5
		var alpha := clampf(entry[1], 0.0, 1.0)
		draw_arc(center, 150.0, a - 0.32, a + 0.32, 20, Color(1.0, 0.15, 0.1, 0.8 * alpha), 9.0, true)
		draw_arc(center, 163.0, a - 0.2, a + 0.2, 14, Color(1.0, 0.3, 0.2, 0.5 * alpha), 4.0, true)


func _draw_status(s: Vector2) -> void:
	var margin := 28.0
	# Health: bottom left.
	var base := Vector2(margin, s.y - margin - 64.0)
	_panel(Rect2(base, Vector2(250, 64)))
	_text(base + Vector2(16, 20), "HEALTH", 13, DIM)
	var hp_color := WHITE if hp > 35 else RED
	_text(base + Vector2(16, 54), str(hp), 36, hp_color)
	var bar := Rect2(base + Vector2(88, 34), Vector2(146, 10))
	draw_rect(bar, Color(1, 1, 1, 0.14))
	draw_rect(Rect2(bar.position, Vector2(bar.size.x * clampf(hp / 100.0, 0.0, 1.0), bar.size.y)), hp_color)
	for i in range(1, 4):
		draw_rect(Rect2(bar.position + Vector2(bar.size.x * i / 4.0 - 1.0, 0), Vector2(2, bar.size.y)), Color(0, 0, 0, 0.5))
	# Ammo: bottom right.
	var right := Vector2(s.x - margin - 250.0, s.y - margin - 64.0)
	if touch:
		right.y = margin + 70.0
	_panel(Rect2(right, Vector2(250, 64)))
	_text(right + Vector2(16, 20), WEAPON_NAMES[weapon], 13, DIM)
	var low := ammo <= magazine / 4
	_text(right + Vector2(16, 54), "%02d" % ammo, 36, RED if low else WHITE)
	_text(right + Vector2(74, 54), "/ %d" % magazine, 20, DIM, HORIZONTAL_ALIGNMENT_LEFT, false)
	# Round pips.
	var per := 116.0 / magazine
	for i in magazine:
		var filled := i < ammo
		draw_rect(Rect2(right + Vector2(122 + i * per, 38), Vector2(maxf(per - 1.5, 1.5), 12)), Color(1, 1, 1, 0.85) if filled else Color(1, 1, 1, 0.13))


func _draw_top(s: Vector2) -> void:
	var width := 320.0
	var top := Vector2(s.x * 0.5 - width * 0.5, 18.0)
	draw_rect(Rect2(top, Vector2(width, 46)), PANEL)
	var seconds := int(ceil(time_left))
	_text(Vector2(s.x * 0.5, top.y + 32), "%d:%02d" % [seconds / 60, seconds % 60], 28, WHITE if seconds > 30 else RED, HORIZONTAL_ALIGNMENT_CENTER)
	# Your score on the left, the best opponent on the right.
	var mine := 0
	var best := -1
	var best_slot := -1
	for i in scores.size():
		if i == local_slot:
			mine = scores[i][0]
		elif scores[i][0] > best:
			best = scores[i][0]
			best_slot = i
	draw_rect(Rect2(top, Vector2(5, 46)), player_color(local_slot))
	_text(top + Vector2(20, 32), str(mine), 28, player_color(local_slot))
	_text(top + Vector2(58, 30), "YOU", 13, DIM)
	if best_slot >= 0:
		draw_rect(Rect2(top + Vector2(width - 5, 0), Vector2(5, 46)), player_color(best_slot))
		_text(top + Vector2(width - 20, 32), str(best), 28, player_color(best_slot), HORIZONTAL_ALIGNMENT_RIGHT)
		_text(top + Vector2(width - 58, 30), "RIVAL", 13, DIM, HORIZONTAL_ALIGNMENT_RIGHT)
	_text(Vector2(s.x * 0.5, top.y + 62), "FIRST TO %d" % frag_limit, 12, DIM, HORIZONTAL_ALIGNMENT_CENTER)
	var info := "%d FPS" % fps
	if ping >= 0:
		info += "   %d MS" % ping
	_text(Vector2(24, 30), info, 13, DIM)


func _draw_feed(s: Vector2) -> void:
	var y := 84.0 if not touch else 184.0
	for entry in _feed:
		var alpha := clampf(entry[3], 0.0, 1.0)
		var killer := player_name(entry[0])
		var victim := player_name(entry[1])
		var middle := "  ⌖  " if entry[2] else "  ›  "
		var size_px := 17
		var wk := bold.get_string_size(killer, HORIZONTAL_ALIGNMENT_LEFT, -1, size_px).x
		var wm := bold.get_string_size(middle, HORIZONTAL_ALIGNMENT_LEFT, -1, size_px).x
		var wv := bold.get_string_size(victim, HORIZONTAL_ALIGNMENT_LEFT, -1, size_px).x
		var total := wk + wm + wv + 24.0
		var x := s.x - 28.0 - total
		var mine: bool = entry[0] == local_slot or entry[1] == local_slot
		draw_rect(Rect2(Vector2(x, y), Vector2(total, 28)), Color(0.03, 0.045, 0.06, (0.75 if mine else 0.5) * alpha))
		if mine:
			draw_rect(Rect2(Vector2(x, y), Vector2(total, 28)), Color(1, 1, 1, 0.5 * alpha), false, 1.0)
		var kc := player_color(entry[0])
		kc.a = alpha
		var vc := player_color(entry[1])
		vc.a = alpha
		_text(Vector2(x + 12, y + 20), killer, size_px, kc)
		_text(Vector2(x + 12 + wk, y + 20), middle, size_px, Color(1, 0.8, 0.4, alpha) if entry[2] else Color(1, 1, 1, 0.7 * alpha))
		_text(Vector2(x + 12 + wk + wm, y + 20), victim, size_px, vc)
		y += 32.0


func _draw_scores(center: Vector2, final: bool) -> void:
	var order := range(scores.size())
	order.sort_custom(func(a, b): return scores[a][0] > scores[b][0] or (scores[a][0] == scores[b][0] and scores[a][1] < scores[b][1]))
	var width := 520.0
	var row := 40.0
	var height := 96.0 + row * scores.size()
	var top := center - Vector2(width * 0.5, height * 0.5 + (40.0 if final else 0.0))
	draw_rect(Rect2(top, Vector2(width, height)), Color(0.02, 0.03, 0.045, 0.86))
	draw_rect(Rect2(top, Vector2(width, 4)), ACCENT)
	if final:
		_text(Vector2(center.x, top.y - 54), "%s WINS" % player_name(winner) if winner != local_slot else "VICTORY", 56, player_color(winner), HORIZONTAL_ALIGNMENT_CENTER)
		_text(Vector2(center.x, top.y - 20), "Next round in %d" % int(ceil(intermission)), 20, DIM, HORIZONTAL_ALIGNMENT_CENTER, false)
	_text(top + Vector2(24, 38), "SCOREBOARD", 22, WHITE)
	_text(top + Vector2(24, 68), "PLAYER", 13, DIM)
	_text(top + Vector2(width - 170, 68), "KILLS", 13, DIM, HORIZONTAL_ALIGNMENT_RIGHT)
	_text(top + Vector2(width - 90, 68), "DEATHS", 13, DIM, HORIZONTAL_ALIGNMENT_RIGHT)
	_text(top + Vector2(width - 24, 68), "K/D", 13, DIM, HORIZONTAL_ALIGNMENT_RIGHT)
	var y := top.y + 80.0
	for slot in order:
		var mine: bool = slot == local_slot
		draw_rect(Rect2(Vector2(top.x + 12, y), Vector2(width - 24, row - 6)), Color(1, 1, 1, 0.12 if mine else 0.05))
		draw_rect(Rect2(Vector2(top.x + 12, y), Vector2(4, row - 6)), player_color(slot))
		var kills: int = scores[slot][0]
		var deaths: int = scores[slot][1]
		_text(Vector2(top.x + 30, y + 24), player_name(slot), 20, player_color(slot))
		_text(Vector2(top.x + width - 170, y + 24), str(kills), 20, WHITE, HORIZONTAL_ALIGNMENT_RIGHT)
		_text(Vector2(top.x + width - 90, y + 24), str(deaths), 20, WHITE, HORIZONTAL_ALIGNMENT_RIGHT)
		_text(Vector2(top.x + width - 24, y + 24), "%.1f" % (float(kills) / maxf(deaths, 1.0)), 20, DIM, HORIZONTAL_ALIGNMENT_RIGHT, false)
		y += row
