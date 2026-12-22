// The owner's own movie files: kept in one folder, listed, and streamed to the frontend.
import { randomBytes } from 'node:crypto';
import { appendFileSync, createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, statfsSync, truncateSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

const TYPES = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska' };
const PART = 8 * 1024 * 1024;          // files arrive in parts, so a lost connection loses little
const COVER = 1024 * 1024;
const RESERVE = 1024 ** 3;             // never fill the disk completely
const cleanName = (name) => String(name || '').replace(/[\0-\x1f]/g, '').trim().slice(0, 120) || 'Movie';

export class Movies {
  constructor(dataDir) {
    this.folder = path.join(dataDir, 'movies');
    this.index = path.join(this.folder, 'movies.json');
    this.list = [];
    try { this.list = JSON.parse(readFileSync(this.index, 'utf8')).filter((m) => existsSync(this.file(m))); } catch { /* none yet */ }
    this.newKey();
  }

  /** The key is part of every movie address, because a video player cannot send a token. */
  newKey() { this.key = randomBytes(24).toString('base64url'); }

  file(movie) { return path.join(this.folder, movie.id); }
  cover(movie) { return path.join(this.folder, `${movie.id}.jpg`); }
  have(movie) { try { return statSync(this.file(movie)).size; } catch { return 0; } }
  find(id) { return this.list.find((m) => m.id === id); }

  save() {
    writeFileSync(`${this.index}.new`, JSON.stringify(this.list), { mode: 0o600 });
    renameSync(`${this.index}.new`, this.index);
  }

  free() {
    mkdirSync(this.folder, { recursive: true });
    const disk = statfsSync(this.folder);
    const promised = this.list.reduce((sum, m) => sum + m.size - this.have(m), 0);
    return Math.max(0, disk.bavail * disk.bsize - RESERVE - promised);
  }

  describe() {
    return {
      t: 'movies', free: this.free(), path: `/movies/${this.key}/`,
      list: this.list.map((m) => ({ id: m.id, name: m.name, size: m.size, have: this.have(m), cover: existsSync(this.cover(m)) ? Math.round(statSync(this.cover(m)).mtimeMs) : 0 })),
    };
  }

  /** Makes room for a file. Choosing a half-finished file again carries on with it. */
  add({ name, size }) {
    const [, title, type] = String(name).match(/^(.*)\.(\w+)$/s) || [];
    if (!Object.hasOwn(TYPES, type?.toLowerCase() || '')) throw new Error('That is not a movie file Skerry knows. Use MP4, M4V, MOV, WebM or MKV.');
    if (!Number.isSafeInteger(size) || size <= 0) throw new Error('That file is empty.');
    const same = this.list.find((m) => m.original === String(name) && m.size === size && this.have(m) < size);
    if (same) return same;
    if (size > this.free()) throw new Error('There is not enough space on the engine for that movie.');
    const movie = { id: randomBytes(9).toString('hex'), name: cleanName(title.replace(/[._]+/g, ' ')), original: String(name).slice(0, 300), size, type: type.toLowerCase() };
    writeFileSync(this.file(movie), '', { mode: 0o600 });
    this.list.push(movie);
    this.save();
    return movie;
  }

  rename(id, name) { const m = this.find(id); if (m) { m.name = cleanName(name); this.save(); } }

  remove(id) {
    const movie = this.find(id);
    if (!movie) return;
    this.list = this.list.filter((m) => m !== movie);
    this.save();
    rmSync(this.file(movie), { force: true });
    rmSync(this.cover(movie), { force: true });
  }

  /** Answers /movies/<key>/<id> and /movies/<key>/<id>.jpg */
  async serve(pathname, req, res, json) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'PUT');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    const [, key, id, cover] = pathname.match(/^\/movies\/([\w-]+)\/([\da-f]+)(\.jpg)?$/) || [];
    const movie = key === this.key && this.find(id);
    if (!movie) return json(res, 404, { error: 'Not found' });
    if (req.method === 'PUT') return cover ? this.receiveCover(movie, req, res, json) : this.receivePart(movie, req, res, json);
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Not allowed' });
    return send(cover ? this.cover(movie) : this.file(movie), cover ? 'image/jpeg' : TYPES[movie.type], req, res, json);
  }

  async receivePart(movie, req, res, json) {
    const at = Number(new URL(req.url, 'http://x').searchParams.get('at'));
    const part = await readAll(req, PART);
    // From here on nothing waits, so two parts can never mix.
    const have = this.have(movie);
    if (!part || !this.find(movie.id) || have + part.length > movie.size) return json(res, 413, { error: 'Too large' });
    if (at !== have) return json(res, 409, { have });
    try { appendFileSync(this.file(movie), part); } catch (e) {
      truncateSync(this.file(movie), have);
      return json(res, 507, { error: e.code === 'ENOSPC' ? 'The engine is out of space.' : 'The engine could not save the movie.' });
    }
    return json(res, 200, { have: have + part.length });
  }

  async receiveCover(movie, req, res, json) {
    const image = await readAll(req, COVER);
    if (!image || image.readUInt16BE(0) !== 0xffd8) return json(res, 400, { error: 'Not a picture' });
    if (this.find(movie.id)) writeFileSync(this.cover(movie), image, { mode: 0o600 });
    return json(res, 200, {});
  }
}

async function readAll(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) { if ((size += chunk.length) > limit) return null; chunks.push(chunk); }
  return size > 1 ? Buffer.concat(chunks) : size ? chunks[0] : null;
}

/** Sends a file, or the piece of it that a video player asks for. */
async function send(file, type, req, res, json) {
  if (!existsSync(file)) return json(res, 404, { error: 'Not found' });
  const { size } = statSync(file);
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store' };
  let start = 0;
  let end = size - 1;
  const range = (req.headers.range || '').match(/^bytes=(\d*)-(\d*)$/);
  const partial = range && (range[1] || range[2]);
  if (partial) {
    if (range[1]) { start = Number(range[1]); if (range[2]) end = Math.min(end, Number(range[2])); } else start = Math.max(0, size - Number(range[2]));
    if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  res.writeHead(partial ? 206 : 200, { ...headers, 'Content-Length': end - start + 1 });
  if (req.method === 'HEAD' || !size) return res.end();
  // Players stop reading all the time, for example when skipping ahead.
  return pipeline(createReadStream(file, { start, end }), res).catch(() => {});
}
