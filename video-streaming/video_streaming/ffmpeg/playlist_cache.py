"""Production wiring for the immutable JIT CMAF copy-package cache.

``CreatePlaylistMixin.initial_protocol`` consults :class:`PlaylistCopyCacheGateway`
before building the conventional ``ffmpeg_streaming`` encode protocol. The
cache path only ever performs stream-copy packaging (``ffmpeg_copy_command``
with ``-c copy``) of an input that is already encoded in a player-compatible
codec. It never invokes an encoder.

Every condition that makes the shortcut unsafe or unavailable is reported as
``None`` so the caller transparently builds and runs the original
``ffmpeg_streaming`` path:

* caching disabled or the protocol is not ``hls``/``dash``;
* non-clear DRM or an invalid segment duration;
* missing/empty/unreadable source or a non-copy-compatible codec;
* source digest/profile/identity construction failures;
* the copy packager raising, timing out, or producing a package that fails
  structural/publication validation.

The cache primitive itself serializes concurrent fills per key with an
advisory lock and publishes by atomic rename, so a key is packaged once and
waiters receive the complete published entry.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Optional, Sequence, Tuple, Union

from video_streaming import settings
from video_streaming.ffmpeg import jit_packaging
from video_streaming.ffmpeg.jit_packaging import (
    AtomicPackageCache,
    PackageIdentity,
    PackageResult,
)

logger = logging.getLogger(__name__)

# Bump when the copy-packaging layout/recipe changes in a way that must not
# reuse entries produced by an older integration. The quality/encoding
# configuration fingerprint is embedded in ``profile_version`` as well.
PROFILE_SCHEMA_VERSION = "playlist-copy-profile-v1"

DEFAULT_SEGMENT_SECONDS = 4
DEFAULT_COPY_TIMEOUT_SECONDS = 300
DEFAULT_LOCK_TIMEOUT_SECONDS = 120.0

# Codecs that can be stream-copied into the fMP4/CMAF containers emitted by
# ffmpeg_copy_command. Anything else (e.g. MPEG-2 video, WMV) must go through
# the conventional re-encode path.
COPY_COMPATIBLE_VIDEO_CODECS = frozenset(
    {"h264", "hevc", "vp9", "av1"}
)
COPY_COMPATIBLE_AUDIO_CODECS = frozenset(
    {"aac", "ac3", "eac3", "opus", "mp3", "flac"}
)

_PATH_LIKE = Union[str, os.PathLike]


@dataclass(frozen=True)
class MediaCompatibility:
    """Result of probing whether a source can be stream-copied."""

    compatible: bool
    width: Optional[int] = None
    height: Optional[int] = None
    video_codec: Optional[str] = None
    audio_codec: Optional[str] = None
    video_bandwidth: Optional[int] = None


@dataclass(frozen=True)
class CachedPlaylistPackage:
    """A published cache entry plus the metadata the task needs."""

    directory: Path
    manifest: Path
    protocol: str
    identity: PackageIdentity
    cache_hit: bool
    source_sha256: str
    profile_version: str
    segment_duration_seconds: int
    variant_relative_names: Tuple[str, ...] = ()
    width: Optional[int] = None
    height: Optional[int] = None
    video_codec: Optional[str] = None
    audio_codec: Optional[str] = None
    build_seconds: float = 0.0


def sha256_file(path: _PATH_LIKE, chunk_size: int = 1024 * 1024) -> str:
    """Return the hex SHA-256 digest of a file's bytes."""
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        while True:
            chunk = handle.read(chunk_size)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def resolve_protocol_name(is_hls: Optional[bool]) -> str:
    """Map the task's ``is_hls`` flag to the cache protocol identifier."""
    return "hls" if bool(is_hls) else "dash"


def normalize_drm_profile(drm_profile: Optional[str]) -> str:
    """Only the clear (unencrypted) copy path is implemented."""
    value = str(drm_profile if drm_profile is not None else "clear").strip().lower()
    if value in ("", "clear", "none", "unencrypted"):
        return "clear"
    raise ValueError(
        "JIT copy cache only supports clear DRM, got profile={!r}".format(
            drm_profile
        )
    )


def normalize_segment_seconds(
    segment_duration_seconds: Optional[int],
    default: Optional[int] = None,
) -> int:
    """Validate the segment duration (positive integer; bool rejected)."""
    if segment_duration_seconds is None:
        segment_duration_seconds = (
            default
            if default is not None
            else getattr(
                settings,
                "JIT_PLAYLIST_SEGMENT_SECONDS",
                DEFAULT_SEGMENT_SECONDS,
            )
        )
    if isinstance(segment_duration_seconds, bool) or not isinstance(
        segment_duration_seconds, int
    ):
        raise ValueError("segment_duration_seconds must be a positive integer")
    if segment_duration_seconds < 1:
        raise ValueError("segment_duration_seconds must be a positive integer")
    return int(segment_duration_seconds)


def build_profile_version(
    encode_format: Optional[str],
    video_codec: Optional[str],
    audio_codec: Optional[str],
    fragmented: Optional[bool],
    quality_names: Optional[Sequence[str]],
    custom_qualities: Optional[Sequence[dict]],
) -> str:
    """Stable version string covering the quality/encoding configuration.

    The fingerprint is part of :class:`PackageIdentity`, so a change in the
    requested codec/profile/quality ladder produces a new immutable entry
    instead of overwriting an older one.
    """
    normalized_custom = []
    for quality in custom_qualities or []:
        if not isinstance(quality, dict):
            continue
        normalized_custom.append(
            {
                "size": list(quality.get("size") or []),
                "bitrate": list(quality.get("bitrate") or []),
            }
        )
    payload = {
        "schema": PROFILE_SCHEMA_VERSION,
        "encode_format": str(encode_format or ""),
        "video_codec": video_codec or "",
        "audio_codec": audio_codec or "",
        "fragmented": bool(fragmented),
        "quality_names": sorted(
            str(name) for name in (quality_names or []) if name
        ),
        "custom_qualities": sorted(
            normalized_custom,
            key=lambda item: json.dumps(item, sort_keys=True, separators=(",", ":")),
        ),
    }
    fingerprint = hashlib.sha256(
        json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()[:16]
    return "{}-{}".format(PROFILE_SCHEMA_VERSION, fingerprint)


_FFPROBE_STREAM_RE = re.compile(
    r'"codec_type"\s*:\s*"(?P<type>[^"]+)"[^}]*?"codec_name"\s*:\s*"(?P<codec>[^"]+)"'
)
_FFMPEG_STREAM_RE = re.compile(
    r"Stream #\d+[^\n]*?:\s*(?P<type>Video|Audio):\s*"
    r"(?P<codec>[a-zA-Z0-9_]+)"
)
_VIDEO_SIZE_RE = re.compile(r"\b(\d{2,5})x(\d{2,5})\b")
_BITRATE_RE = re.compile(r"(\d+)\s+kb/s")


def _probe_with_ffprobe(
    input_path: str, ffprobe_bin: str, timeout_seconds: float
) -> Optional[dict]:
    try:
        completed = subprocess.run(
            [
                ffprobe_bin,
                "-v",
                "error",
                "-show_streams",
                "-of",
                "json",
                str(input_path),
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=timeout_seconds,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if completed.returncode != 0:
        return None
    try:
        data = json.loads(completed.stdout.decode("utf-8", errors="replace"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    streams = data.get("streams") if isinstance(data, dict) else None
    if not isinstance(streams, list):
        return None
    video = next(
        (s for s in streams if isinstance(s, dict) and s.get("codec_type") == "video"),
        None,
    )
    audio = next(
        (s for s in streams if isinstance(s, dict) and s.get("codec_type") == "audio"),
        None,
    )
    return {"video": video, "audio": audio}


def _probe_with_ffmpeg_stderr(
    input_path: str, ffmpeg_bin: str, timeout_seconds: float
) -> Optional[dict]:
    try:
        completed = subprocess.run(
            [ffmpeg_bin, "-hide_banner", "-i", str(input_path)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
            errors="replace",
            timeout=timeout_seconds,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    # ffmpeg exits non-zero when no output is specified; the stream listing
    # on stderr is still the useful signal.
    text = completed.stderr or ""
    video = None
    audio = None
    for match in _FFMPEG_STREAM_RE.finditer(text):
        if match.group("type") == "Video" and video is None:
            size_match = _VIDEO_SIZE_RE.search(text[match.end():match.end() + 400])
            bitrate_match = _BITRATE_RE.search(
                text[match.start():match.end() + 400]
            )
            video = {
                "codec_name": match.group("codec"),
                "width": int(size_match.group(1)) if size_match else None,
                "height": int(size_match.group(2)) if size_match else None,
                "bit_rate": (
                    int(bitrate_match.group(1)) * 1000
                    if bitrate_match
                    else None
                ),
            }
        elif match.group("type") == "Audio" and audio is None:
            audio = {"codec_name": match.group("codec")}
    if video is None and audio is None:
        return None
    return {"video": video, "audio": audio}


def probe_media_compatibility(
    input_path: _PATH_LIKE,
    *,
    ffprobe_bin: Optional[str] = None,
    ffmpeg_bin: Optional[str] = None,
    timeout_seconds: float = 20.0,
) -> MediaCompatibility:
    """Probe codecs and decide whether ``-c copy`` into CMAF is valid.

    Any probe failure fails closed (``compatible=False``) so the caller uses
    the conventional encode path rather than publishing a broken package.
    """
    ffprobe_bin = ffprobe_bin or getattr(
        settings, "FFPROBE_BIN_PATH", "ffprobe"
    )
    ffmpeg_bin = ffmpeg_bin or getattr(
        settings, "FFMPEG_BIN_PATH", "ffmpeg"
    )
    probed = _probe_with_ffprobe(str(input_path), ffprobe_bin, timeout_seconds)
    if probed is None:
        probed = _probe_with_ffmpeg_stderr(
            str(input_path), ffmpeg_bin, timeout_seconds
        )
    if probed is None:
        return MediaCompatibility(compatible=False)

    video = probed.get("video") or {}
    audio = probed.get("audio") or {}
    video_codec = str(video.get("codec_name") or "").strip().lower()
    audio_codec = str(audio.get("codec_name") or "").strip().lower()

    def _as_int(value):
        try:
            return int(value) if value is not None else None
        except (TypeError, ValueError):
            return None

    width = _as_int(video.get("width"))
    height = _as_int(video.get("height"))
    bit_rate = _as_int(video.get("bit_rate"))
    compatible = video_codec in COPY_COMPATIBLE_VIDEO_CODECS
    # Audio compatibility is informational: an unsupported audio codec makes
    # the copy muxer fail inside the locked build, which then triggers the
    # fallback and leaves no published entry.
    return MediaCompatibility(
        compatible=compatible,
        width=width if width and width > 0 else None,
        height=height if height and height > 0 else None,
        video_codec=video_codec or None,
        audio_codec=audio_codec or None,
        video_bandwidth=bit_rate,
    )


def wrap_hls_copy_package(
    staging: Path, media: MediaCompatibility
) -> str:
    """Turn ffmpeg's single-media-playlist HLS output into a VOD master.

    ``ffmpeg_copy_command`` writes the media playlist (segments directly) at
    the canonical ``master.m3u8`` name. The production publication gate and
    players expect a master playlist with ``#EXT-X-STREAM-INF`` referencing a
    child rendition, so the media playlist is moved to a stable rendition name
    and a new canonical master is written. All segment/init references stay
    relative to the package root and remain valid.

    Returns the canonical root manifest relative name (``master.m3u8``).
    """
    root_manifest = staging / "master.m3u8"
    text = root_manifest.read_text(encoding="utf-8")
    if "#EXT-X-STREAM-INF:" in text:
        # A future/alternative packager already emitted a master playlist.
        return "master.m3u8"

    variant_name = (
        "video_{}p.m3u8".format(media.height)
        if media.height
        else "rendition.m3u8"
    )
    variant_path = staging / variant_name
    variant_path.write_text(text, encoding="utf-8")
    root_manifest.unlink()

    attributes = ["BANDWIDTH={}".format(media.video_bandwidth or 1_000_000)]
    if media.width and media.height:
        attributes.append(
            "RESOLUTION={}x{}".format(media.width, media.height)
        )
    master = (
        "#EXTM3U\n"
        "#EXT-X-VERSION:7\n"
        "#EXT-X-STREAM-INF:{attributes}\n"
        "{variant}\n"
    ).format(attributes=",".join(attributes), variant=variant_name)
    root_manifest.write_text(master, encoding="utf-8")
    return "master.m3u8"


def run_copy_packager(
    input_path: str,
    staging: Path,
    protocol: str,
    segment_seconds: int,
    drm_profile: str,
    timeout_seconds: int,
    ffmpeg_bin: str,
) -> None:
    """Run the bounded ``ffmpeg_copy_command`` packaging into ``staging``."""
    # The supervised runner provides CPU accounting and process reaping on
    # POSIX workers. On Windows verification hosts os.wait4 is unavailable;
    # use the same argument array with cwd=staging so relative segment names
    # are created inside the staging directory. Resolve the primitives via
    # the module so test patches on jit_packaging take effect.
    if hasattr(os, "wait4"):
        jit_packaging.run_ffmpeg_copy_package(
            ffmpeg_bin,
            input_path,
            staging,
            protocol,
            segment_seconds=segment_seconds,
            timeout_seconds=timeout_seconds,
            drm_profile=drm_profile,
        )
        return

    command = jit_packaging.ffmpeg_copy_command(
        ffmpeg_bin,
        input_path,
        staging,
        protocol,
        segment_seconds=segment_seconds,
        drm_profile=drm_profile,
    )
    try:
        completed = subprocess.run(
            command,
            cwd=str(staging),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
            errors="replace",
            timeout=timeout_seconds,
        )
    except subprocess.TimeoutExpired as exc:
        raise subprocess.TimeoutExpired(
            command, timeout_seconds, output=exc.output, stderr=exc.stderr
        ) from exc
    if completed.returncode != 0:
        tail = (completed.stderr or "")[-1200:]
        raise RuntimeError(
            "copy packaging FFmpeg failed (exit {}): {}".format(
                completed.returncode, tail
            )
        )


def discover_hls_variant_names(directory: Path, manifest: Path) -> Tuple[str, ...]:
    """Return the package-relative child playlist URIs of an HLS master."""
    try:
        lines = manifest.read_text(encoding="utf-8").splitlines()
    except OSError:
        return ()
    variants = []
    pending = False
    for raw in lines[1:]:
        line = raw.strip()
        if line.startswith("#EXT-X-STREAM-INF:"):
            pending = True
            continue
        if line.startswith("#") or not line:
            continue
        if pending:
            variants.append(Path(line).as_posix())
            pending = False
    # Resolve only names that actually live inside the package.
    root = directory.resolve()
    existing = tuple(
        name
        for name in variants
        if (directory / name).is_file()
        and root in (directory / name).resolve().parents
    )
    return existing


def link_or_copy_file(source: Path, destination: Path) -> None:
    """Hard-link a package artifact when possible, copying across devices."""
    destination.parent.mkdir(parents=True, exist_ok=True)
    if destination.exists() or destination.is_symlink():
        destination.unlink()
    try:
        os.link(str(source), str(destination))
    except OSError:
        shutil.copy2(str(source), str(destination))


def materialize_cached_package(
    cached: CachedPlaylistPackage,
    *,
    directory: _PATH_LIKE,
    output_path: _PATH_LIKE,
) -> list:
    """Materialize an immutable cache entry into one Attempt output dir.

    The canonical cache root (``master.m3u8``/``manifest.mpd``) is published
    at ``output_path`` -- the manifest filename derived from the request's
    S3 key -- so the existing validation and upload tasks keep their exact
    path convention. Every referenced child keeps its cache-relative name.
    Hard links avoid duplicating media bytes when cache and attempt directories
    share a filesystem; copies are used across devices.

    Returns the HLS rendition relative names (empty for DASH, whose
    Representation ids are discovered by validation).
    """
    target_dir = Path(directory)
    target_manifest = Path(output_path)
    target_dir.mkdir(parents=True, exist_ok=True)
    target_manifest.parent.mkdir(parents=True, exist_ok=True)

    canonical_root = (
        "master.m3u8" if cached.protocol == "hls" else "manifest.mpd"
    )
    source_root = cached.directory
    for source_file in sorted(source_root.rglob("*")):
        if source_file.is_symlink() or not source_file.is_file():
            continue
        relative = source_file.relative_to(source_root).as_posix()
        if relative == canonical_root:
            continue
        link_or_copy_file(source_file, target_dir / Path(relative))

    cached_root_manifest = source_root / canonical_root
    if not cached_root_manifest.is_file():
        raise RuntimeError(
            "cached package root manifest is missing: {}".format(
                cached_root_manifest
            )
        )
    link_or_copy_file(cached_root_manifest, target_manifest)

    if not target_manifest.is_file() or target_manifest.stat().st_size == 0:
        raise RuntimeError(
            "cached package manifest was not materialized: {}".format(
                target_manifest
            )
        )
    return list(cached.variant_relative_names)


class PlaylistCopyCacheGateway:
    """Facade over :class:`AtomicPackageCache` for the playlist task."""

    def __init__(
        self,
        root: Optional[_PATH_LIKE] = None,
        *,
        cache: Optional[AtomicPackageCache] = None,
        packager: Optional[Callable[..., None]] = None,
        compatibility_probe: Optional[Callable[[str], MediaCompatibility]] = None,
        ffmpeg_bin: Optional[str] = None,
        ffprobe_bin: Optional[str] = None,
        segment_seconds: Optional[int] = None,
        copy_timeout_seconds: Optional[int] = None,
        lock_timeout_seconds: float = DEFAULT_LOCK_TIMEOUT_SECONDS,
        enabled: bool = True,
    ):
        self.root = Path(root) if root is not None else default_cache_root()
        self.cache = cache or AtomicPackageCache(
            self.root, lock_timeout_seconds=lock_timeout_seconds
        )
        self._packager_override = packager
        self._compatibility_probe_override = compatibility_probe
        self.ffmpeg_bin = ffmpeg_bin or getattr(
            settings, "FFMPEG_BIN_PATH", "ffmpeg"
        ) or "ffmpeg"
        self.ffprobe_bin = ffprobe_bin or getattr(
            settings, "FFPROBE_BIN_PATH", "ffprobe"
        ) or "ffprobe"
        self.segment_seconds = segment_seconds
        self.copy_timeout_seconds = (
            copy_timeout_seconds
            if copy_timeout_seconds is not None
            else getattr(
                settings,
                "JIT_PLAYLIST_COPY_TIMEOUT_SECONDS",
                DEFAULT_COPY_TIMEOUT_SECONDS,
            )
        )
        self.enabled = bool(enabled)

    @classmethod
    def from_settings(cls) -> "PlaylistCopyCacheGateway":
        configured_dir = str(
            getattr(settings, "JIT_PLAYLIST_CACHE_DIR", "") or ""
        ).strip()
        return cls(
            root=configured_dir or None,
            ffmpeg_bin=getattr(settings, "FFMPEG_BIN_PATH", "ffmpeg"),
            ffprobe_bin=getattr(settings, "FFPROBE_BIN_PATH", "ffprobe"),
            segment_seconds=getattr(
                settings,
                "JIT_PLAYLIST_SEGMENT_SECONDS",
                DEFAULT_SEGMENT_SECONDS,
            ),
            copy_timeout_seconds=getattr(
                settings,
                "JIT_PLAYLIST_COPY_TIMEOUT_SECONDS",
                DEFAULT_COPY_TIMEOUT_SECONDS,
            ),
            lock_timeout_seconds=float(
                getattr(
                    settings,
                    "JIT_PLAYLIST_CACHE_LOCK_TIMEOUT_SECONDS",
                    DEFAULT_LOCK_TIMEOUT_SECONDS,
                )
            ),
            enabled=bool(getattr(settings, "JIT_PLAYLIST_CACHE_ENABLED", True)),
        )

    def _packager(
        self,
        input_path: str,
        staging: Path,
        protocol: str,
        segment_seconds: int,
        drm_profile: str,
    ) -> None:
        if self._packager_override is not None:
            self._packager_override(
                input_path,
                staging,
                protocol,
                segment_seconds,
                drm_profile,
                self.copy_timeout_seconds,
            )
            return
        run_copy_packager(
            input_path,
            staging,
            protocol,
            segment_seconds,
            drm_profile,
            int(self.copy_timeout_seconds),
            self.ffmpeg_bin,
        )

    def _compatibility(self, input_path: str) -> MediaCompatibility:
        if self._compatibility_probe_override is not None:
            return self._compatibility_probe_override(input_path)
        return probe_media_compatibility(
            input_path,
            ffprobe_bin=self.ffprobe_bin,
            ffmpeg_bin=self.ffmpeg_bin,
        )

    def try_get_package(
        self,
        *,
        input_path: _PATH_LIKE,
        is_hls: Optional[bool],
        encode_format: Optional[str] = None,
        video_codec: Optional[str] = None,
        audio_codec: Optional[str] = None,
        fragmented: Optional[bool] = None,
        quality_names: Optional[Sequence[str]] = None,
        custom_qualities: Optional[Sequence[dict]] = None,
        asset_id: Optional[str] = None,
        asset_version: Optional[str] = None,
        drm_profile: Optional[str] = "clear",
        drm_key_version: Optional[str] = "none",
        segment_duration_seconds: Optional[int] = None,
    ) -> Optional[CachedPlaylistPackage]:
        """Return a complete cached package, or ``None`` for legacy fallback.

        This method never raises for expected shortcut rejection or packaging
        failure; callers can treat ``None`` as "build the conventional
        ffmpeg_streaming protocol".
        """
        if not self.enabled:
            return None

        protocol = resolve_protocol_name(is_hls)
        try:
            segment = normalize_segment_seconds(
                segment_duration_seconds, default=self.segment_seconds
            )
            drm = normalize_drm_profile(drm_profile)
        except (TypeError, ValueError) as exc:
            logger.info("JIT playlist cache rejected request: %s", exc)
            return None

        source = Path(input_path)
        try:
            if not source.is_file() or source.stat().st_size == 0:
                return None
            source_sha = sha256_file(source)
            profile_version = build_profile_version(
                encode_format,
                video_codec,
                audio_codec,
                fragmented,
                quality_names,
                custom_qualities,
            )
            identity = PackageIdentity(
                asset_id=str(asset_id or "video-source"),
                asset_version=str(asset_version or "content-v1"),
                profile_version=profile_version,
                source_sha256=source_sha,
                protocol=protocol,
                packaging_version=PROFILE_SCHEMA_VERSION,
                drm_profile=drm,
                drm_key_version=str(drm_key_version or "none"),
                segment_duration_seconds=segment,
            )
            media = self._compatibility(str(source))
            if not getattr(media, "compatible", False):
                logger.info(
                    "JIT playlist cache skipped: %s is not stream-copyable "
                    "(video_codec=%s)",
                    source,
                    getattr(media, "video_codec", None),
                )
                return None
        except Exception as exc:  # digest/probe/identity construction
            logger.warning("JIT playlist cache identity/probe failed: %s", exc)
            return None

        def build(staging: Path) -> str:
            self._packager(
                str(source), staging, protocol, segment, drm
            )
            if protocol == "hls":
                return wrap_hls_copy_package(staging, media)
            manifest_name = "manifest.mpd"
            if not (staging / manifest_name).is_file():
                raise RuntimeError(
                    "copy packager did not produce {}".format(manifest_name)
                )
            return manifest_name

        def validate(directory: Path, manifest: Path) -> None:
            # The cache already runs validate_package_files() (reference
            # containment and HLS/DASH structural checks). Add the same
            # production publication gate so a cached entry is directly
            # publishable through validate_package/publish_package.
            from video_streaming.ffmpeg.package_validation import (
                validate_package,
            )

            report = validate_package(
                directory=str(directory),
                package_type=protocol,
                expected_renditions=None,
                manifest_path=str(manifest),
                ffprobe_bin_path=None,
            )
            report.require_valid()

        try:
            result: PackageResult = self.cache.get_or_create(
                identity, build, validate
            )
        except Exception as exc:
            # get_or_create removes its staging directory in finally and
            # reclaims abandoned staging dirs under the key lock; nothing is
            # published for a failed build. The caller falls back.
            logger.warning(
                "JIT copy package for key %s failed; falling back to the "
                "conventional ffmpeg_streaming path: %s",
                identity.cache_key()[:12],
                exc,
            )
            return None

        variants = (
            discover_hls_variant_names(result.directory, result.manifest)
            if protocol == "hls"
            else ()
        )
        return CachedPlaylistPackage(
            directory=result.directory,
            manifest=result.manifest,
            protocol=protocol,
            identity=identity,
            cache_hit=result.cache_hit,
            source_sha256=source_sha,
            profile_version=profile_version,
            segment_duration_seconds=segment,
            variant_relative_names=variants,
            width=media.width,
            height=media.height,
            video_codec=media.video_codec,
            audio_codec=media.audio_codec,
            build_seconds=result.build_seconds,
        )


# Process-wide gateway so repeated task requests share one cache root and
# its per-key locks. Tests can replace it via reset_playlist_copy_gateway().
_gateway_lock = threading.Lock()
_gateway: Optional[PlaylistCopyCacheGateway] = None


def get_playlist_copy_gateway() -> PlaylistCopyCacheGateway:
    global _gateway
    if _gateway is None:
        with _gateway_lock:
            if _gateway is None:
                _gateway = PlaylistCopyCacheGateway.from_settings()
    return _gateway


def reset_playlist_copy_gateway(
    gateway: Optional[PlaylistCopyCacheGateway] = None,
) -> None:
    """Replace the process-wide gateway (mainly for tests)."""
    global _gateway
    with _gateway_lock:
        _gateway = gateway


def default_cache_root() -> Path:
    configured = str(getattr(settings, "JIT_PLAYLIST_CACHE_DIR", "") or "").strip()
    if configured:
        return Path(configured)
    processed = str(getattr(settings, "TMP_PROCESSED_DIR", "") or "").strip()
    base = Path(processed) if processed else Path(tempfile.gettempdir())
    return base / "jit-cmaf-cache"
