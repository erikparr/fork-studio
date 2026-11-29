// A song is its MuScriptor MIDI split into lanes: one per kit voice on the drum channel, one per tonal track.
import { readMidi } from '/lab/cli/smf.js';

export const FAMILIES = [
  ['gun', 'gun'], ['fitted', 'fitted gun'], ['chug', 'chug'], ['ping', 'ping'], ['snare', 'snare'],
  ['808', '808'], ['hat', 'hat (metal)'], ['cymbal', 'cymbal (metal)'], ['whoosh', 'whoosh'], ['atmos', 'atmosphere'],
];
// which family a kit voice draws new sounds from
const VOICE_FAMILY = { kick: '808', snare: 'snare', rim: 'snare', clap: 'snare', hat: 'hat', openhat: 'hat', crash: 'cymbal', ride: 'cymbal', tom: 'gun' };
const HUES = [70, 25, 200, 140, 300, 105, 240, 0, 170, 270, 50, 320];

export function lanesFromMidi(buf, kit) {
  const midi = readMidi(buf), byNote = new Map(), lanes = new Map();
  for (const [name, v] of Object.entries(kit.voices)) for (const n of v.notes || []) byNote.set(n, name);
  for (const n of midi.notes) {
    let key, voice = null;
    if (n.ch === 9) { voice = byNote.get(n.note) || 'perc'; key = voice; }
    else key = 'track:' + n.track;
    if (!lanes.has(key)) lanes.set(key, { key, voice, track: n.ch === 9 ? null : n.track, hits: [] });
    lanes.get(key).hits.push({ t: n.t, dur: n.dur, note: n.note, vel: n.vel });
  }
  // drums first in kit order, then tonal tracks by size
  const order = Object.keys(kit.voices);
  const list = [...lanes.values()].sort((a, b) => (a.voice ? 0 : 1) - (b.voice ? 0 : 1) || (order.indexOf(a.voice) - order.indexOf(b.voice)) || b.hits.length - a.hits.length);
  return { length: midi.length, lanes: list.map((l, i) => makeLane(l, i, kit)) };
}

function makeLane({ key, voice, track, hits }, i, kit) {
  const v = voice ? kit.voices[voice] : null, tonal = !voice, bass = tonal && /bass/i.test(track);
  const lo = Math.min(...hits.map((h) => h.note)), hi = Math.max(...hits.map((h) => h.note));
  return {
    key, name: voice ? (voice === 'perc' ? 'perc' : voice) : track.replace(/_/g, ' '), tonal, hue: HUES[i % HUES.length], hits, range: [lo, hi],
    family: voice ? (VOICE_FAMILY[voice] || 'ping') : bass ? '808' : 'ping',
    // where the starting sound comes from: the CLI kit for drums, a family roll for tonal tracks
    from: v ? { from: v.from, set: v.set || null } : { from: bass ? '808' : 'roll:ping:1' },
    P: null, label: v ? 'kit' : bass ? '808 preset' : 'ping · 1',
    palette: [], pins: [], point: null,
    variation: { mode: 'off', count: 4 }, variants: [],
    gain: v ? v.gain || 0 : bass ? -2 : -8, mute: false, solo: false,
    decay: v ? v.decay || 0 : tonal ? 600 : 0, choke: v ? !!v.choke : true, chokeGroup: v?.chokeGroup || null,
    tune: v ? v.tune || 0 : 0, tuneStep: v?.tuneStep || 0, notes: v?.notes || [],
    octave: bass || !tonal ? 0 : -2, pitch: tonal || v?.tuneStep ? 'follow' : 'fixed',
    version: 0, buffers: new Map(),
  };
}

// render note and playback rate for a hit. Tonal lanes render one octave of pitch classes and reach the rest by rate.
export const BAND = [28, 39];
export function hitPitch(lane, hit) {
  if (!lane.tonal) {
    const step = lane.pitch === 'follow' && lane.tuneStep ? lane.tuneStep * Math.max(0, lane.notes.indexOf(hit.note)) : 0;
    return { rn: null, rate: Math.pow(2, (lane.tune + step) / 12) };
  }
  if (lane.pitch === 'fixed') return { rn: null, rate: Math.pow(2, lane.tune / 12) };
  const m = hit.note + 12 * lane.octave, rn = BAND[0] + ((((m - BAND[0]) % 12) + 12) % 12);
  return { rn, rate: Math.pow(2, (m - rn + lane.tune) / 12) };
}

// which variant each hit plays: cycle = round robin, evolve = drifts from the first to the last over the song
export function hitVariant(lane, i, hit, length) {
  const n = lane.variants.length;
  if (lane.variation.mode === 'off' || n < 2) return 0;
  if (lane.variation.mode === 'cycle') return i % n;
  return Math.min(n - 1, Math.floor((hit.t / Math.max(1e-3, length)) * n));
}
