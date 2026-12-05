/**
 * Layout and overlay style of a rendered reel ("preset"). Mirrors app/presets.py and app/captions.py
 * so the editor preview lays out, breaks and cuts the hook text exactly like the renderer.
 */
export type Align = "left" | "center" | "right"
export type BgMode = "blur" | "color" | "gradient"
export type VideoFit = "contain" | "cover"

export type OverlayStyle = {
  bg_mode: BgMode
  bg_blur: number
  bg_dim: number
  bg_color: string
  bg_color2: string
  bg_angle: number
  video_fit: VideoFit
  video_zoom: number
  video_x: number
  video_y: number
  hook_enabled: boolean
  hook_font_size: number
  hook_x: number
  hook_top: number
  hook_align: Align
  hook_max_lines: number
  hook_chars_per_line: number
  hook_line_spacing: number
  hook_color: string
  hook_box_color: string
  hook_box_opacity: number
  hook_box_padding: number
  hook_outline: number
  hook_outline_color: string
  hook_shadow: number
  hook_uppercase: boolean
  credit_enabled: boolean
  credit_font_size: number
  credit_x: number
  credit_y: number
  credit_align: Align
  credit_color: string
  credit_opacity: number
  credit_box_color: string
  credit_box_opacity: number
  credit_outline: number
  credit_shadow: number
}

/** Presets are global: every account can use any of them. used_by = accounts rendering with it. */
export type Preset = { id: number; name: string; settings: OverlayStyle; used_by: { id: number; name: string }[]; created_at: string; updated_at: string }

// Frame and safe-area constants (app/presets.py)
export const FRAME = { w: 1080, h: 1920 }
export const EDGE = 54
export const TOP_Y = 240
export const BOTTOM_GAP = 480
// Instagram UI covers these areas of a reel
export const SAFE = { top: 220, bottom: 450, right: 150, rightTop: 1000, rightBottom: 1470 }
// drawtext text_h of the credit line / font size (measured against ffmpeg frames)
export const CREDIT_LINE = 0.82
// drawtext box padding of the credit line (boxborderw)
export const CREDIT_PAD = 12

export const DEFAULT_STYLE: OverlayStyle = {
  bg_mode: "blur", bg_blur: 8, bg_dim: 0.08, bg_color: "#111111", bg_color2: "#235EE8", bg_angle: 180,
  video_fit: "contain", video_zoom: 1, video_x: 540, video_y: 960,
  hook_enabled: true, hook_font_size: 62, hook_x: 540, hook_top: 250, hook_align: "center", hook_max_lines: 3, hook_chars_per_line: 24,
  hook_line_spacing: 14, hook_color: "#FFFFFF", hook_box_color: "#000000", hook_box_opacity: 0.55, hook_box_padding: 26,
  hook_outline: 0, hook_outline_color: "#000000", hook_shadow: 0, hook_uppercase: false,
  credit_enabled: true, credit_font_size: 30, credit_x: EDGE, credit_y: FRAME.h - BOTTOM_GAP - Math.round(30 * CREDIT_LINE), credit_align: "left",
  credit_color: "#FFFFFF", credit_opacity: 0.9, credit_box_color: "#000000", credit_box_opacity: 0.4, credit_outline: 0, credit_shadow: 0,
}

type Keys<V> = { [K in keyof OverlayStyle]: OverlayStyle[K] extends V ? K : never }[keyof OverlayStyle]
export type NumericKey = Keys<number>
export type ColorKey = "bg_color" | "bg_color2" | "hook_color" | "hook_box_color" | "hook_outline_color" | "credit_color" | "credit_box_color"

export const LIMITS: Record<NumericKey, [number, number, number]> = {
  // min, max, step
  bg_blur: [2, 20, 1],
  bg_dim: [0, 0.6, 0.02],
  bg_angle: [0, 359, 1],
  video_zoom: [0.4, 2, 0.01],
  video_x: [-540, 1620, 1],
  video_y: [-960, 2880, 1],
  hook_font_size: [36, 120, 1],
  hook_x: [0, 1080, 1],
  hook_top: [0, 1880, 1],
  hook_max_lines: [1, 6, 1],
  hook_chars_per_line: [10, 40, 1],
  hook_line_spacing: [0, 40, 1],
  hook_box_opacity: [0, 1, 0.05],
  hook_box_padding: [0, 60, 1],
  hook_outline: [0, 8, 1],
  hook_shadow: [0, 12, 1],
  credit_font_size: [20, 60, 1],
  credit_x: [0, 1080, 1],
  credit_y: [0, 1900, 1],
  credit_opacity: [0.3, 1, 0.05],
  credit_box_opacity: [0, 1, 0.05],
  credit_outline: [0, 6, 1],
  credit_shadow: [0, 8, 1],
}

const CHOICES: { [K in "bg_mode" | "video_fit" | "hook_align" | "credit_align"]: readonly OverlayStyle[K][] } = {
  bg_mode: ["blur", "color", "gradient"],
  video_fit: ["contain", "cover"],
  hook_align: ["left", "center", "right"],
  credit_align: ["left", "center", "right"],
}
const COLORS: ColorKey[] = ["bg_color", "bg_color2", "hook_color", "hook_box_color", "hook_outline_color", "credit_color", "credit_box_color"]
const FLAGS = ["hook_enabled", "credit_enabled", "hook_uppercase"] as const

export const clamp = (k: NumericKey, v: number) => Math.min(LIMITS[k][1], Math.max(LIMITS[k][0], v))
const round2 = (v: number) => Math.round(v * 100) / 100
const isFloat = (k: NumericKey) => !Number.isInteger(DEFAULT_STYLE[k])
  || ["bg_dim", "video_zoom", "hook_box_opacity", "credit_opacity", "credit_box_opacity"].includes(k)
/** Value as the backend stores it: clamped, integers for pixel values. */
export const fit = (k: NumericKey, v: number) => (isFloat(k) ? round2(clamp(k, v)) : Math.round(clamp(k, v)))

type Raw = Partial<Record<keyof OverlayStyle | "credit_position", unknown>>

export function normalizeStyle(raw: Raw | null | undefined): OverlayStyle {
  const out: OverlayStyle = { ...DEFAULT_STYLE }
  const o = out as Record<string, unknown>
  for (const k of Object.keys(LIMITS) as NumericKey[]) {
    const r = raw?.[k]
    if (r === undefined || r === null || typeof r === "boolean") continue
    const v = Number(r)
    if (Number.isFinite(v)) o[k] = fit(k, v)
  }
  for (const k of FLAGS) if (typeof raw?.[k] === "boolean") o[k] = raw[k]
  for (const [k, allowed] of Object.entries(CHOICES)) if ((allowed as readonly unknown[]).includes(raw?.[k as keyof Raw])) o[k] = raw![k as keyof Raw]
  for (const k of COLORS) { const v = raw?.[k]; if (typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v)) o[k] = v.toUpperCase() }
  // Presets from before free positioning stored one of four fixed credit positions
  const pos = raw?.credit_position
  if (typeof pos === "string" && raw && !("credit_x" in raw) && !("credit_y" in raw)) {
    const bottom = FRAME.h - BOTTOM_GAP - Math.round(out.credit_font_size * CREDIT_LINE)
    const m: Record<string, [number, number, Align]> = {
      bottom_left: [EDGE, bottom, "left"], bottom_center: [FRAME.w / 2, bottom, "center"],
      top_left: [EDGE, TOP_Y, "left"], top_right: [FRAME.w - EDGE, TOP_Y, "right"],
    }
    if (m[pos]) [out.credit_x, out.credit_y, out.credit_align] = m[pos]
  }
  return out
}

export const sameStyle = (a: OverlayStyle, b: OverlayStyle) =>
  (Object.keys(DEFAULT_STYLE) as (keyof OverlayStyle)[]).every((k) => a[k] === b[k])

/** Start and end point of a CSS linear-gradient(<angle>deg) in the frame (app/render.py gradient_line). */
export function gradientLine(angle: number, w = FRAME.w, h = FRAME.h) {
  const a = (angle * Math.PI) / 180
  const dx = Math.sin(a), dy = -Math.cos(a)
  const half = (Math.abs(w * dx) + Math.abs(h * dy)) / 2
  return { x0: w / 2 - dx * half, y0: h / 2 - dy * half, x1: w / 2 + dx * half, y1: h / 2 + dy * half }
}

/** Size of the video in the frame (scale filter with force_original_aspect_ratio). */
export function videoSize(style: Pick<OverlayStyle, "video_fit" | "video_zoom">, aspect: number) {
  const bw = FRAME.w * style.video_zoom, bh = FRAME.h * style.video_zoom
  const byWidth = { w: bw, h: bw / aspect }
  const byHeight = { w: bh * aspect, h: bh }
  const widthLimits = bw / bh < aspect // the box is relatively narrower than the video
  const s = style.video_fit === "contain" ? (widthLimits ? byWidth : byHeight) : (widthLimits ? byHeight : byWidth)
  return { w: Math.round(s.w / 2) * 2, h: Math.round(s.h / 2) * 2 }
}

export function cleanTitle(title: string): string {
  return title.replace(/\[.*?\]|\(.*?\)/g, "").replace(/\s+/g, " ").trim()
}

export function wrapWords(text: string, width: number): string[] {
  const lines: string[] = []
  let cur = ""
  for (let word of text.split(/\s+/).filter(Boolean)) {
    while (word.length > width) {
      if (cur) { lines.push(cur); cur = "" }
      lines.push(word.slice(0, width))
      word = word.slice(width)
    }
    if (!word) continue
    if (!cur) cur = word
    else if (cur.length + 1 + word.length <= width) cur += " " + word
    else { lines.push(cur); cur = word }
  }
  if (cur) lines.push(cur)
  return lines
}

/** Hook lines as the renderer draws them; too long titles end with "…". */
export function hookLines(title: string, width: number, maxLines: number, uppercase = false): { lines: string[]; cut: boolean } {
  const clean = cleanTitle(title)
  const lines = wrapWords(uppercase ? clean.toUpperCase() : clean, width)
  if (lines.length <= maxLines) return { lines, cut: false }
  const kept = lines.slice(0, maxLines)
  kept[kept.length - 1] = kept[kept.length - 1].replace(/[.,;:!? ]+$/, "") + "…"
  return { lines: kept, cut: true }
}
