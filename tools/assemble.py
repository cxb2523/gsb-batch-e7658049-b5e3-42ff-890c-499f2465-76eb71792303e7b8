"""assemble.py <recDir> <out.mp4>

Cuts the page's own audio (audio.wav, one continuous render of the whole playthrough) to exactly the virtual-time spans that were
captured (edl.json), joins them with short fades, levels the result and muxes it with video.mkv.

Frame k of a span shows the world at virtual time v0 + k/60; the sound that starts at that moment is in [v0 + k/60, v0 + (k+1)/60),
and 1/60 s = 800 samples at 48 kHz, so every span is cut to start on a frame boundary and is exactly frames * 800 samples long.

The frame grid is n * 1/60 s on the page's virtual clock. run.mjs records the first frame of every span (frame0, the grid index)
and its exact virtual time (v0f) plus v0_off (how far the raw post-step v0 sat from that grid line). If a span has no such
alignment info (older or hand-made edls), v0 is floored onto the frame grid instead and a warning is printed. Audio outside
audio.wav (before t0 or past its end) is replaced with silence and the span keeps its full length.
"""
import json, math, os, re, subprocess, sys, wave
import numpy as np

FF = os.environ.get('FFMPEG', 'ffmpeg')
rec, out = sys.argv[1], sys.argv[2]
TITLE = sys.argv[3] if len(sys.argv) > 3 else 'Lantern Shallows'
edl = json.load(open(os.path.join(rec, 'edl.json')))
t0 = json.load(open(os.path.join(rec, 'audio.json')))['t0']
SR, FPS = 48000, edl['fps']
SPF = SR // FPS
assert SR % FPS == 0
FRAME_MS = 1000.0 / FPS
GRID_EPS = 1e-4              # in frames (1.7 us); absorbs float drift when flooring onto the grid
OFF_EPS_MS = 0.005           # offsets below this are float noise, not worth reporting
# accepted spellings of the frame-alignment info run.mjs writes (v0f/frame0/v0_off) and plausible cousins,
# so hand-made edls do not silently fall into the legacy path
START_KEYS = ('v0f', 'v0_aligned', 'aligned_v0', 'fv0')
OFFSET_KEYS = ('v0_off', 'v0_offset', 'align_off')
FRAME_KEYS = ('frame0', 'firstFrame', 'f0')

def span_start_ms(s):
    """Unsnapped virtual time (ms) for a span's first frame and the field it came from (None if the edl has no info)."""
    for k in START_KEYS:
        if k in s:
            return float(s[k]), k
    for k in OFFSET_KEYS:
        if k in s:
            return float(s['v0']) - float(s[k]), k
    for k in FRAME_KEYS:
        if k in s:
            return float(s[k]) * FRAME_MS, k
    return float(s['v0']), None

def frame_floor_ms(ms):
    """Floor a virtual time onto the frame grid (n * 1/60 s); the small tolerance keeps float drift from landing one frame low."""
    return math.floor(ms / FRAME_MS + GRID_EPS) * FRAME_MS

with wave.open(os.path.join(rec, 'audio.wav')) as w:
    assert w.getframerate() == SR and w.getnchannels() == 2 and w.getsampwidth() == 2
    pcm = np.frombuffer(w.readframes(w.getnframes()), dtype='<i2').reshape(-1, 2).astype(np.float32) / 32768.0
# the wav starts at virtual time t0 (the moment the page created its audio context)
print('audio: %.2f s from t0=%.3f s' % (len(pcm) / SR, t0))

def run(args, **kw):
    return subprocess.run([FF, '-hide_banner'] + args, capture_output=True, text=True, **kw)

def count(args):
    r = run(args + ['-map', '0:v', '-c', 'copy', '-f', 'framecrc', '-'])
    return sum(1 for l in r.stdout.splitlines() if l and not l.startswith('#'))

segs = edl['segs']
total = sum(s['frames'] for s in segs)
n_mkv = count(['-i', os.path.join(rec, 'video.mkv')])
print('segments %d, frames %d (%.2f s) | x264 video frames %d' % (len(segs), total, total / FPS, n_mkv))
if n_mkv != total:
    sys.exit('frame count mismatch: video %d vs edl %d' % (n_mkv, total))

FADE = int(0.006 * SR)
parts = []
for i, s in enumerate(segs):
    raw_ms, src = span_start_ms(s)
    start_ms = frame_floor_ms(raw_ms)
    v0 = float(s['v0']) if 'v0' in s else raw_ms
    off = v0 - start_ms                # report the offset from the original v0, as that is what the user sees
    if src is None:
        # legacy edl: no alignment info at all; floor the raw v0 onto the frame grid and say so
        print('WARNING: seg %d has no frame alignment info (no v0f/frame0/v0_off in edl); flooring v0 %.3f ms to %.3f ms%s'
              % (i, v0, start_ms, (' (%.2f ms offset dropped)' % off) if abs(off) >= OFF_EPS_MS else ''))
    elif abs(off) >= OFF_EPS_MS:
        print('        seg %d frame start %.3f ms via %s; v0 was %.3f ms, offset %+.2f ms' % (i, start_ms, src, v0, off))
    a = int(round((start_ms / 1000.0 - t0) * SR))
    n = s['frames'] * SPF
    # copy only the part of the span that really exists in audio.wav; everything else stays the zeros below
    chunk = np.zeros((n, 2), np.float32)
    lo, hi = max(a, 0), min(a + n, len(pcm))
    if hi > lo:
        chunk[lo - a:hi - a] = pcm[lo:hi]
    if i > 0:  # seam from a cut; the fade lives inside the (possibly silence-padded) span, never over the neighbours
        chunk[:FADE] *= np.linspace(0, 1, FADE, dtype=np.float32)[:, None]
    if i < len(segs) - 1:
        chunk[-FADE:] *= np.linspace(1, 0, FADE, dtype=np.float32)[:, None]
    parts.append(chunk)
    note = ''
    if a < 0:
        note = '  (+%.1f ms silent before audio start)' % (-a / SR * 1000)
    if a + n > len(pcm):
        note += '  (+%.1f ms silent past audio end)' % ((a + n - len(pcm)) / SR * 1000)
    print('  seg %2d  %-9s v0 %.3f s  %5d frames  %.2f s  audio from sample %d%s' % (i, s.get('ch', ''), (float(s['v0']) if 'v0' in s else start_ms) / 1000, s['frames'], s['frames'] / FPS, a, note))
audio = np.concatenate(parts)
dur = len(audio) / SR
if len(audio) != total * SPF:
    sys.exit('span length mismatch: %d samples vs %d expected (%d frames x %d)' % (len(audio), total * SPF, total, SPF))
print('assembled audio %.3f s | video %.3f s | %d samples = %d frames x %d' % (dur, total / FPS, len(audio), total, SPF))
raw = os.path.join(rec, 'audio.cut.wav')
with wave.open(raw, 'wb') as w:
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR)
    w.writeframes((np.clip(audio, -1, 1) * 32767).astype('<i2').tobytes())

LN = 'loudnorm=I=-16:TP=-1.5:LRA=11'
r = run(['-i', raw, '-af', LN + ':print_format=json', '-f', 'null', '-'])
m = json.loads(re.search(r'\{[^{}]*"input_i"[^{}]*\}', r.stderr).group(0))
print('sound before: %s LUFS, %s dBTP, LRA %s' % (m['input_i'], m['input_tp'], m['input_lra']))
gain = max(min(-16.0 - float(m['input_i']), 12.0), -12.0) if m['input_i'] not in ('-inf', 'inf') else 0.0
af = 'volume=%.2fdB,alimiter=limit=0.84:attack=4:release=60:level=false,aresample=48000' % gain
af += ',afade=t=in:st=0:d=0.04,afade=t=out:st=%.3f:d=1.2' % (dur - 1.2)
norm = os.path.join(rec, 'audio.norm.wav')
r = run(['-y', '-i', raw, '-af', af, '-c:a', 'pcm_s24le', norm])
if r.returncode:
    print(r.stderr[-1500:]); sys.exit('audio failed')
r = run(['-i', norm, '-af', LN + ':print_format=json', '-f', 'null', '-'])
m2 = json.loads(re.search(r'\{[^{}]*"input_i"[^{}]*\}', r.stderr).group(0))
print('sound after:  %s LUFS, %s dBTP, LRA %s (gain %+.2f dB)' % (m2['input_i'], m2['input_tp'], m2['input_lra'], gain))

os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
r = run(['-y', '-i', os.path.join(rec, 'video.mkv'), '-i', norm, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '256k', '-ar', '48000',
         '-movflags', '+faststart', '-metadata', 'title=' + TITLE, out])
if r.returncode:
    print(r.stderr[-2500:]); sys.exit('mux failed')
r = run(['-i', out])
for l in r.stderr.splitlines():
    if re.search(r'Duration|Stream #', l):
        print(l.strip())
print('master frames', count(['-i', out]), '| size %.1f MB' % (os.path.getsize(out) / 1e6))
