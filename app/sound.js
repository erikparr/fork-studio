// Turning a lane's sound state into AudioBuffers: variants, per-pitch renders, morphing between pinned sounds.
import { SPEC, toNorm, fromNorm } from '/lab/dsp/engine.js';
import { PRIO } from './pool.js';
import { hitPitch, hitVariant } from './song.js';

export const keyOf = (v, rn) => `${v}:${rn ?? 'x'}`;

export function toBuffer(ctx, { L, R, sr }) {
  const b = ctx.createBuffer(2, L.length, sr); b.copyToChannel(L, 0); b.copyToChannel(R, 1); return b;
}

// every (variant, render note) a lane's hits need
export function neededKeys(lane, length) {
  const keys = new Map();
  lane.hits.forEach((h, i) => { const v = hitVariant(lane, i, h, length), { rn } = hitPitch(lane, h); keys.set(keyOf(v, rn), { v, rn }); });
  return keys;
}

// render whatever is missing for the current version; stale results (lane changed meanwhile) are dropped
export async function ensureBuffers(pool, ctx, lane, length, prio = PRIO.play) {
  const ver = lane.version, jobs = [];
  for (const [k, { v, rn }] of neededKeys(lane, length)) {
    if (lane.buffers.has(k)) continue;
    const P = lane.variants[v] || lane.P;
    jobs.push(pool.run({ op: 'render', P: rn == null ? P : { ...P, note: rn } }, { prio }).then((o) => {
      if (lane.version === ver) lane.buffers.set(k, toBuffer(ctx, o));
    }).catch((e) => { if (!e.superseded) console.error(e); }));
  }
  await Promise.all(jobs);
}

// the lane's sound changed: drop buffers, rebuild variants (cheap mutates), render again
export async function refresh(pool, ctx, lane, length, { prio = PRIO.play } = {}) {
  lane.version++; lane.buffers = new Map();
  const ver = lane.version, { mode, count } = lane.variation;
  lane.variants = [lane.P];
  if (mode !== 'off' && count > 1) {
    // cycle: independent neighbours of the sound; evolve: each step mutates the previous one, so it drifts
    let prev = lane.P;
    for (let k = 1; k < count; k++) {
      const base = mode === 'evolve' ? prev : lane.P;
      const { P } = await pool.run({ op: 'mutate', P: base, seed: 1000 * lane.version + k, k: 2 }, { prio });
      if (lane.version !== ver) return;
      lane.variants.push(P); prev = P;
    }
  }
  await ensureBuffers(pool, ctx, lane, length, prio);
}

// RBF blend of the pinned palette sounds at a point in the unit disc. Pins sit evenly round the ring.
export const pinPos = (i, n) => { const a = -Math.PI / 2 + (2 * Math.PI * i) / n; return [Math.cos(a), Math.sin(a)]; };
export function morphWeights(n, [x, y], width = 0.55) {
  const w = Array.from({ length: n }, (_, i) => { const [px, py] = pinPos(i, n); return Math.exp(-((x - px) ** 2 + (y - py) ** 2) / (2 * width * width)); });
  const s = w.reduce((a, b) => a + b, 0) || 1;
  return w.map((v) => v / s);
}
export function blend(patches, weights) {
  // params only blend within one engine: use the pins that share the dominant pin's engine
  const top = weights.indexOf(Math.max(...weights)), eng = patches[top].engine | 0;
  const idx = patches.map((p, i) => i).filter((i) => (patches[i].engine | 0) === eng);
  const ws = idx.map((i) => weights[i]), s = ws.reduce((a, b) => a + b, 0) || 1;
  const P = { ...patches[top] };
  for (const sp of SPEC) {
    if (sp.scale === 'int' || sp.id === 'engine' || sp.id === 'seed') continue; // categorical: the dominant pin's
    let u = 0; idx.forEach((i, j) => { u += (ws[j] / s) * toNorm(sp, patches[i][sp.id] ?? sp.def); });
    P[sp.id] = fromNorm(sp, u);
  }
  return P;
}

// short character words from the measured features (σ from a typical gun)
const WORDS = { noisy: ['noisy', 'tonal'], peaky: ['ringing', 'smooth'], move: ['moving', 'static'], crest: ['punchy', 'flat'], harsh: ['biting', 'soft'], subMid: ['subby', 'thin'], midSustain: ['held', 'clipped'], midLate: ['long tail', 'tight'] };
export function describe(traits, n = 2) {
  if (!traits) return '';
  return Object.entries(traits).filter(([k, v]) => WORDS[k] && Math.abs(v) > 0.6).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, n)
    .map(([k, v]) => WORDS[k][v > 0 ? 0 : 1]).join(' · ');
}
