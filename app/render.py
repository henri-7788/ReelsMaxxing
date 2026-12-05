"""Turns a downloaded Reddit video into an Instagram-ready 9:16 Reel with ffmpeg.

Layout: the original video (fitted or filling, zoomed, freely positioned) on a background
(blurred copy of the video, solid color or gradient), an optional hook text and a small credit
line for the original creator. Everything comes from the account's preset (app/presets.py),
which the web editor lays out by drag and drop. Defaults stay inside Instagram's safe zone
(the app UI covers the top ~220 px and the bottom ~450 px).
The blur and the gradient are computed at quarter resolution to keep the Celeron N2930 fast enough.
"""
import functools
import logging
import math
import re
import subprocess
import threading
from collections.abc import Callable
from pathlib import Path

from . import presets
from .config import settings

log = logging.getLogger(__name__)
W, H = 1080, 1920
_render_lock = threading.Lock()  # one encode at a time on the small CPU


class RenderError(RuntimeError):
    pass


def _color(hex_color: str, alpha: float | None = None) -> str:
    """#RRGGBB -> ffmpeg color syntax, optionally with alpha."""
    c = "0x" + hex_color.lstrip("#").upper()
    return c if alpha is None else f"{c}@{alpha}"


@functools.cache
def drawtext_supports_align() -> bool:
    """text_align (multi-line alignment) exists since ffmpeg 6.1; older builds left-align every line."""
    try:
        out = subprocess.run(["ffmpeg", "-hide_banner", "-h", "filter=drawtext"], capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.SubprocessError):
        return False
    return "text_align" in out


def gradient_line(angle: float, w: int = W, h: int = H) -> tuple[float, float, float, float]:
    """Start and end point of a CSS linear-gradient(<angle>deg) in a w x h box (same geometry as the browser)."""
    a = math.radians(angle)
    dx, dy = math.sin(a), -math.cos(a)
    half = (abs(w * dx) + abs(h * dy)) / 2
    cx, cy = w / 2, h / 2
    return cx - dx * half, cy - dy * half, cx + dx * half, cy + dy * half


def _background(st: dict) -> tuple[list[str], str]:
    """Filter chains for the background and the label of the video branch."""
    mode = st["bg_mode"]
    if mode == "blur":
        return [
            "[0:v]fps=30,split=2[a][b]",
            f"[a]scale={W // 4}:{H // 4}:force_original_aspect_ratio=increase,crop={W // 4}:{H // 4},"
            f"boxblur={st['bg_blur']}:2,scale={W}:{H},setsar=1,eq=brightness={-st['bg_dim']}[bg]",
        ], "[b]"
    if mode == "color":
        return ["[0:v]fps=30[b]", f"color=c={_color(st['bg_color'])}:s={W}x{H}:r=30,format=yuv420p[bg]"], "[b]"
    # Gradient: computed once at quarter size on a padded canvas (gradients wants non-negative
    # end points), cropped, scaled up and then repeated for every frame -> no per-frame cost.
    q, pad = 4, 260
    x0, y0, x1, y1 = (round(v / q) + pad for v in gradient_line(st["bg_angle"]))
    cw, ch = W // q + 2 * pad, H // q + 2 * pad
    return ["[0:v]fps=30[b]",
            f"gradients=s={cw}x{ch}:r=30:c0={_color(st['bg_color'])}:c1={_color(st['bg_color2'])}:"
            f"x0={x0}:y0={y0}:x1={x1}:y1={y1}:n=2:speed=0.00001,trim=end_frame=1,"
            f"crop={W // q}:{H // q}:{pad}:{pad},scale={W}:{H}:flags=bicubic,format=yuv420p,setsar=1,"
            f"loop=loop=-1:size=1:start=0,setpts=N/30/TB[bg]"], "[b]"


def _anchor_x(x: int, align: str) -> str:
    return {"left": f"{x}", "center": f"{x}-text_w/2", "right": f"{x}-text_w"}[align]


def _text_effects(st: dict, prefix: str) -> str:
    out = ""
    if st.get(f"{prefix}_outline"):
        color = st.get(f"{prefix}_outline_color", "#000000")
        out += f":borderw={st[f'{prefix}_outline']}:bordercolor={_color(color)}"
    if st.get(f"{prefix}_shadow"):
        d = st[f"{prefix}_shadow"]
        out += f":shadowx={d}:shadowy={d}:shadowcolor=black@0.6"
    if drawtext_supports_align():
        out += f":text_align={ {'left': 'L', 'center': 'C', 'right': 'R'}[st[f'{prefix}_align']] }"
    return out


def build_filter(hook_file: Path | None, credit_file: Path, vaapi: bool, style: dict | None = None) -> str:
    font = settings.font_file
    st = presets.normalize(style)
    parts, video = _background(st)
    mode = "increase" if st["video_fit"] == "cover" else "decrease"
    z = st["video_zoom"]
    parts.append(f"{video}scale=w={round(W * z)}:h={round(H * z)}:force_original_aspect_ratio={mode}:"
                 f"force_divisible_by=2,setsar=1[fg]")
    parts.append(f"[bg][fg]overlay=x={st['video_x']}-w/2:y={st['video_y']}-h/2:shortest=1[base]")
    texts = []
    if hook_file is not None and st["hook_enabled"]:
        texts.append(f"drawtext=fontfile={font}:textfile={hook_file}:expansion=none:fontsize={st['hook_font_size']}:"
                     f"fontcolor={_color(st['hook_color'])}:line_spacing={st['hook_line_spacing']}:"
                     f"box=1:boxcolor={_color(st['hook_box_color'], st['hook_box_opacity'])}:boxborderw={st['hook_box_padding']}:"
                     f"x={_anchor_x(st['hook_x'], st['hook_align'])}:y={st['hook_top']}" + _text_effects(st, "hook"))
    if st["credit_enabled"]:
        texts.append(f"drawtext=fontfile={font}:textfile={credit_file}:expansion=none:fontsize={st['credit_font_size']}:"
                     f"fontcolor={_color(st['credit_color'], st['credit_opacity'])}:"
                     f"box=1:boxcolor={_color(st['credit_box_color'], st['credit_box_opacity'])}:boxborderw=12:"
                     f"x={_anchor_x(st['credit_x'], st['credit_align'])}:y={st['credit_y']}" + _text_effects(st, "credit"))
    texts.append("format=nv12,hwupload" if vaapi else "format=yuv420p")
    parts.append("[base]" + ",".join(texts) + "[v]")
    return ";".join(parts)


def build_command(video: Path, audio: Path | None, out: Path, hook_file: Path | None,
                  credit_file: Path, encoder: str, max_seconds: int = 90, style: dict | None = None) -> list[str]:
    vaapi = encoder == "vaapi"
    # -progress: key=value blocks on stdout (out_time_us=...) that render() turns into a percentage
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1", "-y"]
    if vaapi:
        cmd += ["-vaapi_device", "/dev/dri/renderD128"]
    cmd += ["-i", str(video)]
    if audio:
        cmd += ["-i", str(audio)]
    else:
        cmd += ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]
    cmd += ["-filter_complex", build_filter(hook_file, credit_file, vaapi, style), "-map", "[v]", "-map", "1:a:0"]
    if audio:
        # apad: Reddit audio is often a few frames shorter than the video; -shortest then ends with the video
        cmd += ["-af", "loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000,apad"]
    if vaapi:
        cmd += ["-c:v", "h264_vaapi", "-qp", "23", "-profile:v", "high"]
    else:
        cmd += ["-c:v", "libx264", "-preset", settings.x264_preset, "-crf", "23", "-profile:v", "high",
                "-level", "4.1", "-maxrate", "8M", "-bufsize", "16M"]
    cmd += ["-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2",
            "-shortest", "-t", str(max_seconds), "-movflags", "+faststart", str(out)]
    return cmd


ProgressFn = Callable[[str, float | None], None]


def media_duration(path: Path) -> float | None:
    """Container duration in seconds (ffprobe), None if unknown."""
    proc = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
                          capture_output=True, text=True)
    try:
        d = float(proc.stdout.strip())
    except ValueError:
        return None
    return d if d > 0 else None


def parse_progress_line(line: str) -> float | None:
    """Seconds already encoded from one `-progress` line (out_time_us / out_time_ms are both microseconds)."""
    key, _, value = line.strip().partition("=")
    if key in ("out_time_us", "out_time_ms"):
        try:
            us = int(value)
        except ValueError:  # "N/A" at the very start
            return None
        return max(0, us) / 1_000_000
    return None


def _run_ffmpeg(cmd: list[str], total: float | None, log_file: Path, on_progress: ProgressFn | None) -> int:
    """Run ffmpeg, report percent from its progress output. stderr goes to a file so the pipe never blocks."""
    with open(log_file, "w", encoding="utf-8", errors="replace") as err:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=err, text=True, bufsize=1)
        last = -1.0
        assert proc.stdout is not None
        for line in proc.stdout:
            if on_progress is None:
                continue
            secs = parse_progress_line(line)
            if secs is not None and total:
                pct = min(99.0, secs / total * 100)  # 100 only once the file is complete
                if pct - last >= 0.5:
                    last = pct
                    on_progress("render", pct)
            elif line.startswith("progress=") and not total:
                on_progress("render", None)
        return proc.wait()


def render(video: Path, audio: Path | None, out: Path, hook: str | None, credit: str,
           work_dir: Path, max_seconds: int = 90, style: dict | None = None,
           on_progress: ProgressFn | None = None) -> Path:
    work_dir.mkdir(parents=True, exist_ok=True)
    hook_file = None
    if hook:
        hook_file = work_dir / "hook.txt"
        hook_file.write_text(hook, encoding="utf-8")
    credit_file = work_dir / "credit.txt"
    credit_file.write_text(credit, encoding="utf-8")
    duration = media_duration(video)
    total = min(duration, max_seconds) if duration else None
    log_file = work_dir / "ffmpeg.log"

    encoders = [settings.encoder] + (["libx264"] if settings.encoder != "libx264" else [])
    last_err = ""
    if not _render_lock.acquire(blocking=False):
        if on_progress:
            on_progress("waiting", None)  # another reel is encoding right now
        _render_lock.acquire()
    try:
        for enc in encoders:
            if on_progress:
                on_progress("render", 0.0 if total else None)
            cmd = build_command(video, audio, out, hook_file, credit_file, enc, max_seconds, style)
            code = _run_ffmpeg(cmd, total, log_file, on_progress)
            if code == 0 and out.exists() and out.stat().st_size > 0:
                if on_progress:
                    on_progress("render", 100.0)
                return out
            last_err = log_file.read_text(encoding="utf-8", errors="replace")[-800:]
            log.warning("Encoder %s fehlgeschlagen: %s", enc, last_err)
    finally:
        _render_lock.release()
    raise RenderError(f"ffmpeg fehlgeschlagen: {last_err}")


SILENCE_DB = -50.0  # peak below this counts as a muted source


def audio_peak_db(path: Path) -> float | None:
    """Peak level of the first audio stream in dB (volumedetect), None if the file has no audio."""
    proc = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", str(path), "-map", "0:a:0",
                           "-af", "volumedetect", "-f", "null", "-"], capture_output=True, text=True)
    m = re.search(r"max_volume:\s*(-?[\d.]+|-inf) dB", proc.stderr)
    if proc.returncode != 0 or not m:
        return None
    return float("-inf") if m.group(1) == "-inf" else float(m.group(1))


def has_audio_stream(path: Path) -> bool:
    proc = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=index",
                           "-of", "csv=p=0", str(path)], capture_output=True, text=True)
    return proc.returncode == 0 and bool(proc.stdout.strip())
