"use client"

import { ChevronRight, Cpu, Film, HardDrive, MemoryStick, ChartLine, Clock, Thermometer, Zap } from "lucide-react"
import Link from "next/link"
import { useMemo, useState } from "react"
import { AreaChart, type Point } from "@/components/charts/AreaChart"
import { Heatmap } from "@/components/charts/Heatmap"
import { RingGauge } from "@/components/charts/RingGauge"
import { Card, CardHeader, EmptyState, ErrorState, Segmented, Skeleton } from "@/components/ui/kit"
import { fmt, fmtBytes, dayTimes, insightsPath, relTime, type Account, type Insights, type Stats, type SystemInfo } from "@/lib/api"
import { useApi } from "@/lib/data"

const MONTHS = ["Jan", "Feb", "Mär", "Apr", "Mai", "Jun", "Jul", "Aug", "Sep", "Okt", "Nov", "Dez"]
type Range = "week" | "month" | "year"
/** Instagram metrics (from /ui-api/insights) and our own counts (from /ui-api/stats) */
type Metric = "views" | "reach" | "accounts_engaged" | "total_interactions" | "likes" | "followers" | "follows" | "published" | "failed"
const RANGE_DAYS: Record<Range, number> = { week: 7, month: 30, year: 365 }
const METRICS: { value: Metric; label: string; unit: string; ig: boolean }[] = [
  { value: "views", label: "Views", unit: "Views", ig: true },
  { value: "reach", label: "Reichweite", unit: "erreichte Konten", ig: true },
  { value: "accounts_engaged", label: "Interagierende Konten", unit: "Konten", ig: true },
  { value: "total_interactions", label: "Interaktionen", unit: "Interaktionen", ig: true },
  { value: "likes", label: "Likes", unit: "Likes", ig: true },
  { value: "followers", label: "Follower", unit: "Follower", ig: true },
  { value: "follows", label: "Neue Follower", unit: "neue Follower", ig: true },
  { value: "published", label: "Gepostete Reels", unit: "gepostete Reels", ig: false },
  { value: "failed", label: "Fehler", unit: "Fehler", ig: false },
]

export function statsPath(accountId: number | null, days: number) {
  return `/stats?days=${days}${accountId ? `&account_id=${accountId}` : ""}`
}

type Row = { date: string; value: number | null }

function toPoints(rows: Row[], range: Range, last: boolean): Point[] {
  if (range !== "year") {
    return rows.map((d) => {
      const [y, m, day] = d.date.split("-").map(Number)
      return { label: `${day}. ${MONTHS[m - 1]}`, tip: `${day}. ${MONTHS[m - 1]} ${y}`, value: d.value ?? 0 }
    })
  }
  // per month: sum, or the last known value for stock numbers like followers
  const byMonth = new Map<string, number>()
  for (const d of rows) {
    const k = d.date.slice(0, 7)
    if (last) { if (d.value != null) byMonth.set(k, d.value); else if (!byMonth.has(k)) byMonth.set(k, 0) }
    else byMonth.set(k, (byMonth.get(k) ?? 0) + (d.value ?? 0))
  }
  return [...byMonth].map(([k, v]) => {
    const [y, m] = k.split("-").map(Number)
    return { label: `${MONTHS[m - 1]} ${String(y).slice(2)}`, tip: `${MONTHS[m - 1]} ${y}`, value: v }
  })
}

/** Template: "Active Users". Views per day from Instagram, or our own posted reels / errors (UIDesign.md 6.5). */
export function PerformanceCard({ accountId, className = "", footerLink = true, height, initialMetric }: { accountId: number | null; className?: string; footerLink?: boolean; height?: number; initialMetric?: Metric }) {
  const [range, setRange] = useState<Range>("month")
  const [chosen, setMetric] = useState<Metric | null>(initialMetric ?? null)
  const [table, setTable] = useState(false)
  const stats = useApi<Stats>(statsPath(accountId, RANGE_DAYS[range]), 60_000)
  const ig = useApi<Insights>(insightsPath(accountId, RANGE_DAYS[range]), 5 * 60_000)
  const igHas = !!ig.data?.daily.some((d) => d.views != null || d.followers != null)
  // Default: Views as soon as Instagram numbers exist, otherwise posted reels
  const metric: Metric = chosen ?? (igHas ? (ig.data!.daily.some((d) => d.views != null) ? "views" : "followers") : "published")
  const meta = METRICS.find((m) => m.value === metric)!
  const src = meta.ig ? ig : stats
  const { data, error, loading, reload } = src
  const points = useMemo(() => {
    if (meta.ig) {
      if (!ig.data) return []
      let rows: Row[] = ig.data.daily.map((d) => ({ date: d.date, value: d[metric as keyof typeof d] as number | null }))
      if (metric === "followers") {
        const first = rows.findIndex((r) => r.value != null)
        rows = first < 0 ? [] : rows.slice(first)
      }
      return toPoints(rows, range, metric === "followers")
    }
    return stats.data ? toPoints(stats.data.daily.map((d) => ({ date: d.date, value: d[metric as "published" | "failed"] })), range, false) : []
  }, [ig.data, stats.data, metric, meta.ig, range])
  const total = metric === "followers" ? points.at(-1)?.value ?? 0 : points.reduce((a, p) => a + p.value, 0)
  const hasValues = meta.ig ? (ig.data?.daily.some((d) => d[metric as keyof typeof d] != null) ?? false) : total > 0

  return (
    <Card className={className} pad={false}>
      <div className="card-pad flex flex-1 flex-col !pb-4">
        <CardHeader title="Reels-Performance" sub={data && hasValues ? (metric === "followers" ? `${fmt(total)} Follower` : `${fmt(total)} ${meta.unit} im Zeitraum`) : undefined} menu={[{ label: table ? "Als Diagramm anzeigen" : "Als Tabelle anzeigen", onSelect: () => setTable((t) => !t) }]}>
          <select className="field !min-h-8 !w-auto max-w-[9.5rem] !py-1 !pl-2.5 text-[13px] sm:max-w-none" aria-label="Kennzahl" value={metric} onChange={(e) => setMetric(e.target.value as Metric)}>
            <optgroup label="Instagram">{METRICS.filter((m) => m.ig).map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}</optgroup>
            <optgroup label="ReelsMaxxing">{METRICS.filter((m) => !m.ig).map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}</optgroup>
          </select>
        </CardHeader>
        {error && !data ? (
          <ErrorState message={error} onRetry={reload} />
        ) : loading && !data ? (
          <Skeleton className="h-[260px]" />
        ) : !hasValues ? (
          <EmptyState icon={ChartLine} title="Noch zu wenig Daten" text={meta.ig ? "Instagram-Statistiken kommen mit dem nächsten Abruf (stündlich). Dafür muss der Account mit Instagram verbunden sein." : "Sobald Reels gepostet werden, erscheint hier der Verlauf."} />
        ) : table ? (
          <div className="max-h-[260px] overflow-auto rounded-[10px] border border-line">
            <table className="data-table">
              <thead><tr><th>Zeitraum</th><th className="num">{meta.label}</th></tr></thead>
              <tbody>{[...points].reverse().map((p) => <tr key={p.tip}><td>{p.tip}</td><td className="num">{fmt(p.value)}</td></tr>)}</tbody>
            </table>
          </div>
        ) : (
          <AreaChart points={points} unit={meta.unit} height={height} />
        )}
      </div>
      <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-4 py-4 md:px-6">
        <Segmented<Range> label="Zeitraum" value={range} onChange={setRange} options={[{ value: "week", label: "Woche" }, { value: "month", label: "Monat" }, { value: "year", label: "Jahr" }]} />
        {footerLink && <Link href="/stats" className="btn">Statistiken öffnen <ChevronRight size={16} /></Link>}
      </footer>
    </Card>
  )
}

/** Template: "User by time of day", reused for the best posting times (UIDesign.md 6.4). */
export function PostingTimesCard({ accountId, account, className = "" }: { accountId: number | null; account: Account | null; className?: string }) {
  const [table, setTable] = useState(false)
  const [chosen, setMode] = useState<"views" | "count" | null>(null)
  const { data, error, loading, reload } = useApi<Stats>(statsPath(accountId, 30), 60_000)
  const ig = useApi<Insights>(insightsPath(accountId, 30), 5 * 60_000)
  const hasViews = !!ig.data?.heatmap_reels.some((r) => r.some((v) => v > 0))
  const mode = chosen ?? (hasViews ? "views" : "count")
  const slots = useMemo(() => (account ? [...new Set(dayTimes(account).map((t) => +t.slice(0, 2)))] : []), [account])
  const grid = mode === "views" ? ig.data?.heatmap_views ?? [] : data?.heatmap ?? []
  const any = grid.some((r) => r.some((v) => v > 0))
  return (
    <Card className={className}>
      <CardHeader title="Beste Posting-Zeiten" sub={mode === "views" ? "Ø Views der Reels nach Wochentag und Uhrzeit des Postens" : "Gepostete Reels nach Wochentag und Uhrzeit"} menu={[{ label: table ? "Als Heatmap anzeigen" : "Als Tabelle anzeigen", onSelect: () => setTable((t) => !t) }]}>
        <select className="field !min-h-8 !w-auto !py-1 !pl-2.5 text-[13px]" aria-label="Wert" value={mode} onChange={(e) => setMode(e.target.value as "views" | "count")}>
          <option value="views">Ø Views</option>
          <option value="count">Anzahl Posts</option>
        </select>
      </CardHeader>
      {error && !data ? (
        <ErrorState message={error} onRetry={reload} />
      ) : loading && !data ? (
        <div className="flex flex-col gap-[3px]">{Array.from({ length: 7 }, (_, i) => <Skeleton key={i} className="h-[22px]" />)}</div>
      ) : (
        <>
          <Heatmap data={grid.length ? grid : Array.from({ length: 7 }, () => Array(24).fill(0))} slots={slots} asTable={table} unit={mode === "views" ? "Ø Views" : "Reels"} />
          {!any && <p className="caption mt-3">{mode === "views" ? "Noch keine Views von Instagram. Sie kommen mit dem nächsten Abruf, sobald der Account verbunden ist" : "Noch keine geposteten Reels. Nach etwa einer Woche erscheinen hier Muster"}{slots.length ? "; die umrandeten Felder sind die eingestellten Slots" : ""}.</p>}
        </>
      )}
    </Card>
  )
}

export function loadColor(percent: number) {
  return percent > 85 ? "var(--danger)" : percent > 60 ? "var(--warning)" : "var(--primary-600)"
}

/** Replaces "Sessions by device": load of the mini PC (UIDesign.md 6.6). */
export function MiniPcCard({ system, error, className = "", size = 200 }: { system: SystemInfo | null; error?: string | null; className?: string; size?: number }) {
  const rows = system
    ? [
        { icon: MemoryStick, label: "RAM", value: `${fmtBytes(system.memory.used)} / ${fmtBytes(system.memory.total)}` },
        { icon: HardDrive, label: "Speicher frei", value: fmtBytes(system.disk.free) },
        { icon: Film, label: "Render-Warteschlange", value: `${system.render.rendering.length} ${system.render.rendering.length === 1 ? "Video" : "Videos"}` },
        { icon: Zap, label: "Encoder", value: system.encoder === "vaapi" ? "VAAPI" : "CPU (libx264)" },
        ...(system.temperature != null ? [{ icon: Thermometer, label: "Temperatur", value: `${Math.round(system.temperature)} °C` }] : []),
      ]
    : []
  return (
    <Card className={className}>
      <CardHeader title="Mini-PC" menu={[{ label: "System öffnen", onSelect: () => (window.location.href = "/system") }]}>
        {system && <span className="caption flex items-center gap-1.5"><span className="size-1.5 rounded-full bg-success" /> live</span>}
      </CardHeader>
      {!system && error ? (
        <ErrorState message={error} />
      ) : !system ? (
        <div className="flex flex-col items-center gap-5"><Skeleton className="!rounded-full" /><Skeleton className="h-24 w-full" /></div>
      ) : (
        <>
          <RingGauge size={size} total={100} segments={[{ value: Math.max(1, system.cpu), color: loadColor(system.cpu) }]} label={`CPU-Last ${Math.round(system.cpu)} Prozent`}>
            <Cpu size={18} strokeWidth={1.5} className="text-primary-600" />
            <span className="display mt-1">{Math.round(system.cpu)} %</span>
            <span className="caption">CPU-Last</span>
          </RingGauge>
          <ul className="mt-6 flex flex-col gap-3">
            {rows.map((r) => (
              <li key={r.label} className="flex items-center gap-3">
                <r.icon size={18} strokeWidth={1.5} className="flex-none text-primary-600" />
                <span className="flex-1 truncate font-medium text-ink">{r.label}</span>
                <span className="font-semibold text-ink tabular">{r.value}</span>
              </li>
            ))}
          </ul>
          <p className="caption mt-4 flex items-center gap-1.5"><Clock size={12} /> n8n zuletzt: {system.last_n8n_poll ? relTime(system.last_n8n_poll) : "noch nicht seit dem Start"}</p>
        </>
      )}
    </Card>
  )
}
