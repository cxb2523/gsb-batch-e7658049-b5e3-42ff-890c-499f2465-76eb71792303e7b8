"""assemble.py <recDir> <out.mp4>

Cuts the page's own audio (audio.wav, one continuous render of the whole playthrough) to exactly the virtual-time spans that were
captured (edl.json), joins them with short fades, levels the result and muxes it with video.mkv.

Frame k of a span shows the world at virtual time v0 + k/60; the sound that starts at that moment is in [v0 + k/60, v0 + (k+1)/60),
and 1/60 s = 800 samples at 48 kHz, so the audio is cut on exact frame boundaries.
"""
import json, os, re, subprocess, sys, wave
import numpy as np

FF = os.environ.get('FFMPEG', 'ffmpeg')
rec, out = sys.argv[1], sys.argv[2]
TITLE = sys.argv[3] if len(sys.argv) > 3 else 'Lantern Shallows'
edl = json.load(open(os.path.join(rec, 'edl.json')))
t0 = json.load(open(os.path.join(rec, 'audio.json')))['t0']
SR, FPS = 48000, edl['fps']
SPF = SR // FPS
assert SR % FPS == 0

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
    a = int(round((s['v0'] / 1000.0 - t0) * SR))
    n = s['frames'] * SPF
    chunk = np.zeros((n, 2), np.float32)
    lo, hi = max(a, 0), min(a + n, len(pcm))
    if hi > lo:
        chunk[lo - a:hi - a] = pcm[lo:hi]
    if i > 0:  # seam from a cut
        chunk[:FADE] *= np.linspace(0, 1, FADE, dtype=np.float32)[:, None]
    if i < len(segs) - 1:
        chunk[-FADE:] *= np.linspace(1, 0, FADE, dtype=np.float32)[:, None]
    parts.append(chunk)
    print('  seg %2d  %-9s v0 %.3f s  %5d frames  %.2f s  audio from sample %d%s' % (i, s.get('ch', ''), s['v0'] / 1000, s['frames'], s['frames'] / FPS, a, '  (before audio start)' if a < 0 else ''))
audio = np.concatenate(parts)
dur = len(audio) / SR
print('assembled audio %.3f s | video %.3f s' % (dur, total / FPS))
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
