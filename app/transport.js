// Playback: a lookahead scheduler over the lanes' hits, choke groups, per-hit decay, the source recording
// underneath, and a loop region. playHit/scheduleRange are shared with the offline export so both sound the same.
import { hitPitch, hitVariant } from './song.js';
import { keyOf } from './sound.js';

const dbToGain = (d) => Math.pow(10, d / 20);
const FADE = 0.004;

export function audible(lane, lanes) { return !lane.mute && (lane.solo || !lanes.some((l) => l.solo)); }

// one hit: buffer source → per-hit gain (decay fade, choke) → lane bus
export function playHit(ctx, dest, lane, i, hit, when, length, chokes) {
  const v = hitVariant(lane, i, hit, length), { rn, rate } = hitPitch(lane, hit);
  const buf = lane.buffers.get(keyOf(v, rn)) || lane.buffers.get(keyOf(0, rn)); // a variant still rendering falls back to the sound itself
  if (!buf) return null;
  const src = ctx.createBufferSource(), g = ctx.createGain();
  src.buffer = buf; src.playbackRate.value = rate;
  const vel = hit.vel / 127;
  let end = when + buf.duration / rate;
  g.gain.setValueAtTime(vel, when);
  if (lane.decay > 0 && lane.decay / 1000 < end - when) {
    const d = lane.decay / 1000;
    g.gain.setValueAtTime(vel, when + d * 0.5);
    g.gain.linearRampToValueAtTime(0, when + d);
    end = when + d;
  }
  src.connect(g).connect(dest);
  src.start(when); src.stop(end + 0.02);
  const group = lane.chokeGroup || (lane.choke ? lane.key : null);
  if (group && chokes) {
    const prev = chokes.get(group);
    if (prev && prev.end > when) { prev.g.gain.cancelScheduledValues(when); prev.g.gain.setTargetAtTime(0, when, FADE / 3); try { prev.src.stop(when + FADE * 6); } catch {} }
    chokes.set(group, { src, g, end });
  }
  return { src, end };
}

// first hit index at or after t
function lowerBound(hits, t) { let a = 0, b = hits.length; while (a < b) { const m = (a + b) >> 1; if (hits[m].t < t) a = m + 1; else b = m; } return a; }

export function scheduleRange(ctx, buses, lanes, from, to, at, length, chokes, onHit) {
  for (const lane of lanes) {
    const bus = buses.get(lane.key); if (!bus) continue;
    for (let i = lowerBound(lane.hits, from); i < lane.hits.length && lane.hits[i].t < to; i++) {
      const h = lane.hits[i], when = at + (h.t - from);
      if (playHit(ctx, bus, lane, i, h, when, length, chokes) && onHit) onHit(lane, h, when);
    }
  }
}

export function createTransport(ctx) {
  const master = ctx.createGain(), synthBus = ctx.createGain(), sourceBus = ctx.createGain();
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -3; limiter.knee.value = 0; limiter.ratio.value = 20; limiter.attack.value = 0.002; limiter.release.value = 0.12;
  synthBus.connect(master); sourceBus.connect(master); master.connect(limiter).connect(ctx.destination);
  const buses = new Map();
  const T = {
    master, synthBus, sourceBus, buses,
    lanes: [], length: 0, source: null,
    playing: false, loop: null, loopOn: false,
    pos: 0, // song time when stopped
    segs: [], // {ctx, song} anchors for the playhead
    cursor: 0, cursorCtx: 0, chokes: new Map(), srcNode: null, timer: 0, flashes: [],
    setSong(lanes, length, source) {
      T.stop(); T.lanes = lanes; T.length = length; T.source = source; T.pos = 0; T.loop = null; T.loopOn = false;
      for (const b of buses.values()) b.disconnect(); buses.clear();
      for (const l of lanes) { const g = ctx.createGain(); g.connect(synthBus); buses.set(l.key, g); }
      T.mix();
    },
    mix() { for (const l of T.lanes) buses.get(l.key).gain.setTargetAtTime(audible(l, T.lanes) ? dbToGain(l.gain) : 0, ctx.currentTime, 0.01); },
    setXfade(x) { // 0 = source only, 1 = synth only, equal-power
      sourceBus.gain.setTargetAtTime(Math.cos(x * Math.PI / 2), ctx.currentTime, 0.02);
      synthBus.gain.setTargetAtTime(Math.sin(x * Math.PI / 2), ctx.currentTime, 0.02);
    },
    now() {
      if (!T.playing) return T.pos;
      const t = ctx.currentTime; let s = T.segs[0];
      for (const x of T.segs) if (x.ctx <= t) s = x; else break;
      return Math.max(0, s.song + (t - s.ctx));
    },
    startSource(at, offset) {
      if (T.srcNode) { try { T.srcNode.stop(at); } catch {} }
      T.srcNode = null;
      if (!T.source || offset >= T.source.duration) return;
      const n = ctx.createBufferSource(); n.buffer = T.source; n.connect(sourceBus); n.start(at, offset);
      if (T.loopOn && T.loop) n.stop(at + (T.loop[1] - offset));
      T.srcNode = n;
    },
    play(from = T.pos) {
      if (T.playing) return;
      ctx.resume();
      if (T.loopOn && T.loop && (from < T.loop[0] || from >= T.loop[1])) from = T.loop[0];
      if (from >= T.length) from = 0;
      const at = ctx.currentTime + 0.06;
      T.playing = true; T.cursor = from; T.cursorCtx = at; T.segs = [{ ctx: at, song: from }]; T.chokes = new Map();
      T.startSource(at, from);
      T.tick(); T.timer = setInterval(T.tick, 25);
    },
    stop() {
      if (!T.playing) return;
      T.pos = T.now(); T.playing = false; clearInterval(T.timer);
      // silence what's scheduled ahead
      for (const b of buses.values()) { b.disconnect(); }
      for (const l of T.lanes) { const g = ctx.createGain(); g.connect(synthBus); buses.set(l.key, g); }
      T.mix();
      if (T.srcNode) { try { T.srcNode.stop(); } catch {} T.srcNode = null; }
    },
    seek(t) { const was = T.playing; T.stop(); T.pos = Math.max(0, Math.min(T.length, t)); if (was) T.play(); },
    tick() {
      const horizon = ctx.currentTime + 0.15;
      while (T.playing && T.cursorCtx < horizon) {
        const end = T.loopOn && T.loop ? T.loop[1] : T.length;
        const dt = Math.min(horizon - T.cursorCtx, end - T.cursor);
        if (dt > 0) {
          scheduleRange(ctx, buses, T.lanes, T.cursor, T.cursor + dt, T.cursorCtx, T.length, T.chokes, (lane, h, when) => T.flashes.push({ key: lane.key, when }));
          T.cursor += dt; T.cursorCtx += dt;
        }
        if (T.cursor >= end - 1e-6) {
          if (T.loopOn && T.loop) { T.cursor = T.loop[0]; T.segs.push({ ctx: T.cursorCtx, song: T.cursor }); T.startSource(T.cursorCtx, T.cursor); }
          else { const stopAt = T.cursorCtx; setTimeout(() => { if (T.playing) { T.stop(); T.pos = 0; } }, (stopAt - ctx.currentTime) * 1000 + 50); break; }
        }
      }
      if (T.segs.length > 8) T.segs.splice(0, T.segs.length - 8);
    },
    // a single hit now, outside the song (palette auditions)
    audition(lane, buffer, rate = 1) {
      ctx.resume();
      const src = ctx.createBufferSource(), g = ctx.createGain();
      src.buffer = buffer; src.playbackRate.value = rate; g.gain.value = dbToGain(Math.min(0, lane.gain + 4));
      src.connect(g).connect(master); src.start();
      if (T.auditionNode) { try { T.auditionNode.stop(); } catch {} }
      T.auditionNode = src;
    },
  };
  return T;
}
