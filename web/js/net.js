// Gateway connection (crates/web-gateway): social state (text) and match packets (binary)
// over a single WebSocket. Reconnects automatically when dropped and reopens the session.
//
// A session is opened only on request: `signIn(name)` creates a new account with that name (if
// the name is taken no account is created and `reject` becomes 5), `resume()` signs in to this
// browser's account (never creates one).

/// Social-layer rejection reasons (platform::lobby::REJECT_*).
export const REJECT = { credential: 1, busy: 2, banned: 4, nameTaken: 5, nameInvalid: 6, deleted: 7 };
export class Net {
  constructor(url) {
    this.url = url;
    this.ws = null;
    this.connected = false;
    this.snapshot = { state: 0 };
    this.queue = -1;             // players waiting in quick match; -1 when not queued
    this.onSnapshot = () => {};
    this.onMatch = () => {};      // (match id, slot, ticket bytes)
    this.onPacket = () => {};
    this.onError = () => {};
    this.onStatus = () => {};
    this._retry = 500;
    this._closed = false;
    // null: no session; 'login': existing account; { name }: new account with this name.
    this.mode = null;
    this.secret = Net.loadSecret();
    this._open();
  }

  static profile() {
    return new URLSearchParams(location.search).get('profile') ?? 'default';
  }

  /// Has an account been created in this browser (name chosen and signed in)?
  static get entered() {
    try { return localStorage.getItem(Net._enteredKey()) === '1'; } catch { return false; }
  }

  static set entered(on) {
    try {
      if (on) localStorage.setItem(Net._enteredKey(), '1');
      else localStorage.removeItem(Net._enteredKey());
    } catch { /* private mode */ }
  }

  static _enteredKey() {
    const profile = Net.profile();
    return profile === 'default' ? 'skirmish.entered' : `skirmish.entered.${profile}`;
  }

  /// Creates a new account with this name; if taken, `snapshot.reject` becomes `REJECT.nameTaken`.
  signIn(name) {
    this.mode = { name };
    this.snapshot = { state: 1 };
    this._hello();
  }

  /// Signs in to this browser's account (does not create one: `REJECT.credential`).
  resume() {
    this.mode = 'login';
    this._hello();
  }

  /// Drops the session and forgets the key (account deleted or not found): the next sign-up
  /// uses a new key.
  forget() {
    this.mode = null;
    this._send('logout');
    try { localStorage.removeItem(`skirmish.secret.${Net.profile()}`); } catch { /* private mode */ }
    Net.entered = false;
    this.secret = Net.loadSecret();
    this.snapshot = { state: 0 };
  }

  /// Renews the key in a browser that never created an account (older versions created a
  /// "Guest" account on page load; the chosen name goes to a new account, not that one).
  fresh() {
    try { localStorage.removeItem(`skirmish.secret.${Net.profile()}`); } catch { /* private mode */ }
    this.secret = Net.loadSecret();
  }

  _hello() {
    if (!this.mode) return;
    this._send(this.mode === 'login' ? `login ${this.secret}` : `hello ${this.secret} ${this.mode.name}`);
  }

  /// 32-byte guest key stored on the device (hex); generated if missing.
  static loadSecret() {
    const key = `skirmish.secret.${Net.profile()}`;
    let secret = null;
    try { secret = localStorage.getItem(key); } catch { /* private mode */ }
    if (!secret || !/^[0-9a-f]{64}$/.test(secret)) {
      secret = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('');
      try { localStorage.setItem(key, secret); } catch { /* private mode */ }
    }
    return secret;
  }

  _open() {
    if (this._closed) return;
    const ws = new WebSocket(this.url);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => {
      this.connected = true;
      this._retry = 500;
      this._hello();
      this.onStatus();
    };
    ws.onmessage = (event) => {
      if (typeof event.data !== 'string') {
        this.onPacket(new Uint8Array(event.data));
        return;
      }
      const kind = event.data[0];
      const body = event.data.slice(1);
      if (kind === 'S') {
        try { this.snapshot = JSON.parse(body); } catch { return; }
        this.onSnapshot(this.snapshot);
      } else if (kind === 'M') {
        const [id, slot, hex] = body.split(' ');
        this.queue = -1;
        this.onMatch(id, Number(slot), Uint8Array.from(hex.match(/../g).map((h) => parseInt(h, 16))));
      } else if (kind === 'Q') {
        this.queue = Number(body);
        this.onStatus();
      } else if (kind === 'R') {
        this.queue = -1;
        // Login and sign-up rejections are shown separately via `reject` in the state JSON.
        if (this.snapshot.state === 2) this.onError(`The server refused the request (${body}).`);
      } else if (kind === 'E') {
        this.onError(body);
      }
    };
    ws.onclose = () => {
      this.connected = false;
      this.queue = -1;
      this.snapshot = { state: this.mode ? 1 : 0 };
      this.onSnapshot(this.snapshot);
      this.onStatus();
      if (!this._closed) setTimeout(() => this._open(), this._retry);
      this._retry = Math.min(this._retry * 2, 8000);
    };
    ws.onerror = () => {};
  }

  get ready() {
    return this.connected && this.snapshot.state === 2;
  }

  _send(text) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(text);
  }

  command(op, arg = '') {
    this._send(`cmd ${op} ${arg}`);
  }

  quick() {
    this.queue = 0;
    this._send('quick');
  }

  cancelQuick() {
    this.queue = -1;
    this._send('cancel');
  }

  leaveMatch() {
    this._send('leave');
  }

  sendPacket(bytes) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(bytes);
  }
}
