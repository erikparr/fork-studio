// Worker pool with priorities: what you just touched renders before playback buffers, which render before
// background palette fills. A task with a tag replaces any queued task with the same tag (drags, re-rolls).
export const PRIO = { now: 0, play: 1, idle: 2 };

export function createPool(size = Math.max(2, Math.min(8, (navigator.hardwareConcurrency || 4) - 2))) {
  const idle = [], queue = [], waiting = new Map(), listeners = new Set();
  let seq = 0, running = 0;
  const notify = () => { for (const f of listeners) f(queue.length + running); };
  for (let i = 0; i < size; i++) {
    const w = new Worker(new URL('./engine-worker.js', import.meta.url), { type: 'module' });
    w.onmessage = (e) => {
      const t = waiting.get(e.data.id); waiting.delete(e.data.id); running--;
      if (e.data.error) t.reject(new Error(e.data.error)); else t.resolve(e.data);
      idle.push(w); pump();
    };
    idle.push(w);
  }
  function pump() {
    while (idle.length && queue.length) {
      let best = 0; for (let i = 1; i < queue.length; i++) if (queue[i].prio < queue[best].prio) best = i;
      const t = queue.splice(best, 1)[0], w = idle.pop(), id = ++seq;
      waiting.set(id, t); running++; w.postMessage({ ...t.msg, id });
    }
    notify();
  }
  return {
    size,
    run(msg, { prio = PRIO.now, tag } = {}) {
      return new Promise((resolve, reject) => {
        if (tag) for (let i = queue.length - 1; i >= 0; i--) if (queue[i].tag === tag) queue.splice(i, 1)[0].reject(Object.assign(new Error('superseded'), { superseded: true }));
        queue.push({ msg, prio, tag, resolve, reject }); pump();
      });
    },
    // drop queued background work (e.g. when switching songs)
    clear(pred = () => true) { for (let i = queue.length - 1; i >= 0; i--) if (pred(queue[i])) queue.splice(i, 1)[0].reject(Object.assign(new Error('cancelled'), { superseded: true })); notify(); },
    onBusy(f) { listeners.add(f); },
  };
}
