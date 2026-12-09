# Online menu: guest account, friends and rooms.
#
# On first launch a random 32-byte guest key is generated on the device and stored under
# `user://`; the server identifies the account by this key (no number entry needed). If the key is
# deleted, the account is lost. The server makes all decisions; this script only reads state and
# sends commands via the `SkirmishClient.social_*` methods.
class_name SkirmishSocialMenu
extends Control

signal solo_requested
signal quick_requested
## Match invite accepted: main.gd leaves the current game, returns to the menu and joins when the match opens.
signal invite_accepted

## QR payload: prefix + friend code. The scanner also accepts the bare code without the prefix.
const QR_PREFIX := "SKIRMISH:FRIEND:"

const FONT_SIZE := 18
const STATUS_NAMES := ["offline", "online", "in a room", "playing"]
const STATUS_COLORS := [Color("656971"), Color("8895ae"), Color("e7bc79"), Color("8f9ebd")]
const MUTED := Color("969ba5")
const ACCENT := Color("f0d39a")
## A vertical drag longer than this many units is a scroll, not a click (doubled on mobile).
const DRAG_THRESHOLD := 10.0
## Dead zone that disables ScrollContainer's built-in touch dragging.
const DRAG_OFF := 1000000
const CONNECTION_NAMES := ["not connected", "connecting to server…", "connected", "server refused the connection"]
## Player search: needs at least this many characters; runs this many seconds after typing stops.
const SEARCH_MIN_CHARS := 2
const SEARCH_DELAY := 0.35

var client: SkirmishClient
var certificate: PackedByteArray
var address := ""
## Separate key file for multiple clients on the same machine (`--profile`).
var profile := "default"
var secret: PackedByteArray
var skip_welcome := false
var mobile_layout := false
## Margins for the notch and home indicator (provided by main.gd).
var safe_area: SkirmishSafeArea
var _margin: MarginContainer
var _active := false
var _welcome: VBoxContainer
var _home: VBoxContainer
var _lobby: VBoxContainer
var _home_status: Label

var snapshot := {}
var _last_json := ""
var _last_result_seq := 0
var _name_filled := false

var _status: Label
var _name_edit: LineEdit
var _tab := 0
var _tab_buttons: Array[Button] = []
var _landing_scroll: ScrollContainer
var _lobby_scroll: ScrollContainer
## Drag scrolling: the pressed scroll area, start point and scroll value.
var _drag_scroll: ScrollContainer
var _drag_from := Vector2.ZERO
var _drag_origin := 0
var _dragging := false
## On drag release the button's "pressed" signal is ignored (a scroll is not a click).
var _swallow_click := false
var _rooms_section: VBoxContainer
var _friends_section: VBoxContainer
var _room_card: VBoxContainer
var _incoming_heading: Label
var _outgoing_heading: Label
var _friends_heading: Label
var _room_box: VBoxContainer
var _create_box: VBoxContainer
var _room_name: LineEdit
var _room_size: OptionButton
var _room_public: CheckBox
var _room_code: LineEdit
var _rooms_list: VBoxContainer
## Add-friend box: type a player name; similar names are listed below.
var _friend_name: LineEdit
var _search_list: VBoxContainer
var _search_timer: Timer
## Sequence number of the last search command (so "not found" can be shown when its result arrives).
var _search_seq := -1
var _search_done := false
## "Add" buttons in the search results (player id -> button).
var search_add_buttons := {}
var _incoming_list: VBoxContainer
var _friends_list: VBoxContainer
var _outgoing_list: VBoxContainer
var _address_edit: LineEdit
var message: Label
var quick_button: Button
var create_button: Button
var friend_button: Button
var start_button: Button
## Join buttons in the room list and friend list (room id -> button).
var join_buttons := {}
var friend_join_buttons := {}
var accept_buttons := {}
## "Play" (invite) buttons in the friend list (friend id -> button).
var invite_buttons := {}
## Drop-down invite banner (created by main.gd; without it invites only show in the list).
var banner: SkirmishInviteBanner
var _guest_name: LineEdit
## Name typed at guest sign-in: sent to the server once the session is open.
var _pending_name := ""
var _overlay: Control
var _overlay_card: VBoxContainer
var _scanner: SkirmishQrScanner
var _scan_status: Label


func _style(color: Color, border: Color = Color.TRANSPARENT, radius: int = 12) -> StyleBoxFlat:
	var style := StyleBoxFlat.new()
	style.bg_color = color
	style.set_corner_radius_all(radius)
	style.set_border_width_all(1 if border.a > 0.0 else 0)
	style.border_color = border
	style.content_margin_left = 16
	style.content_margin_right = 16
	style.content_margin_top = 10
	style.content_margin_bottom = 10
	return style


func _init() -> void:
	set_anchors_preset(Control.PRESET_FULL_RECT)
	var theme_ := Theme.new()
	theme_.default_font_size = FONT_SIZE
	theme_.set_color("font_color", "Label", Color("c2c3c6"))
	for state in ["normal", "hover", "pressed", "focus", "disabled"]:
		var colors := {"normal": "233b39", "hover": "32534d", "pressed": "192f2d", "focus": "233b39", "disabled": "26302f"}
		theme_.set_stylebox(state, "Button", _style(Color(colors[state]), Color("444952")))
	theme_.set_color("font_color", "Button", Color("c6c8cb"))
	theme_.set_color("font_hover_color", "Button", Color.WHITE)
	theme_.set_stylebox("normal", "LineEdit", _style(Color("181c24"), Color("393e47"), 9))
	theme_.set_stylebox("focus", "LineEdit", _style(Color("1f242d"), Color("8b95a7"), 9))
	theme_.set_color("font_color", "LineEdit", Color("c6c7ca"))
	theme_.set_color("font_placeholder_color", "LineEdit", Color("7c8088"))
	theme_.set_stylebox("panel", "TabContainer", _style(Color("20242b"), Color("393e47")))
	theme_.set_stylebox("tab_selected", "TabBar", _style(Color("3a404b"), Color("757d8b"), 9))
	theme_.set_stylebox("tab_unselected", "TabBar", _style(Color("1d2127"), Color.TRANSPARENT, 9))
	theme = theme_


func _ready() -> void:
	if mobile_layout:
		theme.default_font_size = 24
	var background := ColorRect.new()
	# Semi-transparent: the rotating map shows through.
	background.color = Color(0.02, 0.03, 0.05, 0.25)
	background.set_anchors_preset(Control.PRESET_FULL_RECT)
	add_child(background)
	var margin := MarginContainer.new()
	margin.set_anchors_preset(Control.PRESET_FULL_RECT)
	_margin = margin
	_apply_safe_area()
	if safe_area != null:
		safe_area.changed.connect(_apply_safe_area)
	add_child(margin)
	var panel := PanelContainer.new()
	panel.add_theme_stylebox_override("panel", _style(Color(0.05, 0.065, 0.09, 0.74), Color("383c46"), 20))
	margin.add_child(panel)
	var stack := VBoxContainer.new()
	panel.add_child(stack)
	# Welcome and home pages share one scroll area; the lobby has its own layout (fixed header,
	# only the list scrolls).
	_landing_scroll = ScrollContainer.new()
	_landing_scroll.horizontal_scroll_mode = ScrollContainer.SCROLL_MODE_DISABLED
	_landing_scroll.size_flags_vertical = Control.SIZE_EXPAND_FILL
	_landing_scroll.scroll_deadzone = DRAG_OFF
	stack.add_child(_landing_scroll)
	var pages := VBoxContainer.new()
	pages.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	_landing_scroll.add_child(pages)
	_welcome = _landing(pages, true)
	_home = _landing(pages, false)
	_lobby = VBoxContainer.new()
	_lobby.size_flags_vertical = Control.SIZE_EXPAND_FILL
	stack.add_child(_lobby)
	_build_lobby(_lobby)

	var path := "user://guest-%s.key" % profile
	if (FileAccess.file_exists(path) and FileAccess.get_file_as_bytes(path).size() == 32) or skip_welcome:
		_enter_guest()
	else:
		_show_page("welcome")


## Lobby: header, profile (name and friend code), Rooms/Friends switcher and the scrolling content of the selected section.
func _build_lobby(box: VBoxContainer) -> void:
	box.add_theme_constant_override("separation", 8 if mobile_layout else 12)

	var header := _row(box)
	header.add_theme_constant_override("separation", 12)
	_button(header, "←  Back", func(): _show_page("home"))
	var title := _label(header, "Play with friends")
	title.add_theme_font_size_override("font_size", 28 if mobile_layout else 26)
	title.vertical_alignment = VERTICAL_ALIGNMENT_CENTER
	_status = _label(header, "Connecting…")
	_status.horizontal_alignment = HORIZONTAL_ALIGNMENT_RIGHT
	_status.vertical_alignment = VERTICAL_ALIGNMENT_CENTER
	_status.add_theme_color_override("font_color", MUTED)
	var server_row := HBoxContainer.new()
	# "⚙" is missing from the iOS font: use plain text.
	var settings := _button(header, "Server", func(): server_row.visible = not server_row.visible)
	settings.tooltip_text = "Connection settings"
	server_row.add_theme_constant_override("separation", 8)
	server_row.visible = false
	box.add_child(server_row)
	_address_edit = _edit(server_row, "server address, e.g. 203.0.113.7:7777")
	_address_edit.text = address
	_button(server_row, "Reconnect", _on_reconnect)

	# Profile: player name. Friends find you by this name; the QR is for adding in person.
	var profile_row := _row(_card(box))
	profile_row.add_theme_constant_override("separation", 10)
	_name_edit = _edit(profile_row, "player name")
	_name_edit.max_length = 20
	_name_edit.tooltip_text = "Friends find you by this name"
	_button(profile_row, "Save name", func(): _send("name", _name_edit.text))
	_button(profile_row, "My QR", show_qr).tooltip_text = "Show a QR code a friend can scan to add you"

	# Rooms / Friends switcher: two equal-width buttons, the selected one highlighted.
	var switch_row := _row(box)
	switch_row.add_theme_constant_override("separation", 8)
	var group := ButtonGroup.new()
	for i in 2:
		var tab := Button.new()
		tab.text = ["Rooms", "Friends"][i]
		tab.toggle_mode = true
		tab.button_group = group
		tab.size_flags_horizontal = Control.SIZE_EXPAND_FILL
		tab.custom_minimum_size.y = _control_height()
		tab.focus_mode = Control.FOCUS_NONE
		tab.add_theme_stylebox_override("normal", _style(Color("191d24"), Color("2e333b")))
		tab.add_theme_stylebox_override("hover", _style(Color("22262e"), Color("444952")))
		tab.add_theme_stylebox_override("pressed", _style(Color("363d4a"), Color("8b95a7")))
		tab.add_theme_stylebox_override("hover_pressed", _style(Color("363d4a"), Color("8b95a7")))
		tab.add_theme_color_override("font_color", MUTED)
		tab.add_theme_color_override("font_pressed_color", Color.WHITE)
		tab.add_theme_color_override("font_hover_pressed_color", Color.WHITE)
		tab.pressed.connect(_unless_dragged(open_tab.bind(i)))
		switch_row.add_child(tab)
		_tab_buttons.append(tab)

	message = Label.new()
	message.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	message.add_theme_color_override("font_color", ACCENT)
	message.visible = false
	box.add_child(message)

	_lobby_scroll = ScrollContainer.new()
	_lobby_scroll.horizontal_scroll_mode = ScrollContainer.SCROLL_MODE_DISABLED
	_lobby_scroll.size_flags_vertical = Control.SIZE_EXPAND_FILL
	_lobby_scroll.scroll_deadzone = DRAG_OFF
	box.add_child(_lobby_scroll)
	var sections := VBoxContainer.new()
	sections.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	_lobby_scroll.add_child(sections)
	_rooms_section = _section(sections)
	_friends_section = _section(sections)

	# Rooms: the room card while in a room; otherwise create, join by code and public rooms.
	_room_card = _card(_rooms_section)
	_room_box = _room_card
	_room_card.get_parent().visible = false
	_room_card.add_theme_constant_override("separation", 10)
	_create_box = VBoxContainer.new()
	_create_box.add_theme_constant_override("separation", 10)
	_rooms_section.add_child(_create_box)
	var create_card := _card(_create_box)
	_heading(create_card, "CREATE A ROOM")
	var create_row := _row(create_card)
	_room_name = _edit(create_row, "room name (optional)")
	_room_name.max_length = 20
	_room_size = OptionButton.new()
	for n in [2, 3, 4]:
		_room_size.add_item("%d players" % n, n)
	_room_size.custom_minimum_size.y = _control_height()
	create_row.add_child(_room_size)
	_room_public = CheckBox.new()
	_room_public.text = "Public"
	_room_public.button_pressed = true
	create_row.add_child(_room_public)
	create_button = _button(create_row, "Create", _on_create)
	_primary(create_button, false)
	var join_card := _card(_create_box)
	_heading(join_card, "JOIN WITH A CODE")
	var code_join := _row(join_card)
	_room_code = _edit(code_join, "6-digit room code")
	_room_code.max_length = 6
	_button(code_join, "Join", func(): _send("join", _room_code.text.strip_edges()))
	_heading(_create_box, "PUBLIC ROOMS")
	_rooms_list = _list(_create_box)

	# Friends: add friend, incoming requests, friends, sent requests.
	var add_card := _card(_friends_section)
	_heading(add_card, "ADD A FRIEND")
	var add_row := _row(add_card)
	_friend_name = _edit(add_row, "search players by name")
	_friend_name.max_length = 20
	_friend_name.text_changed.connect(func(_t): _search_timer.start(SEARCH_DELAY))
	_friend_name.text_submitted.connect(func(_t): search_now())
	friend_button = _button(add_row, "Send request", _on_add_friend)
	friend_button.tooltip_text = "Send a friend request to exactly this name"
	_primary(friend_button, false)
	_button(add_row, "Scan QR", open_scanner)
	_search_list = _list(add_card)
	_search_timer = Timer.new()
	_search_timer.one_shot = true
	_search_timer.timeout.connect(search_now)
	add_card.add_child(_search_timer)
	_incoming_heading = _heading(_friends_section, "REQUESTS")
	_incoming_list = _list(_friends_section)
	_friends_heading = _heading(_friends_section, "FRIENDS")
	_friends_list = _list(_friends_section)
	_outgoing_heading = _heading(_friends_section, "SENT REQUESTS")
	_outgoing_list = _list(_friends_section)
	open_tab(0)
	_build_overlay()


## Dimmed overlay for showing and scanning QR codes.
func _build_overlay() -> void:
	_overlay = Control.new()
	_overlay.set_anchors_preset(Control.PRESET_FULL_RECT)
	_overlay.visible = false
	_overlay.mouse_filter = Control.MOUSE_FILTER_STOP
	add_child(_overlay)
	var dim := ColorRect.new()
	dim.color = Color(0.02, 0.08, 0.08, 0.82)
	dim.set_anchors_preset(Control.PRESET_FULL_RECT)
	_overlay.add_child(dim)
	var center := CenterContainer.new()
	center.set_anchors_preset(Control.PRESET_FULL_RECT)
	_overlay.add_child(center)
	var panel := PanelContainer.new()
	panel.add_theme_stylebox_override("panel", _style(Color("1e222b"), Color("515764"), 20))
	center.add_child(panel)
	_overlay_card = VBoxContainer.new()
	_overlay_card.add_theme_constant_override("separation", 12)
	panel.add_child(_overlay_card)


func _open_overlay(title: String) -> VBoxContainer:
	_clear(_overlay_card)
	var heading := _label(_overlay_card, title)
	heading.horizontal_alignment = HORIZONTAL_ALIGNMENT_CENTER
	heading.add_theme_font_size_override("font_size", 30 if mobile_layout else 26)
	_overlay.visible = true
	return _overlay_card


func close_overlay() -> void:
	if _scanner != null:
		_scanner.stop()
		_scanner = null
	_overlay.visible = false


## Shows your own friend code as a QR; a friend scans it with "Scan QR" in the game.
func show_qr() -> void:
	var code := str(snapshot.get("code", ""))
	if not is_ready() or code.is_empty():
		_say("Connect to the server first to get your friend code.")
		return
	var card := _open_overlay("Your friend code")
	var view := SkirmishQrView.new()
	var side := minf(get_viewport_rect().size.y * 0.55, 420.0)
	view.custom_minimum_size = Vector2(side, side)
	view.set_modules(client.qr_matrix(QR_PREFIX + code))
	card.add_child(view)
	var code_label := _label(card, code)
	code_label.horizontal_alignment = HORIZONTAL_ALIGNMENT_CENTER
	code_label.add_theme_font_size_override("font_size", 34 if mobile_layout else 28)
	code_label.add_theme_color_override("font_color", ACCENT)
	var hint := _label(card, "Your friend taps Friends → Scan QR and points the camera here.")
	hint.horizontal_alignment = HORIZONTAL_ALIGNMENT_CENTER
	hint.custom_minimum_size.x = side
	hint.add_theme_color_override("font_color", MUTED)
	_button(card, "Close", close_overlay)


## Scans a friend's QR with the camera; sends a friend request once read.
func open_scanner() -> void:
	var card := _open_overlay("Scan a friend's QR code")
	var frame := PanelContainer.new()
	frame.add_theme_stylebox_override("panel", _style(Color.BLACK, ACCENT, 14))
	card.add_child(frame)
	_scanner = SkirmishQrScanner.new()
	_scanner.client = client
	var view := get_viewport_rect().size
	var height := minf(view.y * 0.5, 420.0)
	_scanner.custom_minimum_size = Vector2(minf(height * 4.0 / 3.0, view.x * 0.8), height)
	frame.add_child(_scanner)
	_scan_status = _label(card, "Starting the camera…")
	_scan_status.horizontal_alignment = HORIZONTAL_ALIGNMENT_CENTER
	_scan_status.add_theme_color_override("font_color", MUTED)
	_scanner.status.connect(func(text): _scan_status.text = text)
	_scanner.scanned.connect(_on_scanned)
	_button(card, "Cancel", close_overlay)
	_scanner.start()


## Extracts the friend code from scanned QR text (empty if invalid).
func code_from_qr(text: String) -> String:
	var code := text.strip_edges()
	if code.begins_with(QR_PREFIX):
		code = code.substr(QR_PREFIX.length())
	return code if client.friend_code_valid(code) else ""


func _on_scanned(text: String) -> void:
	var code := code_from_qr(text)
	if code.is_empty():
		_scan_status.text = "That QR code is not a Skirmish friend code."
		return
	close_overlay()
	if code.replace("-", "").to_upper() == str(snapshot.get("code", "")).replace("-", ""):
		_say("That is your own code.")
		return
	_send("add_code", code)
	open_tab(1)
	print("SOCIAL scanned friend code %s" % code)


## Section: Rooms or Friends content.
func _section(parent: Control) -> VBoxContainer:
	var section := VBoxContainer.new()
	section.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	section.add_theme_constant_override("separation", 10)
	parent.add_child(section)
	return section


## Lightly framed card; returns the inner vertical box to add to.
func _card(parent: Control) -> VBoxContainer:
	var card := PanelContainer.new()
	card.add_theme_stylebox_override("panel", _style(Color("232730"), Color("323741"), 14))
	parent.add_child(card)
	var inner := VBoxContainer.new()
	inner.add_theme_constant_override("separation", 8)
	card.add_child(inner)
	return inner


func _heading(parent: Control, text: String) -> Label:
	var label := Label.new()
	label.text = text
	label.add_theme_font_size_override("font_size", 18 if mobile_layout else 14)
	label.add_theme_color_override("font_color", Color("e7bc79"))
	parent.add_child(label)
	return label


func _list(parent: Control) -> VBoxContainer:
	var list := VBoxContainer.new()
	list.add_theme_constant_override("separation", 6)
	parent.add_child(list)
	return list


## A list row: text on the left, buttons on the right (added to the returned box).
func _list_row(list: Control, text: String, detail: String = "", dot: Color = Color.TRANSPARENT) -> HBoxContainer:
	var card := PanelContainer.new()
	card.add_theme_stylebox_override("panel", _style(Color("1c2027"), Color("2c3039"), 12))
	list.add_child(card)
	var row := HBoxContainer.new()
	row.add_theme_constant_override("separation", 10)
	card.add_child(row)
	if dot.a > 0.0:
		var marker := Label.new()
		marker.text = "●"
		marker.vertical_alignment = VERTICAL_ALIGNMENT_CENTER
		marker.add_theme_color_override("font_color", dot)
		row.add_child(marker)
	var texts := VBoxContainer.new()
	texts.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	texts.alignment = BoxContainer.ALIGNMENT_CENTER
	texts.add_theme_constant_override("separation", 0)
	row.add_child(texts)
	var main := Label.new()
	main.text = text
	main.text_overrun_behavior = TextServer.OVERRUN_TRIM_ELLIPSIS
	texts.add_child(main)
	if not detail.is_empty():
		var sub := Label.new()
		sub.text = detail
		sub.add_theme_font_size_override("font_size", 18 if mobile_layout else 14)
		sub.add_theme_color_override("font_color", MUTED)
		texts.add_child(sub)
	return row


func _empty(list: Control, text: String) -> void:
	var label := Label.new()
	label.text = text
	label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	label.add_theme_color_override("font_color", Color("737780"))
	list.add_child(label)


## Opens the Rooms (0) or Friends (1) section.
func open_tab(index: int) -> void:
	_tab = index
	_rooms_section.visible = index == 0
	_friends_section.visible = index == 1
	for i in _tab_buttons.size():
		_tab_buttons[i].set_pressed_no_signal(i == index)


func _control_height() -> float:
	return 60.0 if mobile_layout else 44.0


## Margin: at least 36 units; beyond the notch or home indicator if present.
func _apply_safe_area() -> void:
	if _margin == null:
		return
	var insets := safe_area.insets if safe_area != null else Vector4.ZERO
	var base := 20.0 if mobile_layout else 36.0
	var sides := {"left": insets.x, "top": insets.y, "right": insets.z, "bottom": insets.w}
	for side in sides:
		_margin.add_theme_constant_override("margin_" + side, int(maxf(base, sides[side] + 12.0)))


func _landing(parent: Control, welcome: bool) -> VBoxContainer:
	var page := VBoxContainer.new()
	page.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	page.add_theme_constant_override("separation", 12)
	parent.add_child(page)
	var brand := _label(page, "◆  SKIRMISH")
	brand.add_theme_font_size_override("font_size", 21 if mobile_layout else 17)
	brand.add_theme_color_override("font_color", Color("999fab"))
	var content := _row(page)
	content.add_theme_constant_override("separation", 24)
	var copy := VBoxContainer.new()
	copy.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	copy.size_flags_vertical = Control.SIZE_SHRINK_CENTER
	copy.add_theme_constant_override("separation", 14)
	content.add_child(copy)
	var eyebrow := _label(copy, "FREE-FOR-ALL DEATHMATCH" if welcome else "DEPOT  ·  FIRST TO 25")
	eyebrow.add_theme_font_size_override("font_size", 19 if mobile_layout else 14)
	eyebrow.add_theme_color_override("font_color", Color("e7bc79"))
	var heading := _label(copy, "Drop in.\nAim true.\nRespawn." if welcome else "Ready for the\nnext round?")
	heading.add_theme_font_size_override("font_size", 42)
	var subtitle := _label(copy, "Fast deathmatch for up to four players. Invite your friends and settle it." if welcome else "Two weapons, one yard, three seconds to respawn. Choose how you want to play.")
	subtitle.add_theme_color_override("font_color", Color("9da1a9"))
	if welcome:
		_guest_name = _edit(copy, "Your name (you can change it later)")
		_guest_name.max_length = 20
		_guest_name.text_submitted.connect(func(_t): _enter_guest())
		var guest := _button(copy, "PLAY AS GUEST   →", _enter_guest)
		_primary(guest)
		var hint := _label(copy, "✦  Your account is stored on this device.")
		hint.add_theme_font_size_override("font_size", 19 if mobile_layout else 15)
		hint.add_theme_color_override("font_color", Color("878c96"))
	else:
		_home_status = _label(copy, "Connecting to server…")
		_home_status.add_theme_font_size_override("font_size", 19 if mobile_layout else 15)
		_home_status.add_theme_color_override("font_color", Color("9ba2b0"))
		var lobby_button := _button(copy, "✦   PLAY WITH FRIENDS     →", func(): _show_page("lobby"))
		_primary(lobby_button)
		quick_button = _button(copy, "▸   Quick match", func(): quick_requested.emit())
		_button(copy, "◆   Practice alone", func(): solo_requested.emit())
	# Right half left empty: the scene behind (rotating map view) shows through here.
	var gap := Control.new()
	gap.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	gap.custom_minimum_size = Vector2(380, 420)
	gap.mouse_filter = Control.MOUSE_FILTER_IGNORE
	content.add_child(gap)
	return page


func _primary(button: Button, large: bool = true) -> void:
	button.add_theme_stylebox_override("normal", _style(Color("e7b563"), Color("f4cd86")))
	button.add_theme_stylebox_override("hover", _style(Color("f4cb80"), Color("fff0c9")))
	button.add_theme_stylebox_override("pressed", _style(Color("cc984d")))
	button.add_theme_stylebox_override("disabled", _style(Color("6b5d43")))
	button.add_theme_color_override("font_color", Color("1c2028"))
	button.add_theme_color_override("font_hover_color", Color("1c2028"))
	button.add_theme_color_override("font_pressed_color", Color("1c2028"))
	if large:
		button.custom_minimum_size.y = 80 if mobile_layout else 56


func _show_page(page: String) -> void:
	_welcome.visible = page == "welcome"
	_home.visible = page == "home"
	_landing_scroll.visible = page != "lobby"
	_lobby.visible = page == "lobby"


func _enter_guest() -> void:
	if _guest_name != null and _welcome.visible:
		_pending_name = _guest_name.text.strip_edges()
	secret = _load_secret()
	_active = true
	_show_page("home")
	_connect()


func open_lobby() -> void:
	_show_page("lobby")


func _row(parent: Control) -> HBoxContainer:
	var row := HBoxContainer.new()
	row.add_theme_constant_override("separation", 8)
	parent.add_child(row)
	return row


func _label(parent: Control, text: String) -> Label:
	var label := Label.new()
	label.text = text
	label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	label.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	parent.add_child(label)
	return label


func _edit(parent: Control, placeholder: String) -> LineEdit:
	var edit := LineEdit.new()
	edit.placeholder_text = placeholder
	edit.custom_minimum_size.y = _control_height()
	edit.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	parent.add_child(edit)
	return edit


func _button(parent: Control, text: String, action: Callable) -> Button:
	var button := Button.new()
	button.text = text
	button.custom_minimum_size.y = _control_height()
	button.pressed.connect(_unless_dragged(action))
	parent.add_child(button)
	return button


## Wrapper that skips the button action if the press turned into a scroll drag.
func _unless_dragged(action: Callable) -> Callable:
	return func() -> void:
		if not _swallow_click:
			action.call()


## Scroll areas can be dragged with finger/mouse from anywhere in their content (cards, rows,
## buttons). Godot's own dragging only works on empty space, so it is disabled (`DRAG_OFF`); here
## events are tracked before they reach the UI. A press past the threshold is not a click.
func _input(event: InputEvent) -> void:
	if not visible:
		return
	if event is InputEventMouseButton and event.button_index == MOUSE_BUTTON_LEFT:
		if event.pressed:
			_drag_scroll = _scroll_at(event.position)
			_drag_from = event.position
			_dragging = false
			if _drag_scroll != null:
				_drag_origin = _drag_scroll.scroll_vertical
		else:
			_swallow_click = _dragging
			if _dragging:
				set_deferred("_swallow_click", false)
			_drag_scroll = null
			_dragging = false
	elif event is InputEventMouseMotion and _drag_scroll != null and event.button_mask & MOUSE_BUTTON_MASK_LEFT:
		var dy: float = event.position.y - _drag_from.y
		if not _dragging and absf(dy) > DRAG_THRESHOLD * (2.0 if mobile_layout else 1.0):
			_dragging = true
			_drag_from = event.position
			_drag_origin = _drag_scroll.scroll_vertical
			dy = 0.0
			var focused := get_viewport().gui_get_focus_owner()
			if focused is BaseButton:
				focused.release_focus()
		if _dragging:
			_drag_scroll.scroll_vertical = _drag_origin - int(dy)


## The visible scroll area under the point (null if none). No scrolling while an overlay is open.
func _scroll_at(point: Vector2) -> ScrollContainer:
	if _overlay != null and _overlay.visible:
		return null
	for scroll in [_lobby_scroll, _landing_scroll]:
		if scroll != null and scroll.is_visible_in_tree() and scroll.get_global_rect().has_point(point):
			return scroll
	return null


func _clear(list: Container) -> void:
	for child in list.get_children():
		list.remove_child(child)
		child.queue_free()


## Loads the guest key; generates and stores one if missing.
func _load_secret() -> PackedByteArray:
	var path := "user://guest-%s.key" % profile
	if FileAccess.file_exists(path):
		var bytes := FileAccess.get_file_as_bytes(path)
		if bytes.size() == 32:
			return bytes
	var bytes := Crypto.new().generate_random_bytes(32)
	var file := FileAccess.open(path, FileAccess.WRITE)
	if file == null:
		_say("Could not save the guest key: %s" % error_string(FileAccess.get_open_error()))
	else:
		file.store_buffer(bytes)
		file.close()
	return bytes


func _connect() -> void:
	if certificate.is_empty():
		_say("No server certificate in this build; only solo play is available.")
		_home_status.text = "Offline · you can play solo"
		return
	if not client.social_connect(address, certificate, secret):
		_say("Invalid server address: %s" % address)


func _on_reconnect() -> void:
	address = _address_edit.text.strip_edges()
	var file := FileAccess.open("user://server.addr", FileAccess.WRITE)
	if file != null:
		file.store_string(address)
		file.close()
	_last_json = ""
	_connect()


func _on_create() -> void:
	var size := _room_size.get_selected_id()
	_send("create", "%d|%d|%s" % [size, 1 if _room_public.button_pressed else 0, _room_name.text.strip_edges()])


func _on_add_friend() -> void:
	var player := _friend_name.text.strip_edges()
	if player.is_empty():
		_say("Type a player name, or pick one from the search results.")
		return
	if player.to_lower() == str(snapshot.get("name", "")).to_lower():
		_say("That is your own name.")
		return
	if _send("add", player) >= 0:
		_friend_name.text = ""
		search_now()


## Searches the server for players matching the typed name (also called after a short pause while typing).
func search_now() -> void:
	_search_timer.stop()
	var query := _friend_name.text.strip_edges()
	_search_done = false
	if query.length() < SEARCH_MIN_CHARS:
		# An empty search clears the results on the server.
		_search_seq = -1
		if not snapshot.get("search", []).is_empty():
			_send("search", "")
		_refresh_search()
		return
	_search_seq = _send("search", query)
	_refresh_search()


func _send(op: String, arg: String = "") -> int:
	var seq := client.social_command(op, arg)
	if seq < 0:
		_say("Invalid request")
	return seq


func _say(text: String) -> void:
	print("SOCIAL say: ", text)
	if message != null:
		message.text = text
		message.visible = not text.is_empty()
	if _home_status != null:
		_home_status.text = text


## Is this friend in my room?
func mine_room_has(id: String) -> bool:
	var room = snapshot.get("room")
	if not room is Dictionary:
		return false
	for m in room["members"]:
		if str(m["id"]) == id:
			return true
	return false


func in_room() -> bool:
	return snapshot.get("room") is Dictionary


func room_playing() -> bool:
	return in_room() and bool(snapshot["room"].get("playing", false))


func is_ready() -> bool:
	return int(snapshot.get("state", 0)) == 2


func _process(_delta: float) -> void:
	if not _active:
		return
	var json := client.social_json()
	if json == _last_json:
		return
	_last_json = json
	var parsed = JSON.parse_string(json)
	if not parsed is Dictionary:
		push_error("could not read social state: " + json)
		return
	snapshot = parsed
	_refresh()


func _refresh() -> void:
	var state := int(snapshot.get("state", 0))
	if state != 2:
		_status.text = CONNECTION_NAMES[state] + " (" + address + ")"
		_home_status.text = CONNECTION_NAMES[state]
		return
	_status.text = "Hi, %s" % snapshot["name"]
	_home_status.text = "Hi, %s · online" % snapshot["name"]
	if not _name_filled or not _name_edit.has_focus():
		_name_edit.text = snapshot["name"]
		_name_filled = true
	var result: Array = snapshot["result"]
	if int(result[0]) != _last_result_seq:
		_last_result_seq = int(result[0])
		if int(result[0]) == _search_seq:
			# No message on a successful search; results appear in the list.
			_search_done = true
			if int(result[1]) != 0:
				_say(str(result[2]))
		else:
			_say(str(result[2]))
	if not _pending_name.is_empty():
		if _pending_name != str(snapshot["name"]):
			_send("name", _pending_name)
		_pending_name = ""
	_refresh_room()
	_refresh_friends()
	_refresh_search()
	if banner != null:
		banner.show_invites(snapshot.get("invites", []))


## From the invite banner: accepts the invite (the server opens the match) or declines it.
func accept_invite(id: String) -> void:
	invite_accepted.emit()
	_send("invite_accept", id)
	# Joins the inviter's room; if other invites are pending, the room card shows there.
	_show_page("lobby")
	open_tab(0)


func decline_invite(id: String) -> void:
	if not id.is_empty():
		_send("invite_decline", id)


func _refresh_room() -> void:
	_clear(_room_box)
	_clear(_rooms_list)
	join_buttons.clear()
	start_button = null
	var room = snapshot.get("room")
	_room_card.get_parent().visible = room is Dictionary
	_create_box.visible = not room is Dictionary
	if room is Dictionary:
		var me := str(snapshot["id"])
		var owner := str(room["owner"]) == me
		_heading(_room_box, "YOUR ROOM")
		var name_label := _label(_room_box, str(room["name"]))
		name_label.add_theme_font_size_override("font_size", 30 if mobile_layout else 26)
		var info := _label(_room_box, "Code %d  ·  %d/%d players  ·  %s" % [
			room["id"], room["members"].size(), room["max"], "Public" if room["public"] else "Private"])
		info.add_theme_color_override("font_color", MUTED)
		var members := _list(_room_box)
		for m in room["members"]:
			var tags := []
			if str(m["id"]) == str(room["owner"]):
				tags.append("host")
			if str(m["id"]) == me:
				tags.append("you")
			# Members' online status isn't known in the room; the dot only marks the host.
			_list_row(members, str(m["name"]), " · ".join(tags), ACCENT if str(m["id"]) == str(room["owner"]) else MUTED)
		for i in int(room["max"]) - room["members"].size():
			_list_row(members, "Open slot", "waiting for a player", STATUS_COLORS[0])
		# Status text on its own line (so long text doesn't push buttons off screen), buttons below.
		var state := _label(_room_box, "")
		state.add_theme_color_override("font_color", MUTED)
		var row := _row(_room_box)
		var invited: Array = snapshot.get("invited", [])
		var waiting := []
		for f in snapshot["friends"]:
			if invited.has(str(f["id"])):
				waiting.append(str(f["name"]))
		if room["playing"]:
			state.text = "Match in progress…"
		elif owner:
			if not waiting.is_empty():
				state.text = "Waiting for %s to answer… You can start whenever you like." % ", ".join(waiting)
			elif room["members"].size() > 1:
				state.text = "%d players here. Start when everyone is ready." % room["members"].size()
			else:
				state.text = "Invite friends from the Friends tab (up to %d players), or start alone." % int(room["max"])
			start_button = _button(row, "Start match", func(): _send("start"))
			start_button.size_flags_horizontal = Control.SIZE_EXPAND_FILL
			_primary(start_button, false)
		else:
			state.text = "Waiting for the host to start."
		_button(row, "Leave room", func(): _send("leave"))
		return
	if snapshot["rooms"].is_empty():
		_empty(_rooms_list, "No public rooms right now. Create one!")
	for r in snapshot["rooms"]:
		var row := _list_row(_rooms_list, str(r["name"]), "Host: %s  ·  %d/%d players" % [r["owner_name"], r["members"], r["max"]])
		var id := int(r["id"])
		join_buttons[id] = _button(row, "Join", func(): _send("join", str(id)))


func _refresh_friends() -> void:
	for list in [_incoming_list, _friends_list, _outgoing_list]:
		_clear(list)
	friend_join_buttons.clear()
	accept_buttons.clear()
	invite_buttons.clear()
	var invited: Array = snapshot.get("invited", [])
	var incoming: Array = snapshot["incoming"]
	_tab_buttons[1].text = "Friends" if incoming.is_empty() else "Friends  (%d)" % incoming.size()
	_incoming_heading.visible = not incoming.is_empty()
	for f in incoming:
		var id := str(f["id"])
		var row := _list_row(_incoming_list, str(f["name"]), "wants to be your friend", ACCENT)
		accept_buttons[id] = _button(row, "Accept", func(): _send("accept", id))
		_primary(accept_buttons[id], false)
		_button(row, "Decline", func(): _send("remove", id))
	var friends: Array = snapshot["friends"]
	var online := friends.filter(func(f): return int(f["status"]) != 0).size()
	_friends_heading.text = "FRIENDS" if friends.is_empty() else "FRIENDS  ·  %d  ·  %d online" % [friends.size(), online]
	if friends.is_empty():
		_empty(_friends_list, "No friends yet. Search for a player by name above.")
	for f in snapshot["friends"]:
		var id := str(f["id"])
		var status := int(f["status"])
		var in_my_room := mine_room_has(str(f["id"]))
		var row := _list_row(_friends_list, str(f["name"]), "in your room" if in_my_room else STATUS_NAMES[status], STATUS_COLORS[status])
		var room := int(f["room"])
		var mine = snapshot.get("room")
		if (status == 1 or status == 2) and not in_my_room:
			if invited.has(id):
				var wait := _button(row, "Invited…", func(): _send("invite_decline", id))
				wait.tooltip_text = "Waiting for %s · tap to cancel" % f["name"]
				invite_buttons[id] = wait
			else:
				invite_buttons[id] = _button(row, "Play", func(): _send("invite", id))
				_primary(invite_buttons[id], false)
		if status == 2 and room != 0 and not (mine is Dictionary and int(mine["id"]) == room):
			friend_join_buttons[id] = _button(row, "Join room", func(): _send("join", str(room)))
		_button(row, "Remove", func(): _send("remove", id))
	var outgoing: Array = snapshot["outgoing"]
	_outgoing_heading.visible = not outgoing.is_empty()
	for f in outgoing:
		var id := str(f["id"])
		var row := _list_row(_outgoing_list, str(f["name"]), "awaiting reply")
		_button(row, "Cancel", func(): _send("remove", id))


## Search results: a button or label next to each player depending on the relationship.
func _refresh_search() -> void:
	if _search_list == null:
		return
	_clear(_search_list)
	search_add_buttons.clear()
	var query := _friend_name.text.strip_edges()
	if query.length() < SEARCH_MIN_CHARS:
		return
	var found: Array = snapshot.get("search", [])
	if found.is_empty():
		if _search_done:
			_empty(_search_list, "No players found for \"%s\"." % query)
		return
	for p in found:
		var id := str(p["id"])
		match int(p["status"]):
			1:
				_list_row(_search_list, str(p["name"]), "already your friend", STATUS_COLORS[1])
			2:
				var row := _list_row(_search_list, str(p["name"]), "request sent")
				_button(row, "Cancel", func(): _send("remove", id))
			3:
				var row := _list_row(_search_list, str(p["name"]), "wants to be your friend", ACCENT)
				_primary(_button(row, "Accept", func(): _send("accept", id)), false)
			_:
				var row := _list_row(_search_list, str(p["name"]))
				search_add_buttons[id] = _button(row, "Add friend", func(): _send("add_id", id))
				_primary(search_add_buttons[id], false)
