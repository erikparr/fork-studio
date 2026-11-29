// Canvas views: the lanes over time (bottom), the morph field (stage), palette tile envelopes.
import { hitVariant } from './song.js';
import { pinPos, morphWeights } from './sound.js';

const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
export const laneColor = (lane, l = 0.72, c = 0.09, a = 1) => `oklch(${l} ${c} ${lane.hue} / ${a})`;

function fit(canvas) {
  const r = canvas.getBoundingClientRect(), d = devicePixelRatio || 1;
  if (canvas.width !== Math.round(r.width * d) || canvas.height !== Math.round(r.height * d)) { canvas.width = Math.round(r.width * d); canvas.height = Math.round(r.height * d); }
  const g = canvas.getContext('2d'); g.setTransform(d, 0, 0, d, 0, 0);
  return { g, w: r.width, h: r.height };
}
export const fmtTime = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;

// ---------------------------------------------------------------- timeline
export const RULER = 20;
export function drawTimeline(canvas, S) {
  const { g, w, h } = fit(canvas), lanes = S.lanes, n = lanes.length;
  const view = S.view, x = (t) => ((t - view[0]) / (view[1] - view[0])) * w;
  g.clearRect(0, 0, w, h);
  const rowH = (h - RULER) / Math.max(1, n);
  // ruler: seconds, with a loop region
  g.fillStyle = css('--panel'); g.fillRect(0, 0, w, RULER);
  const span = view[1] - view[0], step = [1, 2, 5, 10, 15, 30, 60].find((s) => (s / span) * w > 56) || 120;
  g.font = '10px ' + css('--mono'); g.textBaseline = 'middle';
  for (let t = Math.ceil(view[0] / step) * step; t < view[1]; t += step) {
    const px = x(t); g.fillStyle = css('--line'); g.fillRect(px, RULER, 1, h - RULER);
    g.fillStyle = css('--faint'); g.fillText(fmtTime(t).replace(/\.\d$/, ''), px + 4, RULER / 2);
  }
  if (S.loop) {
    const a = x(S.loop[0]), b = x(S.loop[1]);
    g.fillStyle = S.loopOn ? 'oklch(0.8 0.12 70 / 0.35)' : 'oklch(1 0 0 / 0.08)'; g.fillRect(a, 0, b - a, RULER);
    if (S.loopOn) { g.fillStyle = 'oklch(0.8 0.12 70 / 0.05)'; g.fillRect(a, RULER, b - a, h - RULER); }
  }
  const now = S.now;
  lanes.forEach((lane, li) => {
    const y0 = RULER + li * rowH, sel = li === S.sel, on = S.audible(lane);
    if (sel) { g.fillStyle = 'oklch(1 0 0 / 0.04)'; g.fillRect(0, y0, w, rowH); }
    g.fillStyle = css('--line'); g.fillRect(0, y0 + rowH - 1, w, 1);
    const [lo, hi] = lane.range, varied = lane.variation.mode !== 'off' && lane.variants.length > 1;
    const i0 = Math.max(0, lane.hits.findIndex((hh) => hh.t + hh.dur >= view[0]));
    for (let i = i0; i < lane.hits.length; i++) {
      const hit = lane.hits[i]; if (hit.t > view[1]) break;
      const px = x(hit.t), recent = now - hit.t >= 0 && now - hit.t < 0.12 && S.playing;
      // variants shade from the lane colour toward light, so evolve reads as a gradient over the song
      const v = varied ? hitVariant(lane, i, hit, S.length) / (lane.variants.length - 1) : 0;
      g.fillStyle = recent ? css('--amber') : laneColor(lane, 0.62 + 0.25 * v, 0.1 - 0.05 * v, on ? (sel ? 1 : 0.8) : 0.25);
      if (lane.tonal) {
        const yy = y0 + 3 + (1 - (hit.note - lo) / Math.max(1, hi - lo)) * (rowH - 9);
        g.fillRect(px, yy, Math.max(2, x(hit.t + hit.dur) - px - 1), 3);
      } else g.fillRect(px, y0 + rowH * 0.22, recent ? 3 : 2, rowH * 0.56);
    }
  });
  if (now >= view[0] && now <= view[1]) { g.fillStyle = css('--amber'); g.fillRect(x(now) - 0.5, 0, 1.5, h); }
}

// ---------------------------------------------------------------- morph field
export function drawField(canvas, lane, S) {
  const { g, w, h } = fit(canvas);
  g.clearRect(0, 0, w, h);
  const R = Math.min(w, h) * 0.38, cx = w / 2, cy = h / 2;
  const toPx = ([u, v]) => [cx + u * R, cy + v * R];
  g.strokeStyle = 'oklch(1 0 0 / 0.08)'; g.lineWidth = 1;
  g.beginPath(); g.arc(cx, cy, R, 0, Math.PI * 2); g.stroke();
  g.setLineDash([2, 5]); for (const f of [0.66, 0.33]) { g.beginPath(); g.arc(cx, cy, R * f, 0, Math.PI * 2); g.stroke(); } g.setLineDash([]);
  if (!lane) return { R, cx, cy };
  const pins = lane.pins.map((i) => lane.palette[i]).filter(Boolean), n = pins.length;
  const pt = lane.point;
  if (pt && n > 1) {
    // influence glow under the control point
    const [px, py] = toPx(pt), grd = g.createRadialGradient(px, py, 0, px, py, R * 0.8);
    grd.addColorStop(0, laneColor(lane, 0.7, 0.08, 0.22)); grd.addColorStop(1, laneColor(lane, 0.7, 0.08, 0));
    g.fillStyle = grd; g.beginPath(); g.arc(cx, cy, R, 0, Math.PI * 2); g.fill();
  }
  const ws = pt && n > 1 ? morphWeights(n, pt) : null;
  g.font = '10px ' + css('--mono'); g.textAlign = 'center'; g.textBaseline = 'middle';
  pins.forEach((tile, i) => {
    const [px, py] = toPx(pinPos(i, n)), wt = ws ? ws[i] : 0;
    if (ws) { g.strokeStyle = laneColor(lane, 0.75, 0.1, 0.15 + 0.7 * wt); g.lineWidth = 1 + 3 * wt; g.beginPath(); g.moveTo(...toPx(pt)); g.lineTo(px, py); g.stroke(); }
    g.fillStyle = css('--card'); g.strokeStyle = laneColor(lane, 0.75, 0.1, 0.5 + 0.5 * wt); g.lineWidth = 1.5;
    g.beginPath(); g.arc(px, py, 13, 0, Math.PI * 2); g.fill(); g.stroke();
    g.fillStyle = css('--text'); g.fillText(String(lane.pins[i] + 1), px, py + 0.5);
    const [ox, oy] = pinPos(i, n);
    g.fillStyle = css('--faint'); g.fillText(ws ? `${Math.round(wt * 100)}%` : tile.label, px + ox * 34, py + oy * 24);
  });
  if (pt && n > 1) {
    const [px, py] = toPx(pt);
    g.fillStyle = css('--amber'); g.beginPath(); g.arc(px, py, 8, 0, Math.PI * 2); g.fill();
    g.strokeStyle = 'oklch(0.8 0.12 70 / 0.35)'; g.lineWidth = 6; g.beginPath(); g.arc(px, py, 12, 0, Math.PI * 2); g.stroke();
  }
  return { R, cx, cy };
}

// ---------------------------------------------------------------- tile envelope
export function drawEnv(canvas, env, lane, active) {
  const { g, w, h } = fit(canvas);
  g.clearRect(0, 0, w, h);
  if (!env) { g.fillStyle = 'oklch(1 0 0 / 0.05)'; g.fillRect(0, h / 2 - 0.5, w, 1); return; }
  const m = Math.max(1e-6, ...env), bw = w / env.length;
  g.fillStyle = active ? css('--amber') : laneColor(lane, 0.72, 0.09, 0.9);
  env.forEach((v, i) => { const a = Math.sqrt(v / m) * (h / 2 - 1); g.fillRect(i * bw, h / 2 - a, Math.max(1, bw - 0.5), 2 * a || 1); });
}
