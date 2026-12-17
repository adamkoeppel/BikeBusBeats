// BBBeats client: clock sync, sample-accurate scheduled playback, mic auto-calibration, UI.
'use strict';

// ===================================================================== utils
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (s) => { s = Math.max(0, Math.floor(s || 0)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
const rid = () => Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10);
const median = (a) => { if (!a.length) return 0; const b = [...a].sort((x, y) => x - y); const m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let toastTimer;
function toast(msg, ms = 2500) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}

// ===================================================================== identity
let deviceId = localStorage.bbId || (localStorage.bbId = rid()); // may be swapped on join ("welcome back")
let room = decodeURIComponent(location.hash.slice(1)) || localStorage.bbRoom || 'bikebus';
let state = null; // latest server state
let joined = false;
const me = () => state?.devices.find((d) => d.id === deviceId) || { trim: 0, enabled: true, name: '' };

async function cmd(action, data = {}) {
  const r = await fetch('/api/cmd', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ room, device: deviceId, action, ...data }),
  });
  if (!r.ok) toast('Hmm, that didn\'t work (' + r.status + ')');
  return r.json().catch(() => ({}));
}

// ===================================================================== diagnostics
// A rolling log of what this phone's sync engine sees, for the "Copy sync report" button.
const diagLog = [], stats = { stalls: 0, stallMs: 0, lastNow: 0, lastCt: 0 };
function logEv(type, data) {
  diagLog.push(`${(performance.now() / 1000).toFixed(1)}s ${type}${data ? ' ' + JSON.stringify(data) : ''}`);
  if (diagLog.length > 120) diagLog.shift();
}

// ===================================================================== clock sync
// serverNow() ≈ the server's clock, in ms. Best-of-N round trips (lowest RTT wins).
const clock = { offset: 0, rtt: Infinity, samples: [], ok: false };
async function syncClock(n = 6) {
  for (let i = 0; i < n; i++) {
    try {
      const t0 = performance.now();
      const res = await fetch('/api/time', { cache: 'no-store' });
      const { t } = await res.json();
      const t1 = performance.now();
      clock.samples.push({ rtt: t1 - t0, off: t - (t0 + t1) / 2, at: t1 });
    } catch { /* offline for a moment */ }
    await sleep(40);
  }
  const cutoff = performance.now() - 180000; // only trust the last 3 min (clocks drift slowly)
  clock.samples = clock.samples.filter((s) => s.at > cutoff).slice(-40);
  if (!clock.samples.length) return;
  const best = clock.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
  if (clock.ok && Math.abs(best.off - clock.offset) > 20) logEv('clock-shift', { by: Math.round(best.off - clock.offset), rtt: Math.round(best.rtt) });
  clock.offset = best.off; clock.rtt = best.rtt; clock.ok = true;
}
const serverNow = () => performance.now() + clock.offset;

// ===================================================================== audio engine
let ctx = null, master = null;
function audioCtx() {
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    ctx = new AC({ latencyHint: 'playback' });
    master = ctx.createGain(); master.connect(ctx.destination);
    logEv('audio-start', { rate: ctx.sampleRate, base: ctx.baseLatency, out: ctx.outputLatency });
    ctx.onstatechange = () => logEv('audio-state', { state: ctx.state });
  }
  return ctx;
}

// A silent looping <audio> element keeps iOS in "media playback" mode (plays even with the mute switch on).
function silentWavUrl(seconds = 1, sr = 8000) {
  const n = seconds * sr, b = new ArrayBuffer(44 + n * 2), v = new DataView(b);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
  v.setUint16(22, 1, true); v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true);
  v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
  return URL.createObjectURL(new Blob([b], { type: 'audio/wav' }));
}
let keepAlive;
function unlockAudio() {
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {}
  audioCtx();
  ctx.resume();
  const b = ctx.createBuffer(1, 1, 22050), s = ctx.createBufferSource();
  s.buffer = b; s.connect(ctx.destination); s.start(0);
  if (!keepAlive) { keepAlive = new Audio(silentWavUrl()); keepAlive.loop = true; keepAlive.setAttribute('playsinline', ''); }
  keepAlive.play().catch(() => {});
}

// Map between AudioContext time and performance.now(). getOutputTimestamp tells us when a given
// context sample actually leaves the device (includes the browser/OS output buffer). We keep a
// rolling median because individual readings are jittery.
// Two parts, measured separately because phones (iPhones especially) report them noisily:
//  * M: performance.now() at which ctx.currentTime == 0. currentTime advances in chunks (up to
//    ~20-40 ms on iOS), so (now - currentTime) is a sawtooth whose *minimum* is the true value.
//  * L: output latency, how long after "currentTime" the sound leaves the device. Taken from
//    getOutputTimestamp() when its readings are sane, else from baseLatency/outputLatency.
const mSamples = [], lSamples = [];
function sampleCtxOffset() {
  if (!ctx || ctx.state !== 'running') return;
  const now = performance.now(), ct = ctx.currentTime;
  // Stall detector: the audio clock should advance as fast as real time. If it falls behind by more
  // than ~60 ms between samples (chunking is up to ~40 ms), the phone's audio briefly stopped.
  if (stats.lastNow && now - stats.lastNow < 1000) {
    const lost = (now - stats.lastNow) - (ct - stats.lastCt) * 1000;
    if (lost > 60) { stats.stalls++; stats.stallMs += lost; logEv('audio-stall', { ms: Math.round(lost) }); }
  }
  stats.lastNow = now; stats.lastCt = ct;
  mSamples.push({ m: now - ct * 1000, at: now });
  while (mSamples.length && mSamples[0].at < now - 8000) mSamples.shift();
  const ts = ctx.getOutputTimestamp ? ctx.getOutputTimestamp() : null;
  let lat = null;
  if (ts && ts.contextTime > 0 && ts.performanceTime > 0) {
    lat = (ct - ts.contextTime) * 1000 - (now - ts.performanceTime);
    if (!(lat > 0 && lat < 400)) lat = null; // stale or nonsense reading: ignore it
  }
  if (lat === null) lat = ((ctx.baseLatency || 0) + (ctx.outputLatency || 0)) * 1000;
  lSamples.push(lat); if (lSamples.length > 61) lSamples.shift();
}
function ctxPerfOffset() {
  if (!mSamples.length) sampleCtxOffset();
  if (!mSamples.length) return 0;
  return Math.min(...mSamples.map((s) => s.m)) + median(lSamples);
}
// K: server-time-at-which-the-speaker-emits(ctxTime c) = c*1000 + K
let frozenK = null; // frozen during calibration so the measurement timeline is stable
function getK(trim = me().trim || 0) {
  if (frozenK !== null) return frozenK + trim;
  return ctxPerfOffset() + clock.offset + trim;
}
const ctxAt = (serverT, K = getK()) => (serverT - K) / 1000;

// ---- decoded song cache
const fileCache = new Map(); // url -> Promise<ArrayBuffer>
const bufCache = new Map(); // trackId -> Promise<AudioBuffer>
function fetchFile(url) {
  if (!fileCache.has(url)) {
    const p = fetch(url).then(async (r) => {
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'download failed');
      return r.arrayBuffer();
    });
    p.catch(() => fileCache.delete(url));
    fileCache.set(url, p);
    while (fileCache.size > 8) fileCache.delete(fileCache.keys().next().value);
  }
  return fileCache.get(url);
}
function getBuffer(item) {
  if (!bufCache.has(item.trackId)) {
    const p = fetchFile(item.url).then((ab) => new Promise((res, rej) => audioCtx().decodeAudioData(ab.slice(0), res, rej)));
    p.then((buf) => { if (!item.duration || Math.abs(item.duration - buf.duration) > 0.3) cmd('duration', { trackId: item.trackId, duration: buf.duration }); });
    p.catch(() => bufCache.delete(item.trackId));
    bufCache.set(item.trackId, p);
    while (bufCache.size > 3) bufCache.delete(bufCache.keys().next().value); // ~40MB each decoded
  }
  return bufCache.get(item.trackId);
}

// ---- the player
// Position tracking: pos(c) = aP + (c - aC) * rate. Small errors are fixed by nudging the playback
// rate by 0.5% (inaudible) until caught up; only big errors cause a jump.
const player = { src: null, gain: null, key: null, aC: 0, aP: 0, rate: 1, startAt: 0, buf: null, err: 0, strikes: 0, jumps: 0, loading: false };
const posAt = (c) => player.aP + (c - player.aC) * player.rate;
function setRate(r) {
  if (!player.src || r === player.rate) return;
  const c = ctx.currentTime;
  player.aP = posAt(c); player.aC = c; player.rate = r;
  player.src.playbackRate.setValueAtTime(r, c);
}
function stopSource() {
  if (!player.src) return;
  const t = ctx.currentTime, g = player.gain.gain;
  g.cancelScheduledValues(t); g.setValueAtTime(g.value, t); g.linearRampToValueAtTime(0, t + 0.03);
  try { player.src.stop(t + 0.04); } catch {}
  player.src = null;
}
function startSource(buf, startAt) {
  const K = getK();
  let c = ctx.currentTime + 0.15;
  let p = (c * 1000 + K - startAt) / 1000; // song position that will be heard at context time c
  if (p < 0) { c -= p; p = 0; }
  if (p >= buf.duration - 0.05) return;
  const src = ctx.createBufferSource(); src.buffer = buf;
  const g = ctx.createGain();
  if (p > 0.05) { g.gain.setValueAtTime(0, c); g.gain.linearRampToValueAtTime(1, c + 0.03); }
  src.connect(g).connect(master);
  src.start(c, p);
  Object.assign(player, { src, gain: g, aC: c, aP: p, rate: 1, startAt, buf, strikes: 0, err: 0, trim: me().trim || 0 });
}
// Check every half second that what's coming out matches where we should be; resync if off.
function driftCheck() {
  sampleCtxOffset();
  if (!player.src) return;
  if ((me().trim || 0) !== player.trim) { stopSource(); return startSource(player.buf, player.startAt); } // delay changed: apply now
  const c = ctx.currentTime;
  // Safety net: a song scheduled absurdly far ahead (bad clock at start time) would never play.
  if (player.aC > c + 3 && clock.ok) { logEv('reschedule', { ahead: Math.round(player.aC - c) }); stopSource(); return startSource(player.buf, player.startAt); }
  if (c < player.aC + 0.1) return;
  const expected = (c * 1000 + getK() - player.startAt) / 1000;
  const err = (posAt(c) - expected) * 1000; // + means we're ahead
  player.err = err;
  const a = Math.abs(err);
  if (a > 120 && ++player.strikes >= 2) { player.jumps++; logEv('jump', { err: Math.round(err) }); stopSource(); return startSource(player.buf, player.startAt); }
  if (a <= 120) player.strikes = 0;
  if (a > 8) setRate(err > 0 ? 0.995 : 1.005); // drift back gently
  else if (a < 3) setRate(1);
}

async function applyPlayback() {
  if (!state || !joined) return;
  const p = state.playback;
  const item = state.queue[p.index];
  const active = me().enabled && !state.calib && !state.test && p.status === 'playing' && item;
  if (!active) { stopSource(); player.key = null; player.loading = false; render.now(); return; }
  // Never schedule before we know the server's clock: with no clock the song lands at a nonsense time.
  if (!clock.ok) { logEv('wait-clock'); return; }
  const key = item.uid + '@' + p.startAt;
  if (player.key === key) return;
  player.key = key;
  stopSource();
  player.loading = true; render.now();
  let buf;
  try { buf = await getBuffer(item); } catch (e) { toast(/🚦/.test(e.message) ? e.message : 'Could not load "' + item.title + '"', 5000); }
  if (player.key !== key) return;
  player.loading = false;
  if (buf) { await ctx.resume(); startSource(buf, p.startAt); }
  render.now();
  // Get the next song ready so the transition is seamless
  const next = state.queue[(p.index + 1) % state.queue.length];
  if (next && next.trackId !== item.trackId) setTimeout(() => getBuffer(next).catch(() => {}), 3000);
}

// ---- metronome ("click track") for checking sync by ear
const metro = { timer: null, startAt: 0, k: 0 };
function click(c, accent) {
  const o = ctx.createOscillator(), g = ctx.createGain();
  o.frequency.value = accent ? 1760 : 1175;
  g.gain.setValueAtTime(0.0001, c); g.gain.exponentialRampToValueAtTime(0.9, c + 0.002); g.gain.exponentialRampToValueAtTime(0.0001, c + 0.06);
  o.connect(g).connect(master); o.start(c); o.stop(c + 0.07);
}
function metroTick() {
  const K = getK(), heardNow = ctx.currentTime * 1000 + K, start = metro.startAt;
  if (metro.k < 0) metro.k = Math.max(0, Math.ceil((heardNow + 120 - start) / 500));
  while (start + metro.k * 500 < heardNow + 500) {
    const c = ctxAt(start + metro.k * 500, K);
    if (c > ctx.currentTime + 0.02) click(c, metro.k % 4 === 0);
    metro.k++;
  }
}
function applyTest() {
  const on = joined && state?.test && me().enabled;
  if (!on) { clearInterval(metro.timer); metro.timer = null; metro.startAt = 0; return; }
  if (metro.timer && metro.startAt === state.test.startAt) return;
  clearInterval(metro.timer);
  metro.startAt = state.test.startAt; metro.k = -1;
  metro.timer = setInterval(metroTick, 100); metroTick();
}

// ===================================================================== calibration
// Each speaker plays a short chirp in its own time slot. One "listener" phone records with its
// mic, finds each chirp with a matched filter, and works out how early/late each speaker is.
// Only *relative* timing matters, so the listener's own mic latency cancels out.
const CHIRP = { f0: 1500, f1: 7000, dur: 0.05 };
function makeChirp(sr) {
  const n = Math.round(CHIRP.dur * sr), out = new Float32Array(n), k = (CHIRP.f1 - CHIRP.f0) / CHIRP.dur;
  for (let i = 0; i < n; i++) {
    const t = i / sr, w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    out[i] = 0.9 * w * Math.sin(2 * Math.PI * (CHIRP.f0 * t + 0.5 * k * t * t));
  }
  return out;
}
const playedCalib = new Set();
function applyCalibPlayback() {
  const c = state?.calib;
  const isRef = c?.by === deviceId; // the listener chirps too, as the timing reference
  if (!c || !joined || (!me().enabled && !isRef) || playedCalib.has(c.id)) return;
  playedCalib.add(c.id);
  stopSource(); player.key = null;
  const chirp = makeChirp(ctx.sampleRate), buf = ctx.createBuffer(1, chirp.length, ctx.sampleRate);
  buf.copyToChannel(chirp, 0);
  for (const s of c.slots) {
    if (s.deviceId !== deviceId) continue;
    const at = isRef ? ctxAt(s.t, getK(0)) : ctxAt(s.t); // reference: true time, no delay setting
    if (at < ctx.currentTime + 0.02) continue;
    const src = ctx.createBufferSource(); src.buffer = buf; src.connect(master); src.start(at);
  }
}

// radix-2 FFT, in place
function fft(re, im, inverse) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (2 * Math.PI / len) * (inverse ? 1 : -1), wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let j = 0; j < len / 2; j++) {
        const a = i + j, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
}
// returns corr[i] = sum_j x[i+j]*t[j]
function xcorr(x, t) {
  let n = 1; while (n < x.length + t.length) n <<= 1;
  const xr = new Float64Array(n), xi = new Float64Array(n), tr = new Float64Array(n), ti = new Float64Array(n);
  xr.set(x); tr.set(t);
  fft(xr, xi, false); fft(tr, ti, false);
  for (let i = 0; i < n; i++) { const r = xr[i] * tr[i] + xi[i] * ti[i], im = xi[i] * tr[i] - xr[i] * ti[i]; xr[i] = r; xi[i] = im; }
  fft(xr, xi, true);
  const out = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) out[i] = xr[i] / n;
  return out;
}
function findChirp(rec, sr, expectedIdx, tpl) {
  const w0 = Math.max(0, Math.round(expectedIdx - 0.4 * sr)), w1 = Math.min(rec.length, Math.round(expectedIdx + 0.55 * sr));
  if (w1 - w0 < tpl.length * 2) return null;
  const corr = xcorr(rec.subarray(w0, w1), tpl);
  let best = 0, bi = 0;
  const env = new Float32Array(corr.length);
  for (let i = 0; i < corr.length; i++) { env[i] = Math.abs(corr[i]); if (env[i] > best) { best = env[i]; bi = i; } }
  // prefer the earliest strong peak (direct sound beats echoes)
  for (let i = Math.max(0, bi - Math.round(0.02 * sr)); i < bi; i++) if (env[i] > 0.7 * best) { bi = i; break; }
  const noise = median(Array.from(env.filter((_, i) => i % 7 === 0))) || 1e-9;
  return { lagMs: ((w0 + bi - expectedIdx) / sr) * 1000, snr: best / noise };
}

let calibRunning = false;
function restorePlaybackSession() { try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {} }
async function runCalibration() {
  if (calibRunning) return;
  const ids = [...document.querySelectorAll('#calibPanel input[data-cal]:checked')].map((i) => i.dataset.cal);
  if (ids.length < 1) return toast('Pick at least 1 speaker');
  calibRunning = true;
  const panel = $('#calibPanel');
  let stream, proc, srcNode;
  try {
    panel.querySelector('.calib-msg').textContent = 'Opening microphone…';
    // iOS: a 'playback' audio session forbids the mic, so switch while we listen.
    try { if (navigator.audioSession) navigator.audioSession.type = 'play-and-record'; } catch {}
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    await ctx.resume();
    await syncClock(8);
    mSamples.length = 0; lSamples.length = 0; // output latency can change once the mic is on
    for (let i = 0; i < 15; i++) { sampleCtxOffset(); await sleep(31); }
    const K = getK(0); frozenK = K; // listener's own timeline, no trim
    const sr = ctx.sampleRate, chunks = []; let recStartC = null, total = 0;
    srcNode = ctx.createMediaStreamSource(stream);
    proc = ctx.createScriptProcessor(4096, 1, 1);
    proc.onaudioprocess = (e) => {
      const d = e.inputBuffer.getChannelData(0);
      if (recStartC === null) recStartC = ctx.currentTime - d.length / sr;
      chunks.push(new Float32Array(d)); total += d.length;
    };
    const mute = ctx.createGain(); mute.gain.value = 0;
    srcNode.connect(proc); proc.connect(mute); mute.connect(ctx.destination);

    panel.querySelector('.calib-msg').textContent = 'Listening… speakers will chirp one at a time 🐦';
    const res = await cmd('calibrate', { deviceIds: [deviceId, ...ids] });
    let cal = null;
    for (let i = 0; i < 50 && !(cal = state.calib) ; i++) await sleep(100);
    if (!cal || cal.id !== res.calibId) throw new Error('calibration did not start');
    const last = cal.slots[cal.slots.length - 1].t;
    while (serverNow() < last + 1300) await sleep(100);
    proc.disconnect(); srcNode.disconnect();
    stream.getTracks().forEach((t) => t.stop());
    restorePlaybackSession();
    cmd('calibDone');

    panel.querySelector('.calib-msg').textContent = 'Crunching…';
    await sleep(20);
    const rec = new Float32Array(total); let o = 0; for (const c of chunks) { rec.set(c, o); o += c.length; }
    const tpl = makeChirp(sr);
    const per = {};
    for (const s of cal.slots) {
      const idx = (ctxAt(s.t, K) - recStartC) * sr;
      const r = findChirp(rec, sr, idx, tpl);
      if (r && r.snr > 8) (per[s.deviceId] ||= []).push(r.lagMs);
    }
    frozenK = null;
    // Trust a speaker only if at least 3 of its 5 chirps agree (within 8 ms of their median).
    // Chirps drowned out by a car, a shout or an echo are thrown away.
    const heardOf = {};
    for (const id of Object.keys(per)) {
      const m = median(per[id]);
      const good = per[id].filter((x) => Math.abs(x - m) <= 8);
      heardOf[id] = good.length;
      if (good.length >= 3) per[id] = good; else delete per[id];
    }
    console.log('calibration lags', per);
    const rounds = cal.slots.filter((s) => s.deviceId === deviceId).length;
    const lag = Object.fromEntries(Object.keys(per).map((id) => [id, median(per[id])]));
    // Line everyone up to TRUE time using this phone's own speaker (whose delay the phone knows) as the
    // reference, so phones playing on their own speakers match too. Without it, fall back to the
    // speakers' average (they'll match each other, but not phone speakers).
    const hasRef = lag[deviceId] !== undefined;
    const others = ids.filter((id) => lag[id] !== undefined);
    const ref = hasRef ? lag[deviceId] : median(others.map((id) => lag[id]));
    const trims = {};
    for (const id of others) trims[id] = (state.devices.find((d) => d.id === id)?.trim || 0) + Math.round(lag[id] - ref);
    const okRun = others.length >= (hasRef ? 1 : 2);
    if (okRun) await cmd('trims', { trims });
    const name = (id) => esc(state.devices.find((d) => d.id === id)?.name || id);
    panel.querySelector('.calib-msg').innerHTML = !okRun ? '⚠️ Could not hear enough speakers. Turn them up / move closer and try again.'
      : hasRef ? '✅ Done! Lined up to this phone\'s speaker, so phone speakers match too. Run again to double-check (numbers near 0).'
      : '✅ Speakers lined up with each other, but this phone\'s reference chirp wasn\'t heard, so phones playing on their own speakers may not match. Turn this phone\'s volume up and run again.';
    panel.querySelector('.calib-res').innerHTML = ids.map((id) => lag[id] === undefined
      ? `<div class="calib-row"><span>${name(id)}</span><span class="bad">not heard (${heardOf[id] || 0}/${rounds} chirps)</span></div>`
      : `<div class="calib-row"><span>${name(id)} <span class="muted">${heardOf[id]}/${rounds}</span></span><span class="${Math.abs(lag[id] - ref) < 15 ? 'ok' : ''}">${lag[id] - ref > 0 ? 'was late' : 'was early'} ${Math.abs(Math.round(lag[id] - ref))} ms → delay ${trims[id]} ms</span></div>`).join('')
      + (hasRef ? `<div class="calib-row"><span>📍 This phone (reference) <span class="muted">${heardOf[deviceId]}/${rounds}</span></span><span class="ok">reference</span></div>` : '');
  } catch (e) {
    console.error(e);
    panel.querySelector('.calib-msg').textContent = '⚠️ ' + (e.name === 'NotAllowedError' ? 'Microphone permission was denied.' : e.message);
    try { proc?.disconnect(); srcNode?.disconnect(); stream?.getTracks().forEach((t) => t.stop()); } catch {}
    restorePlaybackSession();
    frozenK = null;
  }
  calibRunning = false;
  $('#calibGo') && ($('#calibGo').disabled = false);
}

// ===================================================================== uploads
function readSyncsafe(b, i) { return (b[i] << 21) | (b[i + 1] << 14) | (b[i + 2] << 7) | b[i + 3]; }
async function readTags(file) {
  const out = {};
  const m = /^(.*?)\s+-\s+(.*)$/.exec(file.name.replace(/\.[^.]+$/, '').replace(/^\d+[\s.\-_]+/, ''));
  if (m) { out.artist = m[1]; out.title = m[2]; } else out.title = file.name.replace(/\.[^.]+$/, '');
  try {
    const b = new Uint8Array(await file.slice(0, 256 * 1024).arrayBuffer());
    if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return Object.assign(out, await readMp4Tags(file)); // "ftyp"
    if (b[0] !== 0x49 || b[1] !== 0x44 || b[2] !== 0x33) return out; // "ID3"
    const ver = b[3], end = Math.min(b.length, 10 + readSyncsafe(b, 6));
    let i = 10;
    if (b[5] & 0x40) i += ver === 4 ? readSyncsafe(b, 10) : (b[10] << 24 | b[11] << 16 | b[12] << 8 | b[13]) + 4;
    while (i + 10 < end) {
      const id = String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
      if (!/^[A-Z0-9]{4}$/.test(id)) break;
      const size = ver === 4 ? readSyncsafe(b, i + 4) : (b[i + 4] << 24 | b[i + 5] << 16 | b[i + 6] << 8 | b[i + 7]) >>> 0;
      if (id === 'TIT2' || id === 'TPE1' || id === 'TCON') {
        const enc = b[i + 10], body = b.subarray(i + 11, i + 10 + size);
        const dec = new TextDecoder(enc === 0 ? 'latin1' : enc === 3 ? 'utf-8' : enc === 2 ? 'utf-16be' : 'utf-16');
        const txt = dec.decode(body).replace(/\u0000+$/g, '').split('\u0000')[0].trim();
        if (txt) out[{ TIT2: 'title', TPE1: 'artist', TCON: 'genre' }[id]] = txt.replace(/^\(\d+\)/, '').trim() || txt;
      }
      i += 10 + size;
    }
  } catch {}
  return out;
}
// iTunes-style M4A tags live in moov > udta > meta > ilst
async function readMp4Tags(file) {
  const out = {};
  const b = new Uint8Array(await file.arrayBuffer()), v = new DataView(b.buffer);
  const type = (i) => String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
  const walk = (start, end, depth) => {
    for (let i = start; i + 8 <= end && depth < 6;) {
      let size = v.getUint32(i), t = type(i + 4);
      if (size === 1) size = Number(v.getBigUint64(i + 8)); else if (size === 0) size = end - i;
      if (size < 8) break;
      if (t === 'moov' || t === 'udta' || t === 'ilst') walk(i + 8, i + size, depth + 1);
      else if (t === 'meta') walk(i + 12, i + size, depth + 1);
      else if (t === '\u00a9nam' || t === '\u00a9ART' || t === '\u00a9gen') {
        if (type(i + 12) === 'data') {
          const txt = new TextDecoder('utf-8').decode(b.subarray(i + 24, i + size)).trim();
          if (txt) out[{ '\u00a9nam': 'title', '\u00a9ART': 'artist', '\u00a9gen': 'genre' }[t]] = txt;
        }
      }
      i += size;
    }
  };
  try { walk(0, b.length, 0); } catch {}
  return out;
}
function getDuration(file) {
  return new Promise((resolve) => {
    const a = new Audio(); const url = URL.createObjectURL(file);
    const done = (d) => { URL.revokeObjectURL(url); resolve(isFinite(d) ? d : 0); };
    a.preload = 'metadata'; a.onloadedmetadata = () => done(a.duration); a.onerror = () => done(0);
    setTimeout(() => done(0), 6000); a.src = url;
  });
}
function uploadOne(file, meta, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('POST', '/api/upload');
    x.setRequestHeader('x-filename', encodeURIComponent(file.name));
    x.setRequestHeader('x-title', encodeURIComponent(meta.title || ''));
    x.setRequestHeader('x-artist', encodeURIComponent(meta.artist || ''));
    x.setRequestHeader('x-genre', encodeURIComponent(meta.genre || ''));
    x.setRequestHeader('x-duration', String(meta.duration || 0));
    x.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    x.onload = () => (x.status === 200 ? resolve(JSON.parse(x.responseText)) : reject(new Error(JSON.parse(x.responseText || '{}').error || 'upload failed')));
    x.onerror = () => reject(new Error('network error'));
    x.send(file);
  });
}
async function uploadFiles(files) {
  const status = $('#uploadStatus'), added = [];
  let n = 0;
  for (const f of files) {
    n++;
    try {
      const meta = await readTags(f); meta.duration = await getDuration(f);
      const t = await uploadOne(f, meta, (p) => { status.textContent = `Uploading ${n}/${files.length}: ${meta.title} ${Math.round(p * 100)}%`; });
      added.push(t);
    } catch (e) { toast(f.name + ': ' + e.message, 4000); }
  }
  status.textContent = added.length ? `✅ Uploaded ${added.length} song${added.length > 1 ? 's' : ''}` : '';
  await loadLibrary();
  if (added.length) await addTracks(added);
}

// ===================================================================== the Taste Police
const sheet = (title, html, buttons) => new Promise((resolve) => {
  $('#sheetTitle').innerHTML = title; $('#sheetBody').innerHTML = html;
  $('#sheetBtns').innerHTML = buttons.map((b, i) => `<button data-i="${i}" class="${b.cls || ''}">${b.label}</button>`).join('');
  const m = $('#sheet'); m.classList.remove('hidden');
  const close = (v) => { m.classList.add('hidden'); m.onclick = null; resolve(v); };
  m.onclick = (e) => { const b = e.target.closest('[data-i]'); if (b) close(buttons[b.dataset.i].value); else if (e.target === m) close(null); };
});
const pick = (a) => a[Math.floor(Math.random() * a.length)];
// The founder and Chief of the Taste Police. Change this if you run your own bike bus.
const CHIEF = 'Adam';
const COPS = [
  `${CHIEF} has been notified.`,
  `Chief Inspector ${CHIEF} would like a word. In the office. Now.`,
  `${CHIEF} didn't build this app so your kids could ride to school to <i>this</i>.`,
  'Step away from the kids\' music. Slowly.',
  'This song has been flagged as <b>Kids Music™</b>. Prolonged exposure produces adults who think Imagine Dragons is "kind of edgy."',
  'Your child deserves Talking Heads. Your child deserves the Clash. Your child does <i>not</i> deserve this.',
  'Every time this plays, a 90s alt-rock band loses its wings.',
  'Shirley Manson is watching. She is disappointed.',
  'Studies* show this song causes permanent taste damage. <span class="small muted">*No studies show this. We just know.</span>',
  'We are cultivating kids who appreciate Garbage, not crap. This is crap.',
  'Somewhere, a crossing guard just sighed deeply.',
  'This song has been reported to the Department of Musical Crimes.',
  'Not on our bike lane.',
  'Your bike bus has been downgraded to a bike minivan.',
];
const OOPS = ['You\'re right. I\'m sorry.', 'Take it away, officer.', 'I panicked. Remove it.'];
const ANYWAY = ['Play it anyway (I have chosen violence)', 'I accept that my child will have no taste', 'Overrule. I\'ll answer to Shirley.'];
const bad = (t) => state?.tastePolice && t.verdict === 'kids';
async function addTracks(list) {
  const flagged = list.filter(bad), ok = list.filter((t) => !bad(t));
  let go = ok;
  if (flagged.length) {
    const names = flagged.slice(0, 4).map((t) => `“${esc(t.title)}”`).join(', ') + (flagged.length > 4 ? ` and ${flagged.length - 4} more` : '');
    const yes = await sheet('🚨 TASTE POLICE 🚨', `<p>${pick(COPS)}</p><p class="small muted">Flagged: ${names}</p>`,
      [{ label: pick(OOPS), cls: 'primary', value: false }, { label: pick(ANYWAY), cls: 'danger ghost', value: true }]);
    if (yes) { go = list; toast(`Fine. It's on your conscience. ${CHIEF} will remember this. 🫡`, 3500); }
    else if (flagged.length) toast(`🚔 Confiscated ${flagged.length} song${flagged.length > 1 ? 's' : ''}.`);
  }
  if (!go.length) return;
  await cmd('add', { trackIds: go.map((t) => t.id || t.trackId) });
  const prob = go.filter((t) => t.verdict === 'probation').length;
  toast(prob && state?.tastePolice ? '🎧 Remix detected. Released on probation.' : go.length > 1 ? `Added ${go.length} songs` : 'Added to the list');
}
const badge = (v) => !state?.tastePolice ? '' : v === 'kids' ? '<span class="badge kids">🚨 kids</span>' : v === 'probation' ? '<span class="badge prob">🎧 probation</span>' : v === 'pardoned' ? '<span class="badge on">🏛 pardoned</span>' : '';

// ===================================================================== UI
let tab = 'queue', library = [];
const render = {
  all() { if (!state) return; this.header(); this.now(); this.queue(); this.speakers(); if (tab === 'library') this.library(); },
  header() {
    if (!state) return;
    $('#roomName').textContent = state.room;
    const on = state.devices.filter((d) => d.online).length;
    $('#peopleCount').textContent = `${on} phone${on === 1 ? '' : 's'}`;
    const dot = $('#syncDot');
    dot.className = 'dot ' + (!clock.ok || !es || es.readyState !== 1 ? '' : clock.rtt < 150 ? 'ok' : 'meh');
  },
  now() {
    if (!state) return;
    const p = state.playback, item = state.queue[p.index];
    $('#nowTitle').textContent = item ? item.title : 'Nothing playing';
    $('#nowArtist').textContent = item ? item.artist : 'Add songs, then press play';
    $('#playBtn').textContent = p.status === 'playing' ? '⏸' : '▶';
    let s = '';
    if (state.calib) s = '🎤 Calibrating speakers…';
    else if (state.test) s = '🥁 Click track is on (Speakers tab to stop)';
    else if (!me().enabled) s = '🔇 This phone is muted (Speakers tab)';
    else if (player.loading) s = '⏳ Loading song on this phone…';
    else if (p.status === 'playing' && Math.abs(player.err) > 30) s = 'Re-syncing…';
    $('#nowStatus').textContent = s;
  },
  progress() {
    if (!state) return;
    const p = state.playback, item = state.queue[p.index];
    const dur = item?.duration || player.buf?.duration || 0;
    const pos = p.status === 'playing' ? (serverNow() - p.startAt) / 1000 : p.pos || 0;
    $('#tCur').textContent = pos < 0 ? '-' + fmt(-pos + 1) : fmt(pos);
    $('#tDur').textContent = fmt(dur);
    $('#barFill').style.width = dur ? Math.max(0, Math.min(100, (pos / dur) * 100)) + '%' : '0';
  },
  queue() {
    const q = state.queue, cur = state.playback.index;
    $('#loopChk').checked = state.loop;
    $('#policeChk').checked = state.tastePolice;
    $('#queueEmpty').classList.toggle('hidden', q.length > 0);
    $('#queueList').innerHTML = q.map((t, i) => `
      <li class="${i === cur ? 'cur' : ''}" data-uid="${t.uid}">
        <div class="meta" data-play="${i}"><div class="t">${esc(t.title)} ${badge(t.verdict)}</div><div class="a">${esc(t.artist)} ${t.duration ? '· ' + fmt(t.duration) : ''}</div></div>
        <button data-up="${i}" ${i === 0 ? 'disabled' : ''} aria-label="Move up">↑</button>
        <button data-rm="${t.uid}" aria-label="Remove">✕</button>
      </li>`).join('');
  },
  library() {
    $('#libEmpty').classList.toggle('hidden', library.length > 0);
    const inQueue = new Set(state?.queue.map((t) => t.trackId));
    $('#libList').innerHTML = library.map((t) => `
      <li><div class="meta" data-add="${t.id}"><div class="t">${esc(t.title)} ${badge(t.verdict)}</div><div class="a">${esc(t.artist)} ${t.duration ? '· ' + fmt(t.duration) : ''}</div></div>
      ${inQueue.has(t.id) ? '<span class="badge on">in list</span>' : ''}
      <button data-add="${t.id}" aria-label="Add">＋</button>
      <button data-edit="${t.id}" aria-label="Edit">✎</button></li>`).join('');
  },
  speakers() {
    const m = me();
    $('#enabledChk').checked = m.enabled;
    if (document.activeElement !== $('#myName')) $('#myName').value = m.name;
    $('#myTrim').textContent = m.trim + ' ms';
    $('#testBtn').textContent = state.test ? '⏹ Stop click track' : '🥁 Click track (listen & adjust by ear)';
    $('#devList').innerHTML = state.devices.map((d) => `
      <li>
        <div class="meta"><div class="t">${esc(d.name)}${d.id === deviceId ? ' (this phone)' : ''}</div>
          <div class="a">delay ${d.trim} ms ${d.enabled ? '' : '· muted'}</div></div>
        <span class="badge ${d.online ? 'on' : ''}">${d.online ? 'online' : 'offline'}</span>
        ${d.online ? '' : `<button data-forget="${d.id}" class="small ghost">forget</button>`}
        <div class="trim-btns" data-dev="${d.id}"><button data-d="-50">−50</button><button data-d="-10">−10</button><button data-d="10">+10</button><button data-d="50">+50</button></div>
      </li>`).join('');
    const panel = $('#calibPanel');
    if (!panel.classList.contains('hidden') && !calibRunning) {
      const list = panel.querySelector('.calib-list');
      const checked = new Set([...panel.querySelectorAll('input[data-cal]')].filter((i) => i.checked).map((i) => i.dataset.cal));
      const fresh = !panel.dataset.init; panel.dataset.init = '1';
      list.innerHTML = state.devices.filter((d) => d.online && d.enabled && d.id !== deviceId).map((d) => `
        <label class="toggle small"><input type="checkbox" data-cal="${d.id}" ${(fresh || checked.has(d.id)) ? 'checked' : ''}> ${esc(d.name)}</label>`).join('')
        + '<p class="hint">📍 <b>This phone</b> chirps too, as the timing reference. Keep it <b>off Bluetooth</b> with its volume up.</p>';
    }
  },
};

async function loadLibrary() {
  const q = $('#searchBox').value;
  library = await (await fetch('/api/library?q=' + encodeURIComponent(q))).json();
  render.library();
}

// ---- events
let es = null;
function connect() {
  es?.close();
  es = new EventSource(`/api/events?room=${encodeURIComponent(room)}&device=${encodeURIComponent(deviceId)}&name=${encodeURIComponent(localStorage.bbName || '')}`);
  es.onmessage = (e) => {
    const s = JSON.parse(e.data);
    if (s.type !== 'state') return;
    const libChanged = state && JSON.stringify(state.queue.map((t) => t.title + t.artist)) !== JSON.stringify(s.queue.map((t) => t.title + t.artist));
    state = s;
    render.all();
    if (libChanged && tab === 'library') loadLibrary();
    applyCalibPlayback();
    applyTest();
    applyPlayback();
  };
  es.onerror = () => render.header();
  es.onopen = () => render.header();
}

let wakeLock = null;
async function keepScreenOn() {
  try { if ('wakeLock' in navigator && document.visibilityState === 'visible') wakeLock = await navigator.wakeLock.request('screen'); } catch {}
}

// A default people will want to change, and a bouncer for boring names (unique names are how a
// phone gets its saved delay back next week).
const DEFAULT_NAME = 'BoringPersonPhoneLameChangeThisName!';
const BORING = ['phone', 'iphone', 'my phone', 'speaker', 'my speaker', 'android', 'test', 'bluetooth', 'jbl', 'ue boom',
  'name', 'me', 'mine', 'dad', 'mom', 'mum', 'papa', 'mama', 'hi', 'hello', 'asdf', 'x'];
function nameProblem(name) {
  const n = name.trim().toLowerCase();
  if (!n) return 'Your speaker needs a name! Something fun and unique.';
  if (n === DEFAULT_NAME.toLowerCase()) return pick([
    'Nice try. Change the name, you boring person. 😑',
    `${CHIEF} saw that. Pick a real name.`,
    'The name literally says to change it.',
    'Bold strategy. Denied. Hit 🎲 if you\'re out of ideas.',
    'You had ONE job. It was typing a name.',
    'Your children are watching you do this.',
  ]);
  if (BORING.includes(n)) return pick([
    `"${name}"? Every phone is a phone. Try something like "${silly()}".`,
    `"${name}" is not a name, it's a description. How about "${silly()}"?`,
    `${CHIEF} has rejected "${name}" for crimes against creativity.`,
    `"${name}"? Yawn. 🥱 The 🎲 button is right there.`,
  ]);
  return '';
}
const ADJ = ['Turbo', 'Disco', 'Thunder', 'Funky', 'Mighty', 'Cosmic', 'Sneaky', 'Electric', 'Spicy', 'Galactic', 'Wobbly',
  'Supersonic', 'Grumpy', 'Majestic', 'Radical', 'Fuzzy', 'Nuclear', 'Jazzy', 'Rusty', 'Glittery', 'Feral', 'Righteous'];
const NOUN = ['Taco', 'Badger', 'Noodle', 'Pickle', 'Walrus', 'Llama', 'Burrito', 'Pancake', 'Moose', 'Waffle', 'Narwhal',
  'Meatball', 'Platypus', 'Donut', 'Yeti', 'Squid', 'Potato', 'Otter', 'Banana', 'Goose', 'Hamster', 'Cactus'];
const THING = ['Speaker', 'Boombox', 'Blaster', 'Bass Cannon', 'Jukebox', 'Noise Machine', 'Thumper', 'Beat Wagon'];
const silly = () => `${pick(ADJ)} ${pick(NOUN)} ${pick(THING)}`.slice(0, 30);
async function join() {
  room = ($('#joinRoom').value.trim() || 'bikebus').toLowerCase().replace(/[^a-z0-9-]/g, '') || 'bikebus';
  const name = $('#joinName').value.trim();
  const why = nameProblem(name);
  if (why) { $('#joinName').focus(); $('#joinName').select(); return toast(why, 4000); }
  unlockAudio(); // must happen right away, inside the tap (iOS)
  keepScreenOn();
  // Welcome back: a different browser on the same phone (QR scanner, in-app browser) has its own
  // storage, so it looks like a new phone. If this name matches an offline speaker, take its place.
  try {
    const devs = await (await fetch('/api/devices?room=' + encodeURIComponent(room))).json();
    const known = devs.some((d) => d.id === deviceId);
    const match = devs.find((d) => !d.online && d.id !== deviceId && d.name.trim().toLowerCase() === name.toLowerCase());
    if (!known && match) {
      deviceId = localStorage.bbId = match.id;
      setTimeout(() => toast(`👋 Welcome back, ${match.name}! Your ${match.trim} ms delay is restored.`, 4000), 600);
    }
  } catch {}
  localStorage.bbRoom = room; localStorage.bbName = name;
  history.replaceState(null, '', '#' + room);
  $('#join').classList.add('hidden'); $('#app').classList.remove('hidden');
  joined = true;
  syncClock(10).then(() => { render.header(); player.key = null; applyPlayback(); });
  connect();
  loadLibrary();
}

function trimDelta(devId, delta) {
  const d = devId === 'me' ? me() : state.devices.find((x) => x.id === devId);
  if (!d) return;
  cmd('device', { id: devId === 'me' ? deviceId : devId, trim: (d.trim || 0) + delta });
}

function bindUI() {
  $('#joinRoom').value = room;
  $('#joinName').value = localStorage.bbName || DEFAULT_NAME;
  // Tapping the silly default selects it all, so typing replaces it
  $('#joinName').addEventListener('focus', (e) => { if (e.target.value === DEFAULT_NAME) setTimeout(() => e.target.select(), 0); });
  $('#joinBtn').onclick = join;
  $('#joinName').addEventListener('keydown', (e) => { if (e.key === 'Enter') join(); });
  $('#diceBtn').onclick = () => { $('#joinName').value = silly(); };

  document.querySelectorAll('.tabs button').forEach((b) => (b.onclick = () => {
    tab = b.dataset.tab;
    document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('hidden', t.id !== 'tab-' + tab));
    if (tab === 'library') loadLibrary();
  }));

  $('#playBtn').onclick = () => { unlockAudio(); cmd(state?.playback.status === 'playing' ? 'pause' : 'play'); };
  $('#nextBtn').onclick = () => { unlockAudio(); cmd('next'); };
  $('#prevBtn').onclick = () => { unlockAudio(); cmd('prev'); };
  $('#bar').onclick = (e) => {
    const item = state?.queue[state.playback.index]; if (!item?.duration) return;
    const r = e.currentTarget.getBoundingClientRect();
    cmd('seek', { pos: ((e.clientX - r.left) / r.width) * item.duration });
  };
  const inviteUrl = () => location.origin + '/#' + room;
  $('#shareBtn').onclick = () => {
    const url = inviteUrl();
    const qr = qrcode(0, 'M'); qr.addData(url); qr.make();
    $('#qr').innerHTML = qr.createSvgTag({ cellSize: 8, margin: 16, scalable: true, alt: 'QR code to join ' + room });
    $('#inviteRoom').textContent = '“' + room + '”';
    $('#inviteUrl').textContent = url;
    $('#shareLinkBtn').classList.toggle('hidden', !navigator.share);
    $('#invite').classList.remove('hidden');
  };
  $('#shareLinkBtn').onclick = () => navigator.share({ title: 'BBBeats', text: 'Join the bike bus music:', url: inviteUrl() }).catch(() => {});
  $('#copyLinkBtn').onclick = async () => { try { await navigator.clipboard.writeText(inviteUrl()); toast('Link copied!'); } catch { toast(inviteUrl(), 5000); } };
  $('#closeInviteBtn').onclick = () => $('#invite').classList.add('hidden');
  $('#invite').onclick = (e) => { if (e.target.id === 'invite') $('#invite').classList.add('hidden'); };

  $('#queueList').onclick = (e) => {
    const t = e.target.closest('[data-play],[data-up],[data-rm]'); if (!t) return;
    unlockAudio();
    if (t.dataset.play) cmd('play', { index: Number(t.dataset.play) });
    else if (t.dataset.up) { const i = Number(t.dataset.up); cmd('move', { uid: state.queue[i].uid, to: i - 1 }); }
    else if (t.dataset.rm) cmd('remove', { uid: t.dataset.rm });
  };
  $('#shuffleBtn').onclick = () => cmd('shuffle');
  $('#loopChk').onchange = (e) => cmd('loop', { on: e.target.checked });
  $('#clearBtn').onclick = () => confirm('Remove every song from the list? (Songs stay in the Songs tab.)') && cmd('clear');

  let searchT;
  $('#searchBox').oninput = () => { clearTimeout(searchT); searchT = setTimeout(loadLibrary, 200); };
  $('#fileInput').onchange = (e) => { const f = [...e.target.files]; e.target.value = ''; if (f.length) uploadFiles(f); };
  $('#addAllBtn').onclick = () => library.length && addTracks(library);
  $('#policeChk').onchange = async (e) => {
    if (!e.target.checked) {
      const sure = await sheet('Fire the Taste Police?', `<p>Without them, there is nothing standing between these children and a Kidz Bop cover of an Imagine Dragons song.</p><p><b>Remember: somewhere, ${CHIEF} is judging you.</b></p>`,
        [{ label: 'Keep them on duty', cls: 'primary', value: false }, { label: 'Yes. Let chaos reign.', cls: 'danger ghost', value: true }]);
      if (!sure) { e.target.checked = true; return; }
      toast(`The Taste Police have left the building. ${CHIEF} is judging you. Silently. Forever.`, 4500);
    } else toast(`🚨 Taste Police on duty. ${CHIEF} is pleased.`);
    cmd('police', { on: e.target.checked });
    render.library();
  };
  $('#libList').onclick = async (e) => {
    const t = e.target.closest('[data-add],[data-edit]'); if (!t) return;
    if (t.dataset.add) return addTracks([library.find((s) => s.id === t.dataset.add)]);
    const song = library.find((s) => s.id === t.dataset.edit);
    const edit = (body) => fetch('/api/library/edit', { method: 'POST', body: JSON.stringify({ id: song.id, ...body }) });
    const v = song.verdict;
    const act = await sheet(esc(song.title), `<p class="small muted">${esc(song.artist)}${song.genre ? ' · ' + esc(song.genre) : ''}</p>`, [
      { label: '✏️ Rename', value: 'rename' },
      ...(v === 'kids' || v === 'probation' ? [{ label: '🏛 Pardon it (this one slaps)', value: 'pardon' }] : []),
      ...(v === 'pardoned' ? [{ label: '⚖️ Revoke pardon', value: 'clear' }] : []),
      ...(v === '' ? [{ label: '🚩 Report as kids music', value: 'flag' }] : []),
      { label: '🗑 Delete for everyone', cls: 'danger ghost', value: 'delete' },
      { label: 'Cancel', cls: 'ghost', value: null },
    ]);
    if (act === 'rename') {
      const title = prompt('Song title', song.title); if (title === null) return;
      const artist = prompt('Artist', song.artist); if (artist === null) return;
      await edit({ title, artist });
    } else if (act === 'pardon') { await edit({ verdict: 'pardoned' }); toast('🏛 Full pardon granted. Go forth and slap.'); }
    else if (act === 'flag') { await edit({ verdict: 'flagged' }); toast(`🚩 Reported. ${CHIEF} thanks you for your service.`); }
    else if (act === 'clear') { await edit({ verdict: '' }); toast('⚖️ Pardon revoked.'); }
    else if (act === 'delete') { if (confirm('Delete "' + song.title + '" for everyone?')) await edit({ delete: true }); }
    loadLibrary();
  };

  $('#enabledChk').onchange = (e) => cmd('device', { enabled: e.target.checked });
  $('#myName').onchange = (e) => {
    const why = nameProblem(e.target.value);
    if (why) { toast(why, 4000); e.target.value = me().name; return; }
    localStorage.bbName = e.target.value; cmd('device', { name: e.target.value });
  };
  document.addEventListener('click', (e) => {
    const b = e.target.closest('.trim-btns button'); if (!b) return;
    trimDelta(b.parentElement.dataset.dev, Number(b.dataset.d));
  });
  $('#devList').addEventListener('click', (e) => { const f = e.target.closest('[data-forget]'); if (f) cmd('forget', { id: f.dataset.forget }); });
  $('#reportBtn').onclick = async () => {
    const txt = syncReport();
    try { await navigator.clipboard.writeText(txt); toast('🐞 Sync report copied. Paste it to your favorite AI.', 3500); }
    catch { $('#reportBox').value = txt; $('#reportBox').classList.remove('hidden'); $('#reportBox').select(); toast('Copy the text in the box below'); }
  };
  $('#testBtn').onclick = () => { unlockAudio(); cmd('test', { on: !state?.test }); };
  $('#calibBtn').onclick = () => {
    unlockAudio();
    const panel = $('#calibPanel');
    if (!panel.classList.contains('hidden')) return panel.classList.add('hidden');
    panel.innerHTML = '<p class="small"><b>Which speakers?</b></p><div class="calib-list"></div><button id="calibGo" class="primary">Start (about 6 s per speaker)</button><p class="calib-msg small"></p><div class="calib-res"></div>';
    delete panel.dataset.init;
    panel.classList.remove('hidden');
    render.speakers();
    $('#calibGo').onclick = () => { $('#calibGo').disabled = true; runCalibration(); };
  };

  document.addEventListener('visibilitychange', () => {
    logEv('visibility', { v: document.visibilityState });
    if (document.visibilityState !== 'visible' || !joined) return;
    keepScreenOn(); ctx?.resume(); mSamples.length = 0; lSamples.length = 0;
    syncClock(6).then(() => { player.key = null; applyPlayback(); });
  });
  // Any tap re-unlocks audio (iOS sometimes suspends it)
  document.addEventListener('touchend', () => { if (joined && ctx && ctx.state !== 'running') ctx.resume(); }, { passive: true });
}

// ---- pocket mode: black screen that ignores touches (OLED black also saves battery)
const pocket = { on: false, holdT: null, raf: null, start: 0 };
function pocketOn() {
  pocket.on = true; keepScreenOn();
  $('#pocket').classList.remove('hidden');
  pocketTick();
  toast('🌙 Pocket mode on. Hold 2 seconds to unlock.', 2500);
}
function pocketOff() { pocket.on = false; $('#pocket').classList.add('hidden'); }
function pocketTick() {
  if (!pocket.on) return;
  const item = state?.queue[state.playback.index];
  $('#pocketSong').textContent = item && state.playback.status === 'playing' ? '♪ ' + item.title : '';
  // drift the text around slowly so nothing sits in one spot on the screen
  $('.pocket-info').style.transform = `translate(${Math.round(Math.random() * 60 - 30)}px, ${Math.round(Math.random() * 200 - 100)}px)`;
  setTimeout(pocketTick, 10000);
}
function pocketBind() {
  const el = $('#pocket'), HOLD = 2000;
  const begin = (e) => {
    e.preventDefault();
    pocket.start = performance.now();
    cancelAnimationFrame(pocket.raf);
    const step = () => {
      const f = Math.min(1, (performance.now() - pocket.start) / HOLD);
      $('#pocketFill').style.width = f * 100 + '%';
      if (f >= 1) { end(); pocketOff(); toast('🔓 Unlocked'); return; }
      pocket.raf = requestAnimationFrame(step);
    };
    pocket.raf = requestAnimationFrame(step);
  };
  const end = () => { cancelAnimationFrame(pocket.raf); $('#pocketFill').style.width = '0'; };
  el.addEventListener('touchstart', begin, { passive: false });
  el.addEventListener('touchend', end); el.addEventListener('touchcancel', end);
  el.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });
  el.addEventListener('mousedown', begin); el.addEventListener('mouseup', end); el.addEventListener('mouseleave', end);
  el.addEventListener('contextmenu', (e) => e.preventDefault());
  $('#pocketBtn').onclick = () => { unlockAudio(); pocketOn(); };
}

// ---- sync report: everything I need to debug a misbehaving phone, as text to paste
function syncReport() {
  const m = me(), ts = ctx?.getOutputTimestamp?.();
  const lines = [
    `BBBeats sync report · ${new Date().toISOString()}`,
    `device: ${navigator.userAgent}`,
    `speaker: ${m.name} · enabled ${m.enabled} · delay ${m.trim} ms`,
    `audio: state ${ctx?.state} · rate ${ctx?.sampleRate} · base ${ctx?.baseLatency} · out ${ctx?.outputLatency} · session ${navigator.audioSession?.type ?? 'n/a'} · keepAlive ${keepAlive ? (keepAlive.paused ? 'paused' : 'playing') : 'none'}`,
    `outputTimestamp: ${ts ? `ctx ${ts.contextTime?.toFixed(3)} perf ${ts.performanceTime?.toFixed(1)} (now ctx ${ctx.currentTime.toFixed(3)} perf ${performance.now().toFixed(1)})` : 'n/a'}`,
    `mapping: M ${mSamples.length ? Math.round(Math.min(...mSamples.map((s) => s.m))) : '-'} (${mSamples.length} samples) · L ${Math.round(median(lSamples))} ms (min ${Math.round(Math.min(...lSamples))}, max ${Math.round(Math.max(...lSamples))}) · K ${ctx ? Math.round(getK()) : '-'}`,
    `clock: offset ${Math.round(clock.offset)} · rtt ${Math.round(clock.rtt)} ms · ${clock.samples.length} samples`,
    `player: ${player.src ? 'playing' : 'idle'} · err ${Math.round(player.err)} ms · rate ${player.rate} · jumps ${player.jumps} · stalls ${stats.stalls} (${Math.round(stats.stallMs)} ms total) · loading ${player.loading}`,
    `room: ${state?.room} · status ${state?.playback.status} · phones ${state?.devices.filter((d) => d.online).length}`,
    `pocket ${pocket.on} · visible ${document.visibilityState} · wakeLock ${wakeLock ? !wakeLock.released : false}`,
    '--- recent events ---', ...diagLog.slice(-60),
  ];
  return lines.join('\n');
}

// ---- loops
setInterval(() => { if (joined && !state?.calib) syncClock(3).then(() => render.header()); }, 20000);
setInterval(() => { if (joined && ctx) { driftCheck(); render.now(); } }, 500);
setInterval(() => { if (joined && ctx) sampleCtxOffset(); }, 97); // many samples so the sawtooth minimum is accurate
setInterval(() => { if (joined) render.progress(); }, 250);
setInterval(() => {
  if (!joined || !ctx) return;
  const m = me();
  $('#diag').textContent = `Network ±${Math.round(clock.rtt / 2)} ms · output buffer ${Math.round(((ctx.baseLatency || 0) + (ctx.outputLatency || 0)) * 1000)} ms · drift ${player.src ? Math.round(player.err) + ' ms' : '—'}${player.rate !== 1 ? ' (easing)' : ''} · jumps ${player.jumps} · stalls ${stats.stalls} · delay ${m.trim} ms`;
}, 1000);

bindUI();
pocketBind();
if (localStorage.bbName && location.hash) $('#joinBtn').focus();
