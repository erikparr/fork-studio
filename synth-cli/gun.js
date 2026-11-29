#!/usr/bin/env node
// Headless front end for the engine: render, roll, mutate, steer (gun space), fit, stems.
// Uses the same modules and data files as the browser UI, so a patch renders identically in both.
//
//   node cli/gun.js presets
//   node cli/gun.js render "filament B" [-o out/x.wav] [--set k=v ...] [--stems]
//   node cli/gun.js render out/patch.json
//   node cli/gun.js roll gun|fitted|snare|ping|chug|808|whoosh|atmos [-n 4] [--seed 7] [--k 5]
//   node cli/gun.js mutate "rivet E" [-n 4] [--seed 7] [--amt 0.06]
//   node cli/gun.js space --noise 1 --motion -0.5 --punch 0 --bite 0 --sub 0 --tail 1 [--z 0,0,0,0] [--base "rivet E"]
//   node cli/gun.js fit ref.wav [--from "rivet E"] [--engine gun|snare] [--scale 0.6]
//   node cli/gun.js score out/patch.json      gun-ness + the 8 features
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { basename, dirname, join } from 'path';
import { render, renderStems, encodeWav, defaults, SPEC_BY_ID, rng, SR } from '../dsp/engine.js';
import { roll } from '../dsp/roll.js';
import { steer, decodeCV } from '../dsp/cvae.js';
import { features, gunScore, FEATURE_KEYS } from '../dsp/gunness.js';
import { fitTo } from '../dsp/fitstages.js';
import { readWav } from '../fit/lib.js';

const ROOT = new URL('..', import.meta.url).pathname;
const data = (f) => { try { return JSON.parse(readFileSync(join(ROOT, 'web', f), 'utf8')); } catch { return null; } };
const DATA = { priors: data('priors.json'), ref: data('gunness.json'), famRefs: data('family_refs.json'), famFits: data('family_fits.json'), cv: data('cvae.json') };
const PRESETS = [...(data('your_presets.json') || []), ...(data('presets.json') || [])];
const ENGINE_ID = { gun: 0, snare: 1, 808: 2, whoosh: 3, atmos: 4 };
// UI label -> CVAE condition key (peaky and midSustain stay at 0, as in the UI)
const SPACE = { noise: 'noisy', motion: 'move', punch: 'crest', bite: 'harsh', sub: 'subMid', tail: 'midLate' };

// ---------------------------------------------------------------- args
const argv = process.argv.slice(2), cmd = argv.shift();
const pos = [], opt = {}, sets = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--set') sets.push(argv[++i]);
  else if (a.startsWith('--') || a === '-o' || a === '-n') { const k = a.replace(/^-+/, ''); const nx = argv[i + 1]; if (nx === undefined || nx.startsWith('--')) opt[k] = true; else opt[k] = argv[++i]; }
  else pos.push(a);
}
const num = (k, d) => (opt[k] === undefined ? d : +opt[k]);

// ---------------------------------------------------------------- patches
function loadPatch(name) {
  if (!name || name === 'init') return { ...defaults(), ...(data('init.json') || {}) };
  if (existsSync(name)) { const j = JSON.parse(readFileSync(name, 'utf8')); return { ...defaults(), ...(j.params || j) }; }
  const pr = PRESETS.find((x) => x.name.toLowerCase() === name.toLowerCase());
  if (!pr) die(`no preset or file "${name}". Try: node cli/gun.js presets`);
  return { ...defaults(), ...pr.params };
}
function applySets(P) {
  for (const s of sets) {
    const [k, v] = s.split('='); if (!SPEC_BY_ID[k]) die(`unknown param "${k}"`);
    const sp = SPEC_BY_ID[k]; P[k] = Math.min(sp.max, Math.max(sp.min, +v));
  }
  return P;
}
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
function outBase(fallback) { const o = opt.o || opt.out; return o ? o.replace(/\.(wav|json)$/, '') : join(ROOT, 'out', fallback); }

function mono(o) { return Float32Array.from(o.L, (v, i) => 0.5 * (v + o.R[i])); }
function describe(P) {
  const o = render({ ...P, b_shots: 1 }), f = features(mono(o));
  const s = DATA.ref ? gunScore(f, DATA.ref) : NaN;
  return { score: s, f };
}
function write(base, P, { stems = false, quiet = false } = {}) {
  mkdirSync(dirname(base), { recursive: true });
  const t0 = performance.now(), o = render(P), ms = performance.now() - t0;
  writeFileSync(base + '.wav', Buffer.from(encodeWav(o.L, o.R, o.sr)));
  writeFileSync(base + '.json', JSON.stringify(P, null, 1));
  let pk = 0, ss = 0; for (const x of [o.L, o.R]) for (const v of x) { pk = Math.max(pk, Math.abs(v)); ss += v * v; }
  if (!quiet) {
    // gun-ness is measured against fitted guns, so it only means something for the gun engine
    const gn = (P.engine | 0) === 0 ? `  gun-ness ${describe(P).score.toFixed(2)}` : '';
    console.log(`${basename(base)}.wav  ${(o.L.length / o.sr).toFixed(2)}s  rms ${(10 * Math.log10(ss / (2 * o.L.length))).toFixed(1)} dB${gn}  (${ms.toFixed(0)} ms)`);
  }
  if (stems) {
    const st = renderStems(P, o);
    for (const [name, [L, R]] of Object.entries(st)) writeFileSync(`${base}.${slug(name)}.wav`, Buffer.from(encodeWav(L, R, o.sr)));
    console.log(`  stems: ${Object.keys(st).join(', ')}`);
  }
}
function die(m) { console.error(m); process.exit(1); }

// ---------------------------------------------------------------- commands
const cmds = {
  presets() {
    for (const p of PRESETS) console.log(`${p.name.padEnd(16)} engine=${['gun', 'snare', '808', 'whoosh', 'atmos'][p.params.engine | 0]}  note=${p.params.note}`);
  },
  render() {
    const name = pos[0] || 'init', P = applySets(loadPatch(name));
    write(outBase(slug(basename(name).replace(/\.json$/, ''))), P, { stems: !!opt.stems });
  },
  roll() {
    const mode = pos[0] || 'gun', n = num('n', 1), r = rng(num('seed', Date.now() % 1e9));
    if (!['fitted', 'gun', 'snare', 'ping', 'chug', '808', 'whoosh', 'atmos', 'flute'].includes(mode)) die(`unknown family "${mode}"`);
    let P = applySets(loadPatch(opt.from || 'init'));
    for (let i = 0; i < n; i++) {
      const { Q, s } = roll(mode, P, { ...DATA, r, k: num('k', 5), withScore: true });
      write(outBase(`${mode}-${String(i + 1).padStart(2, '0')}`), applySets({ ...defaults(), ...Q }), { stems: !!opt.stems });
      if (opt.chain) P = Q;
    }
  },
  mutate() {
    const P = applySets(loadPatch(pos[0] || 'init')), n = num('n', 4), r = rng(num('seed', Date.now() % 1e9));
    for (let i = 0; i < n; i++) {
      // mutate draws k candidates near the anchor and keeps the most in-family one that doesn't grow a tail
      const { Q } = roll('mutate', P, { ...DATA, r, k: num('k', 4), withScore: true });
      write(outBase(`${slug(basename(pos[0] || 'init'))}-mut-${String(i + 1).padStart(2, '0')}`), Q);
    }
  },
  space() {
    if (!DATA.cv) die('web/cvae.json missing');
    const base = applySets(loadPatch(opt.base || 'init'));
    const z = opt.z ? String(opt.z).split(',').map(Number) : [0, 0, 0, 0];
    const c = DATA.cv.cond.map((k) => { const ui = Object.entries(SPACE).find(([, v]) => v === k)?.[0]; return Math.max(-4, Math.min(4, num(ui, 0))); });
    // what the space leaves alone: note, length, seed, burst, samples
    const keep = Object.fromEntries(Object.keys(base).filter((k) => ['len', 'seed', 'note'].includes(k) || /^(b_|s[123]_)/.test(k)).map((k) => [k, base[k]]));
    const out = opt.open ? { P: decodeCV(DATA.cv, z, c, base) } : steer(DATA.cv, z, c, DATA.ref, { ...base, ...keep });
    const P = { ...defaults(), ...base, ...out.P, ...keep };
    if (out.measured) console.log('target  ', c.map((v) => v.toFixed(2)).join(' '), '\nmeasured', out.measured.map((v) => v.toFixed(2)).join(' '), `  (${DATA.cv.cond.join(' ')})`);
    write(outBase(`space-${Object.keys(SPACE).map((k) => num(k, 0)).join('_')}`), P);
  },
  fit() {
    if (!pos[0]) die('usage: fit ref.wav [--from preset] [--engine gun|snare]');
    const w = readWav(pos[0]); let x = w.mono;
    if (w.sr !== SR) { const r = w.sr / SR, n = Math.floor(x.length / r), y = new Float32Array(n); for (let i = 0; i < n; i++) { const t = i * r, j = Math.floor(t); y[i] = x[j] + (t - j) * ((x[j + 1] ?? x[j]) - x[j]); } x = y; }
    let P0 = loadPatch(opt.from || (opt.engine === 'snare' ? null : 'init'));
    if (opt.engine) P0 = { ...P0, engine: ENGINE_ID[opt.engine] ?? die(`engine must be gun or snare`) };
    const t0 = Date.now();
    const out = fitTo(x, P0, { scale: num('scale', 0.6), onProgress: (p) => console.log(`  [${p.i}/${p.of}] ${p.stage.padEnd(14)} loss ${p.loss.toFixed(3)}  ${((Date.now() - t0) / 1000).toFixed(0)}s`) });
    write(outBase(`fit-${slug(basename(pos[0]).replace(/\.\w+$/, ''))}`), { ...defaults(), ...out.P });
  },
  score() {
    const P = applySets(loadPatch(pos[0] || 'init')), { score, f } = describe(P);
    console.log(`gun-ness ${score.toFixed(3)} (lower = more gun-like; fitted presets ~0.8)`);
    for (const k of FEATURE_KEYS) console.log(`  ${k.padEnd(11)} ${f[k].toFixed(2).padStart(8)}   ref median ${DATA.ref.median[k].toFixed(2)}  (${((f[k] - DATA.ref.median[k]) / (1.4826 * DATA.ref.mad[k])).toFixed(2)}σ)`);
  },
};
if (!cmds[cmd]) { console.log(readFileSync(new URL(import.meta.url).pathname, 'utf8').split('\n').slice(1, 14).map((l) => l.replace(/^\/\/ ?/, '')).join('\n')); process.exit(cmd ? 1 : 0); }
cmds[cmd]();
