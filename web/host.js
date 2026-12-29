// The thin layer between the browser and Blood. The game itself (note charts,
// the house band, rules, scoring, artwork) is in ../src and runs as WebAssembly.
// This file only does what a browser keeps for JavaScript: files, audio output,
// input events, storage, the menu, and replaying Blood's drawing list on canvas.
{
const $ = id => document.getElementById(id);
const LEVEL_NAMES = ['Easy', 'Medium', 'Hard', 'Expert'], LANES = ['#58b83c', '#e8262e', '#f4c52c', '#3f90ea', '#f57f1e'];
const SCREENS = { menu: 0, play: 1, paused: 2, results: 3 }, LEAD = 3;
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

const readStatus = () => {
  if (!B.bg_status(game, page, ROOM)) return null;
  const [score, streak, times, blood_, rage, raging, progress, percent, brutal, misses, longest, skulls, late, dead, level, auto] = blood.view(page, 16);
  return { score, streak, times, blood: blood_, rage, raging, progress, percent, brutal, misses, longest, skulls, late, dead, level, auto };
};
const sendRules = () => B.bg_rules(game, set.mode === 'strum', set.nofail, calm.matches, coarse.matches, set.speed);

// ---------- saved settings ----------
const read = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
const set = Object.assign({
  mode: 'tap', speed: 1, offset: 0, music: 0.8, effects: 0.5, nofail: false, auto: false, level: 1, song: 'demo',
  keys: { tap: ['KeyA', 'KeyS', 'KeyJ', 'KeyK', 'KeyL'], strum: ['KeyA', 'KeyS', 'KeyD', 'KeyF', 'KeyG'] },
}, read('bg-settings', {}));
const bests = read('bg-bests', {});
const save = () => write('bg-settings', set);
const keyName = code => code.replace(/^(Key|Digit|Numpad|Arrow)/, '').replace('Semicolon', ';').replace('Comma', ',').replace('Period', '.').replace('Slash', '/').replace('Quote', "'").slice(0, 6);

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

function notice(text) { $('notice').textContent = text; $('notice').hidden = !text; }

async function addFiles(files) {
  notice('');
  let last = null; const bad = [];
  for (const file of files) {
    if (!/^audio\//.test(file.type) && !/\.(mp3|wav|ogg|flac|m4a|aac|opus)$/i.test(file.name)) { bad.push(file.name); continue; }
    try {
      const data = await file.arrayBuffer();
      let tag = {}; try { tag = readTag(data); } catch {}
      const song = { id: file.name + ':' + file.size, name: tag.name || file.name.replace(/\.[^.]+$/, ''), artist: tag.artist || '', added: Date.now(), file: new Blob([data], { type: file.type }) };
      songs = songs.filter(s => s.id !== song.id).concat(song); last = song;
      store('readwrite', s => s.put(song)).catch(() => notice('This browser would not store the song, so it will be gone after a reload.'));
    } catch { bad.push(file.name); }
  }
  if (bad.length) notice(`Skipped ${bad.join(', ')}: not a readable audio file.`);
  listSongs();
  if (last) choose(last.id);
}

// ---------- choosing and analysing ----------
let current = null, job = 0, chart = null, buffer = null;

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
  const song = songs.find(s => s.id === id) || songs[0], mine = ++job;
  current = song; set.song = song.id; save();
  chart = buffer = null; listSongs(); showPick('Reading the song…');
  try {
    let audio, made;
    if (song.id === 'demo') {
      made = await inWorker({ rate: 44100 });
      audio = new AudioBuffer({ numberOfChannels: 2, length: made.left.length, sampleRate: 44100 });
      audio.copyToChannel(made.left, 0); audio.copyToChannel(made.right, 1);
    } else {
      audio = await new OfflineAudioContext(2, 1, 44100).decodeAudioData(await song.file.arrayBuffer());
      if (mine !== job) return;
      showPick('Carving notes…');
      const samples = new Float32Array(audio.length), n = audio.numberOfChannels;
      for (let ch = 0; ch < n; ch++) { const d = audio.getChannelData(ch); for (let i = 0; i < d.length; i++) samples[i] += d[i] / n; }
      made = await inWorker({ samples, rate: audio.sampleRate }, [samples.buffer]);
    }
    if (mine !== job) return;
    const d = made.chart, p = blood.lend(d.length);
    blood.view(p, d.length).set(d); B.bg_load(game, p, d.length); B.blood_free(p, d.length * 4);
    if (!d[3] && !d[4] && !d[5] && !d[6]) { showPick('No notes found: this recording seems to be silent.'); return; }
    buffer = audio; chart = { length: d[0], bpm: d[1], counts: [...d.subarray(3, 7)], shape: [...d.subarray(7, 87)] };
    showPick();
  } catch (err) {
    if (mine !== job) return;
    console.error(err);
    if (song.id === 'demo') { showPick('This browser could not prepare the song.'); return; }
    // Unplayable, so keep it out of the setlist.
    songs = songs.filter(s => s !== song); store('readwrite', s => s.delete(song.id)).catch(() => {});
    notice(`Could not read ${song.name}. The file may be damaged or protected.`); choose('demo');
  }
}

const mins = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
function showPick(message) {
  $('status').textContent = message || `${mins(chart.length)}, about ${chart.bpm} bpm`;
  $('shape').innerHTML = message ? '' : `<path d="M0 20${chart.shape.map((v, i) => `L${i} ${20 - v * 19}`).join('')}L80 20Z"/>`;
  $('play').disabled = !!message;
  LEVEL_NAMES.forEach((name, i) => {
    const b = $('levels').children[i], best = bests[current.id + ':' + i];
    b.setAttribute('aria-checked', i === set.level); b.tabIndex = i === set.level ? 0 : -1;
    b.lastChild.textContent = best ? `best ${best.percent}%` : message ? '…' : `${chart.counts[i]} notes`;
  });
}
$('levels').innerHTML = LEVEL_NAMES.map((n, i) => `<button role="radio" id="level-${i}"><b>${n}</b><span></span></button>`).join('');
const pickLevel = i => { set.level = i; save(); showPick(chart ? '' : $('status').textContent); };
$('levels').onclick = e => { const b = e.target.closest('button'); if (b) pickLevel([...$('levels').children].indexOf(b)); };
$('levels').onkeydown = e => { const d = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.code]; if (d) { e.preventDefault(); pickLevel((set.level + d + 4) % 4); $('level-' + set.level).focus(); } };

function listSongs() {
  $('songs').replaceChildren(...songs.slice().sort((a, b) => b.added - a.added).map(s => {
    const li = document.createElement('li'), b = document.createElement('button'), t = document.createElement('b'), a = document.createElement('span');
    li.className = s === current ? 'on' : ''; b.className = 'song'; t.textContent = s.name; a.textContent = s.artist || 'Unknown artist';
    b.append(t, a); b.onclick = () => choose(s.id); if (s === current) b.setAttribute('aria-current', 'true'); li.append(b);
    if (s.id !== 'demo') {
      const x = document.createElement('button'); x.className = 'cut'; x.textContent = '×'; x.setAttribute('aria-label', `Remove ${s.name} from the setlist`);
      x.onclick = () => { songs = songs.filter(o => o !== s); store('readwrite', o => o.delete(s.id)).catch(() => {}); if (s === current) choose('demo'); else listSongs(); };
      li.append(x);
    }
    return li;
  }));
}
$('file').onchange = e => { addFiles([...e.target.files]); e.target.value = ''; };
addEventListener('dragover', e => { e.preventDefault(); document.body.classList.toggle('drop', screen === 'menu'); });
addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('drop'); });
addEventListener('drop', e => { e.preventDefault(); document.body.classList.remove('drop'); if (screen === 'menu') addFiles([...e.dataTransfer.files]); });

// ---------- settings ----------
let binding = -1;
function showSettings() {
  $('mode-' + set.mode).checked = true; $('nofail').checked = set.nofail; $('auto').checked = set.auto;
  for (const k of ['speed', 'offset', 'music', 'effects']) $(k).value = set[k];
  $('speed-out').textContent = `${(+set.speed).toFixed(1)}×`; $('offset-out').textContent = `${set.offset} ms`;
  $('music-out').textContent = `${Math.round(set.music * 100)}%`; $('effects-out').textContent = `${Math.round(set.effects * 100)}%`;
  $('keys').innerHTML = LANES.map((c, i) => `<button id="key-${i}" class="${binding === i ? 'wait' : ''}" style="background:${c}" aria-label="Fret ${i + 1} key"></button>`).join('');
  [...$('keys').children].forEach((b, i) => { b.textContent = binding === i ? '?' : keyName(set.keys[set.mode][i]); b.onclick = () => { binding = i; showSettings(); $('key-' + i).focus(); }; });
}
for (const k of ['speed', 'offset', 'music', 'effects']) $(k).oninput = e => { set[k] = +e.target.value; save(); showSettings(); };
for (const k of ['nofail', 'auto']) $(k).onchange = e => { set[k] = e.target.checked; save(); };
for (const k of ['tap', 'strum']) $('mode-' + k).onchange = () => { set.mode = k; binding = -1; save(); showSettings(); };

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
function clunk() {
  if (!set.effects) return;
  const t = ac.currentTime, o = ac.createOscillator(), g = ac.createGain();
  o.type = 'square'; o.frequency.setValueAtTime(95 + Math.random() * 50, t); o.frequency.exponentialRampToValueAtTime(50, t + 0.07);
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
  if (!chart) return;
  openAudio(); ac.resume(); stopSource(); document.activeElement?.blur();
  sendRules(); B.bg_start(game, set.level, set.auto);
  live = true; ended = false; resuming = 0;
  source = ac.createBufferSource(); source.buffer = buffer; source.connect(muffle);
  musicGain.gain.cancelScheduledValues(0); musicGain.gain.value = set.music;
  muffle.frequency.cancelScheduledValues(0); muffle.frequency.value = 20000;
  startAt = ac.currentTime + LEAD; source.start(startAt); syncClock(true);
  B.bg_tick(game, songTime(performance.now()));
  show('play'); shown = {}; hud();
}
function stopSource() { if (source) { try { source.stop(); } catch {} source.disconnect(); source = null; } }
function pause() { if (screen !== 'play' || ended) return; resuming = 0; ac.suspend(); show('paused'); $('resume').focus(); }
function resume() { if (screen !== 'paused') return; document.activeElement?.blur(); for (let l = 0; l < 5; l++) B.bg_release(game, l); show('play'); resuming = performance.now() + 1500; }
function quit() { stopSource(); ac.resume(); live = false; B.bg_quit(game); show('menu'); showPick(chart ? '' : $('status').textContent); }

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
  stopSource(); const r = readStatus(), score = r.score, key = current.id + ':' + r.level, before = bests[key];
  const n = B.bg_verdict(game, page, 256);
  $('verdict').textContent = new TextDecoder().decode(new Uint8Array(B.memory.buffer, page, n));
  $('played').textContent = `${current.name}, ${LEVEL_NAMES[r.level]}${r.dead ? `, ${Math.round(r.progress * 100)}% through` : ''}`;
  const k = $('skulls').getContext('2d'); k.clearRect(0, 0, 400, 80); paint(k, 9 + r.skulls);
  $('skulls').setAttribute('aria-label', `${r.skulls} of 5 skulls`);
  $('final').textContent = score.toLocaleString();
  const record = !r.auto && !r.dead && (!before || score > before.score);
  $('best').textContent = r.auto ? 'Played by the skeleton' : record ? 'New best score' : before ? `Best ${before.score.toLocaleString()}` : '';
  if (record) { bests[key] = { score, percent: r.percent }; write('bg-bests', bests); }
  $('stats').innerHTML = [['Hit', r.percent + '%'], ['Brutal', r.brutal], ['Missed', r.misses], ['Streak', r.longest]].map(([a, b]) => `<div><dt>${a}</dt><dd>${b}</dd></div>`).join('');
  const off = Math.abs(r.late) >= 12;
  $('timing').textContent = off ? `You usually hit ${Math.abs(r.late)} ms ${r.late > 0 ? 'late' : 'early'}.` : '';
  $('fix').hidden = !off; $('fix').onclick = () => { set.offset = clamp(Math.round((set.offset + r.late) / 5) * 5, -200, 300); save(); showSettings(); $('timing').textContent = `Timing offset is now ${set.offset} ms.`; $('fix').hidden = true; };
  show('results'); $('again').focus();
}

// ---------- input ----------
const playing = () => screen === 'play' && !ended && !resuming;
function press(lane, ms) { if (playing()) { B.bg_press(game, lane, songTime(ms)); react(); } }
function release(lane) { if (live) B.bg_release(game, lane); }
function strum(ms) { if (playing() && set.mode === 'strum') { B.bg_strum(game, songTime(ms)); react(); } }
function goRage() { if (playing()) B.bg_rage(game); }

addEventListener('keydown', e => {
  if (binding >= 0) {
    e.preventDefault(); const keys = set.keys[set.mode];
    if (!['Escape', 'Space', 'Enter', 'Tab', 'ArrowUp', 'ArrowDown'].includes(e.code) && e.code) { const other = keys.indexOf(e.code); if (other >= 0) keys[other] = keys[binding]; keys[binding] = e.code; save(); }
    const i = binding; binding = -1; showSettings(); $('key-' + i).focus(); return;
  }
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
addEventListener('blur', pause);
document.addEventListener('visibilitychange', () => { if (document.hidden) pause(); });

const touches = new Map(), canvas = $('stage');
canvas.addEventListener('pointerdown', e => {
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

$('play').onclick = startRound; $('again').onclick = startRound; $('restart').onclick = startRound;
$('resume').onclick = resume; $('quit').onclick = quit; $('back').onclick = quit; $('pause').onclick = pause; $('rage-btn').onclick = goRage;

// ---------- canvas ----------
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
    case 20: c.font = `700 ${d[i + 3]}px "Barlow Condensed",sans-serif`; c.fillStyle = hex(d[i + 4]); c.fillText(keyName(set.keys[set.mode][d[i]]), d[i + 1], d[i + 2]); i += 5; break;
    case 21: c.drawImage(sprites[d[i]], d[i + 1], d[i + 2], d[i + 3], d[i + 3]); i += 4; break;
    case 22: c.drawImage(layers[d[i]], d[i + 1], d[i + 2]); i += 3; break;
    case 23: { const g = c.createLinearGradient(d[i], d[i + 1], d[i + 2], d[i + 3]), s = hex(d[i + 4]); g.addColorStop(0, s); g.addColorStop(0.5, s + '59'); g.addColorStop(1, s + '00'); c.fillStyle = g; c.fill(); i += 5; break; }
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
  layers = [picture(0, w, h), picture(1, w + 60, fans), picture(2, w + 60, fans), picture(15, w + 90, fans)];
}

let shown = {};
function put(id, v) { if (shown[id] !== v) { shown[id] = v; $(id).textContent = v; } }
function bar(el, v) { el.style.transform = `scaleX(${v.toFixed(3)})`; }
const progress = $('progress').firstElementChild;
function hud() {
  const s = readStatus(); if (!s) return;
  put('score', s.score.toLocaleString()); put('streak', `${s.times}× · ${s.streak} in a row${s.auto ? ' · autoplay' : ''}`);
  bar($('blood'), s.blood); bar($('rage'), s.rage); bar(progress, s.progress);
  const ready = s.rage >= 0.5 && !s.raging; $('rage-btn').classList.toggle('ready', ready); put('rage-label', ready ? coarse.matches ? 'Tap' : 'Space' : 'Rage');
}

let before = performance.now();
function frame(ms) {
  requestAnimationFrame(frame);
  const dt = clamp((ms - before) / 1000, 0, 0.05); before = ms;
  pollPad(performance.now());
  if (screen === 'play') {
    if (resuming) { if (ms >= resuming) { resuming = 0; const mine = source; ac.resume().then(() => { if (source === mine) syncClock(true); }); } }
    else if (ac.state === 'running') { syncClock(); B.bg_tick(game, songTime(performance.now())); react(); }
    hud();
  }
  const n = B.bg_frame(game, SCREENS[screen], ms / 1000, dt, !!resuming, page, ROOM);
  replay(c, blood.view(page, n), n);
}

addEventListener('resize', layout);
sendRules(); showSettings(); listSongs(); layout(); requestAnimationFrame(frame);
store('readonly', s => s.getAll()).then(all => { songs = songs.concat(all.filter(s => !songs.some(o => o.id === s.id))); }).catch(() => {}).finally(() => { if (!current) choose(set.song); });
}
