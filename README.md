# lantern-shallows-recorder

Frame-exact **1080p60 recorder** and **scripted-playthrough director** for browser pages that mix a WebGL canvas with DOM overlays (HUD, menus, title cards). It was written to record [*Lantern Shallows*](https://github.com/ChetasLua/lantern-shallows), a single-file three.js game, for a launch video. The recorder is generic; `tools/scenario.js` is the film script for that one game and uses its `window.__game` hooks.

Zero npm dependencies. Plain JavaScript and Python. The game itself is **not** included.

## How it works

1. **Virtual clock** (`tools/inject.js`). `performance.now`, `Date.now`, `requestAnimationFrame`, timers and CSS animations only move when the recorder calls `__tick`. One call is one frame, so a heavy page can never drop a frame.
2. **Step-locked audio** (`tools/inject.js`). The page's `AudioContext` is replaced by an `OfflineAudioContext` that is advanced to the virtual clock before every frame. The whole run is rendered offline, so every sound lands on its frame.
3. **Director** (`tools/lib.js`). Scenario code is a generator: each `yield` is one frame. Helpers cover walking, camera gaze, UI clicks, key presses, sliders and "hold a key until the game reacts". `cap(true/false)` marks which frames go into the film. Uncaptured frames still advance the simulation, so cuts are free.
4. **Capture** (`tools/run.mjs`, `tools/cdp.mjs`). Chrome DevTools Protocol `Page.captureScreenshot` (JPEG q100) for every captured frame at 1.4x device scale, piped to ffmpeg, lanczos-scaled to 1920x1080, x264. Screenshots are used because the HUD is DOM, which an in-page `VideoEncoder` on the canvas would miss.
5. **Assemble** (`tools/assemble.py`). Cuts the offline audio to the captured spans on exact frame boundaries (800 samples per frame at 48 kHz), 6 ms fades at seams, plain gain to -16 LUFS plus a limiter, then muxes AAC with the video.

   `run.mjs` records, per span, its first frame on the 60 fps grid (`frame0`), that frame's exact virtual time (`v0f`) and the offset between the raw `v0` and `v0f` (`v0_off`). `assemble.py` cuts each span at its frame start and takes exactly `frames * 800` samples; a `v0` that falls mid-frame is floored to the frame start with the offset logged. Spans that start before `t0` or run past the end of `audio.wav` are silence-padded, never truncated, and the 6 ms fades act inside that padded span. An EDL without alignment fields still works: `v0` is floored onto the frame grid and a warning is printed. `tools/test_assemble_align.py` builds a mid-frame EDL plus synthetic audio and checks all of this.

## Requirements

- Node.js 22 or newer (uses the built-in `WebSocket`)
- Google Chrome (set `CHROME_PATH` if it is not in the default location)
- `ffmpeg` on `PATH` (or set `FFMPEG`)
- Python 3 with `numpy` and `Pillow`: `pip install -r requirements.txt`

## Usage

Put the page you want to record at `page/index.html`. It is served from `127.0.0.1` and is not part of this repo.

```bash
# fast rehearsal: low-res stills, no video
node tools/run.mjs --mode try --out out/try --dsf 0.75 --every 2
python3 tools/contact_sheet.py out/try/stills 3 640

# a single chapter
node tools/run.mjs --mode try --out out/try --from finale --to finale

# the real take
node tools/run.mjs --mode rec --out out/rec --dsf 1.4 --audiolen 300
python3 tools/assemble.py out/rec out/film.mp4 "Film title"
```

`run.mjs` options: `--mode try|rec`, `--out DIR`, `--dsf N` (device scale, 1.4 renders 2688x1512), `--from CHAPTER`, `--to CHAPTER`, `--every SECONDS` (try-mode still interval), `--audiolen SECONDS` (offline audio length), `--crf N`, `--max FRAMES`.

## Adapting it to another page

Write your own `scenario.js` that defines `window.__film(from, to)` as a generator and use the helpers in `lib.js`. The page needs nothing special, but a scripted playthrough is far easier if the page exposes a small automation surface (here: `window.__game` with `begin`, `player`, `space`, `step`, ...).

## Files

| File | Role |
| --- | --- |
| `tools/inject.js` | virtual clock, step-locked audio, seeded `Math.random` |
| `tools/lib.js` | frame-locked director helpers |
| `tools/scenario.js` | the Lantern Shallows film script (12 chapters) |
| `tools/run.mjs` | try and rec modes, ffmpeg pipe, edit list |
| `tools/cdp.mjs` | headless Chrome launcher, static server, CDP client |
| `tools/assemble.py` | audio cut, level, mux |
| `tools/test_assemble_align.py` | acceptance test: mid-frame EDL, exact span lengths, silent pads, clean seams |
| `tools/contact_sheet.py` | contact sheets from try-mode stills |
| `tools/ev.mjs`, `probe.mjs`, `q*.js`, `realtime.mjs`, `shiptest.mjs` | diagnostics used while building (introspection, real-time comparison, lighting tests) |

## Tested on

macOS (Apple silicon), Chrome 158, Node 25, ffmpeg 7.1. Linux and Windows defaults are in place but untested. Cost on that machine: about 120-190 ms per captured frame at 2688x1512, about 9 ms per uncaptured step.

## Known limits

- Async GPU work (texture generation, loading screens) takes a different number of virtual frames from run to run. Cut loading screens instead of capturing them.
- `Math.random` is seeded, but the page's own timing-dependent code is not controlled.
- Sound goes through `AudioContext` only; `<audio>` and `<video>` elements are not captured.

## License

MIT, see `LICENSE`. The recorded game is a separate work and is not covered by this license.
