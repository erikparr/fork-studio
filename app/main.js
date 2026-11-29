// Fork Studio: take a transcribed song, keep its rhythm and phrasing, re-voice every lane with generated sounds.
import { createPool, PRIO } from './pool.js';
import { lanesFromMidi, FAMILIES, hitPitch, BAND } from './song.js';
import { refresh, ensureBuffers, toBuffer, keyOf, blend, morphWeights, describe } from './sound.js';
import { createTransport } from './transport.js';
import { drawTimeline, drawField, drawEnv, laneColor, fmtTime, RULER } from './views.js';
import { bounce } from './export.js';

const $ = (id) => document.getElementById(id);
const ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
const pool = createPool(), T = createTransport(ctx);
const S = { songs: [], song: null, fork: null, lanes: [], length: 0, sel: 0, view: [0, 1], takes: [], take: -1, dirty: false, heard: -1, kit: null };
const lane = () => S.lanes[S.sel];
const famLabel = (f) => FAMILIES.find(([k]) => k === f)?.[1] || f;
const seedNow = () => 1 + Math.floor(Math.random() * 9998);
const PALETTE = 8;

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c.nodeType ? c : document.createTextNode(c));
  return el;
}
const say = (t) => { $('status').textContent = t; };
pool.onBusy((n) => { $('light').classList.toggle('on', n > 0); if (n > 0) say(`rendering ${n}`); else if (/^rendering/.test($('status').textContent)) say('ready'); });

// ---------------------------------------------------------------- songs
async function loadSongs() {
  S.songs = await (await fetch('/api/songs')).json();
  const sel = $('song'); sel.replaceChildren();
  if (!S.songs.length) sel.append(h('option', { value: '' }, 'no songs yet'));
  for (const s of S.songs) {
    sel.append(h('option', { value: JSON.stringify([s.name, null]) }, s.name));
    for (const f of s.forks) sel.append(h('option', { value: JSON.stringify([s.name, f]) }, `   ↳ ${f}`));
  }
  if (S.song) sel.value = JSON.stringify([S.song, S.fork]);
  $('empty').hidden = !!S.songs.length || !!S.song;
}

async function openSong(name, forkName = null) {
  T.stop(); pool.clear();
  const [midi, kit] = await Promise.all([fetch(`/api/song/${encodeURIComponent(name)}/midi`).then((r) => r.arrayBuffer()), S.kit]);
  const { lanes, length } = lanesFromMidi(new Uint8Array(midi), kit);
  Object.assign(S, { song: name, fork: forkName, lanes, length, sel: 0, view: [0, length], takes: [], take: -1, dirty: false, heard: -1 });
  T.setSong(lanes, length, null);
  $('empty').hidden = true;
  if (forkName) applyFork(await (await fetch(`/api/song/${encodeURIComponent(name)}/fork/${encodeURIComponent(forkName)}`)).json());
  $('song').value = JSON.stringify([name, forkName]);
  renderAll();
  // the recording underneath, for A/B (decoding a long file takes a moment; playback starts without it)
  fetch(`/api/song/${encodeURIComponent(name)}/audio`).then((r) => (r.ok ? r.arrayBuffer() : null)).then((b) => b && ctx.decodeAudioData(b))
    .then((buf) => { if (buf && S.song === name) T.source = buf; }).catch(() => {});
  // every lane playable first, then palettes fill in the background, selected lane first
  await Promise.all(lanes.map(async (l) => {
    l.busy = true; renderHeads();
    if (!l.P) l.P = (await pool.run({ op: 'resolve', ...l.from }, { prio: PRIO.play })).P;
    await refresh(pool, ctx, l, length);
    l.busy = false; renderHeads();
    if (l === lane()) { renderStage(); renderStack(); }
  }));
  if (S.song !== name) return;
  if (!S.takes.length) { S.takes.push(snapshot()); S.take = 0; renderTakes(); }
  for (const l of [lane(), ...lanes.filter((x) => x !== lane())]) fillPalette(l, PRIO.idle);
}

// ---------------------------------------------------------------- palette
const tonalNote = (l) => {
  const c = new Map(); for (const h of l.hits) { const { rn } = hitPitch(l, h); c.set(rn, (c.get(rn) || 0) + 1); }
  return [...c].sort((a, b) => b[1] - a[1])[0]?.[0] ?? BAND[0];
};
const tileP = (l, P) => (l.tonal && l.pitch === 'follow' ? { ...P, note: tonalNote(l) } : P);

async function renderTile(l, tile, prio) {
  try {
    const o = await pool.run({ op: 'render', P: tileP(l, tile.P), traits: true }, { prio });
    Object.assign(tile, { env: o.env, traits: o.traits, buffer: toBuffer(ctx, o), pending: false });
  } catch (e) { if (!e.superseded) { tile.pending = false; tile.label = 'failed'; console.error(e); } }
  if (l === lane()) renderPalette();
}
// draw new candidates into every slot that isn't current, pinned or kept
async function fillPalette(l, prio = PRIO.now, mode = 'roll') {
  if (!l.palette.length) { l.palette.push({ P: l.P, label: l.label, pending: true }); l.current = 0; renderTile(l, l.palette[0], prio); }
  const free = [];
  for (let i = 0; i < PALETTE; i++) if (!l.palette[i] || (i !== l.current && !l.pins.includes(i) && !l.palette[i].keep)) free.push(i);
  if (mode === 'roll' && l.palette.length >= PALETTE && prio === PRIO.idle) return; // background fill only fills empties
  const jobs = free.map(async (i) => {
    const seed = seedNow(), tile = { pending: true, label: '…', seed };
    l.palette[i] = tile;
    if (l === lane()) renderPalette();
    try {
      const o = mode === 'nearby'
        ? await pool.run({ op: 'mutate', P: l.P, seed, k: 2 }, { prio })
        : await pool.run({ op: 'roll', mode: l.family, seed }, { prio });
      if (l.palette[i] !== tile) return;
      tile.P = o.P; tile.label = mode === 'nearby' ? `near ${l.label.replace(/^near .*/, 'it')} · ${seed % 100}` : `${famLabel(l.family)} · ${seed}`;
      await renderTile(l, tile, prio);
    } catch (e) { if (!e.superseded) console.error(e); }
  });
  await Promise.all(jobs);
}

function audition(i) {
  const l = lane(), t = l?.palette[i];
  if (!t?.buffer) return;
  T.audition(l, t.buffer); S.heard = i; renderPalette();
}
async function useTile(i) {
  const l = lane(), t = l?.palette[i];
  if (!t?.P) return;
  if (t.buffer) T.audition(l, t.buffer);
  l.P = { ...t.P }; l.label = t.label; l.current = i; l.point = null; S.dirty = true;
  renderStage(); renderStack();
  await relane(l, PRIO.now);
}
async function relane(l, prio = PRIO.now) {
  l.busy = true; renderHeads();
  await refresh(pool, ctx, l, S.length, { prio });
  l.busy = false; renderHeads(); drawNow();
}
function auditionLane(l) {
  const i = Math.max(0, l.hits.findIndex((x) => x.t >= T.now())), hit = l.hits[i] || l.hits[0], { rn, rate } = hitPitch(l, hit);
  const b = l.buffers.get(keyOf(0, rn)); if (b) T.audition(l, b, rate);
}

// ---------------------------------------------------------------- morph field
let morphBusy = false, morphAgain = false, dragging = false;
async function morph(l) {
  if (morphBusy) { morphAgain = true; return; }
  morphBusy = true;
  do {
    morphAgain = false;
    const pins = l.pins.map((i) => l.palette[i]?.P).filter(Boolean);
    if (pins.length < 2 || !l.point) break;
    const first = l.current !== -1 || l.label !== 'morph';
    l.P = blend(pins, morphWeights(pins.length, l.point)); l.label = 'morph'; l.current = -1; S.dirty = true;
    renderStageHead(); if (first) { renderPalette(); renderTakes(); }
    await relane(l, PRIO.now);
  } while (morphAgain);
  morphBusy = false;
  if (!dragging) { renderStack(); if (!T.playing) auditionLane(l); }
}
function fieldPoint(e) {
  const c = $('field'), r = c.getBoundingClientRect(), R = Math.min(r.width, r.height) * 0.38;
  let x = (e.clientX - r.left - r.width / 2) / R, y = (e.clientY - r.top - r.height / 2) / R;
  const m = Math.hypot(x, y); if (m > 1) { x /= m; y /= m; }
  return [x, y];
}
$('field').addEventListener('pointerdown', (e) => {
  const l = lane(); if (!l || l.pins.length < 2) return;
  dragging = true; $('field').setPointerCapture(e.pointerId); l.point = fieldPoint(e); morph(l); drawNow();
});
$('field').addEventListener('pointermove', (e) => { if (!dragging) return; lane().point = fieldPoint(e); morph(lane()); drawNow(); });
$('field').addEventListener('pointerup', () => { if (!dragging) return; dragging = false; if (!morphBusy && !T.playing) auditionLane(lane()); });

// ---------------------------------------------------------------- feel (gun space)
const FEEL = [['noisy', 'noise', 'Flat, noisy spectrum vs. pitched partials'], ['move', 'motion', 'How far the brightness sweeps over the hit'],
  ['crest', 'punch', 'Peak over average: a hard front edge'], ['harsh', 'bite', 'Upper mids (2.5–6k) over lower mids'],
  ['subMid', 'sub', 'Sub (35–90 Hz) against the mids'], ['midLate', 'tail', 'Energy after the first 60 ms']];
async function steerLane(l) {
  const keep = {}; for (const [k, v] of Object.entries(l.P)) if (['len', 'seed', 'note'].includes(k) || /^(b_|s[123]_)/.test(k)) keep[k] = v;
  say('steering…');
  try {
    const { P } = await pool.run({ op: 'steer', z: l.feel.z, c: l.feel.c, base: l.P, keep }, { prio: PRIO.now, tag: 'steer:' + l.key });
    l.P = P; l.label = 'felt'; l.current = -1; S.dirty = true;
    renderStageHead(); renderPalette(); renderStack(); await relane(l); auditionLane(l); say('ready');
  } catch (e) { if (!e.superseded) { console.error(e); say('steer failed'); } }
}

// ---------------------------------------------------------------- takes (whole-kit snapshots)
const snapshot = () => ({ lanes: Object.fromEntries(S.lanes.map((l) => [l.key, { P: l.P, label: l.label, variation: { ...l.variation } }])) });
function renderTakes() {
  $('takes').replaceChildren(...S.takes.map((t, i) => h('button', { class: 'take' + (i === S.take && !S.dirty ? ' now' : ''), onclick: () => recallTake(i), 'data-hint': `<b>Take ${i + 1}</b>: recall this kit` }, String(i + 1))));
}
async function recallTake(i) {
  if (S.dirty) { S.takes.push(snapshot()); }
  const t = S.takes[i]; S.take = i; S.dirty = false;
  const changed = S.lanes.filter((l) => t.lanes[l.key] && t.lanes[l.key].P !== l.P);
  for (const l of changed) Object.assign(l, { P: t.lanes[l.key].P, label: t.lanes[l.key].label, variation: { ...t.lanes[l.key].variation }, current: -1, point: null });
  renderAll();
  await Promise.all(changed.map((l) => relane(l, PRIO.play)));
}
async function rollKit() {
  if (!S.lanes.length) return;
  if (S.dirty || !S.takes.length) S.takes.push(snapshot());
  say('rolling kit…');
  await Promise.all(S.lanes.filter((l) => !l.lock).map(async (l) => {
    const seed = seedNow();
    l.busy = true; renderHeads();
    const { P } = await pool.run({ op: 'roll', mode: l.family, seed }, { prio: PRIO.now });
    l.P = P; l.label = `${famLabel(l.family)} · ${seed}`; l.current = -1; l.point = null;
    if (l === lane()) { renderStage(); renderStack(); }
    await relane(l, PRIO.now);
  }));
  S.takes.push(snapshot()); S.take = S.takes.length - 1; S.dirty = false;
  renderAll(); say('ready');
}

// ---------------------------------------------------------------- forks
const LANE_FIELDS = ['family', 'P', 'label', 'pins', 'point', 'variation', 'gain', 'mute', 'solo', 'decay', 'choke', 'tune', 'octave', 'pitch', 'lock', 'current', 'feel'];
function forkData() {
  return {
    song: S.song, saved: new Date().toISOString(), loop: T.loop, loopOn: T.loopOn, xfade: +$('xfade').value, takes: S.takes,
    lanes: S.lanes.map((l) => ({ key: l.key, ...Object.fromEntries(LANE_FIELDS.map((k) => [k, l[k]])), palette: l.palette.filter((t) => t?.P).map(({ P, label, seed, keep }) => ({ P, label, seed, keep })) })),
  };
}
function applyFork(f) {
  for (const saved of f.lanes || []) {
    const l = S.lanes.find((x) => x.key === saved.key); if (!l) continue;
    for (const k of LANE_FIELDS) if (saved[k] !== undefined) l[k] = saved[k];
    l.palette = (saved.palette || []).map((t) => ({ ...t, pending: true }));
    for (const t of l.palette) renderTile(l, t, PRIO.idle);
  }
  S.takes = f.takes || []; S.take = S.takes.length - 1;
  T.loop = f.loop || null; T.loopOn = !!f.loopOn;
  if (f.xfade != null) { $('xfade').value = f.xfade; T.setXfade(+f.xfade); }
  T.mix();
}
async function saveFork(name) {
  name = name.trim().replace(/[^\w .()-]+/g, '-'); if (!name || !S.song) return;
  const r = await fetch(`/api/song/${encodeURIComponent(S.song)}/fork/${encodeURIComponent(name)}`, { method: 'POST', body: JSON.stringify(forkData()) });
  if (!r.ok) { say('save failed'); return; }
  S.fork = name; await loadSongs(); say(`saved ${name}`); hint(`Saved <b>${name}</b> to out/${S.song}/forks/${name}.json`);
}
function askForkName() {
  const inp = $('forkname'); inp.hidden = false; $('save').hidden = true;
  inp.value = S.fork || `fork ${new Date().toISOString().slice(5, 16).replace('T', ' ').replace(':', 'h')}`;
  inp.focus(); inp.select();
}
$('forkname').addEventListener('keydown', async (e) => {
  if (e.key === 'Enter') { await saveFork(e.target.value); e.target.hidden = true; $('save').hidden = false; }
  if (e.key === 'Escape') { e.target.hidden = true; $('save').hidden = false; }
  e.stopPropagation();
});
$('forkname').addEventListener('blur', (e) => { e.target.hidden = true; $('save').hidden = false; });
$('save').onclick = askForkName;
$('bounce').onclick = async () => {
  if (!S.song) return;
  if (!S.fork) await saveFork(`fork ${new Date().toISOString().slice(5, 16).replace('T', ' ').replace(':', 'h')}`);
  else await saveFork(S.fork);
  $('bounce').disabled = true;
  try {
    const { mix, stems } = await bounce(S.lanes, S.length, { onProgress: say });
    const put = (file, blob) => fetch(`/api/song/${encodeURIComponent(S.song)}/fork/${encodeURIComponent(S.fork)}/file/${encodeURIComponent(file)}`, { method: 'POST', body: blob });
    say('writing…');
    await put('mix.wav', mix);
    for (const [l, b] of stems) await put(`${l.name.replace(/[^\w]+/g, '-')}.wav`, b);
    say('bounced'); hint(`Bounced <b>mix.wav</b> + ${stems.length} stems to out/${S.song}/forks/${S.fork}/`);
  } catch (e) { console.error(e); say('bounce failed'); }
  $('bounce').disabled = false;
};

// ---------------------------------------------------------------- transcription (drop audio anywhere)
async function transcribe(file) {
  $('empty').hidden = false; $('progress').textContent = `uploading ${file.name}…\n`;
  say('transcribing'); $('light').classList.add('on');
  const r = await fetch('/api/transcribe', { method: 'POST', body: file, headers: { 'x-filename': encodeURIComponent(file.name), 'x-model': 'large' } });
  if (!r.ok) { $('progress').textContent += (await r.json()).error; say('failed'); return; }
  const rd = r.body.getReader(), dec = new TextDecoder(); let all = '';
  for (;;) {
    const { done, value } = await rd.read(); if (done) break;
    all += dec.decode(value); const lines = all.trim().split('\n');
    $('progress').textContent = lines.slice(-8).join('\n');
    const last = lines[lines.length - 1]; if (/chunk|generate|Transcrib/i.test(last)) say(last.slice(0, 40));
  }
  const m = /DONE (.+)$/m.exec(all);
  if (!m) { say('transcription failed'); $('light').classList.add('bad'); return; }
  await loadSongs(); await openSong(m[1]);
}
let dragDepth = 0;
addEventListener('dragenter', (e) => { if (e.dataTransfer?.types.includes('Files')) { dragDepth++; $('drop').hidden = false; } });
addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('drop').hidden = true; } });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => { e.preventDefault(); dragDepth = 0; $('drop').hidden = true; const f = e.dataTransfer.files[0]; if (f) transcribe(f); });

// ---------------------------------------------------------------- rendering the UI
function renderAll() { renderHeads(); renderStage(); renderStack(); renderTakes(); $('loop').classList.toggle('on', T.loopOn); }

function renderHeads() {
  const any = S.lanes.some((l) => l.solo);
  $('lane-heads').replaceChildren(...S.lanes.map((l, i) => {
    const tog = (k, label, hintText) => h('button', { class: `tg ${k}` + ((k === 'm' ? l.mute : k === 's' ? l.solo : l.lock) ? ' on' : ''), 'data-hint': hintText,
      onclick: (e) => { e.stopPropagation(); if (k === 'm') l.mute = !l.mute; else if (k === 's') l.solo = !l.solo; else l.lock = !l.lock; T.mix(); renderHeads(); } }, label);
    return h('div', { class: 'lane-head' + (i === S.sel ? ' sel' : '') + (l.mute || (any && !l.solo) ? ' off' : ''), onclick: () => select(i), 'data-hint': `<b>${l.name}</b> · ${l.hits.length} ${l.tonal ? 'notes' : 'hits'} · ${l.label}` },
      h('span', { class: 'dot', style: `background:${laneColor(l)}` }), h('span', { class: 'nm' }, l.name), l.busy ? h('span', { class: 'busy' }) : null,
      tog('m', 'M', '<b>Mute</b> · m'), tog('s', 'S', '<b>Solo</b> · s'), tog('l', 'L', '<b>Lock</b>: roll kit leaves this lane alone'));
  }));
  sizeHeads();
}
function sizeHeads() {
  const c = $('timeline').getBoundingClientRect(), rowH = (c.height - RULER) / Math.max(1, S.lanes.length);
  for (const el of $('lane-heads').children) el.style.height = rowH + 'px';
}
function select(i) { S.sel = Math.max(0, Math.min(S.lanes.length - 1, i)); S.heard = -1; renderAll(); const l = lane(); if (l && !l.palette.length) fillPalette(l, PRIO.now); }

function renderStageHead() {
  const l = lane();
  if (!l) return;
  $('now-lane').replaceChildren(h('span', { class: 'dot', style: `background:${laneColor(l)}` }), `${l.name}`);
  $('now-meta').textContent = `${l.hits.length} ${l.tonal ? 'notes' : 'hits'} · draws from ${famLabel(l.family)}`;
  $('now-name').textContent = l.label;
  const cur = l.palette[l.current];
  $('now-traits').textContent = cur?.traits ? describe(cur.traits, 3) || 'balanced' : l.label === 'morph' ? 'a blend of the pinned sounds' : l.label === 'felt' ? 'steered by feel' : '';
}
function renderStage() { renderStageHead(); renderPalette(); }
function renderPalette() {
  const l = lane(); if (!l) { $('palette').replaceChildren(); return; }
  $('palette').replaceChildren(...Array.from({ length: PALETTE }, (_, i) => {
    const t = l.palette[i];
    if (!t) return h('div', { class: 'tile pending' }, h('span', { class: 'num' }, String(i + 1)), h('canvas'));
    const cv = h('canvas');
    const pinned = l.pins.includes(i);
    const el = h('div', { class: 'tile' + (i === l.current ? ' current' : '') + (i === S.heard ? ' heard' : '') + (t.pending ? ' pending' : ''), role: 'button', tabindex: 0,
      onclick: () => audition(i), ondblclick: () => useTile(i), 'data-hint': `<b>${t.label}</b>${t.traits ? ' · ' + describe(t.traits, 3) : ''}<br>click to hear · double-click to use · ${i + 1} / shift+${i + 1}` },
      h('span', { class: 'num' }, String(i + 1), pinned ? h('span', { class: 'pin' }, ' ◇') : null), cv, h('span', { class: 'lbl' }, t.label), h('span', { class: 'tr' }, describe(t.traits) || ''),
      h('span', { class: 'tools' },
        h('button', { class: pinned ? 'on' : '', 'data-hint': '<b>Pin</b> to the morph field (2–6 pins)', onclick: (e) => { e.stopPropagation(); togglePin(i); } }, '◇'),
        h('button', { class: t.keep ? 'on' : '', 'data-hint': '<b>Keep</b>: re-rolls leave this tile alone', onclick: (e) => { e.stopPropagation(); t.keep = !t.keep; renderPalette(); } }, '✓'),
        h('button', { 'data-hint': '<b>Use</b> this sound on the lane', onclick: (e) => { e.stopPropagation(); useTile(i); } }, '↵')));
    requestAnimationFrame(() => drawEnv(cv, t.env, l, i === l.current));
    return el;
  }));
  $('field-empty').hidden = l.pins.length >= 2;
  drawNow();
}
function togglePin(i) {
  const l = lane(); const at = l.pins.indexOf(i);
  if (at >= 0) l.pins.splice(at, 1); else if (l.pins.length < 6) l.pins.push(i);
  if (l.pins.length >= 2 && !l.point) l.point = [0, 0];
  if (l.pins.length < 2) l.point = null;
  renderPalette();
}

// ---- the stack: cards for the selected lane
function slider({ label, min, max, step, value, fmt = (v) => v, hint: hintText, onInput, onChange, bip = false }) {
  const val = h('span', { class: 'val' }, fmt(value));
  const inp = h('input', { type: 'range', min, max, step, value });
  inp.addEventListener('input', () => { val.textContent = fmt(+inp.value); onInput?.(+inp.value); });
  inp.addEventListener('change', () => onChange?.(+inp.value));
  inp.addEventListener('dblclick', () => { if (bip) { inp.value = 0; val.textContent = fmt(0); onInput?.(0); onChange?.(0); } });
  return h('div', { class: 'row' + (bip ? ' bip' : ''), 'data-hint': hintText }, h('label', {}, label), inp, val);
}
function seg(label, options, value, onPick, hintText) {
  return h('div', { class: 'row', 'data-hint': hintText }, h('label', {}, label),
    h('div', { class: 'seg' }, ...options.map(([k, txt]) => h('button', { class: k === value ? 'on' : '', onclick: () => onPick(k) }, txt))));
}
function card(title, sub, ...body) { return h('section', { class: 'card' }, h('div', { class: 'card-head' }, h('span', { class: 'card-title' }, title), sub ? h('span', { class: 'card-sub' }, sub) : null), ...body); }

function renderStack() {
  const l = lane(), cards = $('cards');
  if (!l) { cards.replaceChildren(card('Start', null, h('p', { class: 'says' }, 'Drop a recording anywhere, or pick a transcribed song in the top bar.'))); return; }
  // SOUND: where new candidates come from
  const fam = h('select', { onchange: (e) => { l.family = e.target.value; renderStageHead(); fillPalette(l, PRIO.now); } }, ...FAMILIES.map(([k, txt]) => h('option', { value: k, selected: k === l.family }, txt)));
  const sound = card('Sound', l.label,
    h('p', { class: 'says' }, 'Roll candidates from a family, then audition them against the groove.'),
    h('div', { class: 'row', 'data-hint': '<b>Family</b>: the generator new candidates come from. Each one is scored against real reference sounds and the best of several kept.' }, h('label', {}, 'draws from'), fam),
    h('div', { class: 'actions' },
      h('button', { class: 'act strong', onclick: () => fillPalette(l, PRIO.now), 'data-hint': '<b>Roll palette</b> · r' }, 'roll palette'),
      h('button', { class: 'act', onclick: () => fillPalette(l, PRIO.now, 'nearby'), 'data-hint': '<b>Nearby</b> · n — variations of the current sound' }, 'nearby'),
      h('button', { class: 'act', 'data-hint': '<b>Back to start</b>: the sound this lane began with', onclick: async () => { l.P = (await pool.run({ op: 'resolve', ...l.from })).P; l.label = l.tonal ? 'start' : 'kit'; l.current = -1; l.point = null; renderStage(); renderStack(); await relane(l); auditionLane(l); } }, 'back to start')));
  // FEEL: gun space, closed-loop
  l.feel ||= { c: {}, z: [0, 0, 0, 0] };
  const isGun = (l.P?.engine | 0) === 0;
  const feel = card('Feel', isGun ? 'gun space' : 'gun sounds only',
    h('p', { class: 'says' }, isGun ? 'Ask for a quality and the engine renders, measures and corrects until it gets there.' : 'These knobs steer gun-engine sounds. Draw from gun, fitted, chug or ping to use them.'),
    ...FEEL.map(([k, label, what]) => slider({ label, min: -2, max: 2, step: 0.1, value: l.feel.c[k] || 0, bip: true, fmt: (v) => (v > 0 ? '+' : '') + v.toFixed(1) + 'σ',
      hint: `<b>${label}</b>: ${what}. In σ from a typical gun. Release to steer · double-click resets.`, onInput: (v) => { l.feel.c[k] = v; }, onChange: () => steerLane(l) })),
    h('div', { class: 'actions' },
      h('button', { class: 'act', 'data-hint': '<b>New shape</b>: same qualities, a different sound underneath', onclick: () => { l.feel.z = l.feel.z.map(() => (Math.random() * 2 - 1) * 1.2); steerLane(l); } }, 'new shape'),
      h('button', { class: 'act', onclick: () => { l.feel.c = {}; renderStack(); }, 'data-hint': 'Zero all six' }, 'reset')));
  if (!isGun) feel.classList.add('disabled');
  // VARIATION: per-hit takes
  const v = l.variation;
  const says = { off: 'Every hit plays the same sound.', cycle: `Hits cycle through ${v.count} nearby versions, like round-robin samples.`, evolve: `The sound drifts through ${v.count} steps from the start of the song to the end.` };
  const variation = card('Variation', v.mode === 'off' ? 'off' : `${v.mode} · ${v.count}`,
    h('p', { class: 'says' }, says[v.mode]),
    seg('mode', [['off', 'off'], ['cycle', 'cycle'], ['evolve', 'evolve']], v.mode, (m) => { v.mode = m; S.dirty = true; renderStack(); relane(l); }, '<b>cycle</b>: round-robin neighbours · <b>evolve</b>: a chain of small mutations spread across the song'),
    slider({ label: 'versions', min: 2, max: 16, step: 1, value: v.count, hint: 'How many versions to make', onChange: (n) => { v.count = n; S.dirty = true; renderStack(); if (v.mode !== 'off') relane(l); } }));
  // PLAY: playback-only settings (no re-render)
  const rows = [
    slider({ label: 'level', min: -30, max: 6, step: 0.5, value: l.gain, fmt: (x) => `${x > 0 ? '+' : ''}${x} dB`, hint: 'Lane level', onInput: (x) => { l.gain = x; T.mix(); } }),
    slider({ label: 'decay', min: 0, max: 2000, step: 10, value: l.decay, fmt: (x) => (x ? `${x} ms` : 'full'), hint: '<b>Decay</b>: fade each hit out by this time (0 = the whole sound)', onInput: (x) => { l.decay = x; } }),
    slider({ label: 'tune', min: -24, max: 24, step: 1, value: l.tune, fmt: (x) => `${x > 0 ? '+' : ''}${x} st`, hint: '<b>Tune</b>: resample up or down', onInput: (x) => { l.tune = x; } }),
    h('div', { class: 'row', 'data-hint': '<b>Choke</b>: a new hit cuts the one still ringing' }, h('label', {}, 'choke'), h('button', { class: 'toggle' + (l.choke ? ' on' : ''), onclick: (e) => { l.choke = !l.choke; e.target.classList.toggle('on', l.choke); } })),
  ];
  if (l.tonal) {
    rows.push(seg('pitch', [['follow', 'follow notes'], ['fixed', 'one pitch']], l.pitch, async (p) => { l.pitch = p; renderStack(); await ensureBuffers(pool, ctx, l, S.length, PRIO.now); }, '<b>follow</b>: play the part\'s melody · <b>one pitch</b>: use its rhythm only'));
    rows.push(slider({ label: 'octave', min: -4, max: 2, step: 1, value: l.octave, fmt: (x) => `${x > 0 ? '+' : ''}${x}`, hint: 'Shift the part by octaves before it reaches the engine', onChange: async (x) => { l.octave = x; await ensureBuffers(pool, ctx, l, S.length, PRIO.now); } }));
  }
  cards.replaceChildren(sound, feel, variation, card('Play', null, ...rows));
}

// ---------------------------------------------------------------- timeline interaction
let rulerDrag = null;
const tAt = (e) => { const r = $('timeline').getBoundingClientRect(); return S.view[0] + ((e.clientX - r.left) / r.width) * (S.view[1] - S.view[0]); };
$('timeline').addEventListener('pointerdown', (e) => {
  if (!S.lanes.length) return;
  const r = $('timeline').getBoundingClientRect(), y = e.clientY - r.top;
  if (y < RULER) { rulerDrag = { t0: tAt(e), x0: e.clientX, moved: false }; $('timeline').setPointerCapture(e.pointerId); return; }
  select(Math.floor((y - RULER) / ((r.height - RULER) / S.lanes.length)));
});
$('timeline').addEventListener('pointermove', (e) => {
  if (!rulerDrag) return;
  if (Math.abs(e.clientX - rulerDrag.x0) > 4) rulerDrag.moved = true;
  if (rulerDrag.moved) { const t = Math.max(0, Math.min(S.length, tAt(e))); T.loop = [Math.min(rulerDrag.t0, t), Math.max(rulerDrag.t0, t)]; T.loopOn = true; $('loop').classList.add('on'); }
});
$('timeline').addEventListener('pointerup', (e) => {
  if (!rulerDrag) return;
  if (!rulerDrag.moved) T.seek(tAt(e));
  else if (T.playing) { T.stop(); T.play(T.loop[0]); }
  rulerDrag = null;
});
$('timeline').addEventListener('dblclick', (e) => {
  const r = $('timeline').getBoundingClientRect(); if (e.clientY - r.top >= RULER) return;
  const full = S.view[0] <= 0 && S.view[1] >= S.length;
  S.view = T.loop && full ? [Math.max(0, T.loop[0] - 1), Math.min(S.length, T.loop[1] + 1)] : [0, S.length];
});
$('timeline').addEventListener('wheel', (e) => {
  e.preventDefault();
  const span = S.view[1] - S.view[0];
  if (e.ctrlKey || e.metaKey) {
    const t = tAt(e), f = Math.exp(e.deltaY * 0.01), ns = Math.max(2, Math.min(S.length, span * f));
    const a = t - ((t - S.view[0]) / span) * ns; S.view = [Math.max(0, a), Math.max(0, a) + ns];
  } else {
    const d = ((e.shiftKey ? e.deltaY : e.deltaX) / $('timeline').clientWidth) * span;
    const a = Math.max(0, Math.min(S.length - span, S.view[0] + d)); S.view = [a, a + span];
  }
  if (S.view[1] > S.length) S.view = [Math.max(0, S.length - (S.view[1] - S.view[0])), S.length];
}, { passive: false });

// ---------------------------------------------------------------- transport & keys
function togglePlay() { if (!S.lanes.length) return; if (T.playing) T.stop(); else T.play(); }
$('play').onclick = togglePlay;
$('loop').onclick = () => { if (!T.loop) T.loop = [S.view[0], Math.min(S.length, S.view[0] + (S.view[1] - S.view[0]) / 4)]; T.loopOn = !T.loopOn; $('loop').classList.toggle('on', T.loopOn); if (T.playing) { T.stop(); T.play(); } };
$('rollkit').onclick = rollKit;
$('roll').onclick = () => lane() && fillPalette(lane(), PRIO.now);
$('nearby').onclick = () => lane() && fillPalette(lane(), PRIO.now, 'nearby');
$('xfade').addEventListener('input', (e) => T.setXfade(+e.target.value));
$('song').addEventListener('change', (e) => { if (!e.target.value) return; const [name, fork] = JSON.parse(e.target.value); openSong(name, fork); });

addEventListener('keydown', (e) => {
  if (e.target.matches('input[type=text], input:not([type]), select, textarea')) return;
  if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); askForkName(); return; }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const l = lane();
  const digit = /^Digit([1-8])$/.exec(e.code);
  if (digit) { const i = +digit[1] - 1; if (e.shiftKey) useTile(i); else audition(i); return; }
  switch (e.key) {
    case ' ': e.preventDefault(); togglePlay(); break;
    case 'ArrowUp': e.preventDefault(); select(S.sel - 1); break;
    case 'ArrowDown': e.preventDefault(); select(S.sel + 1); break;
    case 'Enter': if (S.heard >= 0) useTile(S.heard); break;
    case 'r': if (l) fillPalette(l, PRIO.now); break;
    case 'n': if (l) fillPalette(l, PRIO.now, 'nearby'); break;
    case 'k': rollKit(); break;
    case 'l': $('loop').click(); break;
    case 'm': if (l) { l.mute = !l.mute; T.mix(); renderHeads(); } break;
    case 's': if (l) { l.solo = !l.solo; T.mix(); renderHeads(); } break;
    case 'Home': T.seek(T.loopOn && T.loop ? T.loop[0] : 0); break;
  }
});

// ---------------------------------------------------------------- hint line
const DEFAULT_HINT = 'Hover anything to see what it does.';
let hintHold = 0;
function hint(html) { $('hint').innerHTML = html; hintHold = performance.now() + 4000; }
document.addEventListener('mouseover', (e) => {
  if (performance.now() < hintHold) return;
  const el = e.target.closest('[data-hint]'); $('hint').innerHTML = el ? el.getAttribute('data-hint') : DEFAULT_HINT;
});

// ---------------------------------------------------------------- frame loop
let needField = true;
const drawNow = () => { needField = true; };
function frame() {
  const now = T.now();
  $('clock').textContent = S.lanes.length ? `${fmtTime(now)} / ${fmtTime(S.length).replace(/\.\d$/, '')}` : '0:00.0';
  $('play').classList.toggle('on', T.playing); $('play').textContent = T.playing ? '❚❚' : '▶';
  // keep the playhead in view while playing
  if (T.playing && (now > S.view[1] || now < S.view[0])) { const span = S.view[1] - S.view[0]; const a = Math.max(0, Math.min(S.length - span, now - span * 0.1)); S.view = [a, a + span]; }
  drawTimeline($('timeline'), { lanes: S.lanes, sel: S.sel, view: S.view, length: S.length, now, playing: T.playing, loop: T.loop, loopOn: T.loopOn, audible: (l) => !l.mute && (l.solo || !S.lanes.some((x) => x.solo)) });
  if (needField || dragging) { drawField($('field'), lane(), S); needField = false; }
  requestAnimationFrame(frame);
}
addEventListener('resize', () => { sizeHeads(); drawNow(); });

// ---------------------------------------------------------------- boot
S.kit = fetch('/lab/cli/kit.default.json').then((r) => r.json());
T.setXfade(+$('xfade').value);
renderAll();
requestAnimationFrame(frame);
loadSongs().then(() => { if (S.songs[0]) openSong(S.songs[0].name); });
