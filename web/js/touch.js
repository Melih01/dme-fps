// Touch controls: a movement stick on the left (appears where you first touch), drag-to-look and
// buttons on the right. Dragging a finger while holding the fire button also turns the view.
// Counterpart of `touch_controls.gd`.
const BTN = { jump: 1, fire: 2, reload: 4, aim: 16, swap: 32, frag: 64, smoke: 128 };
const STICK_RADIUS = 80;

export class Touch {
  constructor(root) {
    this.root = root;
    this.move = { x: 0, y: 0 };
    this.sprinting = false;
    this._runHeld = false;
    this.buttons = 0;
    this.onUtility = () => {};
    this.scoresOn = false;
    /// UI scale (see `--ui-scale`): touch coordinates are converted to UI units with it.
    this.scale = 1;
    this.onPause = () => {};
    this._look = { x: 0, y: 0 };
    this._stick = null;       // { id, x, y }
    this._lookId = null;
    this._lookLast = null;
    this._held = new Map();   // pointer → button name
    this._aimOn = false;
    root.innerHTML = `
      <div class="stick"><i></i></div>
      <button data-b="fire" class="fire">FIRE</button>
      <button data-b="aim" class="aim">AIM</button>
      <button data-b="jump" class="jump">JUMP</button>
      <button data-b="reload" class="reload">RELOAD</button>
      <button data-b="swap" class="swap">SWAP</button>
      <button data-b="frag" class="frag">FRAG</button>
      <button data-b="smoke" class="smoke">SMOKE</button>
      <button data-b="pause" class="pause">II</button>
      <button data-b="scores" class="scores-toggle"></button>`;
    this.stickEl = root.querySelector('.stick');
    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel']) {
      root.addEventListener(type, (event) => this._pointer(event), { passive: false });
    }
    root.addEventListener('lostpointercapture', event => {
      if (event.pointerId === this._utilityId) this._pointer(event);
    });
    root.addEventListener('contextmenu', (event) => event.preventDefault());
  }

  /// Returns and resets the look movement (pixels) accumulated this frame.
  takeLook() {
    const look = this._look;
    this._look = { x: 0, y: 0 };
    return look;
  }

  reset() {
    this._utilityId = null;
    this._lookLast = null;
    this._stick = null;
    this._lookId = null;
    this._held.clear();
    this._aimOn = false;
    this.scoresOn = false;
    this.move = { x: 0, y: 0 };
    this.buttons = 0;
    this._look = { x: 0, y: 0 };
    this._render();
  }

  _pointer(event) {
    event.preventDefault();
    const id = event.pointerId;
    if (event.type === 'pointerdown') {
      const name = event.target.dataset?.b;
      if (name === 'pause') { this.onPause(); return; }
      if (name === 'scores') { this.scoresOn = !this.scoresOn; return; }
      if (name) {
        if (name === 'smoke' || name === 'frag') {
          if (this._utilityId != null && this._held.has(this._utilityId)) return;
          this._utilityId = id;
          this.onUtility(BTN[name], 'hold');
          if (event.isTrusted) event.target.setPointerCapture(id);
          this._lookLast = { id, x: event.clientX, y: event.clientY };
        }
        this._held.set(id, name);
        if (name === 'aim') this._aimOn = !this._aimOn;
        if (name === 'fire') this._lookLast = { id, x: event.clientX, y: event.clientY };
      } else if (event.clientX < window.innerWidth * 0.45 && !this._stick) {
        this._stick = { id, x: event.clientX, y: event.clientY, nx: event.clientX, ny: event.clientY };
      } else if (this._lookId === null) {
        this._lookId = id;
        this._lookLast = { id, x: event.clientX, y: event.clientY };
      }
    } else if (event.type === 'pointermove') {
      if (this._stick && this._stick.id === id) {
        this._stick.nx = event.clientX;
        this._stick.ny = event.clientY;
      } else if (this._lookLast && this._lookLast.id === id) {
        this._look.x += event.clientX - this._lookLast.x;
        this._look.y += event.clientY - this._lookLast.y;
        this._lookLast.x = event.clientX;
        this._lookLast.y = event.clientY;
      }
    } else {
      if (this._stick && this._stick.id === id) this._stick = null;
      if (this._lookId === id) this._lookId = null;
      if (this._lookLast && this._lookLast.id === id) this._lookLast = null;
      if (id === this._utilityId) {
        this.onUtility(BTN[this._held.get(id)], event.type === 'pointerup' ? 'release' : 'cancel');
        this._utilityId = null;
      }
      this._held.delete(id);
    }
    this._render();
  }

  _render() {
    this.buttons = this._aimOn ? BTN.aim : 0;
    for (const name of this._held.values()) if (!['aim','frag','smoke'].includes(name)) this.buttons |= BTN[name] ?? 0;
    if (this._stick) {
      let dx = (this._stick.nx - this._stick.x) / (STICK_RADIUS * this.scale);
      let dy = (this._stick.ny - this._stick.y) / (STICK_RADIUS * this.scale);
      const length = Math.hypot(dx, dy);
      if (length > 1) { dx /= length; dy /= length; }
      // A full forward push arms sprint for this gesture. Steering sideways
      // suspends it without requiring another full push when turning forward.
      const reach = Math.min(length, 1);
      if (reach <= 0.32 || dy > 0.12) this._runHeld = false;
      else if (reach >= 0.9 && dy <= -0.5) this._runHeld = true;
      this.sprinting = this._runHeld && dy < -0.01;
      this.move = this.sprinting ? { x: dx / reach, y: dy / reach } : { x: dx, y: dy };
      this.stickEl.classList.add('on');
      this.stickEl.style.left = `${this._stick.x / this.scale}px`;
      this.stickEl.style.top = `${this._stick.y / this.scale}px`;
      this.stickEl.firstChild.style.transform = `translate(${dx * STICK_RADIUS}px, ${dy * STICK_RADIUS}px)`;
    } else {
      this._runHeld = false;
      this.sprinting = false;
      this.move = { x: 0, y: 0 };
      this.stickEl.classList.remove('on');
      this.stickEl.style.left = '';
      this.stickEl.style.top = '';
      this.stickEl.firstChild.style.transform = '';
    }
    const held = new Set(this._held.values());
    for (const button of this.root.querySelectorAll('button[data-b]')) {
      const name = button.dataset.b;
      button.classList.toggle('down', held.has(name) || (name === 'aim' && this._aimOn));
    }
  }
}
