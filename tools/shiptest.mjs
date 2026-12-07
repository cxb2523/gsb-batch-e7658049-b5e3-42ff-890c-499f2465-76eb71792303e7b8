import fs from 'node:fs'; import path from 'node:path';
import { launch, serve } from './cdp.mjs';
const here = path.dirname(new URL(import.meta.url).pathname);
const out = path.resolve(here, '..', 'out', 'rt'); fs.mkdirSync(out, { recursive: true });
const srv = await serve(path.join(here, '..', 'page'));
const b = await launch({ width: 1920, height: 1080, dsf: 1, profile: path.join(out, 'profile') });
try {
  await b.S('Page.navigate', { url: srv.url });
  for (let i = 0; i < 200; i++) { if (await b.ev(`document.body.classList.contains('ready')`)) break; await b.sleep(250); }
  await b.ev(`document.getElementById('b-begin').click()`); await b.sleep(2500);
  await b.ev(`(()=>{const g=__game;g.player.pos.set(3,1.7,6);g.voyage.launch();return 1})()`);
  for (let i = 0; i < 120; i++) { const s = await b.ev('__game.state'); if (s === 'space') break; await b.sleep(500); }
  await b.sleep(4000);
  console.log(await b.ev(`(()=>{const S=__game.space;return JSON.stringify({env:S.scene.environmentIntensity, sun:S.sunLight.intensity, fill:S.fill.intensity, rim:S.rim.intensity, hasEnv:!!S.scene.environment, exposure:__game.post.final.uniforms.uExposure.value, tm:__game.renderer.toneMapping, tme:__game.renderer.toneMappingExposure})})()`));
  const shots = [['base', ''], ['nolight', `__game.ship.light.visible=false`], ['light-dim', `__game.ship.light.visible=true;__game.ship.light.distance=3`], ['nolight2', `__game.ship.light.visible=false`]];
  for (const [n, js] of shots) { if (js) await b.ev(`(()=>{${js};return 1})()`); await b.sleep(900); fs.writeFileSync(path.join(out, `ship-${n}.jpg`), await b.grab({ format: 'jpeg', quality: 85 })); }
} catch (e) { console.error(e); } finally { await b.close(); srv.close(); fs.rmSync(path.join(out, 'profile'), { recursive: true, force: true }); }
