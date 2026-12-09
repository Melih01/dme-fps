# Camera QR scanner. Opens the back camera, shows the preview, and a few times per second converts
# the frame to grayscale and decodes it with `SkirmishClient.qr_decode` (Rust, rqrr). The decoded text
# is emitted via `scanned`; the scanner does not stop itself (the caller calls `stop`).
#
# On Android the camera permission is requested at runtime; on iOS the system shows the permission
# dialog (with the `privacy/camera_usage_description` text from the export preset).
class_name SkirmishQrScanner
extends TextureRect

signal scanned(text: String)
## Scanner status changed (e.g. "no camera"); shown to the user.
signal status(text: String)

const SCAN_EVERY := 0.25
## Frames are downscaled to at most this width for decoding.
const SCAN_WIDTH := 720

var client: SkirmishClient
var _feed: CameraFeed
var _camera: CameraTexture
var _wait := 0.0
var _running := false
## Fallback for camera types where `get_image` does not work: the preview is drawn into a subviewport and read back.
var _capture: SubViewport
var _capture_rect: TextureRect
## iOS: Godot has no camera module there; the native iOS scanner opens on top of this box.
var _native := false


func _init() -> void:
	expand_mode = TextureRect.EXPAND_IGNORE_SIZE
	stretch_mode = TextureRect.STRETCH_KEEP_ASPECT_COVERED
	clip_contents = true


func start() -> void:
	stop()
	_running = true
	if OS.get_name() == "iOS":
		# Wait for the box to be laid out: the native preview is placed at its on-screen position.
		await get_tree().process_frame
		await get_tree().process_frame
		if not _running:
			return
		var view := get_viewport().get_visible_rect().size
		var rect := get_global_rect()
		_native = client.native_qr_start(rect.position.x / view.x, rect.position.y / view.y, rect.size.x / view.x, rect.size.y / view.y)
		if _native:
			status.emit("Point the camera at your friend's QR code.")
		else:
			status.emit("No camera available. Type the code instead.")
		return
	if OS.get_name() == "Android" and not OS.get_granted_permissions().has("android.permission.CAMERA"):
		status.emit("Allow camera access to scan…")
		OS.request_permission("android.permission.CAMERA")
		var deadline := Time.get_ticks_msec() + 20000
		while _running and Time.get_ticks_msec() < deadline and not OS.get_granted_permissions().has("android.permission.CAMERA"):
			await get_tree().create_timer(0.25).timeout
		if not _running:
			return
		if not OS.get_granted_permissions().has("android.permission.CAMERA"):
			status.emit("Camera permission was denied. Enable it in Settings to scan.")
			return
	# Cameras are listed once monitoring starts; iOS and macOS ask for permission at this point. Wait for
	# the user to answer the permission dialog.
	CameraServer.monitoring_feeds = true
	status.emit("Starting the camera…")
	var deadline := Time.get_ticks_msec() + 20000
	while _running and CameraServer.get_feed_count() == 0 and Time.get_ticks_msec() < deadline:
		await get_tree().create_timer(0.1).timeout
	if not _running:
		return
	if CameraServer.get_feed_count() == 0:
		status.emit("No camera available. Allow camera access in Settings, or type the code instead.")
		return
	_feed = CameraServer.get_feed(0)
	for i in CameraServer.get_feed_count():
		if CameraServer.get_feed(i).get_position() == CameraFeed.FEED_BACK:
			_feed = CameraServer.get_feed(i)
			break
	_pick_format()
	_feed.feed_is_active = true
	_camera = CameraTexture.new()
	_camera.camera_feed_id = _feed.get_id()
	_camera.camera_is_active = true
	texture = _camera
	print("QR camera: %s datatype=%d" % [_feed.get_name(), _feed.get_datatype()])
	status.emit("Point the camera at your friend's QR code.")


## If formats can be selected, picks the largest one that is still small enough for scanning (≤ 1280 wide).
func _pick_format() -> void:
	if not _feed.has_method("get_formats"):
		return
	var formats: Array = _feed.get_formats()
	var best := -1
	var best_width := 0
	for i in formats.size():
		var width := int(formats[i].get("width", 0))
		if width <= 1280 and width > best_width:
			best = i
			best_width = width
	if best >= 0:
		_feed.set_format(best, {})


func stop() -> void:
	_running = false
	if _native:
		client.native_qr_stop()
		_native = false
	CameraServer.monitoring_feeds = false
	if _feed != null:
		_feed.feed_is_active = false
	_feed = null
	_camera = null
	texture = null
	if _capture != null:
		_capture.queue_free()
		_capture = null


func _process(delta: float) -> void:
	if _native:
		var text: String = client.native_qr_poll()
		if text == "!denied":
			status.emit("Camera access is off. Enable it in Settings → Skirmish, or type the code.")
		elif text == "!nocamera":
			status.emit("No camera available. Type the code instead.")
		elif not text.is_empty():
			scanned.emit(text)
		return
	if not _running or _camera == null:
		return
	# If Y and CbCr are separate, the preview shows grayscale (Y); that is enough for scanning.
	var ycbcr := _feed.get_datatype() == CameraFeed.FEED_YCBCR_SEP
	_camera.which_feed = CameraServer.FEED_Y_IMAGE if ycbcr else CameraServer.FEED_RGBA_IMAGE
	_wait -= delta
	if _wait > 0.0:
		return
	_wait = SCAN_EVERY
	var image := _frame()
	if image == null:
		return
	var text := decode_image(client, image)
	if not text.is_empty():
		scanned.emit(text)


func _frame() -> Image:
	var image: Image = _camera.get_image()
	if image != null and not image.is_empty():
		return image
	# Fallback: draw the preview into a subviewport and read the viewport's image.
	if _capture == null:
		_capture = SubViewport.new()
		_capture.size = Vector2i(SCAN_WIDTH, SCAN_WIDTH * 9 / 16)
		_capture.render_target_update_mode = SubViewport.UPDATE_ALWAYS
		_capture_rect = TextureRect.new()
		_capture_rect.expand_mode = TextureRect.EXPAND_IGNORE_SIZE
		_capture_rect.stretch_mode = TextureRect.STRETCH_KEEP_ASPECT
		_capture_rect.set_anchors_preset(Control.PRESET_FULL_RECT)
		_capture.add_child(_capture_rect)
		add_child(_capture)
		print("QR camera: reading frames through a viewport")
	_capture_rect.texture = _camera
	image = _capture.get_texture().get_image()
	return image if image != null and not image.is_empty() else null


## Downscales the image, converts it to grayscale and decodes the QR code in it (empty if none).
static func decode_image(qr: SkirmishClient, source: Image) -> String:
	var image := source.duplicate() as Image
	if image.is_compressed():
		image.decompress()
	if image.get_width() > SCAN_WIDTH:
		image.resize(SCAN_WIDTH, maxi(1, image.get_height() * SCAN_WIDTH / image.get_width()), Image.INTERPOLATE_BILINEAR)
	if image.get_format() != Image.FORMAT_L8:
		image.convert(Image.FORMAT_L8)
	return qr.qr_decode(image.get_data(), image.get_width(), image.get_height())


func _notification(what: int) -> void:
	# If the window is hidden or removed, the camera (and the native preview on iOS) is stopped.
	if what == NOTIFICATION_EXIT_TREE or (what == NOTIFICATION_VISIBILITY_CHANGED and not is_visible_in_tree()):
		if _running or _native:
			stop()
