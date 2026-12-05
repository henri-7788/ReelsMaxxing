export type Source = {
  id: number
  account_id: number
  subreddit: string
  sort: string
  time_filter: string
  min_score: number
  min_duration: number
  max_duration: number
  allow_nsfw: number
}

export type ScheduleMode = "times" | "interval"

export type Account = {
  id: number
  name: string
  ig_user_id: string
  ig_username: string
  token_expires_at: string
  token_refreshed_at: string
  has_token: boolean
  active: boolean
  posting_times: string
  /** "times": fixed daily times, "interval": every interval_hours from interval_start */
  schedule_mode: ScheduleMode
  interval_hours: number
  interval_start: string
  /** > interval_hours: random gap between the two ("every 6-8 hours"), 0 = fixed gap */
  interval_hours_max: number
  /** "Every X hours" only: workflow start times of today and the next two days, from the server */
  upcoming_slots?: string[]
  /** When the workflow switch was last turned on (UTC ISO), "" if never */
  workflow_since: string
  caption_template: string
  hashtags: string
  hook_enabled: boolean
  preset_id: number | null
  next_slot: string | null
  avatar_url: string | null
  created_at: string
  sources?: Source[]
}

export type Post = {
  id: number
  account_id: number
  account_name: string
  reddit_id: string
  subreddit: string
  title: string
  author: string
  permalink: string
  status: string
  media_file: string | null
  caption: string | null
  ig_media_id: string | null
  error: string | null
  slot: string | null
  muted?: number
  created_at: string
  updated_at: string
}

/** Live render state of a post while its status is "rendering" (from /ui-api/events) */
export type RenderProgress = {
  stage: "download" | "waiting" | "render" | "upload"
  /** 0–100, null while unknown (e.g. duration could not be read) */
  percent: number | null
}

export type Overview = {
  accounts: Account[]
  posts: Post[]
  due: { account_id: number; name: string; slot: string }[]
  stats: { by_status: Record<string, number>; published_7d: number }
}

export class ApiError extends Error {
  constructor(message: string, public status: number) {
    super(message)
  }
}

export async function api<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const res = await fetch(`/ui-api${path}`, {
    method: init?.method ?? "GET",
    headers: init?.body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    cache: "no-store",
    credentials: "same-origin",
  })
  if (!res.ok) {
    let msg = `Fehler ${res.status}`
    try {
      const data = await res.json()
      if (typeof data.detail === "string") msg = data.detail
      else if (Array.isArray(data.detail)) msg = data.detail.map((d: { msg: string }) => d.msg).join(", ")
    } catch {}
    throw new ApiError(msg, res.status)
  }
  return res.json() as Promise<T>
}

export type SubredditHit = { name: string; title: string; subscribers: number; over18: boolean; icon: string }

export type Stats = {
  days: number
  daily: { date: string; published: number; failed: number }[]
  heatmap: number[][]
  week: { published: number; failed: number }
  previous_week: { published: number; failed: number }
  by_status: Record<string, number>
  sources: { account_id: number; subreddit: string; total: number; published: number; failed: number; last: string | null }[]
}

export type SystemInfo = {
  cpu: number
  cores: number
  memory: { total: number; used: number; percent: number }
  disk: { total: number; used: number; free: number; percent: number }
  media: { count: number; bytes: number }
  temperature: number | null
  encoder: string
  uptime_seconds: number
  last_n8n_poll: number | null
  render: { rendering: { id: number; title: string; subreddit: string; created_at: string; account_name: string }[] }
  history: { t: number; cpu: number; ram: number }[]
  time: number
}

export type SettingsInfo = {
  reddit: { configured: boolean; client_id_set: boolean; secret_set: boolean; user_agent: string }
  api: { key_set: boolean; public_base_url: string; last_n8n_poll: number | null }
  instagram: { configured: boolean; app_id: string; config_id: string; redirect_uri: string; deauthorize_url: string; data_deletion_url: string; graph_api_base: string }
  ui_auth: boolean
  render: { encoder: string; x264_preset: string; width: number; height: number; loudness_lufs: number; preset_defaults: Record<string, unknown> }
  automation: { mode: "internal" | "n8n"; render_minutes: number; render_lead_minutes: number; plan_hours: number; slot_window_minutes: number; max_attempts_per_slot: number; media_retention_hours: number }
  timezone: string
  data_dir: string
}

export const STATUS_LABEL: Record<string, string> = {
  rendering: "Rendert",
  ready: "Bereit",
  scheduled: "Geplant",
  publishing: "Wird gepostet",
  published: "Gepostet",
  failed: "Fehler",
  preview: "Vorschau",
}

/** "scheduled" is derived: a rendered video that already belongs to a slot (UIDesign.md 6.7). */
export function displayStatus(p: Post): string {
  return p.status === "ready" && p.slot ? "scheduled" : p.status
}

/** Fixed order by account id; colours only from the template (UIDesign.md 3.1). */
const ACCOUNT_COLORS = ["#235EE8", "#6CAEFA", "#FF835B", "#22A35E", "#7B9EF2", "#1D4EC4", "#A1E2FF", "#939395"]
export function accountColor(id: number): string {
  return ACCOUNT_COLORS[(Math.max(1, id) - 1) % ACCOUNT_COLORS.length]
}

export function accountBody(a: Account, patch: Partial<Account> = {}) {
  const m = { ...a, ...patch }
  return {
    name: m.name, ig_user_id: m.ig_user_id, access_token: "", active: m.active, posting_times: m.posting_times,
    schedule_mode: m.schedule_mode ?? "times", interval_hours: m.interval_hours ?? 6, interval_start: m.interval_start || "08:00",
    interval_hours_max: m.interval_hours_max ?? 0,
    caption_template: m.caption_template, hashtags: m.hashtags, hook_enabled: m.hook_enabled,
  }
}

/** Days until the Instagram token expires, null if unknown (manually pasted token). */
export function tokenDaysLeft(a: Account): number | null {
  if (!a.has_token || !a.token_expires_at) return null
  return Math.floor((new Date(a.token_expires_at).getTime() - Date.now()) / 86_400_000)
}

/** Starts the Meta login (Unified Login, full page navigation, Meta redirects back to /account). */
export const instagramConnectUrl = (accountId?: number) => `/ui-api/instagram/connect${accountId ? `?account_id=${accountId}` : ""}`

export function parseTimes(raw: string): string[] {
  const out = new Set<string>()
  for (const part of raw.split(/[,; ]+/)) {
    const m = /^(\d{1,2})(?::(\d{1,2}))?$/.exec(part.trim())
    if (!m) continue
    const h = +m[1], min = +(m[2] ?? 0)
    if (h < 24 && min < 60) out.add(`${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`)
  }
  return [...out].sort()
}

/** Planned render block from /ui-api/plan (times in the server's time zone, ISO with offset) */
export type RenderBlock = {
  account_id: number; name: string; slot: string; start: string; end: string; state: "running" | "planned" | "late"
  /** "post": slot is the posting time (rendered before). "start": slot is the workflow start ("every X hours"), posted when ready */
  kind?: "post" | "start"
  post_at?: string
}
export type Plan = {
  slots: { account_id: number; slot: string }[]
  renders: RenderBlock[]
  blocked: { account_id: number; name: string; reason: string }[]
  now: string
  automation: "internal" | "n8n"
  render_minutes: number | null
  lead_minutes: number
}

/** Turns the workflow of an account on or off (autopilot: fetch, render, post) */
export const setWorkflow = (id: number, on: boolean) => api<Account>(`/accounts/${id}/workflow`, { method: "PUT", body: { on } })

/** Posting times of one day for the "every X hours" mode, as HH:MM (same rhythm as the server: counted from 2024-01-01). */
export function intervalTimes(hours: number, start: string, day = new Date()): string[] {
  const m = /^(\d{1,2}):(\d{2})$/.exec(start)
  if (!m || !(hours >= 0.5)) return []
  const step = hours * 3_600_000
  const anchor = Date.UTC(2024, 0, 1, +m[1], +m[2])
  const from = Date.UTC(day.getFullYear(), day.getMonth(), day.getDate())
  const out: string[] = []
  for (let t = anchor + Math.max(0, Math.ceil((from - anchor) / step)) * step; t < from + 86_400_000; t += step) {
    const d = new Date(t)
    out.push(`${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`)
  }
  return out
}

/** Posting times of an account on one day (HH:MM), for both modes. */
export const isRandomInterval = (a: Pick<Account, "schedule_mode" | "interval_hours" | "interval_hours_max">) =>
  a.schedule_mode === "interval" && (a.interval_hours_max ?? 0) > a.interval_hours

export function dayTimes(a: Pick<Account, "schedule_mode" | "interval_hours" | "interval_start" | "posting_times" | "interval_hours_max" | "upcoming_slots">, day = new Date()): string[] {
  if (a.schedule_mode === "interval" && a.upcoming_slots) return a.upcoming_slots.filter((s) => s.startsWith(dayKey(day))).map((s) => s.slice(11))
  return a.schedule_mode === "interval" ? intervalTimes(a.interval_hours, a.interval_start, day) : parseTimes(a.posting_times)
}

export function scheduleLabel(a: Pick<Account, "schedule_mode" | "interval_hours" | "interval_start" | "posting_times" | "interval_hours_max">): string {
  const h = (n: number) => String(n).replace(".", ",")
  if (isRandomInterval(a)) return `zufällig alle ${h(a.interval_hours)}–${h(a.interval_hours_max)} h`
  if (a.schedule_mode === "interval") return `alle ${h(a.interval_hours)} h ab ${a.interval_start}`
  const t = parseTimes(a.posting_times)
  return t.length ? `täglich ${t.join(", ")}` : "keine Zeiten"
}

export type AccountIssue = { tone: "danger" | "warning" | "muted" | "success"; label: string }
export function accountIssue(a: Account, posts: Post[] = []): AccountIssue {
  const last = posts.find((p) => p.account_id === a.id && (p.status === "published" || p.status === "failed"))
  if (last?.status === "failed") return { tone: "danger", label: "Fehler" }
  if (!a.ig_user_id || !a.has_token) return { tone: "warning", label: "Instagram fehlt" }
  if (tokenDaysLeft(a) !== null && tokenDaysLeft(a)! < 7) return { tone: "warning", label: "Token läuft ab" }
  if (a.sources && a.sources.length === 0) return { tone: "warning", label: "Keine Quellen" }
  if (!a.active) return { tone: "muted", label: "Workflow aus" }
  return { tone: "success", label: "Workflow an" }
}

const nf = new Intl.NumberFormat("de-DE")
export const fmt = (n: number) => nf.format(n)
export function fmtBytes(b: number): string {
  if (b >= 1e9) return `${(b / 1e9).toLocaleString("de-DE", { maximumFractionDigits: 1 })} GB`
  if (b >= 1e6) return `${Math.round(b / 1e6)} MB`
  return `${Math.round(b / 1e3)} kB`
}
export function relTime(iso: string | number | null): string {
  if (!iso) return "–"
  const t = typeof iso === "number" ? iso * 1000 : new Date(iso).getTime()
  const s = Math.max(0, Math.round((Date.now() - t) / 1000))
  if (s < 60) return "gerade eben"
  if (s < 3600) return `vor ${Math.floor(s / 60)} min`
  if (s < 86400) return `vor ${Math.floor(s / 3600)} h`
  return `vor ${Math.floor(s / 86400)} T`
}
export function fmtDateTime(iso: string): string {
  return new Date(iso).toLocaleString("de-DE", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })
}
export function dayKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}
export function trend(now: number, before: number): number | null {
  if (!before) return null
  return ((now - before) / before) * 100
}
export function formatSlot(slot: string | null): string {
  if (!slot) return "–"
  const [date, time] = slot.split(" ")
  const [y, m, d] = date.split("-").map(Number)
  const today = new Date()
  const tomorrow = new Date(Date.now() + 86_400_000)
  const same = (a: Date) => a.getFullYear() === y && a.getMonth() + 1 === m && a.getDate() === d
  if (same(today)) return `heute ${time}`
  if (same(tomorrow)) return `morgen ${time}`
  return `${String(d).padStart(2, "0")}.${String(m).padStart(2, "0")}. ${time}`
}

// ---- Instagram statistics (/ui-api/insights) -------------------------------
export type DailyKey = "views" | "reach" | "accounts_engaged" | "total_interactions" | "likes" | "comments" | "shares" | "saves" | "follows" | "unfollows" | "profile_links_taps"

export type Reel = {
  ig_media_id: string
  account_id: number
  permalink: string | null
  caption: string | null
  thumbnail_url: string | null
  posted_at: string
  views: number | null
  reach: number | null
  likes: number | null
  comments: number | null
  shares: number | null
  saved: number | null
  interactions: number | null
  /** Engagement rate in percent: interactions / reach */
  er: number | null
  avg_watch_s: number | null
  skip_rate: number | null
  reposts: number | null
  insights_at: string | null
  post_id: number | null
  subreddit: string | null
  title: string | null
}

export type ReelStats = { reels: number; avg_views: number | null; avg_er: number | null; avg_watch_s: number | null }

export type InsightsAccount = {
  account_id: number
  name: string
  username: string
  connected: boolean
  followers: number | null
  followers_delta: number | null
  media_count: number | null
  reels_tracked: number
  reels_window: number
  views: number | null
  avg_views: number | null
  avg_er: number | null
  last_ok: string | null
  last_run: string | null
  error: string | null
  insights_denied: boolean
  paused_until: string | null
}

export type InsightsSync = { running: boolean; last_run: number | null; next_run: number | null; interval_minutes: number; max_calls: number; manual_wait: number }

export type Insights = {
  days: number
  configured: boolean
  has_data: boolean
  followers: number | null
  followers_delta: number | null
  totals: Record<DailyKey, number | null>
  previous: Record<DailyKey, number | null>
  reel_stats: ReelStats
  reel_stats_previous: ReelStats
  daily: ({ date: string; followers: number | null } & Record<DailyKey, number | null>)[]
  reels: Reel[]
  heatmap_views: number[][]
  heatmap_reels: number[][]
  subreddits: { account_id: number; subreddit: string; reels: number; total_views: number; avg_views: number | null; avg_er: number | null }[]
  accounts: InsightsAccount[]
  sync: InsightsSync
}

export type ReelHistory = { ig_media_id: string; posted_at: string; history: { taken_at: string; views: number | null; reach: number | null; likes: number | null; comments: number | null; shares: number | null; saved: number | null }[] }

export function insightsPath(accountId: number | null, days: number) {
  return `/insights?days=${days}${accountId ? `&account_id=${accountId}` : ""}`
}

/** 12.345 → "12.345", 1.234.567 → "1,2 Mio." */
export function fmtCompact(n: number | null | undefined): string {
  if (n == null) return "–"
  if (Math.abs(n) >= 1e6) return `${(n / 1e6).toLocaleString("de-DE", { maximumFractionDigits: 1 })} Mio.`
  if (Math.abs(n) >= 1e5) return `${Math.round(n / 1e3).toLocaleString("de-DE")} Tsd.`
  return nf.format(Math.round(n))
}

export function fmtPct(n: number | null | undefined, digits = 1): string {
  return n == null ? "–" : `${n.toLocaleString("de-DE", { maximumFractionDigits: digits })} %`
}
