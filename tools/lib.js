// In-page director for Lantern Shallows. Frame-locked: every frame the script advances one step, then the clock steps once.
// Scenario code is a generator; each `yield` = one 60 fps frame. cap(true/false) marks which frames go into the film.
(() => {
  const FPS = 60, DTMS = 1000 / FPS, dt = 1 / FPS;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const wd = (a) => Math.atan2(Math.sin(a), Math.cos(a));
  const ease = (t) => t * t * (3 - 2 * t);
  const easeIO = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const G = () => window.__game;
  const P = () => G().player;
  const D = (window.__dir = { gen: null, capOn: false, shotReq: null, done: false, f: 0, chapter: '', events: [], gaze: { mode: 'off', k: 5 }, walkCmd: null, cutReq: false });

  const kd = (key, code) => window.dispatchEvent(new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true }));
  const ku = (key, code) => window.dispatchEvent(new KeyboardEvent('keyup', { key, code, bubbles: true }));
  const KEYS = { e: ['e', 'KeyE'], f: ['f', 'KeyF'], j: ['j', 'KeyJ'], p: ['p', 'KeyP'], h: ['h', 'KeyH'], m: ['m', 'KeyM'], t: ['t', 'KeyT'], esc: ['Escape', 'Escape'], space: [' ', 'Space'], shift: ['Shift', 'ShiftLeft'], w: ['w', 'KeyW'], s: ['s', 'KeyS'], c: ['c', 'KeyC'] };
  for (let i = 1; i <= 9; i++) KEYS[String(i)] = [String(i), 'Digit' + i];
  D.down = (k) => kd(...KEYS[k]);
  D.up = (k) => ku(...KEYS[k]);
  D.tap = function* (k, hold = 0.08) { D.down(k); yield* D.wait(hold); D.up(k); };
  D.log = (m) => D.events.push({ f: D.f, t: +(D.f / FPS).toFixed(2), m });

  D.cap = (on) => { D.capOn = !!on; };
  D.shot = (name) => { D.shotReq = name; };
  D.chapterName = (n) => { D.chapter = n; D.log('chapter ' + n); };
  D.wait = function* (s) { const n = Math.max(1, Math.round(s * FPS)); for (let i = 0; i < n; i++) yield; };
  D.until = function* (fn, max = 20, label = '') { const n = Math.round(max * FPS); for (let i = 0; i < n; i++) { if (fn()) return true; yield; } D.log('TIMEOUT ' + label); return false; };
  D.vec = (x, y, z) => new (G().camera.position.constructor)(x, y, z);

  // ---- gaze (valley first-person camera) ----
  D.look = {
    off() { D.gaze = { mode: 'off', k: 5 }; },
    angles(yaw, pitch, k = 5) { D.gaze = { mode: 'angles', yaw, pitch, k }; },
    at(pt, k = 6, dy = 0) { D.gaze = { mode: 'point', pt, k, dy }; },
    heading(pitch = 0.05, k = 4) { D.gaze = { mode: 'heading', pitch, k }; },
  };
  const anglesTo = (from, to) => {
    const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z; const l = Math.hypot(dx, dy, dz) || 1;
    return { yaw: Math.atan2(-dx, -dz), pitch: Math.asin(clamp(dy / l, -1, 1)) };
  };
  D.anglesTo = anglesTo;
  function applyGaze() {
    const p = P(), Gz = D.gaze; if (!p || Gz.mode === 'off') return;
    let ty, tp;
    if (Gz.mode === 'angles') { ty = Gz.yaw; tp = Gz.pitch; }
    else if (Gz.mode === 'point') { const pt = typeof Gz.pt === 'function' ? Gz.pt() : Gz.pt; const a = anglesTo(p.pos, { x: pt.x, y: pt.y + (Gz.dy || 0), z: pt.z }); ty = a.yaw; tp = a.pitch; }
    else if (Gz.mode === 'heading') { if (D.walkCmd && D.walkCmd.dir) ty = Math.atan2(-D.walkCmd.dir.x, -D.walkCmd.dir.z); else return; tp = Gz.pitch; }
    const a = 1 - Math.exp(-dt * Gz.k);
    p.yaw += wd(ty - p.yaw) * a; p.pitch = clamp(p.pitch + (tp - p.pitch) * a, -1.3, 1.3);
  }
  D.setView = (yaw, pitch) => { const p = P(); p.yaw = yaw; p.pitch = pitch; };
  // timed pan between two angle pairs, hard-driven (no smoothing)
  D.pan = function* (y0, p0, y1, p1, dur, fn = easeIO) {
    D.gaze = { mode: 'off', k: 5 }; const n = Math.round(dur * FPS), p = P();
    for (let i = 1; i <= n; i++) { const e = fn(i / n); p.yaw = y0 + (y1 - y0) * e; p.pitch = p0 + (p1 - p0) * e; yield; }
  };

  // ---- walking (first person): keys derived from a world-space direction and the current yaw ----
  const clearMove = () => { const k = P().keys; for (const c of ['KeyW', 'KeyS', 'KeyA', 'KeyD', 'ShiftLeft']) k.delete(c); };
  function applyWalk() {
    const p = P(); if (!p) return; const w = D.walkCmd;
    clearMove(); if (!w) return;
    const n = Math.hypot(w.dir.x, w.dir.z); if (n < 1e-6) return;
    const dx = w.dir.x / n, dz = w.dir.z / n, s = Math.sin(p.yaw), c = Math.cos(p.yaw);
    const fwd = dx * -s + dz * -c, rgt = dx * c + dz * -s;
    const k = p.keys;
    if (fwd > 0.3) k.add('KeyW'); else if (fwd < -0.3) k.add('KeyS');
    if (rgt > 0.55) k.add('KeyD'); else if (rgt < -0.55) k.add('KeyA');
    if (w.run) k.add('ShiftLeft');
  }
  D.stopWalk = () => { D.walkCmd = null; };
  // run generators side by side, one frame each per tick; ends when all (par) or the first (any) finish
  D.par = function* (...gens) { const live = gens.slice(); while (live.length) { for (let i = live.length - 1; i >= 0; i--) if (live[i].next().done) live.splice(i, 1); if (live.length) yield; } };
  D.any = function* (...gens) { for (;;) { for (const g of gens) if (g.next().done) return; yield; } };
  D.walkTo = function* (x, z, o = {}) {
    const tol = o.tol ?? 0.5, max = Math.round((o.max ?? 30) * FPS);
    for (let i = 0; i < max; i++) {
      const p = P(), dx = x - p.pos.x, dz = z - p.pos.z, d = Math.hypot(dx, dz);
      if (d < tol) break;
      D.walkCmd = { dir: { x: dx / d, z: dz / d }, run: !!o.run };
      if (o.keepYawTo) { /* gaze controller handles facing */ }
      yield;
    }
    D.walkCmd = null;
  };
  D.walkFor = function* (dir, secs, run = false) { const n = Math.round(secs * FPS); for (let i = 0; i < n; i++) { D.walkCmd = { dir, run }; yield; } D.walkCmd = null; };

  // ---- scanning ----
  const camLike = () => { const c = G().camera; return c; };
  function candidates(id) {
    const R = G().game, p = P(); const out = [];
    if (id === 'manta') {
      for (const m of G().mantas.list) if (m.mesh.visible) out.push({ manta: m, c: m.mesh.position, d: m.mesh.position.distanceTo(p.pos), name: 'manta' });
      return out;
    }
    for (const t of R.targets) if (t.sp.id === id) { const s = t.spheres[0]; const d = Math.hypot(t.base.x - p.pos.x, t.base.z - p.pos.z); out.push({ t, c: s.c, d, name: t.name, h: t.h, w: t.w }); }
    return out;
  }
  D.candidates = candidates;
  // does a ray from the player's eye toward c select species `id` in the game's own aim()?
  function aimsAt(c, id) {
    const R = G().game, cam = camLike(), p = P();
    const a = anglesTo(p.pos, c); const sy = cam.rotation.y, sx = cam.rotation.x;
    cam.position.copy(p.pos); cam.rotation.set(a.pitch, a.yaw, 0, 'YXZ'); cam.updateMatrixWorld(true);
    const r = R.aim(cam);
    cam.rotation.set(sx, sy, 0, 'YXZ'); cam.updateMatrixWorld(true);
    return !!r && r.sp.id === id;
  }
  D.pickTarget = (id, o = {}) => {
    const R = G().game; const p = P();
    const lo = o.min ?? 1.6, hi = o.max ?? ((id === 'manta' ? 70 : (R.targets.find((t) => t.sp.id === id)?.sp.range ?? 12)) - 1);
    let list = candidates(id).filter((x) => x.d >= lo && x.d <= hi);
    if (o.filter) list = list.filter(o.filter);
    const dflt = (x) => -Math.abs(x.d - (o.ideal ?? 3.2)) - 1.5 * Math.abs(wd(anglesTo(p.pos, x.c).yaw - p.yaw));
    const sc = o.score || dflt;
    list.sort((a, b) => sc(b) - sc(a));
    for (const x of list.slice(0, 40)) if (aimsAt(x.c, id)) return x;
    return null;
  };
  // aim at a chosen instance and hold E until the game reads it
  D.scan = function* (id, o = {}) {
    const R = G().game; if (R.found.has(id)) return true;
    const x = o.target || D.pickTarget(id, o);
    if (!x) { D.log('NO TARGET ' + id); return false; }
    D.look.at(x.manta ? () => x.manta.mesh.position : x.c, o.k ?? 7);
    const tAim = yield* D.until(() => { const a = R.aim(camLike()); return a && a.sp.id === id; }, o.aimWait ?? 2.5, 'aim ' + id);
    if (!tAim) return false;
    D.down('e');
    const ok = yield* D.until(() => R.found.has(id), 3.5, 'read ' + id);
    D.up('e');
    return ok;
  };
  D.freshSeeds = () => G().game.seeds.filter((s) => !s.done);
  D.collectSeeds = function* (max = 14) {
    const R = G().game; const n = Math.round(max * FPS);
    for (let i = 0; i < n; i++) {
      const s = D.freshSeeds()[0]; if (!s) break;
      const p = P(), q = s.sprite.position, dx = q.x - p.pos.x, dz = q.z - p.pos.z, d = Math.hypot(dx, dz);
      if (d > 0.35) D.walkCmd = { dir: { x: dx / d, z: dz / d }, run: d > 2.5 }; else D.walkCmd = null;
      yield;
    }
    D.walkCmd = null;
  };

  // ---- ui ----
  D.click = (id) => { document.getElementById(id).click(); };
  D.setSlider = function* (id, to, dur) {
    const el = document.getElementById(id), from = +el.value, n = Math.max(1, Math.round(dur * FPS));
    for (let i = 1; i <= n; i++) { el.value = String(from + (to - from) * easeIO(i / n)); el.dispatchEvent(new Event('input', { bubbles: true })); yield; }
  };
  D.state = () => G().state;
  D.ptr = (type, x, y, extra = {}) => document.getElementById('view').dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, button: 0, buttons: type === 'pointerup' ? 0 : 1, pointerType: 'mouse', bubbles: true, cancelable: true, ...extra }));
  D.project = (v) => { const c = G().camera; const p = v.clone().project(c); return { x: (p.x * 0.5 + 0.5) * innerWidth, y: (0.5 - p.y * 0.5) * innerHeight, z: p.z }; };

  // ---- frame driver (called by the node side) ----
  D.start = (genFn) => { D.gen = genFn(); D.done = false; };
  D.frame = async () => {
    if (D.done) return { done: true };
    const r = D.gen.next();
    if (r.done) { D.done = true; D.walkCmd = null; }
    try { applyGaze(); applyWalk(); } catch (e) { D.log('ERR ' + e.message); }
    await window.__step(DTMS);
    D.f++;
    const out = { cap: D.capOn, done: D.done, shot: D.shotReq, ch: D.chapter, st: G().state };
    D.shotReq = null;
    return out;
  };
  D.drain = () => { const e = D.events; D.events = []; return e; };
  D.FPS = FPS; D.ease = ease; D.easeIO = easeIO; D.clamp = clamp; D.wd = wd;
})();
