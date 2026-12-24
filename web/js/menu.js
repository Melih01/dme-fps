// Online menu (HTML): guest account, rooms, friends and match invites. All decisions are made
// by the server; this only renders the state from the gateway (`net.snapshot`) and sends commands.
// Same flow as `social_menu.gd` in the Godot client.
import { Net, REJECT } from './net.js';

const STATUS_NAMES = ['offline', 'online', 'in a room', 'playing'];
// Player search: needs at least this many characters; runs this many ms after typing stops.
const SEARCH_MIN_CHARS = 2;
const SEARCH_DELAY_MS = 350;

const escape = (text) => String(text).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);

export class Menu {
  constructor(root, bannerRoot, net) {
    this.root = root;
    this.bannerRoot = bannerRoot;
    this.net = net;
    this.onSolo = () => {};
    this.page = 'welcome';
    this.tab = 0;
    this.message = '';
    this._nameFilled = false;
    // Name sent for sign-up, kept until the server replies (ready or "name taken").
    this._signingUp = null;
    this._lastSeq = 0;
    this._searchTimer = 0;
    // Search sent; "not found" can be shown once the next command result arrives.
    this._searchPending = false;
    this._searchDone = false;
    const drive = new URLSearchParams(location.search).has('drive');
    if (Net.entered) {
      this.page = 'home';
      net.resume();
    } else {
      net.fresh();
    }
    root.innerHTML = `
      <div class="card">
        <section data-page="welcome">
          <div class="brand">◆ SKIRMISH</div>
          <div class="eyebrow">FREE-FOR-ALL DEATHMATCH</div>
          <h1>Drop in.<br>Aim true.<br>Respawn.</h1>
          <p class="lead">Fast deathmatch for up to four players. Invite your friends and settle it.</p>
          <input id="guest-name" maxlength="20" placeholder="Choose a player name" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go">
          <p class="message error" id="welcome-error" hidden></p>
          <button class="primary" data-action="enter" id="enter-button">PLAY AS GUEST &nbsp;→</button>
          <p class="hint">✦ Friends find you by this name. Your account is stored in this browser.</p>
        </section>
        <section data-page="home">
          <div class="brand">◆ SKIRMISH</div>
          <div class="eyebrow">DEPOT · FIRST TO 25</div>
          <h1>Ready for the<br>next round?</h1>
          <p class="lead">Two weapons, one yard, three seconds to respawn. Choose how you want to play.</p>
          <p class="status" id="home-status">Connecting to server…</p>
          <button class="primary" data-action="lobby">✦ &nbsp;PLAY WITH FRIENDS &nbsp;→</button>
          <button data-action="quick" id="quick-button">▸ &nbsp;Quick match</button>
          <button data-action="solo">◆ &nbsp;Practice alone</button>
          <p class="hint controls">WASD move · Mouse look · Click fire · Right click aim · Space jump · Shift sprint · R reload · Q swap · Hold G (frag) or H (smoke), release to throw · Tab scores</p>
        </section>
        <section data-page="lobby">
          <header>
            <button data-action="home">← Back</button>
            <h2>Play with friends</h2>
            <span class="status" id="lobby-status">Connecting…</span>
          </header>
          <div class="profile">
            <input id="name-edit" maxlength="20" placeholder="player name" title="Friends find you by this name" autocomplete="off">
            <button data-action="save-name">Save name</button>
            <button class="danger" data-action="delete-account">Delete account</button>
          </div>
          <div class="tabs"><button data-action="tab" data-tab="0">Rooms</button><button data-action="tab" data-tab="1">Friends</button></div>
          <p class="message" id="message" hidden></p>
          <div class="scroll">
            <div id="rooms"></div>
            <div id="friends" hidden>
              <div class="box"><h3>ADD A FRIEND</h3><div class="line">
                <input id="friend-name" maxlength="20" placeholder="search players by name" autocomplete="off">
                <button class="primary" data-action="add" title="Send a friend request to exactly this name">Send request</button></div>
                <div class="list" id="search-results"></div></div>
              <div id="friend-lists"></div>
            </div>
          </div>
        </section>
      </div>`;
    this.el = (id) => root.querySelector(`#${id}`);
    root.addEventListener('click', (event) => this._click(event));
    bannerRoot.addEventListener('click', (event) => this._click(event));
    root.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      if (event.target.id === 'guest-name') this._enter();
      else if (event.target.id === 'friend-name') this.search();
      else if (event.target.id === 'room-code') this.net.command('join', event.target.value.trim());
    });
    root.addEventListener('input', (event) => {
      if (event.target.id !== 'friend-name') return;
      clearTimeout(this._searchTimer);
      this._searchTimer = setTimeout(() => this.search(), SEARCH_DELAY_MS);
    });
    net.onSnapshot = () => this.render();
    net.onStatus = () => this.render();
    net.onError = (text) => this.say(text);
    this.show(this.page);
    // Test drive: signs up automatically with a random name.
    if (drive && !Net.entered) this._signUp(`Test ${Math.random().toString(36).slice(2, 8)}`);
    this.render();
  }

  get visible() {
    return !this.root.hidden;
  }

  set visible(on) {
    this.root.hidden = !on;
  }

  show(page) {
    this.page = page;
    for (const section of this.root.querySelectorAll('section')) section.hidden = section.dataset.page !== page;
  }

  say(text) {
    this.message = text;
    const message = this.el('message');
    message.textContent = text;
    message.hidden = !text;
    const status = this.el('home-status');
    if (text && this.page === 'home') status.textContent = text;
  }

  inRoom() {
    return !!this.net.snapshot.room;
  }

  roomPlaying() {
    return !!this.net.snapshot.room?.playing;
  }

  /// Welcome screen: sign up with the chosen name. If the name is taken no account is created
  /// and the player stays here until they enter another name.
  _enter() {
    if (this._signingUp) return;
    const name = this.el('guest-name').value.trim();
    if (!name) {
      this._welcomeError('Choose a player name.');
      return;
    }
    if (new TextEncoder().encode(name).length > 20) {
      this._welcomeError('That name is too long (at most 20 characters).');
      return;
    }
    this._signUp(name);
  }

  _signUp(name) {
    this._signingUp = name;
    this._welcomeError('');
    this.net.signIn(name);
    this.render();
  }

  _welcomeError(text) {
    const error = this.el('welcome-error');
    error.textContent = text;
    error.hidden = !text;
  }

  /// Sign-up and session results: home page when ready; a warning if the name is taken; the
  /// welcome screen if the account was deleted or not found.
  _session(s) {
    if (this._signingUp) {
      const name = this._signingUp;
      if (s.state === 2) {
        this._signingUp = null;
        Net.entered = true;
        // The account exists now: a reconnect signs in to it instead of signing up again.
        this.net.mode = 'login';
        this.say('');
        this.show('home');
      } else if (s.state === 3) {
        this._signingUp = null;
        this.net.mode = null;
        this._welcomeError(s.reject === REJECT.nameTaken ? `"${name}" is already taken. Please choose a different name.`
          : s.reject === REJECT.nameInvalid ? 'That name is not allowed (1-20 characters).'
            : s.reject === REJECT.banned ? 'This device is banned.' : 'The server refused the sign-up. Try again.');
        this.el('guest-name').focus();
      }
      return;
    }
    if (s.state === 3 && (s.reject === REJECT.deleted || s.reject === REJECT.credential)) {
      const deleted = s.reject === REJECT.deleted;
      this.net.forget();
      this.say('');
      this.tab = 0;
      this.show('welcome');
      this.el('guest-name').value = '';
      this._welcomeError(deleted ? 'Your account was deleted. Choose a name to start again.'
        : 'Your account was not found on the server. Choose a name to start again.');
    }
  }

  _deleteAccount() {
    const name = this.net.snapshot.name ?? '';
    const ok = window.confirm(`Delete the account "${name}"?\n\nYour name, friends and match history are removed permanently. This cannot be undone.`);
    if (ok) this.net.command('delete_account');
  }

  _addFriend() {
    const name = this.el('friend-name').value.trim();
    if (!name) {
      this.say('Type a player name, or pick one from the search results.');
      return;
    }
    if (name.toLowerCase() === String(this.net.snapshot.name ?? '').toLowerCase()) {
      this.say('That is your own name.');
      return;
    }
    this.net.command('add', name);
    this.el('friend-name').value = '';
    this.search();
  }

  /// Searches the server for players matching the typed name (also after a short pause while typing).
  search() {
    clearTimeout(this._searchTimer);
    const query = this.el('friend-name').value.trim();
    this._searchDone = false;
    if (query.length < SEARCH_MIN_CHARS) {
      this._searchPending = false;
      // An empty search clears the results on the server.
      if ((this.net.snapshot.search ?? []).length) this.net.command('search', '');
    } else {
      this._searchPending = true;
      this.net.command('search', query);
    }
    this._renderSearch(this.net.snapshot);
  }

  _click(event) {
    const target = event.target.closest('[data-action]');
    if (!target) return;
    const { action, id } = target.dataset;
    const net = this.net;
    switch (action) {
      case 'enter': this._enter(); break;
      case 'lobby': this.show('lobby'); break;
      case 'home': this.show('home'); break;
      case 'solo': this.onSolo(); break;
      case 'quick':
        if (net.queue >= 0) net.cancelQuick();
        else if (net.ready) net.quick();
        this.render();
        break;
      case 'tab': this.tab = Number(target.dataset.tab); this.render(); break;
      case 'save-name': net.command('name', this.el('name-edit').value.trim()); break;
      case 'delete-account': this._deleteAccount(); break;
      case 'create': {
        const size = this.el('room-size').value;
        const open = this.el('room-public').checked ? 1 : 0;
        net.command('create', `${size}|${open}|${this.el('room-name').value.trim()}`);
        break;
      }
      case 'join-code': net.command('join', this.el('room-code').value.trim()); break;
      case 'join': net.command('join', id); break;
      case 'leave': net.command('leave'); break;
      case 'start': net.command('start'); break;
      case 'add': this._addFriend(); break;
      case 'add-id': net.command('add_id', id); break;
      case 'accept': net.command('accept', id); break;
      case 'remove': net.command('remove', id); break;
      case 'invite': net.command('invite', id); break;
      case 'invite-cancel': net.command('invite_decline', id); break;
      case 'invite-accept': net.command('invite_accept', id); break;
      case 'invite-decline': net.command('invite_decline', id); break;
      default: break;
    }
  }

  render() {
    const net = this.net;
    const s = net.snapshot;
    const ready = net.ready;
    this._session(s);
    const enter = this.el('enter-button');
    enter.disabled = !!this._signingUp;
    enter.innerHTML = this._signingUp ? 'Checking name…' : 'PLAY AS GUEST &nbsp;→';
    const status = !net.connected ? 'Connecting to server…' : s.state === 3 ? (s.reject === REJECT.banned ? 'This account is banned.' : 'The server refused this account.') : ready ? `Online as ${s.name}` : 'Signing in…';
    if (!this.message || this.page !== 'home') this.el('home-status').textContent = status;
    this.el('lobby-status').textContent = ready ? 'Online' : 'Connecting…';
    const quick = this.el('quick-button');
    quick.disabled = !ready;
    quick.innerHTML = net.queue >= 0 ? `◌ &nbsp;Searching… ${net.queue > 0 ? `(${net.queue} waiting)` : ''} · tap to cancel` : '▸ &nbsp;Quick match';
    this.root.querySelector('[data-action="lobby"]').disabled = !ready;

    if (ready) {
      const edit = this.el('name-edit');
      // Update the field when the name changes on the server (first login, "Save name"); leave it alone while typing.
      if (this._nameFilled !== s.name && document.activeElement !== edit) {
        edit.value = s.name ?? '';
        this._nameFilled = s.name;
      }
      // Command result: show the reason on failure.
      const [seq, code, text] = s.result ?? [0, 0, ''];
      if (seq !== this._lastSeq) {
        this._lastSeq = seq;
        this.say(code === 0 ? '' : text);
        if (this._searchPending) {
          this._searchPending = false;
          this._searchDone = true;
        }
      }
    }
    for (const tab of this.root.querySelectorAll('.tabs button')) tab.classList.toggle('on', Number(tab.dataset.tab) === this.tab);
    const incoming = s.incoming ?? [];
    this.root.querySelector('.tabs button[data-tab="1"]').textContent = incoming.length ? `Friends (${incoming.length})` : 'Friends';
    this.el('rooms').hidden = this.tab !== 0;
    this.el('friends').hidden = this.tab !== 1;
    if (ready) {
      this._renderRooms(s);
      this._renderFriends(s);
      this._renderSearch(s);
    }
    this._renderBanner(s);
  }

  /// Carries input values across re-renders so typed text is not lost.
  _replace(container, html) {
    const keep = {};
    for (const input of container.querySelectorAll('input, select')) {
      keep[input.id] = input.type === 'checkbox' ? input.checked : input.value;
    }
    const focused = document.activeElement?.id;
    if (container._html === html) return;
    container._html = html;
    container.innerHTML = html;
    for (const [id, value] of Object.entries(keep)) {
      const input = container.querySelector(`#${id}`);
      if (!input) continue;
      if (input.type === 'checkbox') input.checked = value;
      else input.value = value;
    }
    if (focused) container.querySelector(`#${focused}`)?.focus();
  }

  _renderRooms(s) {
    const room = s.room;
    let html = '';
    if (room) {
      const me = String(s.id);
      const owner = String(room.owner) === me;
      const invited = s.invited ?? [];
      const waiting = (s.friends ?? []).filter((f) => invited.includes(String(f.id))).map((f) => f.name);
      const members = room.members.map((m) => {
        const tags = [];
        if (String(m.id) === String(room.owner)) tags.push('host');
        if (String(m.id) === me) tags.push('you');
        return `<div class="row"><i class="dot ${String(m.id) === String(room.owner) ? 'host' : ''}"></i><div><b>${escape(m.name)}</b><small>${tags.join(' · ')}</small></div></div>`;
      }).join('');
      const open = Array.from({ length: Math.max(0, room.max - room.members.length) }, () => '<div class="row empty"><i class="dot"></i><div><b>Open slot</b><small>waiting for a player</small></div></div>').join('');
      let state;
      let start = '';
      if (room.playing) state = 'Match in progress…';
      else if (owner) {
        state = waiting.length ? `Waiting for ${escape(waiting.join(', '))} to answer… You can start whenever you like.`
          : room.members.length > 1 ? `${room.members.length} players here. Start when everyone is ready.`
            : `Invite friends from the Friends tab (up to ${room.max} players), or start alone.`;
        start = '<button class="primary" data-action="start">Start match</button>';
      } else state = 'Waiting for the host to start.';
      html = `<div class="box"><h3>YOUR ROOM</h3><h2>${escape(room.name)}</h2>
        <p class="muted">Code ${room.id} · ${room.members.length}/${room.max} players · ${room.public ? 'Public' : 'Private'}</p>
        <div class="list">${members}${open}</div><p class="muted">${state}</p>
        <div class="actions">${start}<button data-action="leave">Leave room</button></div></div>`;
    } else {
      const rooms = (s.rooms ?? []).map((r) => `<div class="row"><div><b>${escape(r.name)}</b><small>Host: ${escape(r.owner_name)} · ${r.members}/${r.max} players</small></div><button data-action="join" data-id="${r.id}" ${r.members >= r.max ? 'disabled' : ''}>Join</button></div>`).join('');
      html = `<div class="box"><h3>CREATE A ROOM</h3><div class="line">
          <input id="room-name" maxlength="20" placeholder="room name (optional)" autocomplete="off">
          <select id="room-size"><option value="2">2 players</option><option value="3">3 players</option><option value="4" selected>4 players</option></select>
          <label><input type="checkbox" id="room-public" checked> Public</label>
          <button class="primary" data-action="create">Create</button></div></div>
        <div class="box"><h3>JOIN WITH A CODE</h3><div class="line">
          <input id="room-code" maxlength="6" placeholder="6-digit room code" inputmode="numeric" autocomplete="off">
          <button data-action="join-code">Join</button></div></div>
        <h3>PUBLIC ROOMS</h3><div class="list">${rooms || '<p class="muted">No public rooms right now. Create one!</p>'}</div>`;
    }
    this._replace(this.el('rooms'), html);
  }

  _renderFriends(s) {
    const invited = s.invited ?? [];
    const room = s.room;
    const mineHas = (id) => !!room && room.members.some((m) => String(m.id) === String(id));
    const incoming = (s.incoming ?? []).map((f) => `<div class="row"><i class="dot host"></i><div><b>${escape(f.name)}</b><small>wants to be your friend</small></div>
      <button class="primary" data-action="accept" data-id="${f.id}">Accept</button><button data-action="remove" data-id="${f.id}">Decline</button></div>`).join('');
    const friends = (s.friends ?? []).map((f) => {
      const inMine = mineHas(f.id);
      let buttons = '';
      if ((f.status === 1 || f.status === 2) && !inMine) {
        buttons += invited.includes(String(f.id))
          ? `<button data-action="invite-cancel" data-id="${f.id}" title="Waiting · tap to cancel">Invited…</button>`
          : `<button class="primary" data-action="invite" data-id="${f.id}">Play</button>`;
      }
      if (f.status === 2 && f.room !== 0 && !(room && room.id === f.room)) buttons += `<button data-action="join" data-id="${f.room}">Join room</button>`;
      buttons += `<button data-action="remove" data-id="${f.id}">Remove</button>`;
      return `<div class="row"><i class="dot s${f.status}"></i><div><b>${escape(f.name)}</b><small>${inMine ? 'in your room' : STATUS_NAMES[f.status] ?? ''}</small></div>${buttons}</div>`;
    }).join('');
    const outgoing = (s.outgoing ?? []).map((f) => `<div class="row"><div><b>${escape(f.name)}</b><small>awaiting reply</small></div><button data-action="remove" data-id="${f.id}">Cancel</button></div>`).join('');
    const online = (s.friends ?? []).filter((f) => f.status !== 0).length;
    const html = `${incoming ? `<h3>FRIEND REQUESTS</h3><div class="list">${incoming}</div>` : ''}
      <h3>${(s.friends ?? []).length ? `FRIENDS · ${s.friends.length} · ${online} online` : 'FRIENDS'}</h3>
      <div class="list">${friends || '<p class="muted">No friends yet. Search for a player by name above.</p>'}</div>
      ${outgoing ? `<h3>SENT REQUESTS</h3><div class="list">${outgoing}</div>` : ''}`;
    this._replace(this.el('friend-lists'), html);
  }

  /// Search results: a button or label next to each player depending on the relationship
  /// (`status`: 0 none, 1 friend, 2 request sent, 3 request received).
  _renderSearch(s) {
    const query = this.el('friend-name').value.trim();
    let html = '';
    if (query.length >= SEARCH_MIN_CHARS) {
      const found = s.search ?? [];
      html = found.map((p) => {
        const name = `<b>${escape(p.name)}</b>`;
        switch (p.status) {
          case 1: return `<div class="row"><i class="dot s1"></i><div>${name}<small>already your friend</small></div></div>`;
          case 2: return `<div class="row"><div>${name}<small>request sent</small></div><button data-action="remove" data-id="${p.id}">Cancel</button></div>`;
          case 3: return `<div class="row"><i class="dot host"></i><div>${name}<small>wants to be your friend</small></div><button class="primary" data-action="accept" data-id="${p.id}">Accept</button></div>`;
          default: return `<div class="row"><div>${name}</div><button class="primary" data-action="add-id" data-id="${p.id}">Add friend</button></div>`;
        }
      }).join('');
      if (!html && this._searchDone) html = `<p class="muted">No players found for "${escape(query)}".</p>`;
    }
    const list = this.el('search-results');
    if (list._html !== html) {
      list._html = html;
      list.innerHTML = html;
    }
  }

  /// Match invite banner: shown at the top both in the menu and in game.
  _renderBanner(s) {
    const invite = (s.invites ?? [])[0];
    const html = invite
      ? `<div class="invite"><div><b>${escape(invite.name)}</b> invites you to a match</div>
          <button class="primary" data-action="invite-accept" data-id="${invite.id}">Play</button>
          <button data-action="invite-decline" data-id="${invite.id}">Decline</button></div>`
      : '';
    if (this.bannerRoot._html !== html) {
      this.bannerRoot._html = html;
      this.bannerRoot.innerHTML = html;
      this.bannerRoot.hidden = !invite;
    }
  }
}
