// Minimal Standard MIDI File reader: format 0/1, running status, tempo map → note events in seconds.
//   readMidi(buf) -> { notes: [{ t, dur, note, vel, ch, track }], tracks: [name], length }

function vlq(d, p) { let v = 0, b; do { b = d[p.i++]; v = (v << 7) | (b & 0x7f); } while (b & 0x80); return v; }

export function readMidi(buf) {
  const d = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const str = (i, n) => String.fromCharCode(...d.subarray(i, i + n));
  const u32 = (i) => (d[i] << 24 | d[i + 1] << 16 | d[i + 2] << 8 | d[i + 3]) >>> 0, u16 = (i) => d[i] << 8 | d[i + 1];
  if (str(0, 4) !== 'MThd') throw new Error('not a MIDI file');
  const ntrk = u16(10), div = u16(12);
  if (div & 0x8000) throw new Error('SMPTE time division not supported');

  // pass 1: raw events in ticks, per track
  const raw = [], tempos = [], names = [];
  let p = 8 + u32(4);
  for (let tr = 0; tr < ntrk; tr++) {
    if (str(p, 4) !== 'MTrk') throw new Error(`bad track chunk ${tr}`);
    const end = p + 8 + u32(p + 4), c = { i: p + 8 };
    let tick = 0, status = 0;
    names[tr] = '';
    while (c.i < end) {
      tick += vlq(d, c);
      let s = d[c.i];
      if (s & 0x80) c.i++; else s = status; // running status
      if (s === 0xff) {
        const type = d[c.i++], len = vlq(d, c);
        if (type === 0x51) tempos.push({ tick, us: d[c.i] << 16 | d[c.i + 1] << 8 | d[c.i + 2] });
        if (type === 0x03 && !names[tr]) names[tr] = str(c.i, len);
        c.i += len;
      } else if (s === 0xf0 || s === 0xf7) {
        c.i += vlq(d, c);
      } else {
        status = s;
        const hi = s & 0xf0, ch = s & 0x0f, a = d[c.i++], b = hi === 0xc0 || hi === 0xd0 ? 0 : d[c.i++];
        if (hi === 0x90 || hi === 0x80) raw.push({ tick, tr, ch, note: a, vel: hi === 0x90 ? b : 0 });
      }
    }
    p = end;
  }

  // tempo map: ticks → seconds
  tempos.sort((x, y) => x.tick - y.tick);
  const segs = [{ tick: 0, sec: 0, us: 500000 }];
  for (const t of tempos) {
    const s = segs[segs.length - 1], sec = s.sec + (t.tick - s.tick) * s.us / 1e6 / div;
    if (t.tick === s.tick) s.us = t.us; else segs.push({ tick: t.tick, sec, us: t.us });
  }
  const toSec = (tick) => { let s = segs[0]; for (const x of segs) if (x.tick <= tick) s = x; else break; return s.sec + (tick - s.tick) * s.us / 1e6 / div; };

  // pass 2: pair note-ons with note-offs (FIFO per track/channel/note)
  raw.sort((x, y) => x.tick - y.tick || x.vel - y.vel); // offs before ons at the same tick
  const open = new Map(), notes = [];
  for (const e of raw) {
    const k = `${e.tr}:${e.ch}:${e.note}`;
    if (e.vel > 0) { const n = { t: toSec(e.tick), dur: 0, note: e.note, vel: e.vel, ch: e.ch, track: names[e.tr] || `track ${e.tr}` }; notes.push(n); (open.get(k) || open.set(k, []).get(k)).push(n); }
    else { const q = open.get(k); const n = q && q.shift(); if (n) n.dur = toSec(e.tick) - n.t; }
  }
  notes.sort((x, y) => x.t - y.t);
  return { notes, tracks: names, length: notes.reduce((m, n) => Math.max(m, n.t + n.dur), 0) };
}
