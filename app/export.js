// Offline bounce: one stem per audible lane through the same scheduler as playback, summed into a mix,
// normalized together to −1 dBFS, written next to the fork on disk.
import { encodeWav } from '/lab/dsp/engine.js';
import { scheduleRange, audible } from './transport.js';

const SR = 48000;

async function renderLane(lane, length, tail) {
  const n = Math.ceil((length + tail) * SR), ctx = new OfflineAudioContext(2, n, SR);
  // buffers were made on the live context; offline contexts accept them as-is
  const bus = ctx.createGain(); bus.gain.value = Math.pow(10, lane.gain / 20); bus.connect(ctx.destination);
  scheduleRange(ctx, new Map([[lane.key, bus]]), [lane], 0, length + 1, 0, length, new Map());
  const b = await ctx.startRendering();
  return [b.getChannelData(0), b.getChannelData(1)];
}

export async function bounce(lanes, length, { onProgress } = {}) {
  const live = lanes.filter((l) => audible(l, lanes) && l.hits.length);
  // offline contexts render on their own threads, so all lanes at once
  const tail = 3; let done = 0;
  onProgress?.(`bouncing ${live.length} lanes`);
  const stems = await Promise.all(live.map(async (lane) => { const s = await renderLane(lane, length, tail); onProgress?.(`bounced ${++done}/${live.length}`); return [lane, s]; }));
  const n = Math.max(0, ...stems.map(([, s]) => s[0].length)), mix = [new Float32Array(n), new Float32Array(n)];
  for (const [, [L, R]] of stems) for (let i = 0; i < L.length; i++) { mix[0][i] += L[i]; mix[1][i] += R[i]; }
  let pk = 0; for (const ch of mix) for (const v of ch) pk = Math.max(pk, Math.abs(v));
  const g = pk ? Math.pow(10, -1 / 20) / pk : 1;
  const wav = ([L, R]) => new Blob([encodeWav(L.map((v) => v * g), R.map((v) => v * g), SR)], { type: 'audio/wav' });
  return { mix: wav(mix), stems: stems.map(([lane, s]) => [lane, wav(s)]) };
}
