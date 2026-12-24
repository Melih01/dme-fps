// In-game HUD (HTML): crosshair, hit marker, damage direction, health, ammo, kill feed,
// timer and score, scoreboard, death and end-of-round screens. Counterpart of `hud.gd`.
import { PLAYER_COLORS } from './avatar.js';

const WEAPON_NAMES = ['VX-9 RIFLE', 'M11 SIDEARM'];
const css = (c) => `rgb(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)})`;
const escape = (text) => String(text).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);

export class Hud {
  constructor(root) {
    this.root = root;
    this.names = [];
    this.localSlot = 0;
    root.innerHTML = `
      <div class="vignette"></div><div class="hurt"></div>
      <div class="crosshair"><i class="l"></i><i class="r"></i><i class="u"></i><i class="d"></i><b></b></div>
      <svg class="reload" viewBox="0 0 50 50"><circle class="track" cx="25" cy="25" r="22"/><circle class="fill" cx="25" cy="25" r="22"/></svg>
      <div class="reload-label">RELOADING</div>
      <div class="hit"><i></i><i></i><i></i><i></i></div>
      <div class="damage"></div>
      <div class="top"><span class="mine"><b>0</b><small>YOU</small></span><span class="clock">5:00</span><span class="rival"><small>RIVAL</small><b>0</b></span></div>
      <div class="limit"></div>
      <div class="perf"></div>
      <div class="panel health"><small>HEALTH</small><b>100</b><div class="bar"><i></i></div></div>
      <div class="panel ammo"><small>VX-9 RIFLE</small><b>30</b><span>/ 30</span><div class="bullets"><i></i></div></div>
      <div class="feed"></div>
      <div class="protect">SPAWN PROTECTION</div>
      <div class="banner"></div>
      <div class="dead"><h1>ELIMINATED</h1><p class="by"></p><p class="respawn"></p><div class="progress"><i></i></div></div>
      <div class="scores"></div>`;
    this.el = {};
    for (const name of ['crosshair', 'reload', 'reload-label', 'hit', 'damage', 'top', 'limit', 'perf', 'health', 'ammo', 'feed', 'protect', 'banner', 'dead', 'scores', 'hurt', 'vignette']) {
      this.el[name] = root.querySelector(`.${name}`);
    }
    this._cache = {};
    this._hitTimer = 0;
    this._bannerTimer = 0;
    this._hurt = 0;
    this._feed = [];
  }

  playerName(slot) {
    if (slot === this.localSlot) return 'YOU';
    const name = this.names[slot];
    return name ? String(name).toUpperCase() : `PLAYER ${slot + 1}`;
  }

  playerColor(slot) {
    return css(PLAYER_COLORS[slot % PLAYER_COLORS.length]);
  }

  /// Writes only changed text (to avoid touching the DOM every frame).
  _text(key, element, value) {
    if (this._cache[key] !== value) {
      this._cache[key] = value;
      element.textContent = value;
    }
  }

  _style(key, element, property, value) {
    if (this._cache[key] !== value) {
      this._cache[key] = value;
      element.style.setProperty(property, value);
    }
  }

  _toggle(key, element, name, on) {
    if (this._cache[key] !== on) {
      this._cache[key] = on;
      element.classList.toggle(name, on);
    }
  }

  hit(head, kill) {
    const hit = this.el.hit;
    hit.className = `hit show${kill ? ' kill' : head ? ' head' : ''}`;
    // Restart the animation.
    hit.style.animation = 'none';
    void hit.offsetWidth;
    hit.style.animation = '';
    this._hitTimer = kill ? 0.5 : 0.28;
  }

  /// `angle`: on-screen direction of the attacker (0 = ahead, positive = right), in radians.
  damage(angle, amount) {
    const arc = document.createElement('i');
    arc.style.transform = `rotate(${angle}rad)`;
    arc.expiresAt = performance.now() + 1100;
    this.el.damage.appendChild(arc);
    this._hurt = Math.min(this._hurt + amount / 60, 1);
  }

  killFeed(killer, victim, head) {
    const row = document.createElement('div');
    const mine = killer === this.localSlot || victim === this.localSlot;
    row.className = `row${mine ? ' mine' : ''}`;
    row.innerHTML = `<b style="color:${this.playerColor(killer)}">${escape(this.playerName(killer))}</b><em class="${head ? 'head' : ''}">${head ? '⌖' : '›'}</em><b style="color:${this.playerColor(victim)}">${escape(this.playerName(victim))}</b>`;
    row.addEventListener('animationend', () => row.remove());
    this.el.feed.appendChild(row);
    while (this.el.feed.children.length > 5) this.el.feed.firstChild.remove();
  }

  banner(text) {
    this.el.banner.textContent = text;
    this.el.banner.classList.add('show');
    this._bannerTimer = 2.2;
  }

  /// Per-frame state; the fields of `s` are filled in `main.js`.
  update(delta, s) {
    this.localSlot = s.localSlot;
    // Fade on the same frame clock as the blast and vignette. A separate
    // compositor animation can compete with WebGL on high-DPI screens.
    if (this.el.damage.firstChild) {
      const now = performance.now();
      for (let arc = this.el.damage.lastChild, prev; arc; arc = prev) {
        prev = arc.previousSibling;
        const left = (arc.expiresAt - now) / 1100;
        if (left <= 0) arc.remove();
        else arc.style.opacity = (left * left * (1.45 - .45 * left)).toFixed(2);
      }
    }
    this._hurt = Math.max(this._hurt - delta * 1.4, 0);
    if (this._hitTimer > 0) {
      this._hitTimer -= delta;
      if (this._hitTimer <= 0) this.el.hit.classList.remove('show');
    }
    if (this._bannerTimer > 0) {
      this._bannerTimer -= delta;
      if (this._bannerTimer <= 0) this.el.banner.classList.remove('show');
    }
    const low = s.alive ? Math.min(Math.max((35 - s.hp) / 35, 0), 1) : 0;
    this._style('hurt', this.el.hurt, 'opacity', (Math.min(this._hurt + low * 0.6, 1)).toFixed(2));
    this._toggle('lowpulse', this.el.hurt, 'pulse', low > 0);
    this._toggle('deadv', this.el.vignette, 'dead', !s.alive);

    const intermission = s.intermission > 0;
    this._toggle('inter', this.root, 'intermission', intermission);
    // Crosshair: spread, and fading out while aiming.
    this._toggle('xh', this.el.crosshair, 'hide', !s.alive || s.reload > 0 || intermission);
    this._style('gap', this.el.crosshair, '--gap', `${(5 + s.spread * 26).toFixed(1)}px`);
    this._style('xo', this.el.crosshair, 'opacity', (1 - s.aim).toFixed(2));
    const reloading = s.alive && s.reload > 0 && !intermission;
    this._toggle('rl', this.el.reload, 'show', reloading);
    this._toggle('rll', this.el['reload-label'], 'show', reloading);
    if (reloading) this._style('rlf', this.el.reload, '--progress', s.reload.toFixed(3));

    this._text('hp', this.el.health.querySelector('b'), String(s.hp));
    this._style('hpbar', this.el.health.querySelector('.bar i'), 'width', `${Math.max(0, Math.min(100, s.hp))}%`);
    this._toggle('hplow', this.el.health, 'low', s.hp <= 35);
    this._text('wname', this.el.ammo.querySelector('small'), WEAPON_NAMES[s.weapon] ?? '');
    this._text('ammo', this.el.ammo.querySelector('b'), String(s.ammo).padStart(2, '0'));
    this._text('mag', this.el.ammo.querySelector('span'), `/ ${s.magazine}`);
    this._style('bullets', this.el.ammo.querySelector('.bullets i'), 'width', `${(s.ammo / Math.max(s.magazine, 1)) * 100}%`);
    this._style('bulletstep', this.el.ammo.querySelector('.bullets'), '--step', `${100 / Math.max(s.magazine, 1)}%`);
    this._toggle('ammolow', this.el.ammo, 'low', s.ammo <= s.magazine / 4);

    const seconds = Math.ceil(s.timeLeft);
    this._text('clock', this.el.top.querySelector('.clock'), `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`);
    this._toggle('clocklow', this.el.top.querySelector('.clock'), 'low', seconds <= 30);
    let mine = 0;
    let best = -1;
    let bestSlot = -1;
    s.scores.forEach((score, slot) => {
      if (slot === s.localSlot) mine = score[0];
      else if (score[0] > best) { best = score[0]; bestSlot = slot; }
    });
    const mineEl = this.el.top.querySelector('.mine');
    const rivalEl = this.el.top.querySelector('.rival');
    this._text('mine', mineEl.querySelector('b'), String(mine));
    this._style('minec', mineEl, '--color', this.playerColor(s.localSlot));
    this._toggle('norival', rivalEl, 'hide', bestSlot < 0);
    if (bestSlot >= 0) {
      this._text('rival', rivalEl.querySelector('b'), String(best));
      this._style('rivalc', rivalEl, '--color', this.playerColor(bestSlot));
    }
    this._text('limit', this.el.limit, `FIRST TO ${s.fragLimit}`);
    const mobile = s.mobileScale ? `   MOB ${s.mobileScale}%` : '';
    this._text('perf', this.el.perf, `${s.fps} FPS${s.ping >= 0 ? `   ${s.ping} MS` : ''}${mobile}`);
    this._toggle('protect', this.el.protect, 'show', s.alive && s.protect > 0 && !intermission);

    this._toggle('dead', this.el.dead, 'show', !s.alive && !intermission);
    if (!s.alive) {
      this._text('by', this.el.dead.querySelector('.by'), s.killerName ? `by ${s.killerName}` : '');
      this._style('byc', this.el.dead.querySelector('.by'), 'color', s.killerColor);
      this._text('respawn', this.el.dead.querySelector('.respawn'), `Respawning in ${s.respawnSeconds.toFixed(1)}`);
      this._style('respawnbar', this.el.dead.querySelector('.progress i'), 'width', `${Math.max(0, Math.min(1, 1 - s.respawnSeconds / 3)) * 100}%`);
    }
    const showScores = s.showScores || intermission;
    this._toggle('scores', this.el.scores, 'show', showScores);
    if (showScores) {
      const key = JSON.stringify([s.scores, intermission, Math.ceil(s.intermission), s.winner, this.names]);
      if (this._cache.scoreKey !== key) {
        this._cache.scoreKey = key;
        this.el.scores.innerHTML = this._scoreboard(s, intermission);
      }
    }
  }

  _scoreboard(s, final) {
    const order = s.scores.map((_, slot) => slot).sort((a, b) => s.scores[b][0] - s.scores[a][0] || s.scores[a][1] - s.scores[b][1]);
    const rows = order.map((slot) => {
      const [kills, deaths] = s.scores[slot];
      return `<tr class="${slot === s.localSlot ? 'mine' : ''}"><td style="--color:${this.playerColor(slot)}">${escape(this.playerName(slot))}</td><td>${kills}</td><td>${deaths}</td><td>${(kills / Math.max(deaths, 1)).toFixed(1)}</td></tr>`;
    }).join('');
    const title = final
      ? `<h1 style="color:${this.playerColor(s.winner)}">${s.winner === s.localSlot ? 'VICTORY' : `${escape(this.playerName(s.winner))} WINS`}</h1><p>Next round in ${Math.ceil(s.intermission)}</p>`
      : '';
    return `${title}<div class="board"><h2>SCOREBOARD</h2><table><thead><tr><th>PLAYER</th><th>KILLS</th><th>DEATHS</th><th>K/D</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }
}
