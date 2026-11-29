// Fork studio server: static app, the synth's dsp/data (vendor/tearout-gun, fetched by setup.sh), songs and forks on disk,
// and MuScriptor transcription for new audio.  node app/server.js -> http://localhost:8650/
import { createServer } from 'http';
import { readFile, writeFile, mkdir, readdir, stat } from 'fs/promises';
import { existsSync, createReadStream } from 'fs';
import { spawn } from 'child_process';
import { extname, join, normalize, basename, dirname } from 'path';

const ROOT = normalize(join(new URL('.', import.meta.url).pathname, '..'));
const APP = join(ROOT, 'app'), OUT = join(ROOT, 'out'), SONGS = join(ROOT, 'songs');
const LAB = process.env.GUN_LAB || join(ROOT, 'vendor', 'tearout-gun');
if (!existsSync(join(LAB, 'dsp', 'engine.js'))) { console.error(`synth not found in ${LAB}: run ./setup.sh first`); process.exit(1); }
const PORT = +process.env.PORT || 8650;
const AUDIO = ['.wav', '.flac', '.mp3', '.m4a', '.aiff', '.aif', '.ogg'];
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wav': 'audio/wav', '.flac': 'audio/flac', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.aiff': 'audio/aiff', '.aif': 'audio/aiff', '.mid': 'audio/midi', '.svg': 'image/svg+xml' };
const safe = (s) => String(s).replace(/[^\w .()-]+/g, '_').trim();

// a song is out/<name>/<name>.mid; its audio is recorded in source.json, or found next to the project by name
async function findSource(name) {
  const meta = join(OUT, name, 'source.json');
  if (existsSync(meta)) { const p = JSON.parse(await readFile(meta, 'utf8')).audio; if (existsSync(p)) return p; }
  for (const dir of [SONGS, ROOT]) for (const ext of AUDIO) { const p = join(dir, name + ext); if (existsSync(p)) return p; }
  return null;
}
async function listSongs() {
  if (!existsSync(OUT)) return [];
  const out = [];
  for (const name of await readdir(OUT)) {
    if (!existsSync(join(OUT, name, name + '.mid'))) continue;
    const forksDir = join(OUT, name, 'forks');
    const forks = existsSync(forksDir) ? (await readdir(forksDir)).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)) : [];
    out.push({ name, hasAudio: !!(await findSource(name)), forks, mtime: (await stat(join(OUT, name, name + '.mid'))).mtimeMs });
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}
async function body(req) { const chunks = []; for await (const c of req) chunks.push(c); return Buffer.concat(chunks); }
function sendFile(res, file, req) {
  return stat(file).then((st) => {
    const type = TYPES[extname(file).toLowerCase()] || 'application/octet-stream';
    const range = req.headers.range && /bytes=(\d*)-(\d*)/.exec(req.headers.range);
    if (range) {
      const a = range[1] ? +range[1] : 0, b = range[2] ? +range[2] : st.size - 1;
      res.writeHead(206, { 'Content-Type': type, 'Content-Range': `bytes ${a}-${b}/${st.size}`, 'Accept-Ranges': 'bytes', 'Content-Length': b - a + 1 });
      return createReadStream(file, { start: a, end: b }).pipe(res);
    }
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Cache-Control': 'no-store' });
    createReadStream(file).pipe(res);
  }).catch(() => { res.writeHead(404); res.end(); });
}
const json = (res, obj, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
// only serve files under a base dir
const under = (base, rel) => { const f = normalize(join(base, rel)); return f.startsWith(base + '/') || f === base ? f : null; };

// one transcription at a time; progress lines are streamed to the client as they arrive
let busy = false;
async function transcribe(req, res) {
  if (busy) return json(res, { error: 'a transcription is already running' }, 409);
  const fname = safe(decodeURIComponent(req.headers['x-filename'] || 'upload.wav'));
  if (!AUDIO.includes(extname(fname).toLowerCase())) return json(res, { error: `unsupported audio type ${extname(fname)}` }, 400);
  busy = true;
  try {
    await mkdir(SONGS, { recursive: true });
    const audio = join(SONGS, fname), name = basename(fname, extname(fname)), dir = join(OUT, name);
    await writeFile(audio, await body(req));
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'source.json'), JSON.stringify({ audio }, null, 1));
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    const model = ['small', 'medium', 'large'].includes(req.headers['x-model']) ? req.headers['x-model'] : 'large';
    const p = spawn('uv', ['run', 'muscriptor', 'transcribe', audio, '-m', model, '-o', join(dir, name + '.mid')], { cwd: ROOT });
    const relay = (d) => { for (const line of String(d).split(/[\r\n]+/)) if (line.trim() && !/mel-spec|encode conditions/.test(line)) res.write(line.trim() + '\n'); };
    p.stdout.on('data', relay); p.stderr.on('data', relay);
    await new Promise((ok) => p.on('close', (code) => { res.end(code === 0 ? `DONE ${name}\n` : `FAILED exit ${code}\n`); ok(); }));
  } catch (e) {
    if (!res.headersSent) json(res, { error: String(e) }, 500); else res.end(`FAILED ${e}\n`);
  } finally { busy = false; }
}

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'), p = decodeURIComponent(url.pathname);
  try {
    if (p === '/api/songs') return json(res, await listSongs());
    if (p === '/api/transcribe' && req.method === 'POST') return transcribe(req, res);
    let m;
    if ((m = /^\/api\/song\/([^/]+)\/(midi|audio)$/.exec(p))) {
      const name = safe(m[1]);
      if (m[2] === 'midi') return sendFile(res, join(OUT, name, name + '.mid'), req);
      const src = await findSource(name); if (!src) return json(res, { error: 'no source audio' }, 404);
      return sendFile(res, src, req);
    }
    // forks: out/<song>/forks/<fork>.json, plus rendered files in out/<song>/forks/<fork>/
    if ((m = /^\/api\/song\/([^/]+)\/fork\/([^/]+)$/.exec(p))) {
      const file = join(OUT, safe(m[1]), 'forks', safe(m[2]) + '.json');
      if (req.method === 'POST') { await mkdir(dirname(file), { recursive: true }); await writeFile(file, await body(req)); return json(res, { ok: true, path: file }); }
      return sendFile(res, file, req);
    }
    if ((m = /^\/api\/song\/([^/]+)\/fork\/([^/]+)\/file\/([^/]+)$/.exec(p)) && req.method === 'POST') {
      const dir = join(OUT, safe(m[1]), 'forks', safe(m[2])); await mkdir(dir, { recursive: true });
      const file = join(dir, safe(m[3])); await writeFile(file, await body(req));
      return json(res, { ok: true, path: file });
    }
    if (p.startsWith('/lab/')) { const f = under(LAB, p.slice(5)); return f ? sendFile(res, f, req) : json(res, {}, 403); }
    const f = under(APP, p === '/' ? 'index.html' : p.slice(1));
    return f ? sendFile(res, f, req) : json(res, {}, 403);
  } catch (e) { console.error(e); if (!res.headersSent) json(res, { error: String(e) }, 500); }
}).listen(PORT, () => console.log(`fork studio: http://localhost:${PORT}/`));
