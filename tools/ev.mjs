// ev.mjs <js-file> [--begin] [--steps N] : load the game under the virtual clock, run a JS file in the page, print its result.
import fs from 'node:fs';
import path from 'node:path';
import { launch, serve } from './cdp.mjs';

const here = path.dirname(new URL(import.meta.url).pathname);
const file = process.argv[2];
const BEGIN = process.argv.includes('--begin');
const steps = +(process.argv[process.argv.indexOf('--steps') + 1] || 0) || 0;
const DT = 1000 / 60;
const out = path.resolve(here, '..', 'out', 'ev'); fs.mkdirSync(out, { recursive: true });
const srv = await serve(path.join(here, '..', 'page'));
const b = await launch({ width: 1920, height: 1080, dsf: 1, profile: path.join(out, 'profile') });
try {
  await b.S('Animation.enable'); await b.S('Animation.setPlaybackRate', { playbackRate: 0 });
  await b.S('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__AUDIO_LEN_S=200;\n' + fs.readFileSync(path.join(here, 'inject.js'), 'utf8') });
  await b.S('Page.navigate', { url: srv.url });
  for (let t0 = Date.now(); Date.now() - t0 < 120000;) {
    let r; try { r = await b.ev(`(async()=>{ if(!window.__step) return 'noclock'; await __step(${DT}); return document.body.classList.contains('ready') ? 'ready' : 'wait'; })()`); } catch (e) { r = 'err'; }
    if (r === 'ready') break; if (r !== 'wait') await b.sleep(50);
  }
  if (BEGIN) { await b.ev(`(__game.begin(false,false),1)`); for (let i = 0; i < 120; i++) await b.ev(`__step(${DT})`); }
  for (let i = 0; i < steps; i++) await b.ev(`__step(${DT})`);
  const res = await b.ev(`(async()=>{ ${fs.readFileSync(file, 'utf8')} })()`);
  console.log(typeof res === 'string' ? res : JSON.stringify(res, null, 1));
  const errs = b.logs.filter((l) => /^(EXC|error)/.test(l)); if (errs.length) console.log('PAGE ERRORS', errs.slice(-6).join('\n'));
} catch (e) { console.error('FAILED', e.stack || e); process.exitCode = 1; }
finally { await b.close(); srv.close(); fs.rmSync(path.join(out, 'profile'), { recursive: true, force: true }); }
