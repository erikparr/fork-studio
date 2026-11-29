#!/usr/bin/env node
// MIDI player: renders the drum channel (and optionally a bass track) of a MIDI file through the engines.
// Each voice is rendered once per pitch and cached, then hits are mixed with velocity, choke and decay.
//
//   node cli/midi.js song.mid [-o out/song.wav] [--kit cli/kit.default.json] [--bass] [--stems]
//                             [--only kick,snare] [--velcurve 1.5] [--no-norm] [--play]
//   node cli/midi.js song.mid --list          tracks, drum notes and which voice each maps to
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { basename, dirname, join } from 'path';
import { spawnSync } from 'child_process';
import { render, encodeWav, defaults, SPEC_BY_ID, rng, SR } from '../dsp/engine.js';
import { roll } from '../dsp/roll.js';
import { readMidi } from './smf.js';

const ROOT = new URL('..', import.meta.url).pathname;
const data = (f) => { try { return JSON.parse(readFileSync(join(ROOT, 'web', f), 'utf8')); } catch { return null; } };
const DATA = { priors: data('priors.json'), ref: data('gunness.json'), famRefs: data('family_refs.json'), famFits: data('family_fits.json') };
const PRESETS = [...(data('your_presets.json') || []), ...(data('presets.json') || [])];
const NOTE_RANGE = [SPEC_BY_ID.note.min, SPEC_BY_ID.note.max];

// ---------------------------------------------------------------- args
const argv = process.argv.slice(2), pos = [], opt = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--') || a === '-o') { const k = a.replace(/^-+/, ''); const nx = argv[i + 1]; if (nx === undefined || /^-[-a-z]/i.test(nx)) opt[k] = true; else opt[k] = argv[++i]; }
  else pos.push(a);
}
const die = (m) => { console.error(m); process.exit(1); };
if (!pos[0]) { console.log(readFileSync(new URL(import.meta.url).pathname, 'utf8').split('\n').slice(1, 8).map((l) => l.replace(/^\/\/ ?/, '')).join('\n')); process.exit(0); }

const midi = readMidi(readFileSync(pos[0]));
const kit = JSON.parse(readFileSync(opt.kit || join(ROOT, 'cli', 'kit.default.json'), 'utf8')).voices;
const only = opt.only ? new Set(String(opt.only).split(',')) : null;
const active = Object.entries(kit).filter(([name, v]) => (!only || only.has(name)) && (v.track ? opt.bass : true));

// ---------------------------------------------------------------- note → voice
const byNote = new Map();
for (const [name, v] of active) for (const n of v.notes || []) byNote.set(n, name);
function voiceFor(n) {
  if (n.ch === 9) return byNote.get(n.note);
  return active.find(([, v]) => v.track && n.track.toLowerCase().includes(v.track.toLowerCase()))?.[0];
}

if (opt.list) {
  const count = new Map();
  for (const n of midi.notes) { const k = n.ch === 9 ? `drum ${n.note}` : `${n.track} (ch ${n.ch + 1})`; count.set(k, (count.get(k) || 0) + 1); }
  console.log(`${pos[0]}  ${midi.length.toFixed(2)}s  tracks: ${midi.tracks.filter(Boolean).join(', ')}`);
  for (const [k, c] of [...count].sort()) {
    const n = midi.notes.find((x) => (x.ch === 9 ? `drum ${x.note}` : `${x.track} (ch ${x.ch + 1})`) === k);
    console.log(`  ${k.padEnd(28)} ${String(c).padStart(5)} hits  → ${voiceFor(n) || '(unmapped)'}`);
  }
  process.exit(0);
}

// ---------------------------------------------------------------- voices
function loadPatch(from) {
  if (!from || from === 'init') return { ...defaults(), ...(data('init.json') || {}) };
  if (from.startsWith('roll:')) {
    const [, family, seed] = from.split(':');
    const { Q } = roll(family, loadPatch('init'), { ...DATA, r: rng(+seed || 1), k: 5 });
    return { ...defaults(), ...Q };
  }
  if (existsSync(from)) { const j = JSON.parse(readFileSync(from, 'utf8')); return { ...defaults(), ...(j.params || j) }; }
  const pr = PRESETS.find((x) => x.name.toLowerCase() === from.toLowerCase());
  if (!pr) die(`kit: no preset or file "${from}"`);
  return { ...defaults(), ...pr.params };
}
const fold = (n) => { while (n > NOTE_RANGE[1]) n -= 12; while (n < NOTE_RANGE[0]) n += 12; return n; };

const bases = new Map(), cache = new Map();
function sample(name, midiNote) {
  const v = kit[name];
  const patchNote = v.pitched ? fold(midiNote) : null;
  const st = (v.tune || 0) + (v.tuneStep ? v.tuneStep * Math.max(0, (v.notes || []).indexOf(midiNote)) : 0);
  const key = `${name}:${patchNote}:${st}`;
  if (cache.has(key)) return cache.get(key);
  if (!bases.has(name)) bases.set(name, { ...loadPatch(v.from), ...(v.set || {}) });
  const P = { ...bases.get(name) };
  if (patchNote !== null) P.note = patchNote;
  const o = render(P);
  const buf = st ? [resample(o.L, st), resample(o.R, st)] : [o.L, o.R];
  cache.set(key, buf);
  return buf;
}
function resample(x, st) {
  const r = Math.pow(2, st / 12), n = Math.floor(x.length / r), y = new Float32Array(n);
  for (let i = 0; i < n; i++) { const t = i * r, j = Math.floor(t); y[i] = x[j] + (t - j) * ((x[j + 1] ?? x[j]) - x[j]); }
  return y;
}

// ---------------------------------------------------------------- mix
const hits = midi.notes.map((n) => ({ ...n, voice: voiceFor(n) })).filter((h) => h.voice);
if (!hits.length) die('no notes map to the kit (try --list)');

// choke: each hit may only sound until the next hit in its choke group
const groups = new Map();
for (const h of hits) { const v = kit[h.voice], g = v.chokeGroup || (v.choke ? h.voice : null); if (g) (groups.get(g) || groups.set(g, []).get(g)).push(h); }
for (const g of groups.values()) for (let i = 0; i < g.length - 1; i++) g[i].until = g[i + 1].t;

const t0 = performance.now(), velCurve = +(opt.velcurve ?? 1.5), FADE = Math.round(0.004 * SR);
const tail = Math.max(...hits.map((h) => sample(h.voice, h.note)[0].length));
const len = Math.ceil(hits[hits.length - 1].t * SR) + tail;
const mix = [new Float32Array(len), new Float32Array(len)], stems = {};
for (const h of hits) {
  const v = kit[h.voice], [L, R] = sample(h.voice, h.note);
  const start = Math.round(h.t * SR);
  let n = L.length;
  if (v.decay) n = Math.min(n, Math.round(v.decay / 1000 * SR));
  if (h.until !== undefined) n = Math.min(n, Math.round(h.until * SR) - start + FADE);
  const fadeLen = v.decay ? Math.max(FADE, n >> 1) : FADE; // decay: cosine fade over the second half
  const g = Math.pow(10, (v.gain || 0) / 20) * Math.pow(h.vel / 127, velCurve);
  const outs = [mix];
  if (opt.stems) outs.push(stems[h.voice] ||= [new Float32Array(len), new Float32Array(len)]);
  for (let i = 0; i < n; i++) {
    const k = n - i, e = n < L.length && k < fadeLen ? 0.5 - 0.5 * Math.cos(Math.PI * k / fadeLen) : 1;
    for (const [oL, oR] of outs) { oL[start + i] += L[i] * g * e; oR[start + i] += R[i] * g * e; }
  }
}

// normalize to −1 dBFS (stems get the same gain so they still sum to the mix)
let pk = 0; for (const x of mix) for (const s of x) pk = Math.max(pk, Math.abs(s));
const norm = opt['no-norm'] || !pk ? 1 : Math.pow(10, -1 / 20) / pk;
const out = (opt.o || join(ROOT, 'out', basename(pos[0]).replace(/\.midi?$/i, '') + '.drums.wav')).replace(/\.wav$/, '');
mkdirSync(dirname(out), { recursive: true });
const write = (path, [L, R]) => writeFileSync(path, Buffer.from(encodeWav(L.map((s) => s * norm), R.map((s) => s * norm), SR)));
write(out + '.wav', mix);
for (const [name, b] of Object.entries(stems)) write(`${out}.${name}.wav`, b);

const per = {}; for (const h of hits) per[h.voice] = (per[h.voice] || 0) + 1;
console.log(`${basename(out)}.wav  ${(len / SR).toFixed(2)}s  ${hits.length} hits (${Object.entries(per).map(([k, c]) => `${k} ${c}`).join(', ')})  ${cache.size} renders  (${(performance.now() - t0).toFixed(0)} ms)`);
if (opt.stems) console.log(`  stems: ${Object.keys(stems).join(', ')}`);
if (opt.play) spawnSync(process.platform === 'darwin' ? 'afplay' : 'ffplay', process.platform === 'darwin' ? [out + '.wav'] : ['-autoexit', '-nodisp', out + '.wav'], { stdio: 'inherit' });
