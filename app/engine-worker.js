// Engine worker: the synth's own render/roll/mutate/steer, run off the main thread.
// Every request is { id, op, ... } and gets back { id, ... } (or { id, error }).
import { render, defaults, rng } from '/lab/dsp/engine.js';
import { roll } from '/lab/dsp/roll.js';
import { steer } from '/lab/dsp/cvae.js';
import { features } from '/lab/dsp/gunness.js';

const get = (f) => fetch('/lab/web/' + f).then((r) => (r.ok ? r.json() : null)).catch(() => null);
const ready = Promise.all(['priors.json', 'gunness.json', 'family_refs.json', 'family_fits.json', 'cvae.json', 'presets.json', 'your_presets.json', 'init.json'].map(get))
  .then(([priors, ref, famRefs, famFits, cv, presets, yours, init]) => ({ priors, ref, famRefs, famFits, cv, presets: [...(yours || []), ...(presets || [])], init }));

const initPatch = (D) => ({ ...defaults(), ...(D.init || {}) });

// metal: hats and cymbals from the whoosh engine's metal-noise source (the synth has no hat family of its own)
const METAL = {
  hat: { dec: [25, 260], f: [3500, 10000], rev: [-60, -30] },
  cymbal: { dec: [600, 3000], f: [1800, 6500], rev: [-30, -12] },
};
function rollMetal(kind, D, r) {
  const k = METAL[kind], lg = ([a, b]) => a * Math.pow(b / a, r()), ln = ([a, b]) => a + (b - a) * r();
  const dec = lg(k.dec), f = lg(k.f), type = r() < 0.5 ? 2 : 1;
  return {
    ...initPatch(D), engine: 3,
    w_s_type: r() < 0.75 ? 4 : 0, w_s_metal: ln([-18, 0]), w_s_metal_f: f, w_s_metal_spread: ln([0.3, 1]),
    w_a_len: Math.min(6000, Math.max(100, dec * 1.6)), w_a_att: 0, w_a_dec: dec, w_a_dec_curve: ln([0.6, 2.5]),
    w_f_type: type, w_f_start: f * ln([0.7, 1.3]), w_f_peak: f * ln([1, 1.8]), w_f_end: f * ln([0.6, 1.2]), w_f_q: lg([0.5, 4]),
    w_x_rev: ln(k.rev), w_x_width: ln([0.2, 0.9]), w_p_drive: r() < 0.3 ? ln([3, 14]) : 0, w_p_hp: lg([300, 3000]),
  };
}

// 8 measured features in σ from a typical gun: shown on tiles as the sound's character
function traits(L, R, ref) {
  if (!ref) return null;
  const f = features(Float32Array.from(L, (v, i) => 0.5 * (v + R[i])));
  return Object.fromEntries(Object.keys(ref.median).map((k) => [k, (f[k] - ref.median[k]) / (1.4826 * ref.mad[k] + 1e-9)]));
}
function envelope(L, R, n = 96) {
  const out = new Float32Array(n), step = Math.max(1, Math.floor(L.length / n));
  for (let i = 0; i < n; i++) { let m = 0; for (let j = i * step; j < Math.min(L.length, (i + 1) * step); j++) m = Math.max(m, Math.abs(L[j]), Math.abs(R[j])); out[i] = m; }
  return out;
}

async function handle(m) {
  const D = await ready;
  switch (m.op) {
    case 'resolve': { // a kit "from" string: preset name | init | roll:<family>:<seed>
      const from = m.from || 'init';
      let P;
      if (from === 'init') P = initPatch(D);
      else if (from.startsWith('roll:')) { const [, fam, seed] = from.split(':'); P = (await handle({ op: 'roll', mode: fam, seed: +seed || 1 })).P; }
      else { const pr = D.presets.find((x) => x.name.toLowerCase() === from.toLowerCase()); P = { ...defaults(), ...(pr ? pr.params : {}) }; }
      return { P: { ...P, ...(m.set || {}) } };
    }
    case 'roll': {
      const r = rng(m.seed || 1);
      if (METAL[m.mode]) return { P: rollMetal(m.mode, D, r), s: 0 };
      const { Q, s } = roll(m.mode, { ...initPatch(D), ...(m.P || {}) }, { ...D, r, k: m.k || 4, withScore: true });
      return { P: { ...defaults(), ...Q }, s };
    }
    case 'mutate': {
      const { Q } = roll('mutate', { ...defaults(), ...m.P }, { ...D, r: rng(m.seed || 1), k: m.k || 2, withScore: true });
      return { P: { ...defaults(), ...Q } };
    }
    case 'steer': {
      if (!D.cv) throw new Error('gun space model missing');
      const b = steer(D.cv, m.z, D.cv.cond.map((k) => m.c[k] || 0), D.ref, m.base);
      return { P: { ...m.base, ...b.P, ...m.keep } };
    }
    case 'render': {
      const o = render({ ...defaults(), ...m.P, b_shots: m.P.b_shots ?? 1 });
      return { L: o.L, R: o.R, sr: o.sr, env: envelope(o.L, o.R), traits: m.traits ? traits(o.L, o.R, D.ref) : null, transfer: [o.L.buffer, o.R.buffer] };
    }
    default: throw new Error(`unknown op ${m.op}`);
  }
}

self.onmessage = async (e) => {
  const { id } = e.data;
  try { const { transfer, ...out } = await handle(e.data); self.postMessage({ id, ...out }, transfer || []); }
  catch (err) { self.postMessage({ id, error: String(err?.stack || err) }); }
};
