// Probe: load the game under the virtual clock, wait for ready, grab timing + introspect the __game hooks.
import fs from 'node:fs';
import path from 'node:path';
import { launch, serve } from './cdp.mjs';

const here = path.dirname(new URL(import.meta.url).pathname);
const out = path.resolve(here, '..', 'out', 'probe'); fs.mkdirSync(out, { recursive: true });
const DSF = +(process.argv[2] || 1.4), DT = 1000 / 60;
const srv = await serve(path.join(here, '..', 'page'));
const b = await launch({ width: 1920, height: 1080, dsf: DSF, profile: path.join(out, 'profile') });
try {
  await b.S('Animation.enable'); await b.S('Animation.setPlaybackRate', { playbackRate: 0 });
  await b.S('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__AUDIO_LEN_S=200;\n' + fs.readFileSync(path.join(here, 'inject.js'), 'utf8') });
  await b.S('Page.navigate', { url: srv.url });
  const t0 = Date.now(); let ready = false;
  while (Date.now() - t0 < 240000) {
    let r; try { r = await b.ev(`(async()=>{ if(!window.__step) return 'noclock'; await __step(${DT}); return document.body.classList.contains('ready') ? 'ready' : (document.body.classList.contains('failed')?'failed':'wait'); })()`); } catch (e) { r = 'err ' + e.message; }
    if (r === 'ready') { ready = true; break; }
    if (r === 'failed') break;
    if (r !== 'wait') await b.sleep(50);
  }
  console.log('ready', ready, 'after', Date.now() - t0, 'ms');
  console.log(await b.ev(`document.getElementById('load-text').textContent`));
  console.log(await b.ev(`(()=>{const c=document.getElementById('view');const gl=c.getContext('webgl2');const e=gl.getExtension('WEBGL_debug_renderer_info');return 'canvas '+c.width+'x'+c.height+' dpr '+devicePixelRatio+' '+gl.getParameter(e.UNMASKED_RENDERER_WEBGL)+' inner '+innerWidth+'x'+innerHeight})()`));
  for (let i = 0; i < 90; i++) await b.ev(`__step(${DT})`);
  // timing of screenshots
  for (const [name, o] of [['png', { format: 'png', fast: true }], ['jpg100', { format: 'jpeg', quality: 100, fast: true }], ['jpg95', { format: 'jpeg', quality: 95, fast: true }]]) {
    const t = Date.now(); let n = 0, bytes = 0;
    for (let i = 0; i < 4; i++) { await b.ev(`__step(${DT})`); const buf = await b.grab(o); bytes += buf.length; if (i === 3) fs.writeFileSync(path.join(out, `title-${name}.${name === 'png' ? 'png' : 'jpg'}`), buf); n++; }
    console.log(name, ((Date.now() - t) / n).toFixed(0), 'ms/frame incl step,', (bytes / n / 1024).toFixed(0), 'KB');
  }
  console.log('game keys', await b.ev(`Object.keys(window.__game||{}).join(',')`));
  console.log('state', await b.ev(`__game.state`));
  console.log('game obj keys', await b.ev(`Object.keys(__game.game).join(',')`));
  console.log('voyage keys', await b.ev(`Object.keys(__game.voyage).join(',')`));
  console.log('space keys', await b.ev(`Object.keys(__game.space).join(',')`));
  console.log('player keys', await b.ev(`Object.keys(__game.player).join(',')`));
  console.log('errors', JSON.stringify(b.logs.slice(-15)));
} catch (e) { console.error('FAILED', e.stack || e); process.exitCode = 1; }
finally { await b.close(); srv.close(); fs.rmSync(path.join(out, 'profile'), { recursive: true, force: true }); }
