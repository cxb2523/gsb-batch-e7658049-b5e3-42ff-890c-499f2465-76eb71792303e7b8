// The film: a scripted playthrough of Lantern Shallows. window.__film(from, to) is a generator for __dir.
(() => {
  const D = window.__dir; const G = () => window.__game; const P = () => G().player;
  const V3 = (x, y, z) => D.vec(x, y, z);
  const SPECIES = ['parasol', 'lantern', 'coil', 'frond', 'rosette', 'coral', 'bloom', 'disc', 'manta'];
  const fwdOf = () => { const p = P(); return { x: -Math.sin(p.yaw), z: -Math.cos(p.yaw) }; };

  // ---------- state helpers (only used when a test starts mid-film) ----------
  const markAllRead = () => { const R = G().game; for (const id of SPECIES) { R.found.set(id, { thumb: null }); R.collected.add(id); } R.ui.catalogue(R); };
  const teleport = (x, z, yaw, pitch = 0.05) => { const p = P(); const y = Math.max(G().world.heightAt(x, z), -0.42) + 1.68; p.pos.set(x, y, z); p.eye = y; p.moved = 100; p.yaw = yaw; p.pitch = pitch; };

  // black overlay for the last second
  let fadeEl = null;
  const fade = (a) => { if (!fadeEl) { fadeEl = document.createElement('div'); fadeEl.style.cssText = 'position:fixed;inset:0;background:#000;opacity:0;pointer-events:none;z-index:99999'; document.body.appendChild(fadeEl); } fadeEl.style.opacity = String(a); };
  function* fadeOut(dur) { const n = Math.round(dur * D.FPS); for (let i = 1; i <= n; i++) { fade(i / n); yield; } }

  // ---------- 1. title, then the valley ----------
  function* title() {
    D.chapterName('title'); D.cap(true);
    yield* D.wait(2.2);
    D.click('b-begin');                         // the poster dissolves into the live valley
    yield* D.wait(2.5);
  }

  function* look() {
    D.chapterName('look'); D.cap(true);
    const p = P();
    yield* D.par(
      D.walkTo(0, -2.7, { tol: 0.3 }),
      (function* () {
        yield* D.wait(0.5);
        yield* D.pan(p.yaw, p.pitch, 0.42, 0.07, 2.0);
        yield* D.wait(0.2);
        yield* D.pan(0.42, 0.07, -0.55, 0.27, 2.8);
        yield* D.wait(0.3);
        yield* D.pan(-0.55, 0.27, -0.12, 0.03, 1.6);
      })(),
    );
    // run through the shallows, then a floating jump
    const d = fwdOf();
    yield* D.par(
      D.walkFor(d, 2.2, true),
      (function* () { yield* D.wait(0.9); D.down('space'); yield* D.wait(0.1); D.up('space'); })(),
    );
    yield* D.wait(0.9);
  }

  function* sense() {
    D.chapterName('sense');
    yield* D.tap('f');                           // the sense pulse
    const p = P();
    yield* D.pan(p.yaw, p.pitch, p.yaw + 0.55, 0.05, 1.7);
    yield* D.pan(p.yaw + 0.55, 0.05, p.yaw - 0.5, 0.07, 2.2);
  }

  // ---------- 2. read every lifeform ----------
  function* scanAll() {
    D.chapterName('scan');
    const rest = ['lantern', 'bloom', 'disc', 'frond', 'rosette', 'coral', 'coil'];
    for (let guard = 0; rest.length && guard < 30; guard++) {
      const p = P(); let best = null;
      for (const id of rest) {
        const pk = D.pickTarget(id, id === 'disc' ? { score: (x) => -Math.abs(x.d - 3.4) + x.w * 3 } : {}); if (!pk) continue;
        const dy = Math.abs(D.wd(D.anglesTo(p.pos, pk.c).yaw - p.yaw));
        if (!best || dy < best.dy) best = { id, pk, dy };
      }
      if (!best) {
        const id = rest[0]; const near = D.candidates(id).sort((a, b) => a.d - b.d)[0];
        if (near) yield* D.walkTo(near.c.x, near.c.z + 2.8, { tol: 1.2, max: 10 });
        rest.push(rest.shift()); continue;
      }
      rest.splice(rest.indexOf(best.id), 1);
      const ok = yield* D.scan(best.id, { target: best.pk, k: 5 });
      D.log(`scan ${best.id} ${ok ? 'ok' : 'FAILED'}`);
      yield* D.wait(0.3);
    }
    for (const id of ['manta', 'parasol']) {
      const ok = yield* D.scan(id, { k: 4, aimWait: 3.5 });
      D.log(`scan ${id} ${ok ? 'ok' : 'FAILED'}`);
      yield* D.wait(0.4);
    }
    D.look.off();
  }

  function* collect() {
    D.chapterName('collect');
    let n = 0;
    for (let guard = 0; guard < 60 * 24; guard++) {
      const s = D.freshSeeds().filter((x) => x.id !== 'parasol')[0]; if (!s) break;
      const left = D.freshSeeds().filter((x) => x.id !== 'parasol').length;
      D.cap(n < 2 || left <= 1);                 // the first two pickups and the last, cut between
      D.look.at(() => s.sprite.position, 4);
      const p = P(), q = s.sprite.position, dx = q.x - p.pos.x, dz = q.z - p.pos.z, d = Math.hypot(dx, dz);
      if (d > 0.4) D.walkCmd = { dir: { x: dx / d, z: dz / d }, run: d > 2.0 }; else { D.walkCmd = null; }
      yield;
      if (s.done) n++;
    }
    D.walkCmd = null; D.cap(true);
    const p = P(); D.look.angles(p.yaw, 0.05, 3);
    yield* D.wait(1.0);
    D.look.off();
  }

  // ---------- 3. journal, menu, photo mode ----------
  function* journal() {
    D.chapterName('journal');
    yield* D.tap('j'); yield* D.wait(3.0);
    D.click('j-close'); yield* D.wait(0.6);
  }

  function* pause() {
    D.chapterName('pause');
    D.click('b-menu'); yield* D.wait(2.2);
    D.click('r-resume'); yield* D.wait(0.5);
  }

  function* photo() {
    D.chapterName('photo');
    yield* D.tap('p'); yield* D.wait(0.9);
    yield* D.setSlider('p-fov', 30, 1.0);
    yield* D.setSlider('p-fov', 66, 1.2);
    yield* D.setSlider('p-fov', 49, 0.6);
    const d = fwdOf();
    yield* D.par(D.setSlider('p-night', 1, 5.0), D.walkFor(d, 5.0, false));
    yield* D.setSlider('p-exp', 1.3, 0.8);
    yield* D.tap('h'); yield* D.wait(2.4);       // hide the panel: clean frames at night
    yield* D.tap('h'); yield* D.wait(0.5);
    D.click('p-shot'); yield* D.wait(0.9);
    D.click('p-done'); yield* D.wait(1.0);
  }

  // ---------- 4. ship, space, landing ----------
  const shipPt = () => G().voyage.at;
  function* takeoff() {
    D.chapterName('takeoff');
    const at = shipPt();
    const dist = () => Math.hypot(P().pos.x - at.x, P().pos.z - at.z);
    D.look.at(() => V3(at.x, at.y + 0.6, at.z), 3.0);
    const tx = at.x - 5.2, tz = at.z - 5.8;
    for (let i = 0; i < 25 * 60; i++) {
      const p = P(), dx = tx - p.pos.x, dz = tz - p.pos.z, d = Math.hypot(dx, dz);
      if (d < 1.0) break;
      D.cap(dist() < 15);
      D.walkCmd = { dir: { x: dx / d, z: dz / d }, run: true };
      yield;
    }
    D.walkCmd = null; D.cap(true);
    yield* D.until(() => document.body.classList.contains('nearship'), 5, 'nearship');
    yield* D.wait(1.2);                           // the "E  Board your ship" prompt reads
    D.look.off();
    yield* D.tap('e');
    yield* D.wait(5.5);                           // the climb-out
    D.cap(false);
    yield* D.until(() => D.state() === 'space', 90, 'space');
    yield* D.wait(0.2);
  }

  const bodyOf = (id) => G().space.bodies.find((b) => b.def.id === id);
  const spaceProbe = () => { const S = G().space; return `speed=${Math.round(S.speed)} auto=${S.auto ? (S.auto.target ? S.auto.target.def.id : 'free') : '-'} near=${S.near ? S.near.def.id : '-'}`; };
  // pulse drive to a world; capture the launch, cut the long middle, capture again when the drive slows
  function* flyCut(key, id, o = {}) {
    const S = G().space; const b = bodyOf(id);
    const head = Math.round((o.head ?? 99) * D.FPS), tailDist = o.tail ?? 0;
    D.down(key); yield* D.wait(0.1); D.up(key);
    D.cap(true);
    const n = Math.round((o.max ?? 60) * D.FPS);
    for (let i = 0; i < n; i++) {
      if (!S.auto) break;
      const rem = b.position.distanceTo(S.pos) - S.arrival(b);
      if (i === head) D.cap(false);
      if (i > head && rem < tailDist) D.cap(true);
      yield;
    }
    D.cap(true);
    D.log('arrived ' + id + ' ' + spaceProbe());
  }
  function* steer(dyaw, dpitch, dur) {
    const S = G().space, y0 = S.wantYaw, p0 = S.wantPitch, n = Math.round(dur * D.FPS);
    for (let i = 1; i <= n; i++) { const e = D.easeIO(i / n); S.wantYaw = y0 + dyaw * e; S.wantPitch = p0 + dpitch * e; yield; }
  }

  function* space() {
    D.chapterName('space'); D.cap(true);
    yield* D.until(() => D.state() === 'space', 90, 'space');
    D.log('in space ' + spaceProbe());
    yield* D.wait(2.2);                           // the Hesper system list, Orun overhead
    yield* steer(0.35, 0.06, 1.4);                // steer
    D.down('w'); yield* D.wait(1.3); D.up('w');   // throttle
    D.down('shift'); yield* D.wait(1.3); D.up('shift');   // boost
    yield* flyCut('6', 'pale');
    yield* D.wait(1.0);
    yield* flyCut('1', 'cindra', { head: 3.2, tail: 9000 });
    yield* D.wait(1.5);
  }

  function* land() {
    D.chapterName('land'); D.cap(true);
    yield* flyCut('5', 'vael', { head: 2.6, tail: 9000 });
    yield* D.wait(1.0);
    yield* D.tap('e');
    yield* D.until(() => D.state() === 'arrive', 20, 'arrive');
    yield* D.until(() => D.state() === 'play', 25, 'disembark');
    yield* D.wait(0.8);
  }

  // ---------- 5. wake the shallows ----------
  function* finale() {
    D.chapterName('finale');
    const R = G().game, tree = R.tree;
    const dTree = () => Math.hypot(P().pos.x - tree.x, P().pos.z - tree.z);
    D.look.heading(0.12, 3);
    const tx = tree.x + 3.4, tz = tree.z + 3.6;
    for (let i = 0; i < 25 * 60; i++) {
      const p = P(), dx = tx - p.pos.x, dz = tz - p.pos.z, d = Math.hypot(dx, dz);
      if (d < 0.5) break;
      D.cap(dTree() < 17);
      D.walkCmd = { dir: { x: dx / d, z: dz / d }, run: true };
      yield;
    }
    D.walkCmd = null; D.cap(true);
    yield* D.collectSeeds(9);                     // light still hanging by the tree
    yield* D.until(() => R.ready, 4, 'ready');
    D.look.at(() => V3(tree.x, tree.y + 6.0, tree.z), 2.6);
    yield* D.wait(2.4);                           // "All the light is with you"
    D.down('e');
    yield* D.until(() => !!R.finale || R.finished, 4, 'awaken');
    D.up('e');
    D.look.at(() => V3(tree.x, tree.y + 9.0, tree.z), 1.4);
    yield* D.wait(4.6);                           // motes rise, the flash
    // turn to the valley while night comes in
    const p = P(); const y0 = p.yaw, p0 = p.pitch;
    D.look.off();
    const back = { x: -fwdOf().x, z: -fwdOf().z };
    yield* D.par(D.pan(y0, p0, y0 - 1.25, 0.22, 7.0), D.walkFor(back, 2.5, false));
    yield* D.until(() => D.state() === 'ending', 25, 'ending');
    yield* D.wait(4.0);
    yield* fadeOut(1.2);
  }

  const CHAPTERS = [['title', title], ['look', look], ['sense', sense], ['scan', scanAll], ['collect', collect], ['journal', journal], ['pause', pause], ['photo', photo], ['takeoff', takeoff], ['space', space], ['land', land], ['finale', finale]];
  const PREP = {
    look: () => { }, sense: () => { }, scan: () => { }, collect: () => { },
    journal: () => markAllRead(), pause: () => markAllRead(), photo: () => markAllRead(),
    takeoff: () => { markAllRead(); teleport(-1, -4, 0.2); },
    space: () => { markAllRead(); teleport(3, 6, -0.4); G().voyage.launch(); },
    land: () => { markAllRead(); teleport(3, 6, -0.4); G().voyage.launch(); },
    finale: () => { markAllRead(); teleport(3, 6, 0.3); },
  };

  window.__film = function* (from = 'title', to = 'end') {
    let go = from === 'title';
    if (!go) { D.click('b-begin'); yield* D.wait(3.0); if (PREP[from]) PREP[from](); yield* D.wait(0.5); }
    for (const [name, fn] of CHAPTERS) {
      if (name === from) go = true;
      if (!go) continue;
      D.cap(true);
      yield* fn();
      if (name === to) break;
    }
    D.cap(false);
  };
})();
