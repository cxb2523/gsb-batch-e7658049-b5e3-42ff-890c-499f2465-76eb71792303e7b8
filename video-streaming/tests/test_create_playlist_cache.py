"""Acceptance tests for wiring the JIT CMAF copy cache into
CreatePlaylistMixin.initial_protocol.

Covers the required acceptance scenarios:

* A1: concurrent requests for the same cache key trigger exactly one real
  packaging build and every caller receives a complete manifest;
* A2: a packaging error falls back to the original ffmpeg_streaming path and
  no temporary/staging directory remains under the cache root (the
  real-FFmpeg class additionally proves the fallback command produces a
  playable, valid playlist);
* A3: a changed source digest (or profile/config version) misses the cache and
  creates an independent immutable directory while the old entry survives;
* A4: non-clear DRM and an invalid segment duration are rejected by the cache
  and transparently use the legacy path.

The core scenarios use an injected deterministic packager and therefore run
without FFmpeg/FFprobe. The ``RealFfmpegPlaylistCacheTests`` class exercises
the real ``ffmpeg_copy_command``/legacy command and skips when no FFmpeg is
available.
"""

from __future__ import annotations

import concurrent.futures
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
from pathlib import Path

# ---------------------------------------------------------------------------
# Cross-platform import shims. The production runtime is Linux, but these
# tests are also executed on Windows verification hosts where the stdlib
# ``resource`` module is absent and the S3/Redis clients need reachable-ish
# endpoint configuration at class-definition time.
# ---------------------------------------------------------------------------
try:  # pragma: no cover - platform bootstrap
    import resource  # noqa: F401
except ImportError:  # pragma: no cover - Windows hosts
    _resource_shim = types.ModuleType("resource")
    _resource_shim.RUSAGE_CHILDREN = 0

    class _RUsage:
        ru_utime = 0.0
        ru_stime = 0.0
        ru_maxrss = 0

    _resource_shim.getrusage = lambda who: _RUsage()
    sys.modules["resource"] = _resource_shim

for _key, _value in {
    "S3_ENDPOINT_URL": "http://127.0.0.1:9000",
    "S3_ACCESS_KEY_ID": "test",
    "S3_SECRET_ACCESS_KEY": "test",
    "S3_REGION_NAME": "us-east-1",
    "REDIS_URL": "redis://127.0.0.1:6379/0",
    "CELERY_BROKER_URL": "memory://",
    "CELERY_RESULT_BACKEND": "redis://127.0.0.1:6379/0",
}.items():
    os.environ.setdefault(_key, _value)

from ffmpeg_streaming._command_builder import command_builder  # noqa: E402
from ffmpeg_streaming._media import DASH as DashProtocol  # noqa: E402
from ffmpeg_streaming._media import HLS as HlsProtocol  # noqa: E402

from video_streaming.ffmpeg import playlist_cache  # noqa: E402
from video_streaming.ffmpeg.jit_packaging import (  # noqa: E402
    validate_package_files,
)
from video_streaming.ffmpeg.package_validation import validate_package  # noqa: E402
from video_streaming.ffmpeg.tasks.mixins.create_playlist import (  # noqa: E402
    CreatePlaylistMixin,
)


HLS_MEDIA_PLAYLIST = (
    "#EXTM3U\n"
    "#EXT-X-VERSION:7\n"
    "#EXT-X-TARGETDURATION:3\n"
    "#EXT-X-PLAYLIST-TYPE:VOD\n"
    '#EXT-X-MAP:URI="init.mp4"\n'
    "#EXTINF:3.000000,\n"
    "segment_00000.m4s\n"
    "#EXT-X-ENDLIST\n"
)

DASH_MPD = (
    '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" '
    'mediaPresentationDuration="PT3S">'
    "<Period>"
    '<AdaptationSet id="0" contentType="video" segmentAlignment="true">'
    '<SegmentTemplate timescale="12288" '
    'initialization="init-0.m4s" media="chunk-0-$Number%05d$.m4s">'
    "<SegmentTimeline><S d=\"36864\" r=\"0\"/></SegmentTimeline>"
    "</SegmentTemplate>"
    '<Representation id="0" bandwidth="200000" width="320" height="180" '
    'codecs="avc1.64000c"/>'
    "</AdaptationSet>"
    "</Period></MPD>"
)


def write_fake_package(staging: Path, protocol: str) -> None:
    """Write a minimal but validator-complete copy-package into staging."""
    if protocol == "hls":
        (staging / "init.mp4").write_bytes(b"fake-init-bytes")
        (staging / "segment_00000.m4s").write_bytes(b"fake-segment-bytes")
        (staging / "master.m3u8").write_text(HLS_MEDIA_PLAYLIST, encoding="utf-8")
    else:
        (staging / "init-0.m4s").write_bytes(b"fake-dash-init")
        (staging / "chunk-0-00001.m4s").write_bytes(b"fake-dash-segment")
        (staging / "manifest.mpd").write_text(DASH_MPD, encoding="utf-8")


def make_packager(calls, calls_lock, *, delay=0.0, failure=None,
                  entered=None, release=None):
    """Build a deterministic packager callable with optional race barriers."""

    def packager(input_path, staging, protocol, segment_seconds,
                 drm_profile, timeout_seconds):
        with calls_lock:
            calls.append(
                {
                    "protocol": protocol,
                    "segment": segment_seconds,
                    "drm": drm_profile,
                    "staging": str(staging),
                }
            )
        if entered is not None:
            entered.set()
        if release is not None:
            if not release.wait(10):
                raise RuntimeError("test packager release timed out")
        if delay:
            time.sleep(delay)
        if failure is not None:
            # Leave a half-written artifact to prove cache cleanup.
            (Path(staging) / "partial.m4s").write_bytes(b"partial")
            raise failure
        write_fake_package(Path(staging), protocol)

    return packager


def find_ffmpeg() -> "str | None":
    candidates = []
    env_bin = os.environ.get("FFMPEG_BIN_PATH")
    if env_bin:
        candidates.append(env_bin)
    which = shutil.which("ffmpeg")
    if which:
        candidates.append(which)
    try:  # the imageio-ffmpeg wheel ships a full static ffmpeg on this host
        import imageio_ffmpeg

        candidates.append(imageio_ffmpeg.get_ffmpeg_exe())
    except Exception:
        pass
    for candidate in candidates:
        try:
            if candidate and Path(candidate).is_file():
                return str(candidate)
        except OSError:
            continue
    return None


class PlaylistCacheIntegrationTests(unittest.TestCase):
    """Four required acceptance scenarios plus sequential hit/materialize."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="playlist-cache-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.cache_root = self.root / "jit-cache"
        self.source = self.root / "source.mp4"
        self.source.write_bytes(b"already-encoded-h264-aac-source-" * 256)
        self.mixin = CreatePlaylistMixin.__new__(CreatePlaylistMixin)

        def _retry(exc=None, **kwargs):
            # The real Celery task retries; in the stub we surface the
            # underlying failure instead of raising AttributeError.
            if exc is not None:
                raise exc
            raise RuntimeError("mixin.retry was called")

        self.mixin.retry = _retry
        self._gateway = None
        # Ensure the process-wide gateway never leaks into other modules.
        self.addCleanup(playlist_cache.reset_playlist_copy_gateway, None)

    def install_gateway(self, packager=None, *, compatibility=None,
                        enabled=True):
        self._gateway = playlist_cache.PlaylistCopyCacheGateway(
            root=self.cache_root,
            packager=packager if packager is not None else (
                lambda *args, **kwargs: write_fake_package(
                    Path(args[1]), args[2]
                )
            ),
            compatibility_probe=compatibility or (
                lambda path: playlist_cache.MediaCompatibility(
                    compatible=True,
                    width=320,
                    height=180,
                    video_codec="h264",
                    audio_codec="aac",
                    video_bandwidth=200000,
                )
            ),
            enabled=enabled,
        )
        playlist_cache.reset_playlist_copy_gateway(self._gateway)
        return self._gateway

    def call_mixin(self, source=None, **kwargs):
        kwargs.setdefault("encode_format", "h264")
        kwargs.setdefault("quality_names", ["360p"])
        kwargs.setdefault("custom_qualities", [])
        kwargs.setdefault("asset_id", "asset-1")
        kwargs.setdefault("asset_version", "v1")
        return self.mixin.initial_protocol(
            str(source or self.source),
            output_id="output-1",
            request_id="request-1",
            **kwargs,
        )

    def cache_directories(self):
        if not self.cache_root.exists():
            return []
        return [p for p in self.cache_root.iterdir() if p.is_dir()]

    def tmp_residue(self):
        if not self.cache_root.exists():
            return []
        return [
            p.name
            for p in self.cache_root.iterdir()
            if ".tmp-" in p.name or p.name.startswith("tmp")
        ]

    # -- A1 -----------------------------------------------------------------
    def test_concurrent_same_key_packages_once_and_all_get_complete_manifest(self):
        calls = []
        calls_lock = threading.Lock()
        entered = threading.Event()
        release = threading.Event()
        self.addCleanup(release.set)
        packager = make_packager(
            calls, calls_lock, entered=entered, release=release
        )
        self.install_gateway(packager=packager)

        errors = []
        protocols = []
        protocols_lock = threading.Lock()

        def worker():
            try:
                protocol = self.call_mixin(is_hls=True, fragmented=True)
                with protocols_lock:
                    protocols.append(protocol)
            except Exception as exc:  # noqa: BLE001 - reported below
                with protocols_lock:
                    errors.append(exc)

        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            futures = [pool.submit(worker) for _ in range(8)]
            self.assertTrue(entered.wait(5), "the single build never started")
            # Give the other workers time to block on the per-key lock.
            time.sleep(0.3)
            release.set()
            for future in futures:
                future.result(timeout=30)

        self.assertEqual(errors, [])
        self.assertEqual(len(calls), 1, "same key must be packaged only once")
        self.assertEqual(calls[0]["protocol"], "hls")
        self.assertEqual(calls[0]["segment"], 4)
        self.assertEqual(calls[0]["drm"], "clear")
        self.assertEqual(len(protocols), 8)

        outcomes = [p.jit_cache_package for p in protocols]
        self.assertTrue(all(outcome is not None for outcome in outcomes))
        directories = {outcome.directory for outcome in outcomes}
        self.assertEqual(len(directories), 1, "all callers share one entry")

        misses = sum(1 for outcome in outcomes if not outcome.cache_hit)
        hits = sum(1 for outcome in outcomes if outcome.cache_hit)
        self.assertEqual((misses, hits), (1, 7))

        for outcome in outcomes:
            self.assertTrue(outcome.manifest.is_file())
            self.assertGreater(outcome.manifest.stat().st_size, 0)
            # The returned manifest is a complete, reference-closed package.
            validate_package_files(outcome.directory, outcome.manifest)
            report = validate_package(
                directory=str(outcome.directory),
                manifest_path=str(outcome.manifest),
                package_type="hls",
                expected_renditions=None,
                ffprobe_bin_path=None,
            )
            report.require_valid()
            self.assertGreaterEqual(report.segments, 1)
            # The returned object still exposes the legacy protocol contract.
            protocol = next(
                p for p in protocols if p.jit_cache_package is outcome
            )
            self.assertEqual(len(list(protocol.reps)), 1)
            self.assertTrue(hasattr(protocol, "output"))
            self.assertIn("hls", command_builder("ffmpeg", protocol))

        self.assertEqual(self.tmp_residue(), [])

    # -- A5 -----------------------------------------------------------------
    def test_sequential_same_key_second_call_is_cache_hit(self):
        calls = []
        calls_lock = threading.Lock()
        self.install_gateway(packager=make_packager(calls, calls_lock))

        first = self.call_mixin(is_hls=True)
        second = self.call_mixin(is_hls=True)

        self.assertFalse(first.jit_cache_package.cache_hit)
        self.assertTrue(second.jit_cache_package.cache_hit)
        self.assertEqual(len(calls), 1)
        self.assertEqual(
            first.jit_cache_package.directory,
            second.jit_cache_package.directory,
        )
        self.assertEqual(
            first.jit_cache_package.manifest.read_bytes(),
            second.jit_cache_package.manifest.read_bytes(),
        )

    def test_dash_sequential_hit_and_materialization_keeps_manifest_contract(self):
        calls = []
        calls_lock = threading.Lock()
        self.install_gateway(packager=make_packager(calls, calls_lock))

        protocol = self.call_mixin(
            is_hls=False, quality_names=["360p"], custom_qualities=[]
        )
        outcome = protocol.jit_cache_package
        self.assertIsNotNone(outcome)
        self.assertEqual(outcome.protocol, "dash")
        self.assertTrue(outcome.manifest.is_file())
        validate_package_files(outcome.directory, outcome.manifest)

        second = self.call_mixin(
            is_hls=False, quality_names=["360p"], custom_qualities=[]
        )
        self.assertTrue(second.jit_cache_package.cache_hit)
        self.assertEqual(len(calls), 1)

        # The task materializes the immutable entry into its attempt dir and
        # publishes the root under the request-derived manifest filename.
        attempt_dir = self.root / "attempt-output"
        target_manifest = attempt_dir / "job-output.mpd"
        renditions = playlist_cache.materialize_cached_package(
            outcome,
            directory=attempt_dir,
            output_path=target_manifest,
        )
        self.assertEqual(renditions, [])
        report = validate_package(
            directory=str(attempt_dir),
            manifest_path=str(target_manifest),
            package_type="dash",
            expected_renditions=None,
            ffprobe_bin_path=None,
        )
        report.require_valid()
        self.assertIn("0", report.actual_renditions)
        self.assertTrue((attempt_dir / "init-0.m4s").is_file())
        self.assertTrue((attempt_dir / "chunk-0-00001.m4s").is_file())

    def test_hls_materialization_renames_root_and_preserves_variant(self):
        self.install_gateway()
        protocol = self.call_mixin(is_hls=True)
        outcome = protocol.jit_cache_package

        attempt_dir = self.root / "hls-attempt"
        target_manifest = attempt_dir / "job-output.m3u8"
        renditions = playlist_cache.materialize_cached_package(
            outcome,
            directory=attempt_dir,
            output_path=target_manifest,
        )
        self.assertEqual(renditions, ["video_180p.m3u8"])
        # Root is published under the requested name; the wrapped master
        # still references the preserved child rendition.
        self.assertTrue(target_manifest.is_file())
        self.assertIn(
            "video_180p.m3u8",
            target_manifest.read_text(encoding="utf-8"),
        )
        self.assertTrue((attempt_dir / "video_180p.m3u8").is_file())
        report = validate_package(
            directory=str(attempt_dir),
            manifest_path=str(target_manifest),
            package_type="hls",
            expected_renditions=["video_180p.m3u8"],
            ffprobe_bin_path=None,
        )
        report.require_valid()

    # -- A2 -----------------------------------------------------------------
    def test_packaging_error_falls_back_to_legacy_and_leaves_no_temp_dir(self):
        calls = []
        calls_lock = threading.Lock()
        failure = RuntimeError("simulated packaging failure")
        packager = make_packager(
            calls, calls_lock, failure=failure
        )
        self.install_gateway(packager=packager)

        protocol = self.call_mixin(is_hls=True, fragmented=True)

        # The legacy ffmpeg_streaming protocol is returned unchanged and is
        # still fully usable by the task's existing call sequence.
        self.assertIsNone(protocol.jit_cache_package)
        self.assertIsInstance(protocol, HlsProtocol)
        self.assertEqual(len(list(protocol.reps)), 1)
        command = command_builder("ffmpeg", protocol)
        self.assertIn("libx264", command)

        # Exactly one real build attempt happened; it failed and no partial
        # directory or staging temp remains under the cache root.
        self.assertEqual(len(calls), 1)
        self.assertEqual(self.cache_directories(), [])
        self.assertEqual(self.tmp_residue(), [])
        leftovers = [
            p.name for p in self.cache_root.iterdir()
            if p.is_dir() or ".tmp-" in p.name
        ] if self.cache_root.exists() else []
        self.assertEqual(leftovers, [])

    def test_cache_gateway_disabled_always_falls_back(self):
        self.install_gateway(enabled=False)
        protocol = self.call_mixin(is_hls=True)
        self.assertIsNone(protocol.jit_cache_package)
        # The gateway constructor may create the empty root, but no key
        # entries or staging directories may be published.
        self.assertEqual(self.cache_directories(), [])
        self.assertEqual(self.tmp_residue(), [])

    # -- A3 -----------------------------------------------------------------
    def test_source_digest_change_creates_independent_directory(self):
        calls = []
        calls_lock = threading.Lock()
        self.install_gateway(packager=make_packager(calls, calls_lock))

        first = self.call_mixin(is_hls=True)
        first_outcome = first.jit_cache_package
        self.assertFalse(first_outcome.cache_hit)
        first_dir = first_outcome.directory

        changed_source = self.root / "source-changed.mp4"
        changed_source.write_bytes(b"completely-different-source-bytes-" * 256)
        second = self.call_mixin(source=changed_source, is_hls=True)
        second_outcome = second.jit_cache_package

        self.assertFalse(second_outcome.cache_hit)
        self.assertNotEqual(first_outcome.source_sha256,
                            second_outcome.source_sha256)
        self.assertNotEqual(first_dir, second_outcome.directory)
        self.assertTrue(first_dir.is_dir())
        self.assertTrue(second_outcome.directory.is_dir())
        self.assertEqual(len(calls), 2)

        # The old immutable entry is still served for the original digest.
        third = self.call_mixin(is_hls=True)
        self.assertTrue(third.jit_cache_package.cache_hit)
        self.assertEqual(third.jit_cache_package.directory, first_dir)
        self.assertEqual(len(calls), 2)

        directories = sorted(p.name for p in self.cache_directories())
        self.assertEqual(len(directories), 2)
        self.assertEqual(self.tmp_residue(), [])

    def test_profile_version_change_creates_independent_entry(self):
        calls = []
        calls_lock = threading.Lock()
        self.install_gateway(packager=make_packager(calls, calls_lock))

        v1 = self.call_mixin(
            is_hls=True, quality_names=["360p"], custom_qualities=[]
        ).jit_cache_package
        v2 = self.call_mixin(
            is_hls=True,
            quality_names=None,
            custom_qualities=[
                {"size": [640, 360], "bitrate": [276480, 128000]}
            ],
        ).jit_cache_package
        self.assertNotEqual(v1.profile_version, v2.profile_version)
        self.assertNotEqual(v1.directory, v2.directory)
        self.assertTrue(v1.directory.exists())
        self.assertTrue(v2.directory.exists())

    # -- A4 -----------------------------------------------------------------
    def test_non_clear_drm_is_rejected_and_uses_legacy_path(self):
        calls = []
        calls_lock = threading.Lock()
        packager = make_packager(calls, calls_lock)
        self.install_gateway(packager=packager)

        protocol = self.call_mixin(is_hls=True, drm_profile="cbcs")

        self.assertIsNone(protocol.jit_cache_package)
        self.assertIsInstance(protocol, HlsProtocol)
        self.assertEqual(calls, [])  # rejected before any packaging
        self.assertEqual(self.cache_directories(), [])
        self.assertEqual(self.tmp_residue(), [])

    def test_invalid_segment_duration_is_rejected_and_uses_legacy_path(self):
        calls = []
        calls_lock = threading.Lock()
        packager = make_packager(calls, calls_lock)
        self.install_gateway(packager=packager)

        for bad_duration in (0, -1):
            protocol = self.call_mixin(
                is_hls=False, segment_duration_seconds=bad_duration
            )
            self.assertIsNone(protocol.jit_cache_package,
                              msg="duration={}".format(bad_duration))
            self.assertIsInstance(protocol, DashProtocol)
        self.assertEqual(calls, [])
        self.assertEqual(self.cache_directories(), [])
        self.assertEqual(self.tmp_residue(), [])

    def test_gateway_directly_rejects_unsupported_parameters(self):
        gateway = self.install_gateway()
        with self.assertRaises(ValueError):
            playlist_cache.normalize_drm_profile("cbcs")
        with self.assertRaises(ValueError):
            playlist_cache.normalize_segment_seconds(0)
        with self.assertRaises(ValueError):
            playlist_cache.normalize_segment_seconds("four")
        self.assertEqual(
            gateway.try_get_package(
                input_path=str(self.source), is_hls=True,
                drm_profile="cbcs",
            ),
            None,
        )
        self.assertEqual(
            gateway.try_get_package(
                input_path=str(self.source), is_hls=True,
                segment_duration_seconds=0,
            ),
            None,
        )


@unittest.skipUnless(
    find_ffmpeg() is not None,
    "FFmpeg is required for the real copy/legacy packaging acceptance tests",
)
class RealFfmpegPlaylistCacheTests(unittest.TestCase):
    """End-to-end media checks using the real FFmpeg binary."""

    @classmethod
    def setUpClass(cls):
        cls.ffmpeg = find_ffmpeg()
        cls.temp = tempfile.TemporaryDirectory(prefix="playlist-real-ff-")
        cls.root = Path(cls.temp.name)
        cls.source = cls.root / "encoded-source.mp4"
        subprocess.run(
            [
                cls.ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
                "-f", "lavfi", "-i",
                "testsrc2=size=320x180:rate=24:duration=3",
                "-f", "lavfi", "-i",
                "sine=frequency=440:sample_rate=44100:duration=3",
                "-c:v", "libx264", "-preset", "ultrafast",
                "-pix_fmt", "yuv420p", "-c:a", "aac",
                "-shortest", "-movflags", "+faststart",
                str(cls.source),
            ],
            check=True, capture_output=True, text=True, timeout=180,
        )

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    def setUp(self):
        self.mixin = CreatePlaylistMixin.__new__(CreatePlaylistMixin)
        self.cache_root = self.root / ("cache-" + self._testMethodName)
        self.addCleanup(playlist_cache.reset_playlist_copy_gateway, None)

    def _install_real_gateway(self):
        # Point ffprobe at a missing path so the probe uses the bounded
        # ffmpeg-stderr codec parser; on CI a real ffprobe is also accepted.
        gateway = playlist_cache.PlaylistCopyCacheGateway(
            root=self.cache_root,
            ffmpeg_bin=self.ffmpeg,
            ffprobe_bin=str(self.root / "no-such-ffprobe.exe"),
        )
        playlist_cache.reset_playlist_copy_gateway(gateway)
        return gateway

    def test_real_copy_package_hits_cache_and_materializes_valid_hls(self):
        self._install_real_gateway()

        def call():
            return self.mixin.initial_protocol(
                str(self.source), "output-1", "request-1", "h264",
                is_hls=True, fragmented=True,
                quality_names=["360p"], custom_qualities=[],
                asset_id="real-asset", asset_version="v1",
            )

        first = call().jit_cache_package
        self.assertIsNotNone(first)
        self.assertFalse(first.cache_hit)
        self.assertTrue(list(first.directory.glob("*.m4s")))
        validate_package_files(first.directory, first.manifest)

        second = call().jit_cache_package
        self.assertTrue(second.cache_hit)
        self.assertEqual(second.directory, first.directory)

        attempt = self.root / "attempt-hls"
        target = attempt / "real-output.m3u8"
        renditions = playlist_cache.materialize_cached_package(
            second, directory=attempt, output_path=target
        )
        report = validate_package(
            directory=str(attempt),
            manifest_path=str(target),
            package_type="hls",
            expected_renditions=renditions,
            ffprobe_bin_path=None,
        )
        report.require_valid()
        self.assertGreaterEqual(report.segments, 1)

    def test_real_copy_package_produces_valid_dash(self):
        self._install_real_gateway()
        protocol = self.mixin.initial_protocol(
            str(self.source), "output-2", "request-2", "h264",
            is_hls=False, quality_names=["360p"], custom_qualities=[],
            asset_id="real-asset", asset_version="v1",
        )
        outcome = protocol.jit_cache_package
        self.assertIsNotNone(outcome)
        self.assertEqual(outcome.protocol, "dash")
        validate_package_files(outcome.directory, outcome.manifest)

        attempt = self.root / "attempt-dash"
        target = attempt / "real-output.mpd"
        playlist_cache.materialize_cached_package(
            outcome, directory=attempt, output_path=target
        )
        report = validate_package(
            directory=str(attempt),
            manifest_path=str(target),
            package_type="dash",
            expected_renditions=None,
            ffprobe_bin_path=None,
        )
        report.require_valid()

    def test_failed_cache_then_legacy_ffmpeg_streaming_produces_playlist(self):
        # A cache packager that always fails forces the legacy protocol path.
        calls = []
        lock = threading.Lock()

        def failing_packager(*args, **kwargs):
            with lock:
                calls.append(1)
            raise RuntimeError("simulated copy packaging outage")

        failing_gateway = playlist_cache.PlaylistCopyCacheGateway(
            root=self.cache_root,
            packager=failing_packager,
            compatibility_probe=lambda path: playlist_cache.MediaCompatibility(
                True, 320, 180, "h264", "aac"
            ),
        )
        playlist_cache.reset_playlist_copy_gateway(failing_gateway)

        out_dir = self.root / "legacy-attempt"
        out_dir.mkdir(parents=True, exist_ok=True)
        manifest_path = out_dir / "legacy-output.m3u8"

        protocol = self.mixin.initial_protocol(
            str(self.source), "output-3", "request-3", "h264",
            video_codec="libx264", audio_codec="aac",
            is_hls=True, fragmented=True,
            quality_names=["144p"], custom_qualities=[],
        )
        self.assertIsNone(protocol.jit_cache_package)
        self.assertEqual(len(calls), 1)
        self.assertEqual([p for p in self.cache_root.iterdir() if p.is_dir()], [])

        # Mirror the production task's legacy execution sequence.
        protocol.output(str(manifest_path), run_command=False)
        command = shlex.split(command_builder(self.ffmpeg, protocol))
        completed = subprocess.run(
            command,
            cwd=str(out_dir),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=240,
        )
        self.assertEqual(
            completed.returncode,
            0,
            msg="legacy ffmpeg failed:\n" + completed.stderr[-2000:],
        )

        expected_rendition = "legacy-output_144p.m3u8"
        self.assertTrue((out_dir / expected_rendition).is_file())
        self.assertTrue(manifest_path.is_file())
        report = validate_package(
            directory=str(out_dir),
            manifest_path=str(manifest_path),
            package_type="hls",
            expected_renditions=[expected_rendition],
            ffprobe_bin_path=None,
        )
        report.require_valid()
        self.assertGreaterEqual(report.segments, 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
