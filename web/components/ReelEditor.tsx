"use client"

import {
  AlignCenter, AlignHorizontalJustifyCenter, AlignLeft, AlignRight, AlignVerticalJustifyCenter, ArrowLeftRight, Check, Magnet,
  Plus, Redo2, RotateCcw, Save, Trash2, Undo2,
} from "lucide-react"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react"
import { ConfirmDialog } from "@/components/ui/ConfirmDialog"
import { Card, CardHeader, Segmented, Switch, TonePill } from "@/components/ui/kit"
import { useToast } from "@/components/ui/Toast"
import { api, type Account } from "@/lib/api"
import {
  BOTTOM_GAP, clamp, CREDIT_LINE, CREDIT_PAD, DEFAULT_STYLE, EDGE, fit, FRAME, hookLines, LIMITS, normalizeStyle, SAFE, sameStyle, TOP_Y, videoSize,
  type Align, type BgMode, type ColorKey, type NumericKey, type OverlayStyle, type Preset, type VideoFit,
} from "@/lib/overlay"

// Same TTF ffmpeg uses (served by the backend), so line breaks and widths match the render
const FONT_FACE = `@font-face{font-family:"ReelRender";src:url(/ui-api/render-font) format("truetype");font-weight:700;font-display:swap}`
const FONT = `"ReelRender","DejaVu Sans",Verdana,sans-serif`
// Measured against ffmpeg drawtext output: one hook line ≈ 1.09 em plus line_spacing
const HOOK_LINE = 1.09
// Glyph position inside the hook box (measured against ffmpeg 6.1 frames): extra line advance and upward shift, in em
const HOOK_EXTRA = 0.08
const HOOK_SHIFT = 0.31
// Placeholder for the Reddit video (and its blurred copy in the background)
const VIDEO_FILL = "linear-gradient(180deg,#d8c9a3 0%,#b89f73 55%,#e3d6b8 100%)"
const BLUR_FILL = "linear-gradient(160deg,#6b7f5a 0%,#c9b48a 45%,#8d7a5c 100%)"
const STRIPES = "repeating-linear-gradient(135deg,rgba(255,80,80,.28) 0 18px,rgba(255,80,80,.12) 18px 36px)"

export type Sample = { title: string; author: string; subreddit: string }
export const SAMPLE: Sample = { title: "She is Timoncita, an elephant seal we are watching so people don't disturb her me-time here in Uruguay!", author: "leriz", subreddit: "aww" }

export type Layer = "bg" | "video" | "hook" | "credit"
const LAYERS: { value: Layer; label: string }[] = [
  { value: "bg", label: "Hintergrund" }, { value: "video", label: "Video" }, { value: "hook", label: "Titel" }, { value: "credit", label: "Quelle" },
]

const rgba = (hex: string, a = 1) => {
  const n = parseInt(hex.slice(1), 16)
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`
}

function textEffects(color: string, outline: number, outlineColor: string, shadow: number): CSSProperties {
  return {
    color,
    // drawtext's borderw grows outwards; a centered stroke twice as wide painted below the fill looks the same
    ...(outline > 0 ? { WebkitTextStroke: `${outline * 2}px ${outlineColor}`, paintOrder: "stroke fill" } : {}),
    ...(shadow > 0 ? { textShadow: `${shadow}px ${shadow}px 0 rgba(0,0,0,0.6)` } : {}),
  }
}

/** Box position for a text anchored at (x, y) like the drawtext x expression of app/render.py. */
function anchorStyle(x: number, y: number, align: Align, pad: number): CSSProperties {
  if (align === "center") return { left: x, top: y - pad, transform: "translateX(-50%)" }
  if (align === "right") return { left: x + pad, top: y - pad, transform: "translateX(-100%)" }
  return { left: x - pad, top: y - pad }
}

type Box = { l: number; t: number; r: number; b: number }
type Edit = {
  selected: Layer | null
  onSelect: (l: Layer) => void
  /** live = during a drag: the editor records one undo step per gesture */
  onPatch: (patch: Partial<OverlayStyle>, live?: boolean) => void
  onGestureStart: () => void
  snap: boolean
}

/** Scaled 1080x1920 replica of a rendered reel. With `edit`, every layer can be selected, dragged and resized. */
export function ReelPreview({ style, sample = SAMPLE, hook = true, width = 270, portrait = false, safeZone = false, onOverflow, edit }: {
  style: OverlayStyle; sample?: Sample; hook?: boolean; width?: number; portrait?: boolean; safeZone?: boolean
  onOverflow?: (overflow: boolean) => void; edit?: Edit
}) {
  const scale = width / FRAME.w
  const showHook = hook && style.hook_enabled
  const { lines } = hookLines(sample.title, style.hook_chars_per_line, style.hook_max_lines, style.hook_uppercase)
  const hookRef = useRef<HTMLDivElement>(null)
  const creditRef = useRef<HTMLDivElement>(null)
  const [guides, setGuides] = useState<{ x: number[]; y: number[] }>({ x: [], y: [] })
  const [dragging, setDragging] = useState<Layer | null>(null)
  // Re-measure once the render font has loaded (it changes the text width)
  const [, setFontsLoaded] = useState(0)
  useEffect(() => { document.fonts?.ready.then(() => setFontsLoaded((n) => n + 1)) }, [])
  const hookPad = style.hook_box_padding
  // Hook box sticking out of the frame: the text would be cut off in the render too
  useLayoutEffect(() => {
    const el = hookRef.current
    if (!onOverflow) return
    if (!el) return onOverflow(false)
    const l = el.offsetLeft - (style.hook_align === "center" ? el.offsetWidth / 2 : style.hook_align === "right" ? el.offsetWidth : 0) + hookPad
    onOverflow(l < -1 || l + el.offsetWidth - 2 * hookPad > FRAME.w + 1)
  })

  const aspect = portrait ? 9 / 16 : 16 / 9
  const vs = videoSize(style, aspect)

  /** Frame-space box of a layer; for text the box of the glyphs (without the background padding). */
  const boxOf = useCallback((layer: Layer, st: OverlayStyle): Box | null => {
    if (layer === "video") {
      const s = videoSize(st, aspect)
      return { l: st.video_x - s.w / 2, t: st.video_y - s.h / 2, r: st.video_x + s.w / 2, b: st.video_y + s.h / 2 }
    }
    const el = layer === "hook" ? hookRef.current : layer === "credit" ? creditRef.current : null
    if (!el) return null
    const pad = layer === "hook" ? st.hook_box_padding : CREDIT_PAD
    const w = el.offsetWidth - 2 * pad, h = el.offsetHeight - 2 * pad
    const x = layer === "hook" ? st.hook_x : st.credit_x, y = layer === "hook" ? st.hook_top : st.credit_y
    const align = layer === "hook" ? st.hook_align : st.credit_align
    const l = align === "left" ? x : align === "center" ? x - w / 2 : x - w
    return { l, t: y, r: l + w, b: y + h }
  }, [aspect])

  const drag = useRef<{ layer: Layer; mode: "move" | "resize"; sx: number; sy: number; start: OverlayStyle; box: Box; others: Box[] } | null>(null)

  function snapTargets(layer: Layer, others: Box[]) {
    const x = layer === "video" ? [0, FRAME.w / 2, FRAME.w] : [EDGE, FRAME.w / 2, FRAME.w - EDGE]
    const y = layer === "video" ? [0, FRAME.h / 2, FRAME.h, SAFE.top, FRAME.h - SAFE.bottom] : [SAFE.top, TOP_Y, FRAME.h / 2, FRAME.h - BOTTOM_GAP, FRAME.h - SAFE.bottom]
    for (const o of others) { x.push(o.l, (o.l + o.r) / 2, o.r); y.push(o.t, (o.t + o.b) / 2, o.b) }
    return { x, y }
  }

  function snapAxis(edges: number[], targets: number[], limit: number): { d: number; at: number[] } {
    let best: { d: number; at: number[] } = { d: 0, at: [] }
    let bestDist = limit + 1
    for (const e of edges) for (const t of targets) {
      const dist = Math.abs(t - e)
      if (dist < bestDist - 0.01) { bestDist = dist; best = { d: t - e, at: [t] } }
      else if (Math.abs(dist - bestDist) < 0.01 && Math.abs(t - e - best.d) < 0.01 && !best.at.includes(t)) best.at.push(t)
    }
    return bestDist <= limit ? best : { d: 0, at: [] }
  }

  function begin(e: PointerEvent, layer: Layer, mode: "move" | "resize") {
    if (!edit || e.button !== 0) return
    e.stopPropagation()
    e.preventDefault()
    edit.onSelect(layer)
    if (layer === "bg") return
    const box = boxOf(layer, style)
    if (!box) return
    const others = (["video", "hook", "credit"] as Layer[]).filter((l) => l !== layer).map((l) => boxOf(l, style)).filter((b): b is Box => !!b)
    drag.current = { layer, mode, sx: e.clientX, sy: e.clientY, start: style, box, others }
    ;(e.currentTarget as Element).setPointerCapture?.(e.pointerId)
    edit.onGestureStart()
    setDragging(layer)
  }

  function move(e: PointerEvent) {
    const d = drag.current
    if (!d || !edit) return
    const dx = (e.clientX - d.sx) / scale, dy = (e.clientY - d.sy) / scale
    const st = d.start
    if (d.mode === "resize") {
      const cx = (d.box.l + d.box.r) / 2, cy = (d.box.t + d.box.b) / 2
      const r0 = Math.hypot(d.box.r - cx, d.box.b - cy) || 1
      const ratio = Math.hypot(d.box.r + dx - cx, d.box.b + dy - cy) / r0
      if (d.layer === "video") edit.onPatch({ video_zoom: fit("video_zoom", st.video_zoom * ratio) }, true)
      else if (d.layer === "hook") edit.onPatch({ hook_font_size: fit("hook_font_size", st.hook_font_size * ratio) }, true)
      else edit.onPatch({ credit_font_size: fit("credit_font_size", st.credit_font_size * ratio) }, true)
      return
    }
    let mx = dx, my = dy
    const guideX: number[] = [], guideY: number[] = []
    if (edit.snap && !e.shiftKey) {
      const t = snapTargets(d.layer, d.others)
      const b = { l: d.box.l + dx, t: d.box.t + dy, r: d.box.r + dx, b: d.box.b + dy }
      const limit = 8 / scale
      const sx = snapAxis([b.l, (b.l + b.r) / 2, b.r], t.x, limit)
      const sy = snapAxis([b.t, (b.t + b.b) / 2, b.b], t.y, limit)
      mx += sx.d; my += sy.d
      guideX.push(...sx.at); guideY.push(...sy.at)
    }
    setGuides({ x: guideX, y: guideY })
    if (d.layer === "video") edit.onPatch({ video_x: fit("video_x", st.video_x + mx), video_y: fit("video_y", st.video_y + my) }, true)
    else if (d.layer === "hook") edit.onPatch({ hook_x: fit("hook_x", st.hook_x + mx), hook_top: fit("hook_top", st.hook_top + my) }, true)
    else edit.onPatch({ credit_x: fit("credit_x", st.credit_x + mx), credit_y: fit("credit_y", st.credit_y + my) }, true)
  }

  function end() {
    drag.current = null
    setDragging(null)
    setGuides({ x: [], y: [] })
  }

  function onKey(e: KeyboardEvent, layer: Layer) {
    if (!edit || layer === "bg") return
    const step = e.shiftKey ? 20 : 2
    const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key]
    if (!d) return
    e.preventDefault()
    if (layer === "video") edit.onPatch({ video_x: fit("video_x", style.video_x + d[0]), video_y: fit("video_y", style.video_y + d[1]) })
    else if (layer === "hook") edit.onPatch({ hook_x: fit("hook_x", style.hook_x + d[0]), hook_top: fit("hook_top", style.hook_top + d[1]) })
    else edit.onPatch({ credit_x: fit("credit_x", style.credit_x + d[0]), credit_y: fit("credit_y", style.credit_y + d[1]) })
  }

  const sel = edit?.selected
  const handle = 14 / scale
  const ring = (layer: Layer): CSSProperties => (edit && sel === layer ? { outline: `${2 / scale}px solid #3B82F6`, outlineOffset: 0 } : {})
  const layerProps = (layer: Layer, label: string) => edit ? {
    role: "button" as const, tabIndex: 0, "aria-label": label, "aria-pressed": sel === layer,
    onPointerDown: (e: PointerEvent) => begin(e, layer, "move"), onFocus: () => edit.onSelect(layer), onKeyDown: (e: KeyboardEvent) => onKey(e, layer),
    className: `reel-layer ${dragging === layer ? "cursor-grabbing" : layer === "bg" ? "" : "cursor-grab"}`,
  } : {}
  const resizer = (layer: Layer) => edit && sel === layer && layer !== "bg" && (
    <span aria-hidden="true" onPointerDown={(e) => begin(e, layer, "resize")} className="absolute cursor-nwse-resize rounded-full border-white bg-[#3B82F6]"
      style={{ right: -handle / 2, bottom: -handle / 2, width: handle, height: handle, borderWidth: 2 / scale }} />
  )

  const bg: CSSProperties = style.bg_mode === "color" ? { background: style.bg_color }
    : style.bg_mode === "gradient" ? { background: `linear-gradient(${style.bg_angle}deg, ${style.bg_color}, ${style.bg_color2})` }
    : { background: BLUR_FILL, filter: `blur(${style.bg_blur * 3}px) brightness(${1 - style.bg_dim * 1.6})`, inset: -60 }
  const creditText = `Video: u/${sample.author} · r/${sample.subreddit}`
  const label = `Vorschau: ${showHook && lines.length ? lines.join(" ") + ", " : "ohne Titel, "}${style.credit_enabled ? "mit Quellenangabe" : "ohne Quellenangabe"}`

  return (
    <div className="relative mx-auto select-none overflow-hidden rounded-[16px] border border-line bg-black" style={{ width, height: FRAME.h * scale }}
      role={edit ? "group" : "img"} aria-label={label} onPointerMove={move} onPointerUp={end} onPointerCancel={end}>
      <style>{FONT_FACE}</style>
      <div className="absolute left-0 top-0 origin-top-left" style={{ width: FRAME.w, height: FRAME.h, transform: `scale(${scale})`, fontFamily: FONT, fontWeight: 700 }}>
        <div {...layerProps("bg", "Hintergrund auswählen")} className={`absolute inset-0 overflow-hidden ${edit ? "reel-layer reel-bg" : ""}`} style={ring("bg")}>
          <div className="absolute inset-0" style={bg} />
        </div>
        <div {...layerProps("video", "Video verschieben, Pfeiltasten bewegen")} style={{ position: "absolute", left: style.video_x - vs.w / 2, top: style.video_y - vs.h / 2, width: vs.w, height: vs.h, ...ring("video") }}>
          <div className="flex size-full items-center justify-center" style={{ background: VIDEO_FILL }}>
            <span style={{ fontSize: 44, color: "rgba(0,0,0,0.35)" }}>Original-Video</span>
          </div>
          {resizer("video")}
        </div>
        {showHook && lines.length > 0 && (
          <div ref={hookRef} data-reel-text="hook" {...layerProps("hook", "Titel verschieben, Pfeiltasten bewegen")} style={{
            position: "absolute", whiteSpace: "pre", ...anchorStyle(style.hook_x, style.hook_top, style.hook_align, hookPad),
            paddingLeft: hookPad, paddingRight: hookPad, textAlign: style.hook_align, fontSize: style.hook_font_size,
            // drawtext puts the glyph tops exactly at the box padding and spaces lines a bit wider than CSS line boxes:
            // shift the text up inside the box and pad the bottom so the box keeps the rendered height
            paddingTop: Math.max(0, hookPad - HOOK_SHIFT * style.hook_font_size),
            paddingBottom: Math.max(0, hookPad - style.hook_line_spacing + (HOOK_SHIFT - HOOK_EXTRA * lines.length) * style.hook_font_size),
            lineHeight: `${style.hook_font_size * (HOOK_LINE + HOOK_EXTRA) + style.hook_line_spacing}px`,
            background: rgba(style.hook_box_color, style.hook_box_opacity),
            ...textEffects(style.hook_color, style.hook_outline, style.hook_outline_color, style.hook_shadow), ...ring("hook"),
          }}>
            {lines.join("\n")}
            {resizer("hook")}
          </div>
        )}
        {style.credit_enabled && (
          <div ref={creditRef} data-reel-text="credit" {...layerProps("credit", "Quellenangabe verschieben, Pfeiltasten bewegen")} style={{
            position: "absolute", whiteSpace: "pre", ...anchorStyle(style.credit_x, style.credit_y, style.credit_align, CREDIT_PAD),
            padding: CREDIT_PAD, fontSize: style.credit_font_size, lineHeight: `${style.credit_font_size * CREDIT_LINE}px`,
            background: rgba(style.credit_box_color, style.credit_box_opacity),
            ...textEffects(rgba(style.credit_color, style.credit_opacity), style.credit_outline, "#000000", style.credit_shadow), ...ring("credit"),
          }}>
            {creditText}
            {resizer("credit")}
          </div>
        )}
        {safeZone && (
          <div aria-hidden="true" className="pointer-events-none">
            <div className="absolute inset-x-0 top-0" style={{ height: SAFE.top, background: STRIPES }} />
            <div className="absolute inset-x-0 bottom-0" style={{ height: SAFE.bottom, background: STRIPES }} />
            <div className="absolute right-0" style={{ top: SAFE.rightTop, width: SAFE.right, height: SAFE.rightBottom - SAFE.rightTop, background: STRIPES }} />
          </div>
        )}
        {(guides.x.length > 0 || guides.y.length > 0) && (
          <div aria-hidden="true" className="pointer-events-none">
            {guides.x.map((x) => <div key={`x${x}`} className="absolute inset-y-0" style={{ left: x - 1.5 / scale, width: 3 / scale, background: "#FF3EA5" }} />)}
            {guides.y.map((y) => <div key={`y${y}`} className="absolute inset-x-0" style={{ top: y - 1.5 / scale, height: 3 / scale, background: "#FF3EA5" }} />)}
          </div>
        )}
      </div>
    </div>
  )
}

/* ---------------------------------------------------------------- controls */

function Slider({ label, k, value, onChange, format = (v) => String(v) }: {
  label: string; k: NumericKey; value: number; onChange: (v: number) => void; format?: (v: number) => string
}) {
  const [min, max, step] = LIMITS[k]
  return (
    <label className="label">
      <span className="flex justify-between"><span>{label}</span><span className="hint tabular">{format(value)}</span></span>
      <input type="range" className="w-full accent-[var(--primary-600)]" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
    </label>
  )
}

const SWATCHES = ["#FFFFFF", "#000000", "#FFD400", "#FF3B30", "#FF4F8B", "#235EE8", "#34C759", "#8E8E93"]

function ColorField({ label, value, onChange, swatches = SWATCHES }: { label: string; value: string; onChange: (v: string) => void; swatches?: string[] }) {
  return (
    <div className="label">
      <span className="flex items-center justify-between"><span>{label}</span><span className="hint tabular">{value}</span></span>
      <div className="flex flex-wrap items-center gap-1.5">
        <input type="color" aria-label={`${label}: eigene Farbe`} className="size-7 cursor-pointer rounded-md border border-line bg-surface p-0.5" value={value.toLowerCase()} onChange={(e) => onChange(e.target.value.toUpperCase())} />
        {swatches.map((c) => (
          <button key={c} type="button" aria-label={`${label}: ${c}`} aria-pressed={value === c} onClick={() => onChange(c)}
            className={`size-6 rounded-full border ${value === c ? "ring-2 ring-[var(--primary-600)] ring-offset-1 ring-offset-[var(--surface)]" : "border-line-strong"}`} style={{ background: c }} />
        ))}
      </div>
    </div>
  )
}

const ALIGN_OPTIONS = [
  { value: "left" as Align, label: <AlignLeft size={16} aria-label="Links" /> },
  { value: "center" as Align, label: <AlignCenter size={16} aria-label="Mitte" /> },
  { value: "right" as Align, label: <AlignRight size={16} aria-label="Rechts" /> },
]

const GRADIENTS: [string, string][] = [["#235EE8", "#111111"], ["#FF4F8B", "#FF835B"], ["#1F1C2C", "#928DAB"], ["#0F2027", "#2C5364"], ["#F7971E", "#FFD200"], ["#11998E", "#38EF7D"]]

function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <fieldset className="flex flex-col gap-4 border-t border-line pt-4 first:border-t-0 first:pt-0">
      <legend className="sr-only">{title}</legend>
      <div className="flex items-center justify-between gap-3"><span className="eyebrow">{title}</span>{aside}</div>
      {children}
    </fieldset>
  )
}

const pct = (v: number) => `${Math.round(v * 100)} %`
const px = (v: number) => `${v} px`

/** Inspector for the selected layer. align() keeps a text where it is when its alignment changes. */
function Inspector({ layer, style, set, patch, hookAllowed, onEnableHook, onAlign }: {
  layer: Layer; style: OverlayStyle; set: <K extends keyof OverlayStyle>(k: K, v: OverlayStyle[K]) => void
  patch: (p: Partial<OverlayStyle>) => void; hookAllowed: boolean; onEnableHook?: () => void
  onAlign: (layer: "hook" | "credit", a: Align) => void
}) {
  const center = (
    <div className="flex gap-1">
      <button type="button" className="icon-btn !size-8" title="Waagerecht zentrieren" aria-label="Waagerecht zentrieren"
        onClick={() => layer === "video" ? patch({ video_x: 540 }) : layer === "hook" ? patch({ hook_x: 540, hook_align: "center" }) : patch({ credit_x: 540, credit_align: "center" })}>
        <AlignHorizontalJustifyCenter size={16} />
      </button>
      {layer === "video" && (
        <button type="button" className="icon-btn !size-8" title="Senkrecht zentrieren" aria-label="Senkrecht zentrieren" onClick={() => patch({ video_y: 960 })}>
          <AlignVerticalJustifyCenter size={16} />
        </button>
      )}
    </div>
  )

  if (layer === "bg") return (
    <div className="flex flex-col gap-4">
      <Section title="Hintergrund">
        <Segmented<BgMode> label="Art des Hintergrunds" value={style.bg_mode} onChange={(v) => set("bg_mode", v)}
          options={[{ value: "blur", label: "Unscharf" }, { value: "color", label: "Farbe" }, { value: "gradient", label: "Verlauf" }]} />
        {style.bg_mode === "blur" && <>
          <p className="hint">Unscharfe, abgedunkelte Kopie des Videos. Sichtbar, wo das Video den Rahmen nicht füllt.</p>
          <Slider label="Unschärfe" k="bg_blur" value={style.bg_blur} onChange={(v) => set("bg_blur", v)} />
          <Slider label="Abdunkeln" k="bg_dim" value={style.bg_dim} onChange={(v) => set("bg_dim", v)} format={pct} />
        </>}
        {style.bg_mode === "color" && <ColorField label="Farbe" value={style.bg_color} onChange={(v) => set("bg_color", v)} />}
        {style.bg_mode === "gradient" && <>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Fertige Verläufe">
            {GRADIENTS.map(([a, b]) => (
              <button key={a + b} type="button" aria-label={`Verlauf ${a} zu ${b}`} onClick={() => patch({ bg_color: a, bg_color2: b })}
                className={`h-7 w-10 rounded-md border ${style.bg_color === a && style.bg_color2 === b ? "ring-2 ring-[var(--primary-600)] ring-offset-1 ring-offset-[var(--surface)]" : "border-line-strong"}`}
                style={{ background: `linear-gradient(${style.bg_angle}deg, ${a}, ${b})` }} />
            ))}
          </div>
          <ColorField label="Farbe 1" value={style.bg_color} onChange={(v) => set("bg_color", v)} swatches={SWATCHES.slice(0, 6)} />
          <ColorField label="Farbe 2" value={style.bg_color2} onChange={(v) => set("bg_color2", v)} swatches={SWATCHES.slice(0, 6)} />
          <div className="flex items-end gap-2">
            <div className="flex-1"><Slider label="Richtung" k="bg_angle" value={style.bg_angle} onChange={(v) => set("bg_angle", v)} format={(v) => `${v}°`} /></div>
            <button type="button" className="icon-btn !size-8" title="Farben tauschen" aria-label="Farben tauschen" onClick={() => patch({ bg_color: style.bg_color2, bg_color2: style.bg_color })}>
              <ArrowLeftRight size={16} />
            </button>
          </div>
        </>}
      </Section>
    </div>
  )

  if (layer === "video") return (
    <div className="flex flex-col gap-4">
      <Section title="Video" aside={center}>
        <Segmented<VideoFit> label="Video einpassen" value={style.video_fit} onChange={(v) => set("video_fit", v)}
          options={[{ value: "contain", label: "Ganz zeigen" }, { value: "cover", label: "Rahmen füllen" }]} />
        <p className="hint">{style.video_fit === "contain" ? "Das ganze Video ist sichtbar, der Rest zeigt den Hintergrund." : "Das Video füllt den Rahmen, überstehende Ränder werden abgeschnitten."}</p>
        <Slider label="Größe" k="video_zoom" value={style.video_zoom} onChange={(v) => set("video_zoom", v)} format={pct} />
        <div className="grid grid-cols-2 gap-3">
          <Slider label="X" k="video_x" value={style.video_x} onChange={(v) => set("video_x", v)} />
          <Slider label="Y" k="video_y" value={style.video_y} onChange={(v) => set("video_y", v)} />
        </div>
        <button type="button" className="btn btn-sm self-start" onClick={() => patch({ video_fit: "contain", video_zoom: 1, video_x: 540, video_y: 960 })}><RotateCcw size={14} /> Video zurücksetzen</button>
      </Section>
    </div>
  )

  if (layer === "hook") return (
    <div className="flex flex-col gap-4">
      <Section title="Titel" aside={<Switch checked={style.hook_enabled} onChange={(v) => set("hook_enabled", v)} label="Titel anzeigen">{style.hook_enabled ? "an" : "aus"}</Switch>}>
        {!hookAllowed && (
          <p className="rounded-[10px] border border-warning bg-warning-bg px-3 py-2 text-[13px] text-ink">
            Der Titel ist für diesen Account über den alten Schalter ausgeschaltet und erscheint deshalb nie.{" "}
            {onEnableHook && <button type="button" className="link" onClick={onEnableHook}>Wieder einschalten</button>}
          </p>
        )}
        {!style.hook_enabled ? <p className="hint">Wird nicht ins Video geschrieben.</p> : <>
          <div className="flex items-center justify-between gap-2">
            <Segmented<Align> label="Ausrichtung" value={style.hook_align} onChange={(a) => onAlign("hook", a)} options={ALIGN_OPTIONS} />
            {center}
          </div>
          <Slider label="Schriftgröße" k="hook_font_size" value={style.hook_font_size} onChange={(v) => set("hook_font_size", v)} format={px} />
          <Slider label="Zeichen pro Zeile" k="hook_chars_per_line" value={style.hook_chars_per_line} onChange={(v) => set("hook_chars_per_line", v)} />
          <Slider label="Höchstens Zeilen" k="hook_max_lines" value={style.hook_max_lines} onChange={(v) => set("hook_max_lines", v)} format={(v) => `${v}, danach „…“`} />
          <Slider label="Zeilenabstand" k="hook_line_spacing" value={style.hook_line_spacing} onChange={(v) => set("hook_line_spacing", v)} format={px} />
          <Switch checked={style.hook_uppercase} onChange={(v) => set("hook_uppercase", v)}>GROSSBUCHSTABEN</Switch>
        </>}
      </Section>
      {style.hook_enabled && <>
        <Section title="Schrift">
          <ColorField label="Textfarbe" value={style.hook_color} onChange={(v) => set("hook_color", v)} />
          <Slider label="Kontur" k="hook_outline" value={style.hook_outline} onChange={(v) => set("hook_outline", v)} format={(v) => (v ? px(v) : "aus")} />
          {style.hook_outline > 0 && <ColorField label="Konturfarbe" value={style.hook_outline_color} onChange={(v) => set("hook_outline_color", v)} />}
          <Slider label="Schatten" k="hook_shadow" value={style.hook_shadow} onChange={(v) => set("hook_shadow", v)} format={(v) => (v ? px(v) : "aus")} />
        </Section>
        <Section title="Textkasten">
          <ColorField label="Farbe" value={style.hook_box_color} onChange={(v) => set("hook_box_color", v)} />
          <Slider label="Deckkraft" k="hook_box_opacity" value={style.hook_box_opacity} onChange={(v) => set("hook_box_opacity", v)} format={pct} />
          <Slider label="Innenabstand" k="hook_box_padding" value={style.hook_box_padding} onChange={(v) => set("hook_box_padding", v)} format={px} />
        </Section>
      </>}
    </div>
  )

  const bottomY = FRAME.h - BOTTOM_GAP - Math.round(style.credit_font_size * CREDIT_LINE)
  const spots: { label: string; p: Partial<OverlayStyle> }[] = [
    { label: "Oben links", p: { credit_x: EDGE, credit_y: TOP_Y, credit_align: "left" } },
    { label: "Oben rechts", p: { credit_x: FRAME.w - EDGE, credit_y: TOP_Y, credit_align: "right" } },
    { label: "Unten links", p: { credit_x: EDGE, credit_y: bottomY, credit_align: "left" } },
    { label: "Unten mittig", p: { credit_x: FRAME.w / 2, credit_y: bottomY, credit_align: "center" } },
  ]
  return (
    <div className="flex flex-col gap-4">
      <Section title="Quellenangabe" aside={<Switch checked={style.credit_enabled} onChange={(v) => set("credit_enabled", v)} label="Quellenangabe anzeigen">{style.credit_enabled ? "an" : "aus"}</Switch>}>
        {!style.credit_enabled ? <p className="hint">Wird nicht ins Video geschrieben.</p> : <>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Schnell platzieren">
            {spots.map((s) => <button key={s.label} type="button" className="tag !h-7 hover:border-line-strong" onClick={() => patch(s.p)}>{s.label}</button>)}
          </div>
          <div className="flex items-center justify-between gap-2">
            <Segmented<Align> label="Ausrichtung" value={style.credit_align} onChange={(a) => onAlign("credit", a)} options={ALIGN_OPTIONS} />
            {center}
          </div>
          <Slider label="Schriftgröße" k="credit_font_size" value={style.credit_font_size} onChange={(v) => set("credit_font_size", v)} format={px} />
        </>}
      </Section>
      {style.credit_enabled && <>
        <Section title="Schrift">
          <ColorField label="Textfarbe" value={style.credit_color} onChange={(v) => set("credit_color", v)} />
          <Slider label="Deckkraft" k="credit_opacity" value={style.credit_opacity} onChange={(v) => set("credit_opacity", v)} format={pct} />
          <Slider label="Kontur" k="credit_outline" value={style.credit_outline} onChange={(v) => set("credit_outline", v)} format={(v) => (v ? px(v) : "aus")} />
          <Slider label="Schatten" k="credit_shadow" value={style.credit_shadow} onChange={(v) => set("credit_shadow", v)} format={(v) => (v ? px(v) : "aus")} />
        </Section>
        <Section title="Textkasten">
          <ColorField label="Farbe" value={style.credit_box_color} onChange={(v) => set("credit_box_color", v)} />
          <Slider label="Deckkraft" k="credit_box_opacity" value={style.credit_box_opacity} onChange={(v) => set("credit_box_opacity", v)} format={pct} />
        </Section>
      </>}
    </div>
  )
}

/* ---------------------------------------------------------------- history */

function useHistory(initial: OverlayStyle) {
  const [state, setState] = useState({ past: [] as OverlayStyle[], present: initial, future: [] as OverlayStyle[] })
  const lastKey = useRef<{ key: string; at: number } | null>(null)
  /** key: consecutive changes of the same control within a second form one undo step */
  const change = useCallback((fn: (s: OverlayStyle) => OverlayStyle, key?: string) => {
    setState((h) => {
      const next = fn(h.present)
      if (sameStyle(next, h.present)) return h
      const now = Date.now()
      const merge = key !== undefined && lastKey.current?.key === key && now - lastKey.current.at < 1000
      lastKey.current = key !== undefined ? { key, at: now } : null
      return { past: merge ? h.past : [...h.past.slice(-80), h.present], present: next, future: [] }
    })
  }, [])
  /** Mark the start of a drag: the whole gesture becomes one undo step */
  const checkpoint = useCallback(() => {
    lastKey.current = null
    setState((h) => ({ past: [...h.past.slice(-80), h.present], present: h.present, future: [] }))
  }, [])
  const live = useCallback((fn: (s: OverlayStyle) => OverlayStyle) => setState((h) => ({ ...h, present: fn(h.present) })), [])
  const reset = useCallback((s: OverlayStyle) => setState({ past: [], present: s, future: [] }), [])
  const undo = useCallback(() => setState((h) => {
    // drop checkpoints that changed nothing (a click without moving)
    const past = [...h.past]
    while (past.length && sameStyle(past[past.length - 1], h.present)) past.pop()
    return past.length ? { past: past.slice(0, -1), present: past[past.length - 1], future: [h.present, ...h.future] } : { ...h, past }
  }), [])
  const redo = useCallback(() => setState((h) => h.future.length ? { past: [...h.past, h.present], present: h.future[0], future: h.future.slice(1) } : h), [])
  const canUndo = state.past.some((p) => !sameStyle(p, state.present))
  return { style: state.present, change, live, checkpoint, reset, undo, redo, canUndo, canRedo: state.future.length > 0 }
}

/** Width of the preview: as wide as its column allows, at most 460 px and not taller than the window. */
function usePreviewWidth() {
  const ref = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(360)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const update = () => {
      const byHeight = Math.max(260, (window.innerHeight - 140) * 9 / 16)
      setWidth(Math.floor(Math.min(el.clientWidth, 460, byHeight)))
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    window.addEventListener("resize", update)
    return () => { ro.disconnect(); window.removeEventListener("resize", update) }
  }, [])
  return { ref, width }
}

export type PresetsResponse = { presets: Preset[]; account?: Account; id?: number }

/** Editor in each account: drag-and-drop preview, global presets (save, rename, delete) and the preset this account renders with. */
export function PresetEditor({ account, presets, sample, onChange, onEnableHook }: {
  account: Account; presets: Preset[]; sample?: Sample; onChange: (r: PresetsResponse) => void; onEnableHook?: () => void
}) {
  const toast = useToast()
  const activeId = account.preset_id ?? null
  const [selected, setSelected] = useState<number | null>(activeId)
  const current = presets.find((p) => p.id === selected) ?? null
  const base = useMemo(() => normalizeStyle(current?.settings ?? DEFAULT_STYLE), [current])
  const history = useHistory(base)
  const { style } = history
  const [layer, setLayer] = useState<Layer>("hook")
  const [name, setName] = useState(current?.name ?? "")
  const [newName, setNewName] = useState("")
  const [busy, setBusy] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [portrait, setPortrait] = useState(false)
  const [safeZone, setSafeZone] = useState(true)
  const [snap, setSnap] = useState(true)
  const [sampleTitle, setSampleTitle] = useState(sample?.title ?? SAMPLE.title)
  const [overflow, setOverflow] = useState(false)
  const { ref: previewBox, width } = usePreviewWidth()

  // Switching presets loads its values into the editor
  const { reset } = history
  useEffect(() => { reset(base); setName(current?.name ?? "") }, [base, current, reset])
  useEffect(() => { if (selected !== null && !presets.some((p) => p.id === selected)) setSelected(activeId) }, [presets, selected, activeId])

  const set = <K extends keyof OverlayStyle>(k: K, v: OverlayStyle[K]) => history.change((s) => ({ ...s, [k]: v }), k)
  const patch = (p: Partial<OverlayStyle>) => history.change((s) => ({ ...s, ...p }))
  const dirty = !sameStyle(style, base) || (!!current && name.trim() !== current.name)
  const preview = { title: sampleTitle, author: sample?.author ?? SAMPLE.author, subreddit: sample?.subreddit ?? SAMPLE.subreddit }
  const cut = hookLines(preview.title, style.hook_chars_per_line, style.hook_max_lines, style.hook_uppercase).cut

  // Undo / redo with the keyboard (not while typing in a field)
  const { undo, redo } = history
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || (e.target as HTMLElement)?.closest?.("input[type=text],input:not([type]),textarea")) return
      const k = e.key.toLowerCase()
      if (k === "z" && !e.shiftKey) { e.preventDefault(); undo() }
      else if ((k === "z" && e.shiftKey) || k === "y") { e.preventDefault(); redo() }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [undo, redo])

  /** New alignment, same place on screen: move the anchor to the matching edge of the text. */
  const onAlign = (l: "hook" | "credit", a: Align) => {
    const el = document.querySelector<HTMLElement>(`[data-reel-text="${l}"]`)
    const x = l === "hook" ? style.hook_x : style.credit_x
    const old = l === "hook" ? style.hook_align : style.credit_align
    const pad = l === "hook" ? style.hook_box_padding : CREDIT_PAD
    const w = el ? el.offsetWidth - 2 * pad : 0
    const left = old === "left" ? x : old === "center" ? x - w / 2 : x - w
    const nx = a === "left" ? left : a === "center" ? left + w / 2 : left + w
    if (l === "hook") patch({ hook_align: a, hook_x: Math.round(clamp("hook_x", nx)) })
    else patch({ credit_align: a, credit_x: Math.round(clamp("credit_x", nx)) })
  }

  async function run(fn: () => Promise<PresetsResponse>, msg: string) {
    setBusy(true)
    try {
      const r = await fn()
      onChange(r)
      toast(msg)
      return r
    } catch (e) {
      toast((e as Error).message, "error")
    } finally {
      setBusy(false)
    }
  }

  const createPreset = async () => {
    const n = newName.trim()
    if (!n) return
    const r = await run(() => api("/presets", { method: "POST", body: { name: n, settings: style } }), `Preset „${n}“ gespeichert`)
    if (r?.id) { setSelected(r.id); setNewName("") }
  }
  const updatePreset = () => current && run(() => api(`/presets/${current.id}`, { method: "PUT", body: { name: name.trim() || current.name, settings: style } }),
    current.used_by.length > 1 ? `Preset gespeichert, gilt für ${current.used_by.length} Accounts` : "Preset gespeichert")
  const activate = (id: number | null) => run(() => api(`/accounts/${account.id}/preset`, { method: "PUT", body: { preset_id: id } }),
    id ? "Neue Renders nutzen jetzt dieses Preset" : "Neue Renders nutzen wieder den Standard")
  const remove = async () => {
    if (!current) return
    await run(() => api(`/presets/${current.id}`, { method: "DELETE" }), "Preset gelöscht")
    setConfirmDelete(false)
    setSelected(null)
  }

  const options = [{ id: null as number | null, name: "Standard" }, ...presets.map((p) => ({ id: p.id as number | null, name: p.name }))]
  const edit: Edit = {
    selected: layer, onSelect: setLayer, snap,
    onPatch: (p, isLive) => (isLive ? history.live((s) => ({ ...s, ...p })) : history.change((s) => ({ ...s, ...p }))),
    onGestureStart: history.checkpoint,
  }

  return (
    <div className="grid gap-4 md:gap-6 lg:grid-cols-[minmax(0,1fr)_360px]">
      <Card className="min-w-0">
        <CardHeader title="Editor" sub="Elemente anklicken und mit der Maus ziehen. Der blaue Punkt ändert die Größe. Shift: ohne Einrasten." >
          <div className="flex items-center gap-1">
            <button type="button" className="icon-btn !size-8" title="Rückgängig (Strg+Z)" aria-label="Rückgängig" disabled={!history.canUndo} onClick={undo}><Undo2 size={16} /></button>
            <button type="button" className="icon-btn !size-8" title="Wiederholen (Strg+Umschalt+Z)" aria-label="Wiederholen" disabled={!history.canRedo} onClick={redo}><Redo2 size={16} /></button>
          </div>
        </CardHeader>
        <div className="flex flex-col gap-5 xl:flex-row xl:items-start">
          <div ref={previewBox} className="min-w-0 flex-1" data-reel-editor>
            <ReelPreview style={style} sample={preview} hook={account.hook_enabled} portrait={portrait} safeZone={safeZone} width={width} onOverflow={setOverflow} edit={edit} />
          </div>
          <div className="flex flex-col gap-4 xl:w-56 xl:flex-none">
            <div className="label">
              Element
              <div className="grid grid-cols-2 gap-1.5" role="radiogroup" aria-label="Element bearbeiten">
                {LAYERS.map((l) => (
                  <button key={l.value} type="button" role="radio" aria-checked={layer === l.value} onClick={() => setLayer(l.value)}
                    className={`tag !h-8 justify-center text-[13px] ${layer === l.value ? "!border-primary-600 !bg-primary-50 !text-primary-700" : "hover:border-line-strong"}`}>
                    {l.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="label">
              Beispielvideo
              <Segmented<"land" | "port"> label="Beispielvideo" value={portrait ? "port" : "land"} onChange={(v) => setPortrait(v === "port")}
                options={[{ value: "land", label: "Quer" }, { value: "port", label: "Hoch" }]} />
            </div>
            <Switch checked={snap} onChange={setSnap}><span className="inline-flex items-center gap-1.5"><Magnet size={14} /> Einrasten</span></Switch>
            <Switch checked={safeZone} onChange={setSafeZone}>Von Instagram verdeckt</Switch>
            <label className="label">
              Beispieltitel
              <textarea className="field !text-[13px]" rows={4} value={sampleTitle} onChange={(e) => setSampleTitle(e.target.value)} />
            </label>
            {!style.hook_enabled && !style.credit_enabled && <p className="hint">Dieses Preset rendert das Video ganz ohne Text.</p>}
            {overflow && account.hook_enabled && style.hook_enabled && <p role="alert" className="rounded-[10px] border border-warning bg-warning-bg px-3 py-2 text-[13px] text-ink">Der Titel ragt über den Rand und wird im Video abgeschnitten. Schrift kleiner, weniger Zeichen pro Zeile oder weiter zur Mitte schieben.</p>}
            {cut && account.hook_enabled && style.hook_enabled && <p className="hint">Der Titel ist zu lang und wird nach {style.hook_max_lines} Zeilen mit „…“ abgeschnitten.</p>}
            <p className="hint">Die Vorschau ist eine maßstabsgetreue Nachbildung mit der Render-Schrift. Ein echtes Probevideo erzeugt „Vorschau rendern“ oben rechts.</p>
          </div>
        </div>
      </Card>

      <div className="flex min-w-0 flex-col gap-4 md:gap-6">
        <Card>
          <CardHeader title="Presets" sub="Gelten für alle Accounts. Jeder Account wählt eins für seine Renders." />
          <div className="mb-4 flex flex-wrap gap-2" role="radiogroup" aria-label="Preset bearbeiten">
            {options.map((o) => (
              <button key={o.id ?? "default"} type="button" role="radio" aria-checked={selected === o.id} onClick={() => setSelected(o.id)}
                className={`tag !h-8 !px-3 text-[13px] ${selected === o.id ? "!border-primary-600 !bg-primary-50 !text-primary-700" : "hover:border-line-strong"}`}>
                {o.name}{activeId === o.id && <Check size={14} aria-label="aktiv" />}
              </button>
            ))}
          </div>
          <div className="mb-4 flex flex-wrap items-center gap-2 rounded-[10px] border border-line bg-surface-2 px-3 py-2">
            <span className="min-w-0 flex-1 text-ink">
              {current ? <>Preset <b>{current.name}</b></> : "Standard-Einstellungen"}
              {current && current.used_by.length > 0 && <span className="caption block">Genutzt von: {current.used_by.map((u) => u.name).join(", ")}</span>}
            </span>
            {activeId === selected ? <TonePill tone="success">für Renders aktiv</TonePill>
              : <button type="button" className="btn btn-sm" disabled={busy || dirty} title={dirty ? "Erst speichern" : undefined} onClick={() => activate(selected)}>Für Renders verwenden</button>}
          </div>
          <div className="flex flex-col gap-3">
            {current && (
              <div className="flex items-end gap-2">
                <label className="label min-w-0 flex-1">
                  Name
                  <input className="field" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
                </label>
                <button type="button" className="btn btn-primary" disabled={busy || !dirty} onClick={updatePreset}><Save size={16} /> Speichern</button>
                <button type="button" className="icon-btn !size-10 text-danger" title="Preset löschen" aria-label="Preset löschen" disabled={busy} onClick={() => setConfirmDelete(true)}><Trash2 size={16} /></button>
              </div>
            )}
            <div className="flex items-end gap-2">
              <label className="label min-w-0 flex-1">
                Als neues Preset speichern
                <input className="field" maxLength={60} value={newName} placeholder="z. B. Gelber Titel" onChange={(e) => setNewName(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); createPreset() } }} />
              </label>
              <button type="button" className={current ? "btn" : "btn btn-primary"} disabled={busy || !newName.trim()} onClick={createPreset}><Plus size={16} /> Neu</button>
            </div>
            {dirty && <button type="button" className="btn btn-ghost btn-sm self-start" onClick={() => { history.change(() => base); setName(current?.name ?? "") }}><RotateCcw size={14} /> Änderungen verwerfen</button>}
          </div>
        </Card>

        <Card>
          <Inspector layer={layer} style={style} set={set} patch={patch} hookAllowed={account.hook_enabled} onEnableHook={onEnableHook} onAlign={onAlign} />
        </Card>
      </div>

      <ConfirmDialog open={confirmDelete} title={`Preset „${current?.name ?? ""}“ löschen?`} confirmLabel="Löschen" onConfirm={remove} onClose={() => setConfirmDelete(false)} busy={busy}>
        {current && current.used_by.length > 0
          ? `Genutzt von ${current.used_by.map((u) => u.name).join(", ")}. Diese Accounts rendern danach wieder mit dem Standard.`
          : "Bereits gerenderte Videos bleiben unverändert."}
      </ConfirmDialog>
    </div>
  )
}
