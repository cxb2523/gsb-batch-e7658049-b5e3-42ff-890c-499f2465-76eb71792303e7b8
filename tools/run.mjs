// run.mjs: play the scripted Lantern Shallows film under the virtual clock.
//   node run.mjs --mode try --out ../out/try1 [--from scan] [--to journal] [--dsf 0.75] [--every 2] [--max 0]
//   node run.mjs --mode rec --out ../out/rec1 [--dsf 1.4] [--fps 60]
// try: stills (JPEG) of captured frames every N seconds + named stills, no video.
// rec: every captured frame -> JPEG q100 -> ffmpeg (lanczos 1920x1080, x264). The virtual-time spans of the captured frames go to edl.json,
//      and the whole page audio goes to audio.wav; assemble.py cuts the audio to the same spans.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { launch, serve } from './cdp.mjs';

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const here = path.dirname(new URL(import.meta.url).pathname);
const MODE = arg('mode', 'try');
const out = path.resolve(arg('out', path.join(here, '..', 'out', MODE))); fs.mkdirSync(out, { recursive: true });
const DSF = +arg('dsf', MODE === 'rec' ? 1.4 : 0.75), FPS = 60, DT = 1000 / FPS;
const FROM = arg('from', 'title'), TO = arg('to', 'end'), EVERY = +arg('every', 2), MAX = +arg('max', 0);
const AUDIO_LEN = +arg('audiolen', 600);
const CRF = arg('crf', '15');
const FF = process.env.FFMPEG || 'ffmpeg';
const log = (...a) => { const s = a.join(' '); console.log(s); fs.appendFileSync(path.join(out, 'run.log'), s + '\n'); };
const freeMem = () => { try { return +execFileSync('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_level']).toString().trim(); } catch { return 100; } };

const srv = await serve(path.join(here, '..', 'page'));
const b = await launch({ width: 1920, height: 1080, dsf: DSF, profile: path.join(out, 'chrome-profile') });
let ff = null, ffExit = null, ffGone = null;
try {
  await b.S('Animation.enable'); await b.S('Animation.setPlaybackRate', { playbackRate: 0 });
  const inject = `window.__AUDIO_LEN_S=${AUDIO_LEN};\n` + fs.readFileSync(path.join(here, 'inject.js'), 'utf8');
  await b.S('Page.addScriptToEvaluateOnNewDocument', { source: inject });
  await b.S('Page.navigate', { url: srv.url });
  const t0 = Date.now(); let ready = false;
  while (Date.now() - t0 < 240000) {
    let r; try { r = await b.ev(`(async()=>{ if(!window.__step) return 'noclock'; await __step(${DT}); return document.body.classList.contains('ready') ? 'ready' : (document.body.classList.contains('failed') ? 'failed' : 'wait'); })()`); } catch (e) { r = 'err'; }
    if (r === 'ready') { ready = true; break; } if (r === 'failed') break; if (r !== 'wait') await b.sleep(50);
  }
  if (!ready) throw new Error('page never ready\n' + b.logs.slice(-10).join('\n'));
  log('ready in', Date.now() - t0, 'ms |', await b.ev(`(()=>{const c=document.getElementById('view');const gl=c.getContext('webgl2');const e=gl.getExtension('WEBGL_debug_renderer_info');return 'canvas '+c.width+'x'+c.height+' '+gl.getParameter(e.UNMASKED_RENDERER_WEBGL)})()`));
  for (let i = 0; i < 90; i++) await b.ev(`__step(${DT})`);   // settle at the title
  await b.ev(fs.readFileSync(path.join(here, 'lib.js'), 'utf8'));
  await b.ev(fs.readFileSync(path.join(here, 'scenario.js'), 'utf8'));
  await b.ev(`(__dir.start(()=>__film(${JSON.stringify(FROM)}, ${JSON.stringify(TO)})), 1)`);

  if (MODE === 'rec') {
    const vf = `scale=1920:1080:flags=lanczos+accurate_rnd+full_chroma_int:in_range=pc:in_color_matrix=bt601:out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv`;
    ff = spawn(FF, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-',
      '-vf', vf, '-c:v', 'libx264', '-preset', 'slow', '-crf', CRF, '-maxrate', '30M', '-bufsize', '60M', '-profile:v', 'high', '-level', '4.2',
      '-x264-params', 'aq-mode=3:deblock=-1,-1', '-g', String(FPS * 2), '-bf', '2', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
      '-threads', '8', path.join(out, 'video.mkv')], { stdio: ['pipe', 'inherit', 'inherit'] });
    ffGone = new Promise((r) => ff.on('exit', (c) => { ffExit = c; r(); })); ff.stdin.on('error', () => {});
  }

  const edl = []; let seg = null; let capCount = 0, stepCount = 0, shotN = 0, lastStill = -1e9, lastCh = '', lastSt = '';
  const real0 = Date.now(); const events = [];
  const stillsDir = path.join(out, 'stills'); if (MODE === 'try') fs.mkdirSync(stillsDir, { recursive: true });
  const pad = (n, w = 5) => String(n).padStart(w, '0');
  let now0 = null;
  for (;;) {
    const r = await b.ev(`__dir.frame().then(r=>(r.now=__clockNow(), r))`);
    stepCount++;
    if (now0 === null) now0 = r.now;
    const vt = r.now;
    if (r.cap) {
      if (!seg) {
        // vt is the post-step clock; the virtual clock only moves in DT steps, so its 60 fps grid is n * DT.
        // Snap vt onto that grid (tracking the settle steps too, not just the capture loop) and record both
        // the aligned virtual time and how far the raw v0 sat from it; assemble.py cuts on the grid.
        const g = vt / DT, n = Math.floor(g + 1e-3), v0f = n * DT;
        seg = { v0: vt, frame0: n, v0f: v0f, v0_off: +(vt - v0f).toFixed(6), frames: 0, ch: r.ch };
      }
      seg.frames++;
      if (MODE === 'rec') {
        const buf = await b.grab({ format: 'jpeg', quality: 100, fast: true });
        if (!ff.stdin.write(buf)) await Promise.race([new Promise((rr) => ff.stdin.once('drain', rr)), ffGone]);
        capCount++;
      } else {
        const tsec = capCount / FPS;
        if (r.shot || tsec - lastStill >= EVERY) {
          const png = await b.grab({ format: 'jpeg', quality: 88, fast: true });
          fs.writeFileSync(path.join(stillsDir, `${pad(shotN++, 4)}_${r.ch}_${tsec.toFixed(1)}${r.shot ? '_' + r.shot : ''}.jpg`), png);
          lastStill = tsec;
        }
        capCount++;
      }
    } else if (seg) { edl.push(seg); seg = null; }
    if (r.ch !== lastCh || r.st !== lastSt) { log(`[${(stepCount / FPS).toFixed(1)}s sim | ${(capCount / FPS).toFixed(1)}s cap] chapter=${r.ch} state=${r.st}`); lastCh = r.ch; lastSt = r.st; }
    const ev = await b.ev('__dir.drain()'); for (const e of ev) { events.push(e); log('  ev', e.t + 's', e.m); }
    if (r.done) break;
    if (MAX && stepCount >= MAX) break;
    if (stepCount % 1200 === 0) {
      const el = (Date.now() - real0) / 1000; const mem = freeMem();
      log(`step ${stepCount} (${(stepCount / FPS).toFixed(0)}s sim) cap ${capCount} (${(capCount / FPS).toFixed(1)}s) | ${(el / stepCount * 1000).toFixed(0)} ms/step | free mem ${mem}%`);
      if (mem < 8) throw new Error('free memory below 8%, stopping');
    }
  }
  if (seg) edl.push(seg);
  const nowEnd = await b.ev('__clockNow()');
  log(`done: ${stepCount} steps (${(stepCount / FPS).toFixed(1)}s sim), ${capCount} captured frames (${(capCount / FPS).toFixed(2)}s), real ${((Date.now() - real0) / 1000).toFixed(0)}s`);
  fs.writeFileSync(path.join(out, 'edl.json'), JSON.stringify({ fps: FPS, now0, nowEnd, segs: edl, events }, null, 1));
  if (MODE === 'rec') {
    ff.stdin.end(); await ffGone; log('ffmpeg exit', ffExit);
    const ai = await b.ev('__audioInfo()'); log('audio info', JSON.stringify(ai));
    const bytes = await b.ev(`__finishAudio(${ai ? ai.t0 : 0}, ${nowEnd / 1000 + 1})`);
    log('audio bytes', bytes, 'peak', await b.ev('__pcmPeak'));
    const CH = 3 * 1024 * 1024; const parts = [];
    for (let i = 0; i < bytes; i += CH) parts.push(Buffer.from(await b.ev(`__pcmChunk(${i}, ${CH})`), 'base64'));
    const pcm = Buffer.concat(parts); const hd = Buffer.alloc(44);
    hd.write('RIFF', 0); hd.writeUInt32LE(36 + pcm.length, 4); hd.write('WAVEfmt ', 8); hd.writeUInt32LE(16, 16); hd.writeUInt16LE(1, 20); hd.writeUInt16LE(2, 22);
    hd.writeUInt32LE(48000, 24); hd.writeUInt32LE(48000 * 4, 28); hd.writeUInt16LE(4, 32); hd.writeUInt16LE(16, 34); hd.write('data', 36); hd.writeUInt32LE(pcm.length, 40);
    fs.writeFileSync(path.join(out, 'audio.wav'), Buffer.concat([hd, pcm]));
    fs.writeFileSync(path.join(out, 'audio.json'), JSON.stringify({ t0: ai ? ai.t0 : 0 }));
    log('wav', (pcm.length / 48000 / 4).toFixed(2), 's from t0', ai && ai.t0);
  }
  const errs = b.logs.filter((l) => /^(EXC|error)/.test(l)); if (errs.length) log('PAGE ERRORS\n' + errs.slice(-12).join('\n'));
} catch (e) { log('FAILED', e.stack || e); process.exitCode = 1; try { ff && ff.stdin.end(); } catch {} }
finally { await b.close(); srv.close(); fs.rmSync(path.join(out, 'chrome-profile'), { recursive: true, force: true }); log('chrome closed'); }
