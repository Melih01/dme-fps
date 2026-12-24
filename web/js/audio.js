// Grenade samples and procedural sounds. Local sounds play flat;
// opponents' gunshots and footsteps play in 3D. Counterpart of `audio.gd`.
const RATE = 32000;

export class Audio {
  constructor() {
    this.context = null;
    this.master = null;
    this.buffers = {};
    this.volume = 0.8;
  }

  /// Browsers only enable audio after a user gesture: called on the first click.
  unlock() {
    if (this.context) {
      if (this.context.state === 'suspended') this.context.resume();
      return;
    }
    const Context = window.AudioContext ?? window.webkitAudioContext;
    if (!Context) return;
    this.context = new Context();
    this.master = this.context.createGain();
    this.master.gain.value = this.volume;
    this.master.connect(this.context.destination);
    this.buffers = {
      rifle: this._shot(0.42, 150, 55, 26, 0.9),
      pistol: this._shot(0.3, 230, 90, 38, 0.7),
      step: this._step(),
      land: this._thud(0.16, 70, 0.8),
      hurt: this._thud(0.22, 95, 1.0),
      hit: this._blip([1900], 0.05, 0.5),
      headshot: this._blip([2600, 3400], 0.09, 0.55),
      kill: this._blip([880, 1320], 0.2, 0.5),
      death: this._thud(0.5, 55, 1.0),
      respawn: this._blip([520, 780, 1040], 0.3, 0.3),
      impact: this._ricochet(),
    };
    for (const name of ['pin', 'throw', 'bounce', 'blast', 'hiss']) {
      const url = new URL('../audio/' + name + '.mp3', import.meta.url);
      url.search = new URL(import.meta.url).search;
      fetch(url).then(r => r.arrayBuffer()).then(data => this.context.decodeAudioData(data))
        .then(sample => { this.buffers[name] = sample; })
        .catch(err => console.warn('Audio unavailable', name, err));
    }
    const ambience = this.context.createBufferSource();
    ambience.buffer = this._wind();
    ambience.loop = true;
    const gain = this.context.createGain();
    gain.gain.value = 0.08;
    ambience.connect(gain).connect(this.master);
    ambience.start();
  }

  setVolume(volume) {
    this.volume = volume;
    if (this.master) this.master.gain.value = volume;
  }

  _buffer(samples) {
    const buffer = this.context.createBuffer(1, samples.length, RATE);
    buffer.copyToChannel(samples, 0);
    return buffer;
  }

  /// Gunshot: sharp noise burst + falling bass thump + short echo tail.
  _shot(length, bassFrom, bassTo, decay, crack) {
    const n = Math.floor(length * RATE);
    const out = new Float32Array(n);
    let low = 0;
    let phase = 0;
    for (let i = 0; i < n; i++) {
      const t = i / RATE;
      const noise = Math.random() * 2 - 1;
      low += (noise - low) * 0.25;
      const freq = bassFrom + (bassTo - bassFrom) * Math.min(t / 0.12, 1);
      phase += (Math.PI * 2 * freq) / RATE;
      const sum = low * Math.exp(-t * decay) * 0.9 + noise * Math.exp(-t * 160) * crack + Math.sin(phase) * Math.exp(-t * 17) * 0.9 + low * Math.exp(-t * 5) * 0.16;
      out[i] = Math.tanh(sum * 1.6) * 0.8;
    }
    for (const delay of [0.045, 0.1]) {
      const d = Math.floor(delay * RATE);
      for (let i = d; i < n; i++) out[i] += out[i - d] * 0.2;
    }
    return this._buffer(out);
  }

  _step() {
    const n = Math.floor(0.09 * RATE);
    const out = new Float32Array(n);
    let low = 0;
    for (let i = 0; i < n; i++) {
      const t = i / RATE;
      low += (Math.random() * 2 - 1 - low) * 0.12;
      out[i] = low * Math.exp(-t * 55) * 1.4 + Math.sin(Math.PI * 2 * 85 * t) * Math.exp(-t * 70) * 0.5;
    }
    return this._buffer(out);
  }

  _thud(length, freq, gain) {
    const n = Math.floor(length * RATE);
    const out = new Float32Array(n);
    let low = 0;
    for (let i = 0; i < n; i++) {
      const t = i / RATE;
      low += (Math.random() * 2 - 1 - low) * 0.06;
      out[i] = (Math.sin(Math.PI * 2 * freq * t * (1 - t * 0.8)) * 0.8 + low * 0.7) * Math.exp(-t * 13) * gain;
    }
    return this._buffer(out);
  }

  _blip(tones, length, gain) {
    const n = Math.floor(length * RATE);
    const out = new Float32Array(n);
    const each = length / tones.length;
    for (let i = 0; i < n; i++) {
      const t = i / RATE;
      const k = Math.min(Math.floor(t / each), tones.length - 1);
      const local = t - k * each;
      out[i] = Math.sin(Math.PI * 2 * tones[k] * t) * Math.exp(-local * 26) * Math.min(local * 900, 1) * gain;
    }
    return this._buffer(out);
  }

  _ricochet() {
    const n = Math.floor(0.12 * RATE);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const t = i / RATE;
      out[i] = (Math.random() * 2 - 1) * Math.exp(-t * 60) * 0.7 + Math.sin(Math.PI * 2 * (2800 - 9000 * t) * t) * Math.exp(-t * 30) * 0.25;
    }
    return this._buffer(out);
  }

  /// Ambience: slowly swelling low wind hum (looped).
  _wind() {
    const seconds = 6;
    const n = Math.floor(seconds * RATE);
    const out = new Float32Array(n);
    let low = 0;
    let lower = 0;
    for (let i = 0; i < n; i++) {
      const t = i / RATE;
      low += (Math.random() * 2 - 1 - low) * 0.02;
      lower += (low - lower) * 0.01;
      const swell = 0.6 + 0.4 * Math.sin((Math.PI * 2 * t) / seconds) * Math.sin((Math.PI * 4 * t) / seconds + 1);
      out[i] = (low * 0.6 + lower * 2.5) * swell;
    }
    const blend = Math.floor(0.4 * RATE);
    for (let i = 0; i < blend; i++) {
      const k = i / blend;
      out[n - blend + i] = out[n - blend + i] * (1 - k) + out[i] * k;
    }
    return this._buffer(out);
  }

  _source(name, db, pitch) {
    if (!this.context || !this.buffers[name]) return null;
    const source = this.context.createBufferSource();
    source.buffer = this.buffers[name];
    source.playbackRate.value = pitch;
    const gain = this.context.createGain();
    gain.gain.value = Math.pow(10, db / 20);
    source.connect(gain);
    source.start();
    return gain;
  }

  play(name, db = 0, pitch = 1) {
    this._source(name, db, pitch)?.connect(this.master);
  }

  /// Plays from a point in the world; attenuated by distance and panned by direction.
  playAt(name, at, db = 0, pitch = 1) {
    const gain = this._source(name, db, pitch);
    if (!gain) return;
    const panner = this.context.createPanner();
    panner.panningModel = 'equalpower';
    panner.distanceModel = 'inverse';
    panner.refDistance = 7;
    panner.maxDistance = 90;
    panner.rolloffFactor = 1.2;
    panner.positionX.value = at.x;
    panner.positionY.value = at.y;
    panner.positionZ.value = at.z;
    gain.connect(panner).connect(this.master);
  }

  /// The listener is the camera.
  listen(position, forward, up) {
    if (!this.context) return;
    const l = this.context.listener;
    if (l.positionX) {
      l.positionX.value = position.x; l.positionY.value = position.y; l.positionZ.value = position.z;
      l.forwardX.value = forward.x; l.forwardY.value = forward.y; l.forwardZ.value = forward.z;
      l.upX.value = up.x; l.upY.value = up.y; l.upZ.value = up.z;
    } else {
      l.setPosition(position.x, position.y, position.z);
      l.setOrientation(forward.x, forward.y, forward.z, up.x, up.y, up.z);
    }
  }
}
