// BBBeats — synchronized music for many phones + Bluetooth speakers.
// Zero dependencies: plain Node (>=18). Run: node server.js  (PORT env, default 8080)
//
// Design:
//  * Server is the single source of truth for the queue and the playback clock.
//  * Clients sync their clocks to the server (NTP-style, best-of-N round trips),
//    download each song in full, and schedule it with the Web Audio API so that
//    position P of the song comes out of every speaker at server time startAt+P.
//  * Each device has a "trim" (ms of output latency to compensate, e.g. Bluetooth)
//    which can be set by hand or measured automatically with a microphone.
//  * State is persisted to disk so the queue never resets on its own.

'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { performance } = require('perf_hooks');

const PORT = Number(process.env.PORT) || 8080;
const DATA = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const MEDIA = path.join(DATA, 'media');
const ROOMS = path.join(DATA, 'rooms');
const PUBLIC = path.join(__dirname, 'public');
const MAX_UPLOAD = 80 * 1024 * 1024;
const GAP_MS = 1200; // silence between songs
const LEAD_MS = 1500; // how far in the future a "play" is scheduled so every phone can get ready

for (const d of [DATA, MEDIA, ROOMS]) fs.mkdirSync(d, { recursive: true });

const now = () => performance.timeOrigin + performance.now(); // fractional ms, monotonic-ish

// ---------- persistence helpers ----------
function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
const pendingWrites = new Map();
function writeJSONSoon(file, obj) {
  clearTimeout(pendingWrites.get(file));
  pendingWrites.set(file, setTimeout(() => {
    pendingWrites.delete(file);
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 1));
    fs.renameSync(tmp, file);
  }, 250));
}

// ---------- library (shared across rooms) ----------
const LIB_FILE = path.join(DATA, 'library.json');
const library = readJSON(LIB_FILE, {}); // id -> {id,title,artist,duration,file,size,addedAt}
const saveLibrary = () => writeJSONSoon(LIB_FILE, library);

// ---------- rooms ----------
const rooms = new Map();
const clean = (s, n = 40) => String(s || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, n);
const roomCode = (s) => clean(s, 24).toLowerCase().replace(/[^a-z0-9-]/g, '') || 'bikebus';

function getRoom(code) {
  code = roomCode(code);
  let r = rooms.get(code);
  if (r) return r;
  const saved = readJSON(path.join(ROOMS, code + '.json'), null);
  r = {
    code,
    queue: saved?.queue || [], // [{uid, trackId}]
    loop: saved?.loop ?? true,
    tastePolice: saved?.tastePolice ?? true,
    playback: saved?.playback || { status: 'stopped', index: 0, startAt: 0, pos: 0 },
    devices: saved?.devices || {}, // id -> {name, trim, enabled}
    test: null, // {startAt} metronome
    calib: null, // {id, startAt, slots:[{deviceId,t}], by}
    clients: new Set(), // live SSE connections
    timer: null,
    version: 0,
  };
  // A playing state restored from disk is stale (server restarted): pause it.
  if (r.playback.status === 'playing') r.playback = { ...r.playback, status: 'paused', pos: 0 };
  rooms.set(code, r);
  return r;
}

function persist(r) {
  writeJSONSoon(path.join(ROOMS, r.code + '.json'), {
    queue: r.queue, loop: r.loop, tastePolice: r.tastePolice, playback: r.playback, devices: r.devices,
  });
}

function onlineIds(r) {
  const ids = new Set();
  for (const c of r.clients) ids.add(c.deviceId);
  return ids;
}

function publicState(r) {
  const online = onlineIds(r);
  return {
    type: 'state',
    version: r.version,
    room: r.code,
    queue: r.queue.map((q) => ({ uid: q.uid, ...trackInfo(q.trackId) })),
    loop: r.loop,
    tastePolice: r.tastePolice,
    playback: r.playback,
    test: r.test,
    calib: r.calib,
    devices: Object.entries(r.devices)
      .map(([id, d]) => ({ id, ...d, online: online.has(id) }))
      .sort((a, b) => (b.online - a.online) || a.name.localeCompare(b.name)),
  };
}
// ---------- the Taste Police ----------
// Flags kids' music by genre tag, known artists and a few titles. Remixes get probation, and
// anyone can pardon a song (it slaps) or report one that slipped through.
const KIDS_ARTISTS = [
  'kidz bop', 'cocomelon', 'pinkfong', 'baby shark', 'super simple songs', 'the wiggles', 'wiggles',
  'little baby bum', 'blippi', 'barney', 'daniel tiger', 'laurie berkner', 'the laurie berkner band',
  'caspar babypants', 'raffi', 'the kiboomers', 'cartoon', 'chuchu tv', 'bounce patrol', 'hey duggee',
  'imagine dragons', // by executive order
];
const KIDS_TITLES = ['baby shark', 'wheels on the bus', 'spooky scary skeletons', 'let it go', 'what does the fox say',
  'gummy bear', 'cha cha slide', 'old macdonald', 'twinkle twinkle', 'if you\'re happy and you know it', 'chicken dance'];
function verdict(t) {
  if (t.verdict === 'pardoned') return 'pardoned';
  const text = (t.title + ' ' + t.artist).toLowerCase();
  const kids = t.verdict === 'flagged' ||
    /child|kids|nursery|lullab|famil(y|ies) music|toddler/i.test(t.genre || '') ||
    KIDS_ARTISTS.some((a) => (t.artist || '').toLowerCase().includes(a)) ||
    KIDS_TITLES.some((k) => text.includes(k));
  if (!kids) return '';
  return t.verdict !== 'flagged' && /\bremix|\bedit\b|\bbootleg|\bmashup|\bflip\b/i.test(t.title) ? 'probation' : 'kids';
}
function trackInfo(id) {
  const t = library[id];
  return t ? { trackId: id, title: t.title, artist: t.artist, duration: t.duration, url: '/media/' + t.file, verdict: verdict(t) }
    : { trackId: id, title: '(missing song)', artist: '', duration: 0, url: '' };
}

function broadcast(r) {
  r.version++;
  const msg = 'data: ' + JSON.stringify(publicState(r)) + '\n\n';
  for (const c of r.clients) c.res.write(msg);
}

// ---------- playback logic ----------
function scheduleAdvance(r) {
  clearTimeout(r.timer);
  const p = r.playback;
  if (p.status !== 'playing') return;
  const item = r.queue[p.index];
  const dur = item && library[item.trackId]?.duration;
  if (!dur) return; // unknown duration: a client will report it, then we reschedule
  const endAt = p.startAt + dur * 1000;
  r.timer = setTimeout(() => {
    if (r.playback !== p) return;
    let next = p.index + 1;
    if (next >= r.queue.length) {
      if (!r.loop || !r.queue.length) { r.playback = { status: 'stopped', index: 0, startAt: 0, pos: 0 }; persist(r); return broadcast(r); }
      next = 0;
    }
    r.playback = { status: 'playing', index: next, startAt: endAt + GAP_MS, pos: 0 };
    scheduleAdvance(r);
    persist(r);
    broadcast(r);
  }, Math.max(0, endAt - now() - 200)); // tell clients a bit before the song ends
}

function playAt(r, index, pos = 0) {
  if (!r.queue.length) return;
  index = Math.max(0, Math.min(index, r.queue.length - 1));
  r.test = null;
  r.playback = { status: 'playing', index, startAt: now() + LEAD_MS - pos * 1000, pos: 0 };
  scheduleAdvance(r);
}

function currentPos(r) {
  const p = r.playback;
  if (p.status === 'playing') return Math.max(0, (now() - p.startAt) / 1000);
  return p.pos || 0;
}

const commands = {
  add(r, { trackIds }) {
    for (const id of [].concat(trackIds || [])) {
      if (library[id]) r.queue.push({ uid: crypto.randomBytes(6).toString('hex'), trackId: id });
    }
  },
  remove(r, { uid }) {
    const i = r.queue.findIndex((q) => q.uid === uid);
    if (i < 0) return;
    const p = r.playback;
    r.queue.splice(i, 1);
    if (i < p.index) p.index--;
    else if (i === p.index) {
      if (p.status === 'playing' && r.queue.length) playAt(r, Math.min(i, r.queue.length - 1));
      else r.playback = { status: 'stopped', index: Math.min(i, Math.max(0, r.queue.length - 1)), startAt: 0, pos: 0 };
    }
  },
  move(r, { uid, to }) {
    const i = r.queue.findIndex((q) => q.uid === uid);
    if (i < 0) return;
    to = Math.max(0, Math.min(Number(to) || 0, r.queue.length - 1));
    const cur = r.queue[r.playback.index];
    const [item] = r.queue.splice(i, 1);
    r.queue.splice(to, 0, item);
    if (cur) r.playback.index = r.queue.indexOf(cur);
  },
  shuffle(r) {
    const cur = r.queue[r.playback.index];
    const rest = r.queue.filter((q) => q !== cur);
    for (let i = rest.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [rest[i], rest[j]] = [rest[j], rest[i]]; }
    r.queue = cur ? [cur, ...rest] : rest;
    r.playback.index = 0;
  },
  clear(r) {
    r.queue = [];
    r.playback = { status: 'stopped', index: 0, startAt: 0, pos: 0 };
    clearTimeout(r.timer);
  },
  play(r, { index }) { playAt(r, index ?? r.playback.index, index == null ? r.playback.pos || 0 : 0); },
  pause(r) {
    if (r.playback.status !== 'playing') return;
    r.playback = { status: 'paused', index: r.playback.index, startAt: 0, pos: currentPos(r) };
    clearTimeout(r.timer);
  },
  next(r) {
    if (!r.queue.length) return;
    playAt(r, (r.playback.index + 1) % r.queue.length);
  },
  prev(r) {
    if (!r.queue.length) return;
    if (currentPos(r) > 5) return playAt(r, r.playback.index);
    playAt(r, (r.playback.index - 1 + r.queue.length) % r.queue.length);
  },
  seek(r, { pos }) {
    pos = Math.max(0, Number(pos) || 0);
    if (r.playback.status === 'playing') playAt(r, r.playback.index, pos);
    else r.playback.pos = pos;
  },
  loop(r, { on }) { r.loop = !!on; },
  police(r, { on }) { r.tastePolice = !!on; },
  duration(r, { trackId, duration }) {
    const t = library[trackId];
    if (t && !t.duration && duration > 0) { t.duration = Number(duration); saveLibrary(); scheduleAdvance(r); }
  },
  device(r, { id, name, trim, enabled }, deviceId) {
    id = id || deviceId;
    const d = (r.devices[id] ||= { name: 'Phone', trim: 0, enabled: true });
    if (name !== undefined) d.name = clean(name, 30) || 'Phone';
    if (trim !== undefined) d.trim = Math.round(Math.max(-1000, Math.min(2000, Number(trim) || 0)));
    if (enabled !== undefined) d.enabled = !!enabled;
  },
  trims(r, { trims }) { // bulk update from auto-calibration: {deviceId: newTrim}
    for (const [id, t] of Object.entries(trims || {})) if (r.devices[id]) r.devices[id].trim = Math.round(Math.max(-1000, Math.min(2000, Number(t) || 0)));
  },
  forget(r, { id }) { if (!onlineIds(r).has(id)) delete r.devices[id]; },
  test(r, { on }) {
    if (on) { commands.pause(r); r.test = { startAt: now() + 800 }; } else r.test = null;
  },
  calibrate(r, { deviceIds }, deviceId) {
    // Each listed device plays a chirp in its own time slot so the mic can tell them apart.
    const ids = [].concat(deviceIds || []).filter((id) => r.devices[id]);
    if (!ids.length) return;
    commands.pause(r);
    r.test = null;
    const SPACING = 1000, ROUNDS = 5; // 5 chirps each; 3 that agree are enough (see client)
    const startAt = now() + 2500;
    // Irregular spacing so periodic background noise can't masquerade as a chirp in both rounds.
    const slots = []; let t = startAt;
    for (let k = 0; k < ROUNDS; k++) ids.forEach((id) => { slots.push({ deviceId: id, t }); t += SPACING + Math.random() * 400; });
    r.calib = { id: crypto.randomBytes(4).toString('hex'), startAt, slots, by: deviceId };
    const end = slots[slots.length - 1].t + 1500;
    const cid = r.calib.id;
    setTimeout(() => { if (r.calib?.id === cid) { r.calib = null; broadcast(r); } }, end - now() + 4000);
  },
  calibDone(r) { r.calib = null; },
};

// ---------- cost protection: data limits ----------
// Fly.io has no hard spending cap, so the server caps its own data use. Per internet address per
// hour (generous: a household's phones share one address), plus a whole-server daily ceiling that
// bounds the bill even if someone hammers the link. Override with env vars if needed.
const MB = 1e6;
const LIMITS = {
  dlPerIpHour: Number(process.env.LIMIT_DL_IP_HOUR_MB || 1500) * MB,
  ulPerIpHour: Number(process.env.LIMIT_UL_IP_HOUR_MB || 300) * MB,
  dlPerDay: Number(process.env.LIMIT_DL_DAY_MB || 5000) * MB,
  ulPerDay: Number(process.env.LIMIT_UL_DAY_MB || 1000) * MB,
  minFreeDisk: 150 * MB,
};
const USAGE_FILE = path.join(DATA, 'usage.json');
const usage = { ...{ day: '', dl: 0, ul: 0 }, ...readJSON(USAGE_FILE, {}) }; // daily totals survive restarts
const perIp = new Map(); // ip -> {hour, dl, ul}
function clientIp(req) {
  return String(req.headers['fly-client-ip'] || (req.headers['x-forwarded-for'] || '').split(',')[0] || req.socket.remoteAddress || '').trim();
}
// Returns '' if allowed (and records the bytes), else a friendly reason.
function useData(req, kind, bytes) {
  const day = new Date().toISOString().slice(0, 10), hour = Math.floor(Date.now() / 3.6e6);
  if (usage.day !== day) Object.assign(usage, { day, dl: 0, ul: 0 });
  const ip = clientIp(req);
  let u = perIp.get(ip);
  if (!u || u.hour !== hour) { perIp.set(ip, (u = { hour, dl: 0, ul: 0 })); if (perIp.size > 5000) for (const [k, v] of perIp) if (v.hour !== hour) perIp.delete(k); }
  const ipMax = kind === 'dl' ? LIMITS.dlPerIpHour : LIMITS.ulPerIpHour, dayMax = kind === 'dl' ? LIMITS.dlPerDay : LIMITS.ulPerDay;
  const verb = kind === 'dl' ? 'downloaded' : 'uploaded';
  if (u[kind] + bytes > ipMax) return `🚦 Whoa there, speed racer. Your connection has ${verb} a lot of music this hour. Try again in a bit.`;
  if (usage[kind] + bytes > dayMax) return `🚦 BBBeats hit its daily data limit (it protects the server bill). It resets tomorrow.`;
  u[kind] += bytes; usage[kind] += bytes; writeJSONSoon(USAGE_FILE, usage);
  return '';
}
function diskFree() {
  try { const s = fs.statfsSync(DATA); return s.bavail * s.bsize; } catch { return Infinity; }
}

// ---------- HTTP ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.flac': 'audio/flac', '.opus': 'audio/ogg', '.webm': 'audio/webm',
};
const AUDIO_EXT = new Set(['.mp3', '.m4a', '.aac', '.wav', '.ogg', '.flac', '.opus', '.webm', '.mp4']);

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function serveFile(req, res, file, { immutable = false } = {}) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, { error: 'not found' });
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const headers = {
      'Content-Type': type, 'Accept-Ranges': 'bytes',
      'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    };
    const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    if (range) {
      const start = range[1] ? Number(range[1]) : st.size - Number(range[2]);
      const end = range[1] && range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
      if (start >= st.size || start < 0) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...headers, 'Content-Length': st.size });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p === '/api/time') return send(res, 200, { t: now() });

    if (p === '/api/events') { // Server-Sent Events stream for one device
      const r = getRoom(url.searchParams.get('room'));
      const deviceId = clean(url.searchParams.get('device'), 64) || crypto.randomBytes(6).toString('hex');
      const name = clean(url.searchParams.get('name'), 30);
      const d = (r.devices[deviceId] ||= { name: name || 'Phone', trim: 0, enabled: true });
      if (name) d.name = name;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write('retry: 1500\n\n');
      const client = { res, deviceId };
      r.clients.add(client);
      persist(r);
      broadcast(r);
      const ping = setInterval(() => res.write(': ping\n\n'), 15000);
      req.on('close', () => { clearInterval(ping); r.clients.delete(client); broadcast(r); });
      return;
    }

    if (p === '/api/cmd' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req, 64 * 1024)).toString() || '{}');
      const r = getRoom(body.room);
      const fn = commands[body.action];
      if (!fn) return send(res, 400, { error: 'unknown action' });
      fn(r, body, clean(body.device, 64));
      persist(r);
      broadcast(r);
      return send(res, 200, { ok: true, calibId: r.calib?.id });
    }

    if (p === '/api/devices') { // for "welcome back" matching on join
      const r = getRoom(url.searchParams.get('room'));
      return send(res, 200, publicState(r).devices.map(({ id, name, trim, online }) => ({ id, name, trim, online })));
    }

    if (p === '/api/library') {
      const q = (url.searchParams.get('q') || '').toLowerCase().trim();
      const words = q.split(/\s+/).filter(Boolean);
      const list = Object.values(library)
        .filter((t) => words.every((w) => (t.title + ' ' + t.artist).toLowerCase().includes(w)))
        .sort((a, b) => (a.artist + a.title).localeCompare(b.artist + b.title))
        .map((t) => ({ id: t.id, title: t.title, artist: t.artist, duration: t.duration, genre: t.genre || '', verdict: verdict(t) }));
      return send(res, 200, list);
    }

    if (p === '/api/upload' && req.method === 'POST') {
      const name = decodeURIComponent(req.headers['x-filename'] || 'song.mp3');
      let ext = path.extname(name).toLowerCase();
      if (!AUDIO_EXT.has(ext)) return send(res, 415, { error: 'Not an audio file I know: ' + ext });
      if (ext === '.mp4') ext = '.m4a';
      const incoming = Number(req.headers['content-length']) || 0;
      if (incoming > MAX_UPLOAD) return send(res, 413, { error: 'That file is too big (80 MB max).' });
      if (diskFree() - incoming < LIMITS.minFreeDisk) return send(res, 507, { error: '📦 The song library is full. Delete a few songs (✎ → Delete) to make room.' });
      const why = useData(req, 'ul', incoming);
      if (why) return send(res, 429, { error: why });
      const buf = await readBody(req, MAX_UPLOAD);
      if (buf.length < 1000) return send(res, 400, { error: 'file is empty' });
      const id = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16);
      if (!library[id]) {
        const file = id + ext;
        fs.writeFileSync(path.join(MEDIA, file), buf);
        library[id] = {
          id, file, size: buf.length, addedAt: Date.now(),
          title: clean(decodeURIComponent(req.headers['x-title'] || ''), 120) || path.basename(name, ext),
          artist: clean(decodeURIComponent(req.headers['x-artist'] || ''), 120),
          genre: clean(decodeURIComponent(req.headers['x-genre'] || ''), 60),
          duration: Number(req.headers['x-duration']) || 0,
        };
        saveLibrary();
      }
      return send(res, 200, { id, ...library[id], verdict: verdict(library[id]) });
    }

    if (p === '/api/library/edit' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req, 16 * 1024)).toString() || '{}');
      const t = library[body.id];
      if (!t) return send(res, 404, { error: 'not found' });
      if (body.delete) {
        delete library[body.id];
        fs.rm(path.join(MEDIA, t.file), () => {});
        for (const r of rooms.values()) {
          const uids = r.queue.filter((q) => q.trackId === body.id).map((q) => q.uid);
          uids.forEach((uid) => commands.remove(r, { uid }));
          if (uids.length) { persist(r); broadcast(r); }
        }
      } else {
        if (body.title !== undefined) t.title = clean(body.title, 120) || t.title;
        if (body.artist !== undefined) t.artist = clean(body.artist, 120);
        if (body.verdict !== undefined) { if (body.verdict === 'pardoned' || body.verdict === 'flagged') t.verdict = body.verdict; else delete t.verdict; }
      }
      saveLibrary();
      for (const r of rooms.values()) if (r.clients.size) broadcast(r);
      return send(res, 200, { ok: true });
    }

    if (p.startsWith('/media/')) {
      const f = path.join(MEDIA, path.basename(p));
      let size = 0; try { size = fs.statSync(f).size; } catch {}
      const rg = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
      const bytes = rg && rg[1] && rg[2] ? Number(rg[2]) - Number(rg[1]) + 1 : size;
      const why = req.method === 'HEAD' || !size ? '' : useData(req, 'dl', bytes);
      if (why) return send(res, 429, { error: why });
      return serveFile(req, res, f, { immutable: true });
    }

    // static files
    let f = p === '/' ? '/index.html' : p;
    f = path.join(PUBLIC, path.normalize(f).replace(/^(\.\.[/\\])+/, ''));
    if (!f.startsWith(PUBLIC)) return send(res, 403, { error: 'no' });
    if (!fs.existsSync(f)) f = path.join(PUBLIC, 'index.html'); // client-side routes
    return serveFile(req, res, f);
  } catch (e) {
    console.error(e);
    return send(res, e.message === 'too large' ? 413 : 500, { error: e.message });
  }
});

server.keepAliveTimeout = 65000;
server.listen(PORT, () => console.log(`BBBeats on http://localhost:${PORT}  (data in ${DATA})`));
