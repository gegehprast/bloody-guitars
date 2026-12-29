// The thin layer between the browser and Blood. The game itself (note charts,
// the house band, rules, scoring, artwork, every screen) is in ../src and runs as
// WebAssembly. This file only does what a browser keeps for JavaScript: files,
// audio output, input events, storage, and replaying Blood's drawing list on canvas.
{
const $ = id => document.getElementById(id);
const DETAILS = 7, EDIT = 8, RESUME = 62, AGAIN = 65, NAME = 72, SEEK = 88; // control ids in ../src
const SCREENS = { menu: 0, play: 1, paused: 2, results: 3, details: 4, edit: 5 }, LEAD = 3;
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
const save = () => { set = JSON.parse(ask(B.bg_menu_saved)); write('bg-settings', set); };
const bests = read('bg-bests', {});
save();

// ---------- song storage (this browser only) ----------
const db = new Promise((ok, no) => { const r = indexedDB.open('bloody-guitars', 1); r.onupgradeneeded = () => r.result.createObjectStore('songs', { keyPath: 'id' }); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
db.catch(() => {});
const store = (kind, fn) => db.then(d => new Promise((ok, no) => { const r = fn(d.transaction('songs', kind).objectStore('songs')); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); }));
let songs = [{ id: 'demo', name: 'Coffin Polish', artist: 'The house band', added: 0 }];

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

const NOTICE = { none: 0, skipped: 1, unreadable: 2, unkept: 3 }, STAGE = { reading: 0, carving: 1, failed: 4 };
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
  if (name) current.name = name;
  current.artist = artist; keepSong(current); quit();
}
// The house band's song is made afresh each time, so only its changed notes are kept.
const keepSong = s => store('readwrite', o => s.id === 'demo' && !s.chart ? o.delete('demo') : o.put(s.id === 'demo' ? { id: s.id, chart: s.chart } : s)).catch(() => notice('unkept'));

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
    const n = e.bg_demo_length(), l = lend(n), r = lend(n);
    view(l, n).fill(0); view(r, n).fill(0);
    e.bg_demo(l, n, r, n);
    left = view(l, n).slice(); right = view(r, n).slice(); samples = left.map((v, i) => (v + right[i]) / 2);
  }
  const p = lend(samples.length || 1); view(p, samples.length).set(samples);
  const room = 1 << 20, out = lend(room), n = e.bg_analyse(p, samples.length, data.rate, out, room);
  postMessage({ left, right, chart: view(out, n).slice() });
};`;
    const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' })), w = new Worker(url);
    const end = fn => v => { w.terminate(); URL.revokeObjectURL(url); fn(v); };
    w.onmessage = e => end(ok)(e.data); w.onerror = end(no);
    w.postMessage({ wasm, ...work }, transfer);
  });
}

async function choose(id) {
  const song = songs.find(s => s.id === id) || songs.find(s => s.id === 'demo'), mine = ++job;
  current = song; tell(B.bg_menu_song, song.id); save();
  buffer = null; listSongs(); B.bg_menu_stage(game, STAGE.reading);
  try {
    let audio, made;
    if (song.id === 'demo') {
      made = await inWorker({ rate: 44100 });
      audio = new AudioBuffer({ numberOfChannels: 2, length: made.left.length, sampleRate: 44100 });
      audio.copyToChannel(made.left, 0); audio.copyToChannel(made.right, 1);
    } else {
      audio = await new OfflineAudioContext(2, 1, 44100).decodeAudioData(await song.file.arrayBuffer());
      if (mine !== job) return;
      if (!song.chart) {
        B.bg_menu_stage(game, STAGE.carving);
        const samples = new Float32Array(audio.length), n = audio.numberOfChannels;
        for (let ch = 0; ch < n; ch++) { const d = audio.getChannelData(ch); for (let i = 0; i < d.length; i++) samples[i] += d[i] / n; }
        made = await inWorker({ samples, rate: audio.sampleRate }, [samples.buffer]);
      }
    }
    if (mine !== job) return;
    const d = song.chart || made.chart, p = blood.lend(d.length);
    blood.view(p, d.length).set(d); B.bg_load(game, p, d.length); B.blood_free(p, d.length * 4);
    // Without notes there is nothing to play, unless the player took them all out.
    if (song.chart || d[3] || d[4] || d[5] || d[6]) buffer = audio;
  } catch (err) {
    if (mine !== job) return;
    console.error(err);
    if (song.id === 'demo') { B.bg_menu_stage(game, STAGE.failed); return; }
    if (screen === 'details') show('menu');
    // Unplayable, so keep it out of the setlist.
    songs = songs.filter(s => s !== song); store('readwrite', s => s.delete(song.id)).catch(() => {});
    notice('unreadable', song.name); choose('demo');
  }
}

// The setlist as Blood shows it: newest first, the house band last.
const row = () => songs.sort((a, b) => b.added - a.added);
function listSongs() {
  const list = row().map(s => { const b = [0, 1, 2, 3].map(i => bests[s.id + ':' + i]); return { name: s.name, artist: s.artist, best: b.map(x => x?.percent ?? -1), top: b.map(x => x?.score ?? -1), fixed: s.id === 'demo' }; });
  tell(B.bg_menu_setlist, JSON.stringify({ songs: list, at: Math.max(0, songs.indexOf(current)) }));
}
function removeSong(s) {
  songs = songs.filter(o => o !== s); store('readwrite', o => o.delete(s.id)).catch(() => {});
  if (s === current) choose('demo'); else listSongs();
}
$('file').onchange = e => { addFiles([...e.target.files]); e.target.value = ''; };
addEventListener('dragover', e => { e.preventDefault(); B.bg_menu_drop(game, screen === 'menu'); });
addEventListener('dragleave', e => { if (!e.relatedTarget) B.bg_menu_drop(game, false); });
addEventListener('drop', e => { e.preventDefault(); B.bg_menu_drop(game, false); if (screen === 'menu') addFiles([...e.dataTransfer.files]); });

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
    const tag = { slider: 'input', field: 'input', heading: 'h1', text: 'p' }[c.role] || 'button';
    let e = old.get(String(c.id)); old.delete(String(c.id));
    if (!e) { e = document.createElement(tag); e.dataset.id = c.id; if (tag === 'input') { e.type = c.role === 'field' ? 'text' : 'range'; e.maxLength = 80; e.autocomplete = 'off'; } if (c.role === 'radio' || c.role === 'checkbox') e.setAttribute('role', c.role); }
    if (e === at) at = at.nextElementSibling; else over.insertBefore(e, at);
    Object.assign(e.style, { left: c.x + 'px', top: c.y + 'px', width: c.w + 'px', height: c.h + 'px' });
    if (c.role === 'field') { if (e.value !== c.text) e.value = c.text; e.setAttribute('aria-label', c.label); }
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
  [, () => $('file').click(), startRound, save, () => choose(song.id), () => removeSong(song), pause, resume, quit, goRage, askDetails, openEditor, exportSong, listen, afresh, keepDetails][what >>> 16]?.();
}
over.onclick = e => { const id = idOf(e); if (!id || drag?.moved || e.target.type === 'text') return; act(B.bg_use(game, id)); if (screen === 'edit' && e.detail) e.target.blur(); };
over.oninput = e => {
  if (e.target.type === 'text') tell(B.bg_field, e.target.value, idOf(e));
  else if (idOf(e) === SEEK) { stopListening(); B.bg_edit_seek(game, +e.target.value); }
  else { B.bg_menu_slide(game, idOf(e), +e.target.value); save(); }
};
over.onkeydown = e => {
  if (e.target.type === 'text' && e.code === 'Enter' && !e.isComposing) { e.preventDefault(); keepDetails(); return; }
  const up = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: 0, ArrowUp: 0 }[e.code];
  if (up === undefined || e.target.getAttribute('role') !== 'radio') return;
  e.preventDefault(); const next = B.bg_menu_turn(game, idOf(e), up); if (screen !== 'edit') save(); syncControls(); over.querySelector(`[data-id="${next}"]`)?.focus();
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
let screen = 'menu', live = false, ended = false, resuming = 0;
function show(name) { screen = name; document.body.dataset.screen = name; layout(); }

function startRound() {
  if (!buffer) return;
  openAudio(); ac.resume(); stopSource(); document.activeElement?.blur();
  sendDevice(); B.bg_start(game);
  live = true; ended = false; resuming = 0;
  source = ac.createBufferSource(); source.buffer = buffer; source.connect(muffle);
  musicGain.gain.cancelScheduledValues(0); musicGain.gain.value = set.music;
  muffle.frequency.cancelScheduledValues(0); muffle.frequency.value = 20000;
  startAt = ac.currentTime + LEAD; source.start(startAt); syncClock(true);
  B.bg_tick(game, songTime(performance.now()));
  show('play');
}
function stopSource() { if (source) { try { source.stop(); } catch {} source.disconnect(); source = null; } }
function pause() { if (screen !== 'play' || ended) return; resuming = 0; ac.suspend(); show('paused'); wanted = RESUME; }
function resume() { if (screen !== 'paused') return; document.activeElement?.blur(); for (let l = 0; l < 5; l++) B.bg_release(game, l); show('play'); resuming = performance.now() + 1500; }
function quit() { const from = screen; stopListening(); keepNotes(); stopSource(); ac?.resume(); live = false; B.bg_quit(game); show('menu'); listSongs(); wanted = { details: DETAILS, edit: EDIT }[from] || 0; }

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
  if (best) { const { level, score, percent } = JSON.parse(best); bests[current.id + ':' + level] = { score, percent }; write('bg-bests', bests); }
  show('results'); wanted = AGAIN;
}

// ---------- the notes editor ----------
let listening = false, keepAt = 0;
function openEditor() { if (!buffer) return; document.activeElement?.blur(); B.bg_edit_open(game); show('edit'); }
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
// Blood changes the notes; store them, and drop the best scores they were made on.
function keepNotes() {
  const levels = B.bg_edit_touched(game); if (!levels) return;
  let n = B.bg_chart(game, 0, 0); const p = blood.lend(n); n = B.bg_chart(game, p, n);
  current.chart = blood.view(p, n).slice(); B.blood_free(p, n * 4);
  for (let l = 0; l < 4; l++) if (levels >> l & 1) delete bests[current.id + ':' + l];
  write('bg-bests', bests); keepSong(current);
}
async function afresh() {
  stopListening(); B.bg_edit_touched(game); const song = current, at = B.bg_edit_at(game);
  delete song.chart; for (let l = 0; l < 4; l++) delete bests[song.id + ':' + l];
  write('bg-bests', bests); keepSong(song); await choose(song.id);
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

// ---------- input ----------
const playing = () => screen === 'play' && !ended && !resuming;
function press(lane, ms) { if (playing()) { B.bg_press(game, lane, songTime(ms)); react(); } }
function release(lane) { if (live) B.bg_release(game, lane); }
function strum(ms) { if (playing() && set.mode === 'strum') { B.bg_strum(game, songTime(ms)); react(); } }
function goRage() { if (playing()) B.bg_rage(game); }

addEventListener('keydown', e => {
  if (screen === 'menu' && tell(B.bg_menu_bind, e.code)) { e.preventDefault(); save(); return; }
  if (e.code === 'Escape' && (screen === 'details' || screen === 'edit')) { quit(); return; }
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
addEventListener('blur', () => { pause(); stopListening(); });
document.addEventListener('visibilitychange', () => { if (document.hidden) { pause(); stopListening(); keepNotes(); } });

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
  if (screen === 'play') {
    if (resuming) { if (ms >= resuming) { resuming = 0; const mine = source; ac.resume().then(() => { if (source === mine) syncClock(true); }); } }
    else if (ac.state === 'running') { syncClock(); B.bg_tick(game, songTime(performance.now())); react(); }
  }
  if (screen === 'edit') editFrame(ms);
  const n = B.bg_frame(game, SCREENS[screen], ms / 1000, dt, !!resuming, page, ROOM);
  replay(c, blood.view(page, n), n);
  syncControls();
}

addEventListener('resize', layout);
sendDevice(); listSongs(); sendLetters(); layout(); requestAnimationFrame(frame);
// Canvas text doesn't load fonts by itself.
Promise.all(['500 18px "Barlow Condensed"', '700 18px "Barlow Condensed"', '18px "New Rocker"'].map(f => document.fonts.load(f))).catch(() => {}).then(sendLetters);
store('readonly', s => s.getAll()).then(all => { const own = all.find(s => s.id === 'demo'); if (own) songs[0].chart = own.chart; songs = songs.concat(all.filter(s => !songs.some(o => o.id === s.id))); }).catch(() => {}).finally(() => { if (!current) choose(set.song); });
}
