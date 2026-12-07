// real-time (no virtual clock) launch into space, screenshot the ship
import fs from 'node:fs'; import path from 'node:path';
import { launch, serve } from './cdp.mjs';
const here = path.dirname(new URL(import.meta.url).pathname);
const out = path.resolve(here, '..', 'out', 'rt'); fs.mkdirSync(out, { recursive: true });
const srv = await serve(path.join(here, '..', 'page'));
const b = await launch({ width: 1920, height: 1080, dsf: 1, profile: path.join(out, 'profile') });
try {
  await b.S('Page.navigate', { url: srv.url });
  for (let i = 0; i < 200; i++) { if (await b.ev(`document.body.classList.contains('ready')`)) break; await b.sleep(250); }
  await b.ev(`document.getElementById('b-begin').click()`); await b.sleep(3000);
  await b.ev(`(()=>{const g=__game;g.game.found.size;const p=g.player;p.pos.set(3,1.7,6);g.voyage.launch();return 1})()`);
  for (let i = 0; i < 120; i++) { const s = await b.ev('__game.state'); if (s === 'space') break; await b.sleep(500); }
  await b.sleep(6000);
  fs.writeFileSync(path.join(out, 'space-rt.jpg'), await b.grab({ format: 'jpeg', quality: 90 }));
  console.log('state', await b.ev('__game.state'), 'fps probe', await b.ev(`new Promise(r=>{let n=0,t0=performance.now();const f=()=>{n++;if(performance.now()-t0>1000)r(n);else requestAnimationFrame(f)};f()})`));
} catch (e) { console.error(e); } finally { await b.close(); srv.close(); fs.rmSync(path.join(out, 'profile'), { recursive: true, force: true }); }
