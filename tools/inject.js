// Injected before any page script.
// 1. Virtual clock: page time only moves through __tick(ms) (Date, performance.now, rAF, timers, WAAPI).
// 2. Step-locked audio: the page's AudioContext is an OfflineAudioContext that renders exactly as far as
//    the virtual clock has moved, so every sound lands on its frame and .value reads stay truthful.
(() => {
  const realSetTimeout = window.setTimeout.bind(window);
  let now = 0; const base = Date.now();
  let rafQ = []; let rafId = 0; let timers = []; let tid = 0;
  performance.now = () => now;
  Date.now = () => base + now;
  window.requestAnimationFrame = (cb) => { rafQ.push([++rafId, cb]); return rafId; };
  window.cancelAnimationFrame = (i) => { rafQ = rafQ.filter((r) => r[0] !== i); };
  window.setTimeout = (cb, ms = 0, ...a) => { timers.push({ id: ++tid, at: now + (+ms || 0), cb, a }); return tid; };
  window.setInterval = (cb, ms = 0, ...a) => { timers.push({ id: ++tid, at: now + (+ms || 0), cb, a, every: Math.max(1, +ms || 0) }); return tid; };
  window.clearTimeout = window.clearInterval = (i) => { timers = timers.filter((t) => t.id !== i); };
  window.__tick = (dt) => {
    now += dt;
    for (let guard = 0; guard < 5000; guard++) {
      const due = timers.filter((t) => t.at <= now).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      if (due.every) due.at += due.every; else timers = timers.filter((t) => t !== due);
      try { typeof due.cb === 'function' && due.cb(...due.a); } catch (e) { console.log('timer err ' + e.message); }
    }
    const q = rafQ; rafQ = [];
    for (const [, cb] of q) { try { cb(now); } catch (e) { console.log('raf err ' + (e && e.stack || e)); } }
    try { document.getAnimations().forEach((a) => { if (a.playState !== 'finished' && a.currentTime != null) a.currentTime = Math.min(a.currentTime + dt, 1e9); }); } catch (e) {}
    return now;
  };
  window.__clockNow = () => now;

  // ---- audio ----
  const SR = 48000, Q = 128;
  const LEN = +(window.__AUDIO_LEN_S || 0) || 900;       // seconds of offline timeline
  const Native = OfflineAudioContext.prototype;
  const nSuspend = Native.suspend, nResume = Native.resume, nStart = Native.startRendering;
  class VirtualAC extends OfflineAudioContext {
    constructor() {
      super({ numberOfChannels: 2, length: SR * LEN, sampleRate: SR });
      this.__t0 = now / 1000; this.__pos = 0; this.__started = false; this.__render = null;
      window.__vac = this;
    }
    get state() { return 'running'; }
    resume() { return Promise.resolve(); }
    suspend() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
  }
  window.AudioContext = window.webkitAudioContext = VirtualAC;
  const advance = async (ac, target) => {
    const q = Math.ceil(target * SR / Q) * Q / SR;
    if (q <= ac.__pos + 1e-9 || q >= LEN - 1) return;
    const p = nSuspend.call(ac, q);
    if (!ac.__started) { ac.__started = true; ac.__render = nStart.call(ac); } else nResume.call(ac);
    await p; ac.__pos = q;
  };
  // One frame: render audio up to the new time, then move the page clock there.
  window.__step = async (dt) => {
    const ac = window.__vac;
    if (ac) await advance(ac, (now + dt) / 1000 - ac.__t0);
    return window.__tick(dt);
  };
  window.__audioInfo = () => { const ac = window.__vac; return ac ? { t0: ac.__t0, pos: ac.__pos, native: ac.currentTime, len: LEN } : null; };
  // Render what is left, keep [fromVirtualSec, toVirtualSec) as 16-bit stereo PCM.
  window.__finishAudio = async (fromV, toV) => {
    const ac = window.__vac; if (!ac || !ac.__started) return 0;
    nResume.call(ac);
    const buf = await ac.__render;
    const L = buf.getChannelData(0), R = buf.getChannelData(1);
    const a = Math.max(0, Math.round((fromV - ac.__t0) * SR)), b = Math.min(L.length, Math.round((toV - ac.__t0) * SR));
    const n = Math.max(0, b - a); const out = new Int16Array(n * 2); let peak = 0;
    for (let i = 0; i < n; i++) {
      const l = L[a + i], r = R[a + i]; const m = Math.max(Math.abs(l), Math.abs(r)); if (m > peak) peak = m;
      out[2 * i] = Math.max(-1, Math.min(1, l)) * 32767; out[2 * i + 1] = Math.max(-1, Math.min(1, r)) * 32767;
    }
    window.__pcm = new Uint8Array(out.buffer); window.__pcmPeak = peak; return window.__pcm.length;
  };

  // seeded Math.random so a retake reproduces the same world dressing
  let seed = 0x1a2b3c4d;
  Math.random = () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  window.__pcmChunk = (i, size) => { let s = ''; const c = window.__pcm.subarray(i, i + size); for (let j = 0; j < c.length; j += 0x8000) s += String.fromCharCode.apply(null, c.subarray(j, j + 0x8000)); return btoa(s); };
})();
