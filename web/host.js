// The thin layer between the browser and Blood. The game itself (note charts,
// the house band, rules, scoring, artwork, every screen) is in ../src and runs as
// WebAssembly. This file only does what a browser keeps for JavaScript: files,
// audio output, input events, storage, and replaying Blood's drawing list on canvas.
{
const $ = id => document.getElementById(id);
const DETAILS = 7, EDIT = 8, ONLINE = 45, YOUR_NAME = 52, CODE = 53, PASSWORD = 54, RESUME = 62, AGAIN = 65, POST = 36, WORDS = 39, NAME = 72, SEEK = 88; // control ids in ../src
const SCREENS = { menu: 0, play: 1, paused: 2, results: 3, details: 4, edit: 5, room: 6, unlock: 7, title: 8, scores: 9, settings: 10, find: 11, consent: 12, name: 13 }, LEAD = 3;
const calm = matchMedia('(prefers-reduced-motion: reduce)'), coarse = matchMedia('(pointer: coarse)');
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// ---------- Blood ----------
const wasm = new WebAssembly.Module(Uint8Array.from(atob(BLOODY_WASM), ch => ch.charCodeAt(0)));
// Also stringified into the worker, so it must stand alone.
function openBlood(module) {
  const e = new WebAssembly.Instance(module, {}).exports;
  e.__wasm_call_ctors?.();
  const lend = floats => { const p = e.blood_alloc(floats * 4, 16) >>> 0; if (!p) throw Error('out of memory'); return p; };
  // Views go stale when memory grows, so make a fresh one each time.
  return { e, lend, view: (p, n) => new Float32Array(e.memory.buffer, p, n) };
}
const blood = openBlood(wasm), B = blood.e, game = B.bg_new();
const ROOM = 1 << 17, page = blood.lend(ROOM);

const sendDevice = () => B.bg_device(game, calm.matches, coarse.matches);

// Text goes to Blood as UTF-8 and comes back the same way.
function tell(call, text, ...first) {
  const bytes = new TextEncoder().encode(text), p = B.blood_alloc(bytes.length + 1, 16) >>> 0;
  new Uint8Array(B.memory.buffer, p, bytes.length).set(bytes);
  try { return call(game, ...first, p, bytes.length); } finally { B.blood_free(p, bytes.length + 1); }
}
const ask = call => { const n = call(game, page, ROOM * 4); return new TextDecoder().decode(new Uint8Array(B.memory.buffer, page, n)); };

// ---------- saved settings ----------
const read = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
// Blood owns the settings; `set` is this file's copy.
let set;
if (read('bg-settings')) tell(B.bg_menu_restore, JSON.stringify(read('bg-settings')));
const save = () => { set = JSON.parse(ask(B.bg_menu_saved)); write('bg-settings', set); if (audible) playTheme(); };
let audible = false; // once everything below is there
const bests = read('bg-bests', {});
save();

// ---------- song storage (this browser only) ----------
const db = new Promise((ok, no) => { const r = indexedDB.open('bloody-guitars', 1); r.onupgradeneeded = () => r.result.createObjectStore('songs', { keyPath: 'id' }); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
db.catch(() => {});
const store = (kind, fn) => db.then(d => new Promise((ok, no) => { const r = fn(d.transaction('songs', kind).objectStore('songs')); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); }));
// The house band's songs come first of all from Blood, which also plays them.
let songs = JSON.parse(new TextDecoder().decode(new Uint8Array(B.memory.buffer, page, B.bg_house(page, ROOM * 4)))).map((s, i) => ({ ...s, added: 0, house: i }));
const isHouse = s => s.house !== undefined;

// Title and artist from an ID3v2 tag.
function readTag(buf) {
  const v = new DataView(buf), out = {};
  if (v.byteLength < 10 || v.getUint32(0) >>> 8 !== 0x494433) return out;
  const major = v.getUint8(3), syn = p => (v.getUint8(p) & 127) << 21 | (v.getUint8(p + 1) & 127) << 14 | (v.getUint8(p + 2) & 127) << 7 | v.getUint8(p + 3) & 127;
  const old = major === 2, head = old ? 6 : 10, end = Math.min(v.byteLength, 10 + syn(6));
  let p = 10;
  if (!old && v.getUint8(5) & 64) p += major === 4 ? syn(10) : v.getUint32(10) + 4;
  while (p + head < end) {
    const id = String.fromCharCode(...new Uint8Array(buf, p, old ? 3 : 4));
    const size = old ? v.getUint32(p + 2) & 0xffffff : major === 4 ? syn(p + 4) : v.getUint32(p + 4);
    if (!/^[A-Z0-9]+$/.test(id) || size < 1 || p + head + size > end) break;
    const field = { TIT2: 'name', TT2: 'name', TPE1: 'artist', TP1: 'artist' }[id];
    if (field) {
      const enc = ['windows-1252', 'utf-16', 'utf-16be', 'utf-8'][v.getUint8(p + head)] || 'utf-8';
      const text = new TextDecoder(enc).decode(new Uint8Array(buf, p + head + 1, size - 1)).split('\0')[0].trim();
      if (text) out[field] = text;
    }
    p += head + size;
  }
  return out;
}

const NOTICE = { none: 0, skipped: 1, unreadable: 2, unkept: 3, words: 4 }, STAGE = { reading: 0, carving: 1, failed: 4 };
const notice = (kind, names = '') => tell(B.bg_menu_tell, names, NOTICE[kind]);

async function addFiles(files) {
  notice('none');
  let last = null, bare = false; const bad = [];
  for (const file of files) {
    if (/\.zip$/i.test(file.name)) {
      const song = await importSong(file).catch(() => null);
      if (song) { last = song; bare = false; } else bad.push(file.name);
      continue;
    }
    if (!/^audio\//.test(file.type) && !/\.(mp3|wav|ogg|flac|m4a|aac|opus)$/i.test(file.name)) { bad.push(file.name); continue; }
    try {
      const data = await file.arrayBuffer();
      let tag = {}; try { tag = readTag(data); } catch {}
      const id = file.name + ':' + file.size, known = songs.find(s => s.id === id);
      if (known) { last = known; bare = false; continue; } // keep its title, artist and notes
      const song = { id, name: tag.name || file.name.replace(/\.[^.]+$/, ''), artist: tag.artist || '', added: Date.now(), file: new Blob([data], { type: file.type }) };
      songs.push(song); last = song; bare = !tag.name || !tag.artist;
      store('readwrite', s => s.put(song)).catch(() => notice('unkept'));
    } catch { bad.push(file.name); }
  }
  if (bad.length) notice('skipped', bad.join(', '));
  listSongs();
  if (last) choose(last.id);
  if (bare && files.length === 1) askDetails();
}

// Title and artist: asked for by itself when a file doesn't say.
function askDetails() { tell(B.bg_details, JSON.stringify({ name: current.name, artist: current.artist })); show('details'); wanted = NAME; }
function keepDetails() {
  const { name, artist } = JSON.parse(ask(B.bg_details_kept));
  if ((!name || name === current.name) && artist === current.artist) { quit(); return; }
  if (current.key) makeCopy();
  if (name) current.name = name;
  current.artist = artist; changed(current); keepSong(current); quit();
}
// The house band's songs are made afresh each time, so only their notes are kept.
// A copy of one has its number in `band`, and `copy` marks a song whose notes may change in place.
// `chart` holds notes that were changed or came with the song, `carved` those made here.
const keepSong = s => store('readwrite', o => o.put(isHouse(s) ? { id: s.id, carved: s.carved } : s)).catch(() => notice('unkept'));

// ---------- choosing and analysing ----------
let current = null, job = 0, buffer = null;

// Heavy Blood calls run in a worker with its own copy of the module.
function inWorker(work, transfer) {
  return new Promise((ok, no) => {
    const code = `${openBlood}
onmessage = ({ data }) => {
  const { e, lend, view } = openBlood(data.wasm);
  let left, right, samples = data.samples;
  if (!samples) {
    const n = e.bg_demo_length(data.house), l = lend(n), r = lend(n);
    view(l, n).fill(0); view(r, n).fill(0);
    e.bg_demo(data.house, l, n, r, n);
    left = view(l, n).slice(); right = view(r, n).slice(); samples = left.map((v, i) => (v + right[i]) / 2);
  }
  const p = lend(samples.length || 1); view(p, samples.length).set(samples);
  const room = 1 << 20, out = lend(room), n = data.carve ? e.bg_analyse(p, samples.length, data.rate, out, room) : 0;
  postMessage({ left, right, chart: data.carve && view(out, n).slice() });
};`;
    const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' })), w = new Worker(url);
    const end = fn => v => { w.terminate(); URL.revokeObjectURL(url); fn(v); };
    w.onmessage = e => end(ok)(e.data); w.onerror = end(no);
    w.postMessage({ wasm, ...work }, transfer);
  });
}

const heard = made => { const a = new AudioBuffer({ numberOfChannels: 2, length: made.left.length, sampleRate: 44100 }); a.copyToChannel(made.left, 0); a.copyToChannel(made.right, 1); return a; };
// Carving takes a while, so each song is carved once, and again only for a changed game.
let madeBy = 0; const carver = () => madeBy ||= withBytes(new TextEncoder().encode(BLOODY_WASM), B.bg_crc) >>> 0;
const carved = s => s.carved?.by === carver() ? s.carved.chart : null;
// The sound of the last few songs, up to about 160 MB.
const sounds = new Map();
function keepSound(id, audio) {
  sounds.delete(id); sounds.set(id, audio); let size = 0; for (const a of sounds.values()) size += a.length * a.numberOfChannels * 4;
  for (const [old, a] of sounds) { if (size <= 160e6 || sounds.size === 1) break; sounds.delete(old); size -= a.length * a.numberOfChannels * 4; }
}
async function choose(id) {
  const song = songs.find(s => s.id === id) || songs.find(s => s.id === 'demo'), mine = ++job;
  if (sample && sample.key !== song.id) stopSample();
  current = song; tell(B.bg_menu_song, song.id); save();
  buffer = null; listSongs(); B.bg_menu_stage(game, STAGE.reading);
  try {
    let audio, made;
    if (!song.file) {
      audio = sounds.get(song.id);
      if (!audio || !carved(song)) { made = await inWorker({ rate: 44100, house: song.house ?? song.band, carve: !carved(song) }); keepSound(song.id, audio = heard(made)); }
    } else {
      audio = sounds.get(song.id);
      if (!audio) keepSound(song.id, audio = await new OfflineAudioContext(2, 1, 44100).decodeAudioData(await song.file.arrayBuffer()));
      if (mine !== job) return;
      if (!song.chart && !carved(song)) {
        B.bg_menu_stage(game, STAGE.carving);
        const samples = new Float32Array(audio.length), n = audio.numberOfChannels;
        for (let ch = 0; ch < n; ch++) { const d = audio.getChannelData(ch); for (let i = 0; i < d.length; i++) samples[i] += d[i] / n; }
        made = await inWorker({ samples, rate: audio.sampleRate, carve: true }, [samples.buffer]);
      }
    }
    if (made?.chart) { song.carved = { by: carver(), chart: made.chart }; if (songs.includes(song)) keepSong(song); }
    if (mine !== job) return;
    const d = song.chart || carved(song), p = blood.lend(d.length);
    blood.view(p, d.length).set(d); B.bg_load(game, p, d.length); B.blood_free(p, d.length * 4);
    // Without notes there is nothing to play, unless the player took them all out.
    if (song.chart || d[3] || d[4] || d[5] || d[6]) buffer = audio;
  } catch (err) {
    if (mine !== job) return;
    console.error(err);
    if (!song.file) { B.bg_menu_stage(game, STAGE.failed); return; }
    if (screen === 'details') show('menu');
    // Unplayable, so keep it out of the setlist.
    songs = songs.filter(s => s !== song); store('readwrite', s => s.delete(song.id)).catch(() => {});
    notice('unreadable', song.name); choose('demo');
  }
}

// The setlist as Blood shows it: newest first, the house band last.
const row = () => songs.sort((a, b) => b.added - a.added || (a.house ?? 0) - (b.house ?? 0));
// The name of a song's leaderboard on the server: only songs everyone can have, with the notes everyone has.
const boardOf = s => isHouse(s) ? s.id : s.shared || '';
const sameNotes = (a, b) => !!a && a.length === b?.length && a.every((v, i) => v === b[i]);
// The house song that this is, or that this is a copy of with the same notes.
const houseOf = s => isHouse(s) ? s : s.band !== undefined && (!s.chart || sameNotes(s.chart, carved(s))) ? songs.find(o => o.house === s.band) : null;
// The start of a shared song's id, or for another song with the same title, of a mark made from its own.
const tagOf = s => isHouse(s) ? '' : s.shared ? s.shared.slice(0, 6) : songs.some(o => o !== s && o.name === s.name && o.artist === s.artist) ? (withBytes(new TextEncoder().encode(s.id), B.bg_crc) >>> 0).toString(16).padStart(8, '0').slice(0, 6) : '';
function listSongs() {
  const list = row().map(s => { const b = [0, 1, 2, 3].map(i => bests[s.id + ':' + i]); return { name: s.name, artist: s.artist, best: b.map(x => x?.percent ?? -1), top: b.map(x => x?.score ?? -1), fixed: isHouse(s), shared: !!s.shared && !!s.key, known: !!(boardOf(s) || houseOf(s)), tag: tagOf(s) }; });
  tell(B.bg_menu_setlist, JSON.stringify({ songs: list, at: Math.max(0, songs.indexOf(current)) }));
}
function removeSong(s) {
  sounds.delete(s.id);
  songs = songs.filter(o => o !== s); store('readwrite', o => o.delete(s.id)).catch(() => {});
  if (s === current) choose('demo'); else listSongs();
}
$('file').onchange = e => { addFiles([...e.target.files]); e.target.value = ''; };
addEventListener('dragover', e => { e.preventDefault(); B.bg_menu_drop(game, screen === 'menu'); });
addEventListener('dragleave', e => { if (!e.relatedTarget) B.bg_menu_drop(game, false); });
addEventListener('drop', e => { e.preventDefault(); B.bg_menu_drop(game, false); if (screen === 'title' || screen === 'find') show('menu'); if (screen === 'menu') addFiles([...e.dataTransfer.files]); });

// ---------- controls ----------
// Blood draws every screen and says what can be used where. Each control gets
// an invisible native element on top, so clicks, Tab and screen readers work.
const over = $('controls'), said = $('said'), idOf = e => +e.target.closest?.('[data-id]')?.dataset.id || 0;
let seen = -1, wanted = 0; // `wanted` is a control to focus once it is there
function syncControls() {
  const rev = B.bg_controls_rev(game); if (rev === seen) return; seen = rev;
  const { say, items } = JSON.parse(ask(B.bg_controls)), old = new Map([...over.children].map(e => [e.dataset.id, e]));
  if (said.textContent !== say) said.textContent = say;
  let at = over.firstElementChild;
  for (const c of items) {
    const tag = { slider: 'input', field: 'input', heading: 'h1', text: 'p', link: 'a' }[c.role] || 'button';
    let e = old.get(String(c.id)); old.delete(String(c.id));
    if (!e) { e = document.createElement(tag); e.dataset.id = c.id; if (tag === 'input') { e.type = c.role === 'field' ? 'text' : 'range'; e.maxLength = 80; e.autocomplete = 'off'; } if (c.role === 'radio' || c.role === 'checkbox') e.setAttribute('role', c.role); }
    if (tag === 'a') { e.href = c.text; e.target = '_blank'; e.rel = 'noopener'; }
    if (e === at) at = at.nextElementSibling; else over.insertBefore(e, at);
    Object.assign(e.style, { left: c.x + 'px', top: c.y + 'px', width: c.w + 'px', height: c.h + 'px' });
    if (c.role === 'field') { if (e.value !== c.text) e.value = c.text; if (c.id === PASSWORD) e.style.webkitTextSecurity = 'disc'; e.setAttribute('aria-label', c.label); }
    else if (tag === 'input') { e.min = c.low; e.max = c.high; e.step = c.step; if (Math.abs(e.value - c.value) > 1e-4) e.value = c.value; e.setAttribute('aria-label', c.label); }
    else if (e.textContent !== c.label) e.textContent = c.label;
    if (tag === 'button') { e.disabled = c.off; e.tabIndex = c.skip ? -1 : 0; }
    if (e.getAttribute('role')) { e.setAttribute('aria-checked', c.on); if (c.role === 'radio') e.tabIndex = c.on ? 0 : -1; }
    else if (c.role === 'disclosure') e.setAttribute('aria-expanded', c.on);
    else if (c.id >= 100 && c.id % 2 === 0) e.setAttribute('aria-pressed', c.on);
  }
  for (const e of old.values()) e.remove();
  if (wanted) { over.querySelector(`[data-id="${wanted}"]`)?.focus(); B.bg_seek(game, wanted); wanted = 0; }
}
function act(what) {
  const song = row()[what & 0xffff];
  [, () => $('file').click(), startRound, save, () => pick(song), () => removeSong(song), pause, resume, quit, goRage, askDetails, openEditor, exportSong, listen, afresh, keepDetails,
    shareSong, openRoom, unshare, () => enter(true), () => enter(false), join, sendNow, copyInvite, null, leaveRoom, null, unlock, useInRoom,
    openScores, loadBoard, postScore, () => show('title'), () => openBox('settings'), back, takeScore, openFind, () => fetchFound(what & 0xffff), agree, refuse, () => hear(what & 0xffff), () => startRound()][what >>> 16]?.();
}
over.onclick = e => { const id = idOf(e); if (drag?.moved) { e.preventDefault(); return; } if (!id || e.target.type === 'text') return; act(B.bg_use(game, id)); if (screen === 'edit' && e.detail) e.target.blur(); };
over.oninput = e => {
  if (e.target.type === 'text') { tell(B.bg_field, e.target.value, idOf(e)); if (idOf(e) === YOUR_NAME) save(); if (idOf(e) === WORDS) search(e.target.value, 250); }
  else if (idOf(e) === SEEK) { stopListening(); B.bg_edit_seek(game, +e.target.value); }
  else { B.bg_menu_slide(game, idOf(e), +e.target.value); save(); }
};
over.onkeydown = e => {
  if (e.target.type === 'text' && e.code === 'Enter' && !e.isComposing) { e.preventDefault(); if (idOf(e) === YOUR_NAME && (screen === 'menu' || screen === 'settings')) { e.target.blur(); return; } over.querySelector(`[data-id="${{ [YOUR_NAME]: { scores: POST, name: 67 }[screen] || 55, [WORDS]: WORDS, [CODE]: 57, [PASSWORD]: 79 }[idOf(e)] || 74}"]`)?.click(); return; }
  const up = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: 0, ArrowUp: 0 }[e.code];
  if (up === undefined || e.target.getAttribute('role') !== 'radio') return;
  e.preventDefault(); const next = B.bg_menu_turn(game, idOf(e), up); if (screen === 'scores') loadBoard(); else if (screen !== 'edit') save(); syncControls(); over.querySelector(`[data-id="${next}"]`)?.focus();
};
over.onpointerover = e => B.bg_hover(game, e.pointerType === 'mouse' ? idOf(e) : 0);
over.onpointerleave = () => B.bg_hover(game, 0);
over.addEventListener('focusin', e => B.bg_focus(game, e.target.matches(':focus-visible') ? idOf(e) : 0));
over.addEventListener('focusout', () => B.bg_focus(game, 0));
over.addEventListener('wheel', e => { if (!e.ctrlKey) B.bg_scroll(game, e.clientY, e.deltaY * (e.deltaMode ? 25 : 1)); }, { passive: true });
// Drag to scroll by touch. A drag is not a click.
let drag = null;
over.addEventListener('pointerdown', e => { drag = e.pointerType === 'mouse' || e.target.type === 'range' || e.target.type === 'text' ? null : { id: e.pointerId, from: e.clientY, y: e.clientY, t: e.timeStamp, speed: 0, moved: false }; });
over.addEventListener('pointermove', e => {
  if (e.pointerId !== drag?.id || drag.done || !drag.moved && Math.abs(e.clientY - drag.from) < 8) return;
  const by = drag.y - e.clientY; B.bg_scroll(game, drag.from, by);
  drag.speed = by / Math.max(1, e.timeStamp - drag.t) * 1000; drag.moved = true; drag.y = e.clientY; drag.t = e.timeStamp;
});
addEventListener('pointerup', e => { if (e.pointerId !== drag?.id) return; if (drag.moved && e.timeStamp - drag.t < 60) B.bg_fling(game, clamp(drag.speed, -3000, 3000)); drag.done = true; });

// Blood lays out its own text, so it needs the width of each letter.
function sendLetters() {
  const k = document.createElement('canvas').getContext('2d'), all = [];
  for (const weight of [500, 700]) { k.font = `${weight} 100px ${SANS}`; for (const ch of [...Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)), '×', '·', '…']) all.push(k.measureText(ch).width / 100); }
  const p = blood.lend(all.length); blood.view(p, all.length).set(all); B.bg_menu_letters(game, p, all.length); B.blood_free(p, all.length * 4);
}

// ---------- audio and clock ----------
let ac = null, musicGain, muffle, source = null, startAt = 0, drift = 0;
function openAudio() {
  if (ac) return;
  ac = new AudioContext({ latencyHint: 'interactive' });
  musicGain = ac.createGain(); muffle = ac.createBiquadFilter(); muffle.frequency.value = 20000;
  muffle.connect(musicGain).connect(ac.destination);
}
// The audio clock moves in steps, so follow it with the smooth page clock.
function syncClock(hard) {
  const d = ac.currentTime - performance.now() / 1000;
  drift = hard || Math.abs(d - drift) > 0.06 ? d : drift + (d - drift) * 0.05;
}
const songTime = ms => ms / 1000 + drift - startAt - (ac.outputLatency || ac.baseLatency || 0) - set.offset / 1000;
function clunk(pitch = 95) {
  if (!set.effects) return;
  const t = ac.currentTime, o = ac.createOscillator(), g = ac.createGain();
  o.type = 'square'; o.frequency.setValueAtTime(pitch + Math.random() * pitch / 2, t); o.frequency.exponentialRampToValueAtTime(pitch / 2, t + 0.07);
  g.gain.setValueAtTime(set.effects * 0.22, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.09);
  o.connect(g).connect(ac.destination); o.start(t); o.stop(t + 0.1);
}
function dull() { // a miss briefly buries the band
  const t = ac.currentTime, f = muffle.frequency;
  f.cancelScheduledValues(t); f.setTargetAtTime(500, t, 0.01); f.setTargetAtTime(20000, t + 0.22, 0.08);
}

// ---------- the round ----------
let screen = 'title', live = false, ended = false, resuming = 0;
// `home` is the menu to go back to; `behind` is the screen a box was opened from.
let home = 'title', behind = 'title';
function show(name) { screen = name; if (name === 'title' || name === 'menu') home = name; document.body.dataset.screen = name; layout(); playTheme(); }
function openBox(name) { behind = screen; document.activeElement?.blur(); show(name); }
function back() { const from = screen; show(behind); wanted = behind === 'results' ? AGAIN : { scores: 25, settings: 26, find: 27, name: 2 }[from]; }

// ---------- music in the menus ----------
const THEME = 'basement', QUIET = ['title', 'menu', 'details', 'scores', 'settings', 'find', 'consent', 'name'];
let theme = null, themeAudio = null, touched = false;
// Browsers allow sound only once the page has been used.
for (const type of ['pointerup', 'keydown']) addEventListener(type, () => { if (!touched) { touched = true; playTheme(); } }, true);
function playTheme() {
  if (sample && (screen === 'title' || !QUIET.includes(screen) || live || document.hidden)) { stopSample(); return; }
  if (sample?.gain) sample.gain.gain.setTargetAtTime(set.music, ac.currentTime, 0.1);
  const on = touched && !sample && set.theme && set.music > 0 && QUIET.includes(screen) && behind !== 'results' && !live && !document.hidden;
  if (!on) { if (theme) { const { from, gain } = theme, t = ac.currentTime; gain.gain.cancelScheduledValues(t); gain.gain.setTargetAtTime(0, t, 0.12); from.stop(t + 0.8); theme = null; } return; }
  openAudio(); if (ac.state !== 'running') ac.resume();
  if (theme) { theme.gain.gain.setTargetAtTime(set.music * 0.5, ac.currentTime, 0.1); return; }
  if (!themeAudio) { themeAudio = inWorker({ rate: 44100, house: houseSong(THEME).house }).then(heard); themeAudio.then(a => { themeAudio = a; playTheme(); }, () => {}); return; }
  if (themeAudio instanceof Promise) return;
  const from = ac.createBufferSource(), gain = ac.createGain(); from.buffer = themeAudio; from.loop = true;
  gain.gain.setValueAtTime(0, ac.currentTime); gain.gain.setTargetAtTime(set.music * 0.5, ac.currentTime, 0.5);
  from.connect(gain).connect(ac.destination); from.start(); theme = { from, gain };
}

// ---------- listening while exploring ----------
// A click on a song plays it, and another click stops it. `key` says which song;
// without `from`, it is still being made ready.
let sample = null;
function showSample() { B.bg_menu_sounding(game, !!sample?.from && sample.key === current?.id); if (screen === 'find') showFound(foundNote); }
function stopSample() {
  const was = sample; if (!was) return; sample = null;
  if (was.from) { const t = ac.currentTime; was.from.onended = null; was.gain.gain.setTargetAtTime(0, t, 0.05); was.from.stop(t + 0.4); }
  showSample(); playTheme();
}
function startSample(audio) {
  openAudio(); ac.resume(); const from = ac.createBufferSource(), gain = ac.createGain(), mine = sample;
  from.buffer = audio; gain.gain.value = set.music; from.connect(gain).connect(ac.destination); from.start();
  Object.assign(mine, { from, gain }); from.onended = () => { if (sample === mine) { sample = null; showSample(); playTheme(); } };
  showSample();
}
async function pick(song) {
  if (sample?.key === song.id) { stopSample(); return; }
  stopSample(); const mine = sample = { key: song.id }; playTheme();
  if (song !== current || !buffer) await choose(song.id);
  if (sample !== mine) return;
  if (current === song && buffer) startSample(buffer); else stopSample();
}

// With others, the round begins after `wait` seconds, for everyone at once.
function startRound(wait) {
  const online = wait !== undefined;
  if (!buffer) return;
  if (!online && !set.name.trim()) { note(''); openBox('name'); wanted = YOUR_NAME; return; }
  openAudio(); ac.resume(); stopSource(); document.activeElement?.blur();
  sendDevice(); B.bg_net_begin(game, online); B.bg_start(game); together = online;
  live = true; ended = false; resuming = 0; pending = null; behind = 'menu';
  source = ac.createBufferSource(); source.buffer = buffer; source.connect(muffle);
  musicGain.gain.cancelScheduledValues(0); musicGain.gain.value = set.music;
  muffle.frequency.cancelScheduledValues(0); muffle.frequency.value = 20000;
  startAt = ac.currentTime + LEAD + (wait || 0); source.start(startAt); syncClock(true);
  B.bg_tick(game, songTime(performance.now()));
  show('play');
}
function stopSource() { if (source) { try { source.stop(); } catch {} source.disconnect(); source = null; } }
// A round with others can't stop: its pause box lies over a song that goes on.
let together = false;
function pause() { if (screen !== 'play' || ended) return; resuming = 0; if (!together) ac.suspend(); show('paused'); wanted = RESUME; }
function resume() { if (screen !== 'paused') return; document.activeElement?.blur(); for (let l = 0; l < 5; l++) B.bg_release(game, l); show('play'); if (!together) resuming = performance.now() + 1500; }
function quit() {
  if (together && live && (screen === 'play' || screen === 'paused')) { B.bg_net_quit(game); sendNow(); stopSource(); live = false; B.bg_quit(game); openRoom(); return; }
  const from = screen; stopListening(); keepNotes(); stopSource(); ac?.resume(); live = false; B.bg_quit(game); behind = 'menu'; show(from === 'room' || from === 'unlock' ? home : 'menu'); listSongs(); wanted = { details: DETAILS, edit: EDIT, room: ONLINE, unlock: ONLINE }[from] || 0; 
  if (copied && screen === 'menu') words(`Your changes are in a copy${tagOf(copied) && ', #' + tagOf(copied)}. The original is as it was.`); copied = null; }

// Blood decides what happened; this makes it audible.
function react() {
  const e = B.bg_events(game);
  if (e & 1) clunk();
  if (e & 2) dull();
  if (e & 4) {
    ended = true; const t = ac.currentTime, mine = source;
    source.playbackRate.setTargetAtTime(0.2, t, 0.5); musicGain.gain.setTargetAtTime(0, t + 0.4, 0.4);
    setTimeout(() => { if (live && source === mine) finish(); }, 1700);
  }
  if (e & 8) { ended = true; finish(); }
}

function finish() {
  stopSource(); const best = ask(B.bg_finish);
  if (best) { const made = JSON.parse(best); if (made.best) { bests[current.id + ':' + made.level] = { score: made.score, percent: made.percent }; write('bg-bests', bests); } noteScore(made); }
  show('results'); wanted = AGAIN;
}

// ---------- leaderboards ----------
// Every score stays on this device. One goes to the server only when the player posts it.
const scores = read('bg-scores', {});
let pending = null, asked = 0;
function dropScores(song, level) { const k = song.id + ':' + level; delete bests[k]; delete scores[k]; write('bg-bests', bests); write('bg-scores', scores); }
function noteScore({ level, score, percent, streak, nofail }) {
  const k = current.id + ':' + level, list = scores[k] || [], mine = { name: set.name.trim() || 'You', score, percent, at: Date.now() };
  scores[k] = [...list, mine].sort((a, b) => b.score - a.score).slice(0, 10); write('bg-scores', scores);
  pending = { id: current.id, board: boardOf(current), level, score, percent, streak, nofail, at: mine.at };
}
// A secret that lets the server know this player again.
function player() { let key = read('bg-player', ''); if (!key) { key = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join(''); write('bg-player', key); } return key; }
function openScores() {
  const song = current || songs[0], level = pending && pending.id === song.id ? pending.level : set.level;
  tell(B.bg_board, '{"rows":[]}'); B.bg_board_open(game, Math.max(0, row().indexOf(song)), level, !!served); openBox('scores'); loadBoard();
}
async function loadBoard(method = 'GET') {
  const mine = ++asked, n = B.bg_board_at(game), song = row()[n & 0xffff], level = n >>> 16 & 3, all = !!(n >>> 20); if (!song) return;
  const news = { rows: [], note: '', offer: 0 }, done = () => { if (mine === asked) tell(B.bg_board, JSON.stringify(news)); };
  const fresh = pending && pending.id === song.id && pending.level === level ? pending : null;
  if (!all) {
    const k = song.id + ':' + level, list = [...scores[k] || []], best = bests[k];
    if (best && !(list[0]?.score >= best.score)) list.unshift({ name: set.name.trim() || 'You', ...best }); // from before there were leaderboards
    news.rows = list.slice(0, 10).map((s, i) => ({ place: i + 1, name: s.name, score: s.score, percent: s.percent, you: !!fresh && s.at === fresh.at }));
    if (!list.length) news.note = 'No scores yet.';
    done(); return;
  }
  const board = boardOf(song);
  if (!board) { news.note = houseOf(song) ? 'These are the notes of the house song. Play that one for the leaderboard.' : 'Share this song publicly to give it a leaderboard for everyone.'; done(); return; }
  if (method === 'GET') { news.note = 'Loading…'; done(); news.note = ''; }
  const body = method === 'POST' ? JSON.stringify({ name: set.name, score: fresh.score, percent: fresh.percent, streak: fresh.streak }) : undefined;
  const answer = await fetch(`/api/scores/${board}/${level}`, { method, headers: { 'X-Player': player(), ...body && { 'Content-Type': 'application/json' } }, body, signal: AbortSignal.timeout(8000) }).catch(() => null);
  const got = answer?.ok ? await answer.json().catch(() => null) : null;
  if (!got) news.note = answer?.status === 404 ? 'This song is no longer shared.' : answer?.status === 400 ? 'The server did not take that score.' : 'Could not reach the server. Try again.';
  else {
    news.rows = got.rows;
    if (method === 'POST') pending = null;
    if (!got.rows.length) news.note = 'No scores yet.';
  }
  if (fresh && pending && fresh.board === board && answer?.status !== 404) {
    if (fresh.nofail) news.note = 'Scores with No fail on stay on this device.';
    else if (!(got?.rows.find(r => r.you)?.score >= fresh.score)) news.offer = fresh.score;
  }
  done();
}
const postScore = () => { if (pending) loadBoard('POST'); }, takeScore = () => loadBoard('DELETE');

// ---------- finding shared songs ----------
let found = [], looking = 0, lookTimer = 0, foundNote = '';
const showFound = note => { foundNote = note; tell(B.bg_found, JSON.stringify({ songs: found.map(s => ({ name: s.name, artist: s.artist, tag: s.id.slice(0, 6), have: songs.some(o => o.shared === s.id), sounding: sample?.key === 'found:' + s.id && !!sample.from })), note })); };
function openFind() { openBox('find'); wanted = WORDS; showFound(''); search(over.querySelector(`[data-id="${WORDS}"]`)?.value ?? lastWords, 0); }
let lastWords = '';
function search(words, after) {
  lastWords = words; clearTimeout(lookTimer); const mine = ++looking;
  lookTimer = setTimeout(async () => {
    const answer = await fetch('/api/songs?q=' + encodeURIComponent(words), { signal: AbortSignal.timeout(8000) }).catch(() => null), got = answer?.ok ? await answer.json().catch(() => null) : null;
    if (mine !== looking) return;
    found = got?.songs || [];
    showFound(!got ? 'Could not reach the server. Try again.' : found.length ? words.trim() ? '' : 'The newest first.' : words.trim() ? 'Nothing found.' : 'Nobody has shared a song yet.');
  }, after);
}
async function fetchFound(i) {
  const it = found[i]; if (!it) return;
  const mine = ++looking; showFound('Fetching the song…');
  try { const song = await fetchSong(it.id); if (mine !== looking || screen !== 'find') { listSongs(); return; } notice('none'); if (sample?.key === 'found:' + it.id) sample.key = song.id; show('menu'); await choose(song.id); showSample(); }
  catch (err) { if (mine === looking) showFound(err.message); }
}

// Listen to a song that was found, without adding it.
async function hear(i) {
  const it = found[i]; if (!it) return; const key = 'found:' + it.id;
  if (sample?.key === key) { stopSample(); return; }
  stopSample(); const mine = sample = { key }; playTheme(); showFound('Fetching the song…');
  try {
    const song = songs.find(s => s.shared === it.id) || await loadShared(it.id); if (sample !== mine) return;
    openAudio(); const audio = await ac.decodeAudioData(await song.file.arrayBuffer()); if (sample !== mine) return;
    foundNote = ''; startSample(audio);
  } catch (err) { if (sample === mine) { stopSample(); showFound(err instanceof DOMException ? 'This browser cannot play that song.' : err.message); } }
}

// ---------- the notes editor ----------
let listening = false, keepAt = 0;
function openEditor() {
  if (!buffer) return;
  document.activeElement?.blur(); B.bg_edit_open(game); show('edit'); }
function listen() {
  if (listening) { stopListening(); return; }
  openAudio(); ac.resume(); stopSource();
  let at = B.bg_edit_at(game); if (at > buffer.duration - 0.1) at = 0;
  B.bg_edit_seek(game, at); B.bg_edit_run(game, true); listening = true;
  source = ac.createBufferSource(); source.buffer = buffer; source.connect(muffle);
  musicGain.gain.cancelScheduledValues(0); musicGain.gain.value = set.music;
  muffle.frequency.cancelScheduledValues(0); muffle.frequency.value = 20000;
  startAt = ac.currentTime + 0.05 - at; source.start(ac.currentTime + 0.05, at); syncClock(true);
}
function stopListening() { if (!listening) return; listening = false; stopSource(); B.bg_edit_run(game, false); }
// An original keeps its notes, and so does a song that is public: changes go into a copy.
const inPlace = s => !!s.copy && !s.shared;
let copied = null;
function copyOf(from) {
  const { house, shared, key, ...rest } = from, song = { ...rest, id: `copy:${Date.now()}:${from.id}`, added: Date.now(), copy: true };
  if (house !== undefined) song.band = house;
  songs.push(song); return song;
}
function makeCopy() {
  const from = current; current = copied = copyOf(from); if (sample?.key === from.id) sample.key = current.id;
  if (buffer) keepSound(current.id, buffer); tell(B.bg_menu_song, current.id); save(); listSongs();
}
// Blood changes the notes; store them, and drop the best scores they were made on.
function keepNotes() {
  const levels = B.bg_edit_touched(game); if (!levels) return;
  let n = B.bg_chart(game, 0, 0); const p = blood.lend(n); n = B.bg_chart(game, p, n);
  const chart = blood.view(p, n).slice(); B.blood_free(p, n * 4);
  if (!inPlace(current)) { if (sameNotes(chart, current.chart || carved(current))) return; makeCopy(); }
  current.chart = chart;
  for (let l = 0; l < 4; l++) if (levels >> l & 1) dropScores(current, l); changed(current); keepSong(current);
}
async function afresh() {
  stopListening(); B.bg_edit_touched(game); if (current.chart && !inPlace(current)) makeCopy();
  const song = current, at = B.bg_edit_at(game);
  if (inPlace(song)) { delete song.chart; changed(song); for (let l = 0; l < 4; l++) dropScores(song, l); keepSong(song); }
  await choose(song.id);
  if (current === song && buffer && screen === 'edit') { B.bg_edit_open(game); B.bg_edit_seek(game, at); }
}
function editFrame(ms) {
  if (listening && ac.state === 'running') {
    syncClock(); const t = songTime(performance.now());
    if (t >= buffer.duration) stopListening(); else if (t > B.bg_edit_at(game) && B.bg_edit_follow(game, t)) clunk(700);
  }
  if (ms > keepAt) { keepAt = ms + 500; keepNotes(); }
}
const EDIT_KEYS = { ArrowUp: 5, ArrowRight: 5, ArrowDown: 6, ArrowLeft: 6, PageUp: 7, PageDown: 8, Home: 9, End: 10, BracketRight: 11, BracketLeft: 12, Equal: 15, NumpadAdd: 15, Minus: 16, NumpadSubtract: 16 };
function editKey(e) {
  if (e.defaultPrevented || e.altKey) return;
  if (e.ctrlKey || e.metaKey) {
    const key = e.key.toLowerCase(), undo = key === 'z' && !e.shiftKey, redo = key === 'y' || key === 'z' && e.shiftKey;
    if (undo || redo) { e.preventDefault(); B.bg_edit_key(game, undo ? 13 : 14); }
    return;
  }
  const digit = /^(?:Digit|Numpad)([1-5])$/.exec(e.code), lane = digit ? digit[1] - 1 : set.keys[set.mode].indexOf(e.code), key = EDIT_KEYS[e.code];
  if (e.code === 'Space' && e.target.tagName !== 'BUTTON') { e.preventDefault(); if (!e.repeat) listen(); }
  else if (e.code === 'Delete' || e.code === 'Backspace') { e.preventDefault(); stopListening(); B.bg_edit_key(game, 22); }
  else if (lane >= 0) { if (e.repeat || !buffer) return; if (e.shiftKey) stopListening(); B.bg_edit_key(game, e.shiftKey ? 17 + lane : lane); }
  else if (key && !(e.target.type === 'range' && key < 11)) { e.preventDefault(); if (key < 11) stopListening(); B.bg_edit_key(game, key); }
}
addEventListener('wheel', e => { if (screen === 'edit' && !e.ctrlKey) { stopListening(); B.bg_edit_scroll(game, e.deltaY * (e.deltaMode ? 25 : 1)); } }, { passive: true });
addEventListener('pagehide', () => keepNotes());

// ---------- export and import ----------
function wav(audio) { // 16-bit stereo, for the song that has no file
  const n = audio.length, v = new DataView(new ArrayBuffer(44 + n * 4)), l = audio.getChannelData(0), r = audio.getChannelData(1);
  [[0, 0x52494646], [8, 0x57415645], [12, 0x666d7420], [36, 0x64617461]].forEach(([at, word]) => v.setUint32(at, word));
  v.setUint32(4, 36 + n * 4, true); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true);
  v.setUint32(24, audio.sampleRate, true); v.setUint32(28, audio.sampleRate * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true); v.setUint32(40, n * 4, true);
  for (let i = 0; i < n; i++) { v.setInt16(44 + i * 4, clamp(l[i], -1, 1) * 32767, true); v.setInt16(46 + i * 4, clamp(r[i], -1, 1) * 32767, true); }
  return v.buffer;
}
function withBytes(bytes, use) { const p = B.blood_alloc(bytes.length + 1, 16) >>> 0; if (!p) throw Error('out of memory'); new Uint8Array(B.memory.buffer, p, bytes.length).set(bytes); try { return use(p, bytes.length); } finally { B.blood_free(p, bytes.length + 1); } }
const extension = song => song.ext ? song.ext : song.file ? /\.(mp3|wav|ogg|flac|m4a|aac|opus)(?=:\d+$)/i.exec(song.id)?.[1].toLowerCase() || 'mp3' : 'wav';
async function exportSong() {
  const song = current, audio = new Uint8Array(song.file ? await song.file.arrayBuffer() : wav(buffer)); if (song !== current) return;
  const facts = new TextEncoder().encode(JSON.stringify({ name: song.name, artist: song.artist, audio: 'song.' + extension(song), size: audio.length, crc: withBytes(audio, B.bg_crc) >>> 0 }));
  const part = after => withBytes(facts, (f, fn) => { const n = B.bg_export(game, after, f, fn, 0, 0), p = B.blood_alloc(n, 16) >>> 0; B.bg_export(game, after, f, fn, p, n); const out = new Uint8Array(B.memory.buffer, p, n).slice(); B.blood_free(p, n); return out; });
  const url = URL.createObjectURL(new Blob([part(0), audio, part(1)], { type: 'application/zip' })), a = document.createElement('a');
  a.href = url; a.download = withBytes(facts, (f, fn) => { const n = B.bg_export_name(f, fn, page, ROOM * 4); return new TextDecoder().decode(new Uint8Array(B.memory.buffer, page, n)); }) + '.zip'; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// Read an exported song into the setlist.
async function importSong(file) {
  const zip = new Uint8Array(await file.arrayBuffer());
  const found = withBytes(zip, (z, zn) => {
    const n = B.bg_import(z, zn, 0, 0); if (!n) return null;
    const p = B.blood_alloc(n, 16) >>> 0; if (!p) throw Error('out of memory');
    B.bg_import(z, zn, p, n); const out = new Uint8Array(B.memory.buffer, p, n).slice(); B.blood_free(p, n); return out;
  });
  if (!found) return null;
  const end = found.indexOf(10), about = JSON.parse(new TextDecoder().decode(found.subarray(0, end))), chart = new Float32Array(found.slice(end + 1).buffer);
  let audio = zip.slice(about.at, about.at + about.packed);
  if (about.squeezed) audio = withBytes(audio, (a, an) => { const p = B.blood_alloc(about.size + 1, 16) >>> 0; if (!p) throw Error('out of memory'); const good = B.bg_inflate(a, an, p, about.size), out = good && new Uint8Array(B.memory.buffer, p, about.size).slice(); B.blood_free(p, about.size + 1); return out; });
  if (!audio) return null;
  // The very same song may be here already. If it was changed since, keep both.
  const mark = `import:${withBytes(audio, B.bg_crc) >>> 0}:${audio.length}:`, same = songs.find(s => s.id.startsWith(mark) && s.name === about.name && s.artist === about.artist && s.chart?.length === chart.length && s.chart.every((v, i) => v === chart[i]));
  if (same) return same;
  const song = { id: mark + Date.now(), name: about.name || file.name.replace(/\.zip$/i, ''), artist: about.artist, added: Date.now(), ext: about.ext, chart, file: new Blob([audio]) };
  songs.push(song); keepSong(song); return song;
}

// ---------- sharing and playing with others ----------
// Only with the server in ../server. Blood shows the room and says what to send.
let served = false, room = null, seat = '', asking = false, askTimer = 0, roomSong = '', afterUnlock = null;
const note = text => tell(B.bg_net_note, text), words = text => tell(B.bg_menu_tell, text, NOTICE.words);
// A song that was changed is no longer the one that was shared.
function changed(song) { delete song.shared; delete song.key; if (agreed === song) agreed = null; }
const WHY = { 'no room': 'There is no room with that code.', full: 'That room is full.', playing: 'That room is in the middle of a round. Try again when it ends.', busy: 'The server is full. Try again later.' };

// The file for one song: a mark, a line of JSON, its notes, the audio.
async function songFile(song) {
  const chart = song.chart || (() => { const n = B.bg_chart(game, 0, 0), p = blood.lend(n); B.bg_chart(game, p, n); const c = blood.view(p, n).slice(); B.blood_free(p, n * 4); return c; })();
  const audio = song.file ? await song.file.arrayBuffer() : wav(buffer);
  return new Blob(['BLOODY1\n' + JSON.stringify({ v: 1, name: song.name, artist: song.artist, ext: extension(song), chart: chart.byteLength }) + '\n', chart, audio]);
}
// Give the server the chosen song. Resolves to its id, or nothing if that failed; `say` tells the player why.
async function upload(song, say) {
  if (song.shared) return song.shared;
  if (song !== current || !buffer) return;
  if (agreed !== song) throw 'consent';
  const body = await songFile(song);
  if (body.size > served.most * 1048576) { say(`This song is too big for the server, which takes up to ${served.most} MB.`); return; }
  say('Uploading…');
  const answer = await fetch('/api/songs', { method: 'POST', headers: { 'X-Password': [...new TextEncoder().encode(sessionStorage.getItem('bg-password') || '')].map(b => b.toString(16).padStart(2, '0')).join('') }, body }).catch(() => null);
  if (answer?.status === 403) { say(''); throw 'password'; }
  if (!answer?.ok) { say(answer?.status === 507 ? 'The server has no room for more songs.' : 'Could not upload the song. Try again.'); return; }
  const { id, key } = await answer.json(); song.shared = id; if (key) song.key = key;
  keepSong(song); say(''); listSongs(); return id;
}
// Do something that uploads; if the server wants its password first, ask and then do it again.
async function uploading(work) { try { await work(); } catch (err) { if (err === 'consent') { afterUnlock = work; show('consent'); wanted = 69; return; } if (err !== 'password') throw err; afterUnlock = work; note(sessionStorage.getItem('bg-password') ? 'That is not the password.' : ''); show('unlock'); wanted = PASSWORD; } }
// Before a song goes public, its owner agrees to what that means. Asked again for each song.
let agreed = null;
function agree() { agreed = current; const work = afterUnlock; afterUnlock = null; show(room ? 'room' : 'menu'); if (work) uploading(work); }
function refuse() { afterUnlock = null; if (room) { show('room'); note('Your song was not shared. Choose another one for the room.'); } else quit(); }
function unlock() { sessionStorage.setItem('bg-password', over.querySelector(`[data-id="${PASSWORD}"]`)?.value || ''); const work = afterUnlock; afterUnlock = null; note(''); show(room ? 'room' : 'menu'); if (work) uploading(work); }
async function copy(link, say) { try { await navigator.clipboard.writeText(link); say('Link copied: ' + link); } catch { say(link); } }
const shareSong = () => uploading(async () => { if (await upload(current, words)) words('Anyone can now find and play this song.'); });
async function unshare() {
  const song = current, answer = await fetch('/api/songs/' + song.shared, { method: 'DELETE', headers: { 'X-Key': song.key } }).catch(() => null);
  if (!answer?.ok && answer?.status !== 404) { words('Could not reach the server. Try again.'); return; }
  changed(song); keepSong(song); listSongs(); words('Nobody can find the song any more. People who already have it keep it.');
}

// Get a shared song from the server. The last one is kept, to listen first and add after.
let lastLoaded = null;
async function loadShared(id) {
  if (lastLoaded?.shared === id) return lastLoaded;
  const answer = await fetch('/api/songs/' + id).catch(() => null); if (!answer?.ok) throw Error(answer?.status === 404 ? 'That song is no longer shared.' : 'Could not fetch the song.');
  const all = new Uint8Array(await answer.arrayBuffer()), end = all.indexOf(10, 8), about = JSON.parse(new TextDecoder().decode(all.subarray(8, end)));
  const chart = new Float32Array(all.slice(end + 1, end + 1 + about.chart).buffer), p = blood.lend(chart.length); blood.view(p, chart.length).set(chart);
  const sound = B.bg_chart_ok(p, chart.length); B.blood_free(p, chart.length * 4); if (!sound) throw Error('That song is damaged.');
  return lastLoaded = { id: `shared:${id}:${Date.now()}`, name: String(about.name).slice(0, 120), artist: String(about.artist).slice(0, 120), added: Date.now(), ext: about.ext, chart, shared: id, file: new Blob([all.subarray(end + 1 + about.chart)]) };
}
// Put a shared song into the setlist, unless it is there already.
async function fetchSong(id) {
  const have = () => songs.find(s => s.shared === id); if (have()) return have();
  const got = await loadShared(id); if (have()) return have();
  const song = { ...got, id: `shared:${id}:${Date.now()}`, added: Date.now() };
  songs.push(song); keepSong(song); return song;
}

const houseSong = id => songs.find(s => isHouse(s) && s.id === id);
const isRoomSong = () => room && (houseSong(room.song) ? current?.id === room.song : !!room.song && current?.shared === room.song);
// Get the room's song ready, whatever was chosen here meanwhile.
async function readySong() {
  const id = room?.song; if (!id || isRoomSong() || roomSong === id) return;
  roomSong = id;
  try { const song = houseSong(id) || await fetchSong(id); if (room?.song === id && (screen === 'room' || screen === 'results')) await choose(song.id); }
  catch (err) { note(err.message); await new Promise(r => setTimeout(r, 4000)); }
  if (roomSong === id) roomSong = '';
}
function openRoom() { if (current) keepNotes(); show('room'); if (room) readySong(); else wanted = set.name.trim() ? 55 : YOUR_NAME; }
async function call(path, body) { return fetch('/api/rooms' + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body), signal: AbortSignal.timeout(8000) }); }
async function sit(path, body) {
  openAudio(); ac.resume(); // while a press allows it
  const answer = await call(path, { name: set.name, ...body }).catch(() => null);
  if (!answer?.ok) { note(answer ? WHY[(await answer.json().catch(() => ({}))).error] || 'The server did not understand.' : 'Could not reach the server.'); return false; }
  settle(await answer.text()); return true;
}
async function enter(duel) { if (await sit('', { duel })) useInRoom(); }
const join = () => sit('/' + (over.querySelector(`[data-id="${CODE}"]`)?.value || '').toUpperCase().replace(/[^A-Z]/g, ''), {});
// The host's song and level for the room.
const useInRoom = () => uploading(async () => {
  if (screen !== 'room') show('room');
  const song = current, id = houseOf(song)?.id || await upload(song, note);
  if (id) { tell(B.bg_net_offer, JSON.stringify({ song: id, title: song.name, artist: song.artist })); sendNow(); }
});
function settle(text) {
  room = JSON.parse(text); if (room.seat) seat = room.seat;
  sessionStorage.setItem('bg-room', JSON.stringify({ code: room.code, seat }));
  const begins = tell(B.bg_net_hear, text);
  if (screen === 'room') readySong();
  if (begins && buffer && isRoomSong()) { stopListening(); keepNotes(); startRound(room.starts_in / 1000); }
  else if (begins) { B.bg_net_begin(game, 1); B.bg_net_quit(game); }
  if (screen === 'play' || screen === 'paused') react();
  clearTimeout(askTimer); askTimer = setTimeout(sendNow, room.playing ? 300 : 900);
}
async function sendNow() {
  if (!room) return;
  if (asking) { clearTimeout(askTimer); askTimer = setTimeout(sendNow, 80); return; }
  asking = true; clearTimeout(askTimer);
  if (screen === 'room') { openAudio(); ac.resume(); }
  B.bg_net_loaded(game, !!buffer && isRoomSong());
  const code = room.code, answer = await call('/' + code, ask(B.bg_net_say)).catch(() => null), text = answer?.ok ? await answer.text().catch(() => '') : '';
  asking = false; if (room?.code !== code) return;
  if (text) settle(text);
  else if (answer?.status === 404) goneFrom('That room has closed.');
  else { note('Connection lost. Trying again…'); askTimer = setTimeout(sendNow, 1500); }
}
function goneFrom(why) { clearTimeout(askTimer); room = null; seat = ''; roomSong = ''; sessionStorage.removeItem('bg-room'); tell(B.bg_net_leave, why); }
function leaveRoom() { call('/' + room.code, { seat, leave: true }).catch(() => {}); goneFrom(''); }
const copyInvite = () => copy(`${location.origin}/?room=${room.code}`, note);

// Is there a server, and did a link or a reload lead here?
async function meetServer() {
  if (!location.protocol.startsWith('http')) return;
  const answer = await fetch('/api/hello').catch(() => null), hello = answer?.ok ? await answer.json().catch(() => null) : null;
  if (!hello?.ok) return;
  served = hello; B.bg_net_server(game);
  const link = new URLSearchParams(location.search), code = link.get('room'), old = JSON.parse(sessionStorage.getItem('bg-room') || 'null');
  if (code) history.replaceState(null, '', location.pathname);
  if (code) { tell(B.bg_field, code, CODE); openRoom(); wanted = set.name.trim() ? 57 : YOUR_NAME; }
  else if (old) { const back = await call('/' + old.code, { seat: old.seat }).catch(() => null); if (back?.ok) { seat = old.seat; settle(await back.text()); openRoom(); } else sessionStorage.removeItem('bg-room'); }
}

// ---------- input ----------
const playing = () => screen === 'play' && !ended && !resuming;
function press(lane, ms) { if (playing()) { B.bg_press(game, lane, songTime(ms)); react(); } }
function release(lane) { if (live) B.bg_release(game, lane); }
function strum(ms) { if (playing() && set.mode === 'strum') { B.bg_strum(game, songTime(ms)); react(); } }
function goRage() { if (playing()) B.bg_rage(game); }

addEventListener('keydown', e => {
  if ((screen === 'menu' || screen === 'settings') && tell(B.bg_menu_bind, e.code)) { e.preventDefault(); save(); return; }
  if (e.code === 'Escape' && ['scores', 'settings', 'find', 'name'].includes(screen)) { back(); return; }
  if (e.code === 'Escape' && screen === 'consent') { refuse(); return; }
  if (e.code === 'Escape' && screen === 'menu') { show('title'); return; }
  if (e.code === 'Enter' && screen === 'title' && !e.repeat && !idOf(e)) { e.preventDefault(); show('menu'); return; }
  if (e.code === 'Escape' && ['details', 'edit', 'room', 'unlock'].includes(screen)) { quit(); return; }
  if (screen === 'edit') { editKey(e); return; }
  if (e.code === 'Escape') { if (screen === 'play') pause(); else if (screen === 'paused') resume(); return; }
  if (screen !== 'play' || e.ctrlKey || e.metaKey || e.altKey) return;
  const lane = set.keys[set.mode].indexOf(e.code);
  if (lane >= 0 || ['Space', 'Enter', 'ArrowUp', 'ArrowDown', 'Tab'].includes(e.code)) e.preventDefault();
  if (e.repeat) return;
  if (lane >= 0) press(lane, e.timeStamp);
  else if (e.code === 'Space') goRage();
  else if (['Enter', 'ArrowUp', 'ArrowDown'].includes(e.code)) strum(e.timeStamp);
});
addEventListener('keyup', e => { const lane = set.keys[set.mode].indexOf(e.code); if (lane >= 0) release(lane); });
addEventListener('blur', () => { if (!together) pause(); stopListening(); });
document.addEventListener('visibilitychange', () => { if (document.hidden) { if (!together) pause(); stopListening(); keepNotes(); } playTheme(); });

const touches = new Map(), canvas = $('stage');
let gripping = null;
addEventListener('pointermove', e => {
  if (e.pointerId === gripping) B.bg_edit_touch(game, 1, e.clientX, e.clientY, 0);
  if (screen === 'edit') { const over = e.pointerType === 'mouse' && e.target === canvas; B.bg_edit_touch(game, 3, over ? e.clientX : -1, over ? e.clientY : -1, 0); }
});
canvas.addEventListener('contextmenu', e => { if (screen === 'edit') e.preventDefault(); });
addEventListener('pointerup', e => { if (e.pointerId === gripping) { gripping = null; B.bg_edit_touch(game, 2, e.clientX, e.clientY, 0); } });
addEventListener('pointercancel', e => { if (e.pointerId === gripping) gripping = null; });
canvas.addEventListener('pointerdown', e => {
  if (screen === 'edit') { if (e.button === 2) { stopListening(); B.bg_edit_touch(game, 4, e.clientX, e.clientY, 0); } else if (gripping === null && !e.button) { stopListening(); gripping = e.pointerId; B.bg_edit_touch(game, 0, e.clientX, e.clientY, e.pointerType !== 'mouse'); } return; }
  if (screen !== 'play' || e.clientY < innerHeight * 0.45) return;
  e.preventDefault(); const lane = B.bg_lane_at(game, e.clientX);
  touches.set(e.pointerId, lane); press(lane, e.timeStamp); if (set.mode === 'strum') strum(e.timeStamp);
});
for (const type of ['pointerup', 'pointercancel']) addEventListener(type, e => { if (touches.has(e.pointerId)) { release(touches.get(e.pointerId)); touches.delete(e.pointerId); } });

// Gamepads and guitar controllers: green, red, yellow, blue, orange.
const PAD = [0, 1, 3, 2, 4]; let padWas = [];
function pollPad(ms) {
  let pad = null; try { pad = [...navigator.getGamepads()].find(Boolean); } catch {}
  if (!pad) return;
  const now = pad.buttons.map(b => b.pressed), went = i => now[i] && !padWas[i];
  PAD.forEach((b, lane) => { if (went(b)) press(lane, ms); else if (!now[b] && padWas[b]) release(lane); });
  if (went(12) || went(13)) strum(ms);
  if (went(8)) goRage();
  if (went(9)) { if (screen === 'play') pause(); else if (screen === 'paused') resume(); }
  padWas = now;
}


// ---------- canvas ----------
const SANS = '"Barlow Condensed","Arial Narrow",sans-serif';
const c = canvas.getContext('2d'), rgb = {}, hex = n => rgb[n] ??= '#' + n.toString(16).padStart(6, '0');

// Replay a drawing list. Codes match the Pen methods in src/draw.blood.
function replay(c, d, n) {
  let i = 0;
  while (i < n) switch (d[i++]) {
    case 1: c.beginPath(); break;
    case 2: c.moveTo(d[i], d[i + 1]); i += 2; break;
    case 3: c.lineTo(d[i], d[i + 1]); i += 2; break;
    case 4: c.quadraticCurveTo(d[i], d[i + 1], d[i + 2], d[i + 3]); i += 4; break;
    case 5: c.bezierCurveTo(d[i], d[i + 1], d[i + 2], d[i + 3], d[i + 4], d[i + 5]); i += 6; break;
    case 6: c.ellipse(d[i], d[i + 1], d[i + 2], d[i + 3], d[i + 4], 0, 7); i += 5; break;
    case 7: c.closePath(); break;
    case 8: c.fillStyle = hex(d[i++]); c.fill(); break;
    case 9: c.strokeStyle = hex(d[i]); c.lineWidth = d[i + 1]; c.stroke(); i += 2; break;
    case 10: c.globalAlpha = d[i++]; break;
    case 11: c.fillStyle = hex(d[i + 4]); c.fillRect(d[i], d[i + 1], d[i + 2], d[i + 3]); i += 5; break;
    case 12: { const g = c.createLinearGradient(d[i], d[i + 1], d[i + 2], d[i + 3]); g.addColorStop(0, hex(d[i + 4])); g.addColorStop(1, hex(d[i + 5])); c.fillStyle = g; c.fill(); i += 6; break; }
    case 13: c.save(); break;
    case 14: c.restore(); break;
    case 15: c.clip(); break;
    case 16: c.translate(d[i], d[i + 1]); i += 2; break;
    case 17: c.scale(d[i], d[i]); i++; break;
    case 18: c.rotate(d[i++]); break;
    case 19: {
      const [x, y, size, color, len] = d.subarray(i, i + 5), text = String.fromCharCode(...d.subarray(i + 5, i + 5 + len)); i += 5 + len;
      c.font = `${size}px "New Rocker",serif`; c.lineWidth = size * 0.22; c.strokeStyle = '#170507'; c.strokeText(text, x, y); c.fillStyle = hex(color); c.fillText(text, x, y); break;
    }
    case 20: {
      const [x, y, size, color, face, side, most, len] = d.subarray(i, i + 8); let text = new TextDecoder().decode(Uint8Array.from(d.subarray(i + 8, i + 8 + len))); i += 8 + len;
      c.font = face === 2 ? `${size}px "New Rocker","Old English Text MT",serif` : `${face ? 700 : 500} ${size}px ${SANS}`; c.fillStyle = hex(color);
      if (most && c.measureText(text).width > most) { const all = [...text]; while (all.length && c.measureText(all.join('') + '…').width > most) all.pop(); text = all.join('') + '…'; }
      c.textAlign = ['left', 'center', 'right'][side]; c.fillText(text, x, y); c.textAlign = 'center'; break;
    }
    case 21: c.drawImage(sprites[d[i]], d[i + 1], d[i + 2], d[i + 3], d[i + 3]); i += 4; break;
    case 22: c.drawImage(layers[d[i]], d[i + 1], d[i + 2]); i += 3; break;
    case 23: { const g = c.createLinearGradient(d[i], d[i + 1], d[i + 2], d[i + 3]), s = hex(d[i + 4]); g.addColorStop(0, s); g.addColorStop(0.5, s + '59'); g.addColorStop(1, s + '00'); c.fillStyle = g; c.fill(); i += 5; break; }
    case 24: c.fillStyle = hex(d[i + 5]); c.beginPath(); c.roundRect(d[i], d[i + 1], d[i + 2], d[i + 3], d[i + 4]); c.fill(); i += 6; break;
    case 25: c.strokeStyle = hex(d[i + 5]); c.lineWidth = d[i + 6]; if (d[i + 7]) c.setLineDash([d[i + 7], d[i + 7]]); c.beginPath(); c.roundRect(d[i], d[i + 1], d[i + 2], d[i + 3], d[i + 4]); c.stroke(); c.setLineDash([]); i += 8; break;
    default: throw Error(`unknown drawing code ${d[i - 1]} at ${i - 1}`);
  }
}
function prepare(k) { k.lineCap = k.lineJoin = 'round'; k.textAlign = 'center'; k.textBaseline = 'middle'; }
function paint(k, which, w = 0, h = 0) { prepare(k); const n = B.bg_picture(game, which, w, h, page, ROOM); replay(k, blood.view(page, n), n); }
function picture(which, w, h) { const k = document.createElement('canvas'); k.width = Math.max(1, w); k.height = Math.max(1, h); paint(k.getContext('2d'), which, w, h); return k; }

const sprites = [0, 1, 2, 3, 4, 5].map(i => picture(3 + i, 160, 160));
let layers = [];
function layout() {
  const dpr = Math.min(devicePixelRatio || 1, 2), w = innerWidth, h = innerHeight;
  canvas.width = w * dpr; canvas.height = h * dpr; c.setTransform(dpr, 0, 0, dpr, 0, 0); prepare(c);
  B.bg_layout(game, SCREENS[screen], w, h);
  const fans = h * (screen === 'menu' ? 0.2 : 0.24);
  layers = [picture(0, w, h), picture(1, w + 60, fans), picture(2, w + 60, fans), picture(9, w + 90, fans)];
}

let before = performance.now();
function frame(ms) {
  requestAnimationFrame(frame);
  const dt = clamp((ms - before) / 1000, 0, 0.05); before = ms;
  pollPad(performance.now());
  if (screen === 'play' || screen === 'paused' && together && !ended) {
    if (resuming) { if (ms >= resuming) { resuming = 0; const mine = source; ac.resume().then(() => { if (source === mine) syncClock(true); }); } }
    else if (ac.state === 'running') { syncClock(); B.bg_tick(game, songTime(performance.now())); react(); }
  }
  if (screen === 'edit') editFrame(ms);
  const n = B.bg_frame(game, SCREENS[screen], ms / 1000, dt, !!resuming, page, ROOM);
  replay(c, blood.view(page, n), n);
  syncControls();
}

addEventListener('resize', layout);
document.body.dataset.screen = screen; audible = true; sendDevice(); listSongs(); sendLetters(); layout(); requestAnimationFrame(frame);
// Canvas text doesn't load fonts by itself.
Promise.all(['500 18px "Barlow Condensed"', '700 18px "Barlow Condensed"', '18px "New Rocker"'].map(f => document.fonts.load(f))).catch(() => {}).then(sendLetters);
store('readonly', s => s.getAll()).then(all => { const old = []; for (const own of all) { const s = houseSong(own.id); if (s) { s.carved = own.carved; if (own.chart) old.push([s, own.chart]); } }
  // Changed notes used to be kept with the house song itself.
  for (const [s, chart] of old) { const song = copyOf(s); song.chart = chart; keepSong(song); keepSong(s); for (let l = 0; l < 4; l++) { const a = s.id + ':' + l, b = song.id + ':' + l; if (bests[a]) bests[b] = bests[a]; if (scores[a]) scores[b] = scores[a]; dropScores(s, l); } }
  songs = songs.concat(all.filter(s => !songs.some(o => o.id === s.id))); }).catch(() => {}).finally(() => { if (!current) choose(set.song); meetServer(); });
}
