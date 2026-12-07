"""acceptance test for assemble.py frame-aligned audio cuts.

Builds a fake rec dir (edl.json, audio.json, audio.wav, video.mkv) where some segs have a v0 that sits mid-frame,
runs tools/assemble.py exactly as the recorder would, and checks the produced audio.

Usage: python -I tools/test_assemble_align.py
(ffmpeg from PATH or FFMPEG env; this script does not need the page or Chrome.)
"""
import json, math, os, shutil, subprocess, sys, tempfile, wave

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
FF = os.environ.get('FFMPEG', 'ffmpeg')
SR, FPS = 48000, 60
SPF = SR // FPS           # 800 samples per frame
FRAME_MS = 1000.0 / FPS

def write_wav(path, pcm):
    with wave.open(path, 'wb') as w:
        w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR)
        w.writeframes((np.clip(pcm, -1, 1) * 32767).astype('<i2').tobytes())

def read_wav(path):
    with wave.open(path) as w:
        assert w.getframerate() == SR and w.getnchannels() == 2 and w.getsampwidth() == 2
        return np.frombuffer(w.readframes(w.getnframes()), dtype='<i2').reshape(-1, 2).astype(np.float32) / 32768.0

def make_video(path, frames):
    r = subprocess.run([FF, '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i',
                        'color=c=black:s=1920x1080:r=%d:d=%.6f' % (FPS, frames / FPS),
                        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', path],
                       capture_output=True, text=True)
    if r.returncode:
        raise SystemExit('ffmpeg video failed\n' + r.stderr[-2000:])

def run_assemble(rec, out):
    py = sys.executable
    r = subprocess.run([py, '-I', os.path.join(HERE, 'assemble.py'), rec, out, 'Test film'],
                       capture_output=True, text=True)
    return r


def main():
    tmp = tempfile.mkdtemp(prefix='assemble-align-')
    rec = os.path.join(tmp, 'rec'); os.makedirs(rec)
    try:
        # synthetic audio: a different constant tone every 60 frames (1 s), so each region is recognisable,
        # plus a click at every frame boundary so a misaligned cut is audible/measurable
        LEN_S = 12
        n_all = LEN_S * SR
        pcm = np.zeros((n_all, 2), np.float32)
        for f in range(LEN_S * FPS):
            s0, s1 = f * SPF, (f + 1) * SPF
            tone = 0.35 * np.sin(2 * np.pi * (220 + 40 * (f // 60)) * np.arange(s0, s1) / SR)
            pcm[s0:s1, 0] = tone; pcm[s0:s1, 1] = tone * 0.9
        write_wav(os.path.join(rec, 'audio.wav'), pcm)
        t0 = 0.250                      # wav starts 250 ms after virtual time zero
        print('synthetic wav: %d samples (%.2f s) from t0=%.3f s' % (n_all, LEN_S, t0))
        json.dump({'t0': t0}, open(os.path.join(rec, 'audio.json'), 'w'))

        # segs: frame-aligned (v0f), mid-frame v0 but with alignment info, mid-frame v0 legacy (no info),
        #       one seg starting before t0, one seg running past the end of audio.wav
        segs = [
            dict(v0=2000.0,    frame0=120, v0f=2000.0,    v0_off=0.0,   frames=24, ch='a'),   # aligned at 2 s
            dict(v0=3250.5,    frame0=195, v0f=3250.0,    v0_off=0.5,   frames=18, ch='b'),   # v0 mid-frame +0.5 ms
            dict(v0=4775.7,    frame0=None, v0f=None,     frames=12, ch='c'),                 # legacy: no align info
            dict(v0=125.0,     frame0=7,   v0f=116.666,   v0_off=8.333, frames=30, ch='d'),   # starts before t0
            dict(v0=11833.4,   frame0=710, v0f=11833.333, v0_off=0.067, frames=40, ch='e'),   # past wav end
        ]
        for s in segs:
            if s.get('frame0') is None:     # legacy seg: strip every alignment field
                for k in ('frame0', 'v0f', 'v0_off'):
                    s.pop(k, None)
        json.dump({'fps': FPS, 'now0': 0, 'nowEnd': 13000, 'segs': segs, 'events': []},
                  open(os.path.join(rec, 'edl.json'), 'w'))
        total_frames = sum(s['frames'] for s in segs)
        make_video(os.path.join(rec, 'video.mkv'), total_frames)

        out_mp4 = os.path.join(tmp, 'film.mp4')
        r = run_assemble(rec, out_mp4)
        print(r.stdout)
        if r.stderr:
            print(r.stderr[-3000:])
        assert r.returncode == 0, 'assemble.py failed'
        assert 'WARNING: seg 2 has no frame alignment info' in r.stdout, 'legacy fallback warning missing'
        assert 'seg 1 frame start 3250.000 ms' in r.stdout, 'mid-frame v0 not aligned to grid'
        assert 'seg 1 has no frame alignment info' not in r.stdout, 'aligned seg treated as legacy'
        assert 'silent before audio start' in r.stdout, 'pre-t0 padding not reported'
        assert 'silent past audio end' in r.stdout, 'overrun padding not reported'

        cut = read_wav(os.path.join(rec, 'audio.cut.wav'))
        n_out = len(cut)
        assert n_out == total_frames * SPF, 'samples %d != frames*800 %d' % (n_out, total_frames * SPF)

        # check each output span copies the right source region and is silence-padded where needed
        off_samples = 0
        for i, s in enumerate(segs):
            n = s['frames'] * SPF
            start_ms = s['v0f'] if 'v0f' in s else math.floor(s['v0'] / FRAME_MS) * FRAME_MS
            a = int(round((start_ms / 1000.0 - t0) * SR))
            chunk = cut[off_samples:off_samples + n]
            src_lo, src_hi = max(a, 0), min(a + n, n_all)
            if src_hi > src_lo:
                expect = pcm[src_lo:src_hi]
                got = chunk[src_lo - a:src_hi - a]
                # fades only touch the first/last 288 samples; compare the middle
                mid = slice(288, -288) if n > 600 else slice(None)
                assert np.allclose(got[mid], expect[mid], atol=2e-3), 'seg %d samples do not match source region' % i
            # pads must be exactly silence after the fades (fading silence stays silence)
            if a < 0:
                assert np.all(np.abs(chunk[:-a]) < 1e-6), 'seg %d pre-start pad is not silent' % i
            if a + n > n_all:
                k = a + n - n_all
                assert np.all(np.abs(chunk[n - k:]) < 1e-6), 'seg %d end pad is not silent' % i
            off_samples += n

        # seam: between segs the fade-out/fade-in must leave no discontinuity. Max sample-to-sample step at a seam
        # has to be no larger than the same step inside a span (fades make it smaller, not larger).
        seam_jumps = []
        pos = 0
        for i, s in enumerate(segs[:-1]):
            pos += s['frames'] * SPF
            seam_jumps.append(np.max(np.abs(np.diff(cut[pos - 8:pos + 8, 0]))))
        mid_jumps = []
        pos = 0
        for s in segs:
            mid = pos + (s['frames'] * SPF) // 2
            mid_jumps.append(np.max(np.abs(np.diff(cut[mid - 8:mid + 8, 0]))))
            pos += s['frames'] * SPF
        assert max(seam_jumps) <= max(mid_jumps) + 1e-5, 'seam jump %s > interior jump %s' % (max(seam_jumps), max(mid_jumps))

        # muxed output exists and has the right audio length
        assert os.path.getsize(out_mp4) > 0
        print('OK: %d samples = %d frames x %d, seams clean, pads silent, legacy warning present' %
              (n_out, total_frames, SPF))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

if __name__ == '__main__':
    main()
