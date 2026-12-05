"""Layout and overlay styles for the renderer ("presets"), global and selectable per account.

All coordinates are in the 1080x1920 output frame. The web editor (web/lib/overlay.ts) mirrors
these fields, limits and defaults so its live preview and drag-and-drop layout match the render.

Elements:
  * background: blurred copy of the video, a solid color or a two-color gradient
  * video: fitted into ("contain") or filling ("cover") the frame, zoomable, centered at video_x/video_y
  * hook (post title): anchored at hook_x / hook_top, aligned left, center or right of that point
  * credit ("Video: u/... · r/..."): anchored at credit_x / credit_y the same way
"""
import json
import re

W, H = 1080, 1920
# Instagram covers roughly the top 220 px and the bottom ~450 px with its UI, the action buttons
# sit on the right edge. Default positions stay inside that safe area, close to the frame edge.
EDGE = 54
TOP_Y = 240
BOTTOM_GAP = 480
CREDIT_LINE = 0.82  # drawtext text_h of the credit line / font size (measured), used to migrate old bottom positions

DEFAULTS: dict = {
    # background
    "bg_mode": "blur",          # blur | color | gradient
    "bg_blur": 8,               # blur radius at quarter resolution
    "bg_dim": 0.08,             # darkening of the blurred background
    "bg_color": "#111111",
    "bg_color2": "#235EE8",
    "bg_angle": 180,            # gradient direction in degrees, CSS convention (180 = top to bottom)
    # video
    "video_fit": "contain",     # contain (whole video visible) | cover (fills the frame, edges cut)
    "video_zoom": 1.0,
    "video_x": 540,             # center of the video in the frame
    "video_y": 960,
    # hook text (post title)
    "hook_enabled": True,
    "hook_font_size": 62,
    "hook_x": 540,
    "hook_top": 250,
    "hook_align": "center",     # left | center | right of hook_x, also aligns the lines
    "hook_max_lines": 3,
    "hook_chars_per_line": 24,
    "hook_line_spacing": 14,
    "hook_color": "#FFFFFF",
    "hook_box_color": "#000000",
    "hook_box_opacity": 0.55,
    "hook_box_padding": 26,
    "hook_outline": 0,
    "hook_outline_color": "#000000",
    "hook_shadow": 0,
    "hook_uppercase": False,
    # credit line
    "credit_enabled": True,
    "credit_font_size": 30,
    "credit_x": EDGE,
    "credit_y": H - BOTTOM_GAP - round(30 * CREDIT_LINE),
    "credit_align": "left",
    "credit_color": "#FFFFFF",
    "credit_opacity": 0.9,
    "credit_box_color": "#000000",
    "credit_box_opacity": 0.4,
    "credit_outline": 0,
    "credit_shadow": 0,
}

# (min, max) per numeric field
LIMITS: dict[str, tuple[float, float]] = {
    "bg_blur": (2, 20),
    "bg_dim": (0.0, 0.6),
    "bg_angle": (0, 359),
    "video_zoom": (0.4, 2.0),
    "video_x": (-540, 1620),
    "video_y": (-960, 2880),
    "hook_font_size": (36, 120),
    "hook_x": (0, W),
    "hook_top": (0, H - 40),
    "hook_max_lines": (1, 6),
    "hook_chars_per_line": (10, 40),
    "hook_line_spacing": (0, 40),
    "hook_box_opacity": (0.0, 1.0),
    "hook_box_padding": (0, 60),
    "hook_outline": (0, 8),
    "hook_shadow": (0, 12),
    "credit_font_size": (20, 60),
    "credit_x": (0, W),
    "credit_y": (0, H - 20),
    "credit_opacity": (0.3, 1.0),
    "credit_box_opacity": (0.0, 1.0),
    "credit_outline": (0, 6),
    "credit_shadow": (0, 8),
}

CHOICES: dict[str, tuple[str, ...]] = {
    "bg_mode": ("blur", "color", "gradient"),
    "video_fit": ("contain", "cover"),
    "hook_align": ("left", "center", "right"),
    "credit_align": ("left", "center", "right"),
}
COLORS = ("bg_color", "bg_color2", "hook_color", "hook_box_color", "hook_outline_color", "credit_color", "credit_box_color")
FLAGS = ("hook_enabled", "credit_enabled", "hook_uppercase")
_HEX = re.compile(r"^#[0-9a-fA-F]{6}$")


def _legacy_credit(raw: dict, out: dict) -> None:
    """Presets from before free positioning stored one of four fixed credit positions."""
    pos = raw.get("credit_position")
    if pos not in ("bottom_left", "bottom_center", "top_left", "top_right") or "credit_x" in raw or "credit_y" in raw:
        return
    bottom_y = H - BOTTOM_GAP - round(out["credit_font_size"] * CREDIT_LINE)
    out["credit_x"], out["credit_y"], out["credit_align"] = {
        "bottom_left": (EDGE, bottom_y, "left"),
        "bottom_center": (W // 2, bottom_y, "center"),
        "top_left": (EDGE, TOP_Y, "left"),
        "top_right": (W - EDGE, TOP_Y, "right"),
    }[pos]


def normalize(raw: dict | None) -> dict:
    """Fill missing fields with defaults and clamp everything into a range the renderer can handle."""
    raw = raw or {}
    out = dict(DEFAULTS)
    for key, (lo, hi) in LIMITS.items():
        if key not in raw or isinstance(raw[key], bool):
            continue
        try:
            val = float(raw[key])
        except (TypeError, ValueError):
            continue
        if val != val:  # NaN
            continue
        val = min(max(val, lo), hi)
        out[key] = round(val, 2) if isinstance(DEFAULTS[key], float) else int(round(val))
    for key in FLAGS:
        if isinstance(raw.get(key), bool):
            out[key] = raw[key]
    for key, allowed in CHOICES.items():
        if raw.get(key) in allowed:
            out[key] = raw[key]
    for key in COLORS:
        val = raw.get(key)
        if isinstance(val, str) and _HEX.match(val):
            out[key] = val.upper()
    _legacy_credit(raw, out)
    return out


def to_json(style: dict) -> str:
    return json.dumps(normalize(style), sort_keys=True)


def from_json(text: str | None) -> dict:
    try:
        return normalize(json.loads(text or "{}"))
    except (TypeError, ValueError):
        return dict(DEFAULTS)
