"use client"

import { ArrowDown, ArrowUp, ExternalLink, Eye, Heart, Clapperboard, RefreshCw, Sparkles, Users, X } from "lucide-react"
import Link from "next/link"
import { useCallback, useEffect, useMemo, useState } from "react"
import { AreaChart, type Point } from "@/components/charts/AreaChart"
import { KpiCard, type Kpi } from "@/components/charts/KpiCard"
import { AccountDot, Banner, Card, CardHeader, EmptyState, ErrorState, Skeleton, SkeletonRows } from "@/components/ui/kit"
import { api, fmt, fmtCompact, fmtDateTime, fmtPct, insightsPath, relTime, trend, type Insights, type Reel, type ReelHistory } from "@/lib/api"
import { useApi, useData } from "@/lib/data"

export function useInsights(accountId: number | null, days: number) {
  return useApi<Insights>(insightsPath(accountId, days), 5 * 60_000)
}

/** Follower · Views · Ø Views pro Reel · Engagement-Rate (UIDesign.md 6.3, insights KPIs). */
export function InsightsKpis({ data, loading, days }: { data: Insights | null; loading: boolean; days: number }) {
  const d = data
  const views = d?.totals.views ?? null
  const items: Kpi[] = [
    {
      label: "Follower", value: fmtCompact(d?.followers), icon: Users,
      note: d?.followers_delta != null ? `${d.followers_delta >= 0 ? "+" : "−"}${fmt(Math.abs(d.followers_delta))} in ${days} Tagen` : "Verlauf entsteht ab heute",
    },
    { label: `Views (${days} Tage)`, value: fmtCompact(views), icon: Eye, delta: d && views != null && d.previous.views ? trend(views, d.previous.views) : null, note: views == null ? "noch keine Insights" : undefined },
    { label: "Ø Views pro Reel", value: fmtCompact(d?.reel_stats.avg_views), icon: Sparkles, delta: d?.reel_stats.avg_views != null && d.reel_stats_previous.avg_views ? trend(d.reel_stats.avg_views, d.reel_stats_previous.avg_views) : null, note: d ? `${d.reel_stats.reels} Reels im Zeitraum` : undefined },
    { label: "Engagement-Rate", value: fmtPct(d?.reel_stats.avg_er), icon: Heart, delta: d?.reel_stats.avg_er != null && d.reel_stats_previous.avg_er ? trend(d.reel_stats.avg_er, d.reel_stats_previous.avg_er) : null, note: "Interaktionen ÷ Reichweite" },
  ]
  return <KpiCard row items={items} loading={loading && !d} vs={days === 7 ? "Vorwoche" : "Vorzeitraum"} />
}

/** Status of the Instagram sync: last run, problems, permission hint and "Jetzt aktualisieren". */
export function SyncStatus({ data, accountId, onRefreshed }: { data: Insights | null; accountId: number | null; onRefreshed: () => void }) {
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const refresh = async () => {
    setBusy(true)
    setMsg(null)
    try {
      const r = await api<{ started: boolean; sync: Insights["sync"] }>("/insights/refresh", { method: "POST", body: { account_id: accountId } })
      setMsg(r.started ? "Wird aktualisiert. Das dauert je nach Anzahl Reels ein bis zwei Minuten." : r.sync.running ? "Läuft bereits." : `Gerade erst aktualisiert, wieder möglich in ${Math.ceil(r.sync.manual_wait / 60)} min.`)
      if (r.started) setTimeout(onRefreshed, 45_000)
    } catch (e) {
      setMsg((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  if (!data) return null
  const connected = data.accounts.filter((a) => a.connected)
  const denied = connected.filter((a) => a.insights_denied)
  const failing = connected.filter((a) => a.error)
  const last = connected.map((a) => a.last_ok).filter(Boolean).sort().at(-1) ?? null
  return (
    <div className="flex flex-col gap-2">
      {connected.length === 0 && (
        <Banner tone="warning">Kein Account ist mit Instagram verbunden, deshalb gibt es noch keine Statistiken. <Link className="link font-medium" href="/accounts">Accounts öffnen</Link></Banner>
      )}
      {denied.length > 0 && (
        <Banner tone="warning">
          {denied.length === 1 ? `„${denied[0].name}“` : `${denied.length} Accounts`}: Instagram erlaubt keine Insights (Views, Reichweite). Follower, Likes und Kommentare kommen trotzdem.
          {" "}In der Meta-App die Berechtigung <code className="font-mono text-[13px]">instagram_manage_insights</code> zur Login-Konfiguration hinzufügen und den Account neu verbinden.
        </Banner>
      )}
      {failing.map((a) => (
        <Banner key={a.account_id} tone="danger">„{a.name}“: {a.error}{a.paused_until ? ` · nächster Versuch ${relTime(a.paused_until).replace("vor ", "in ")}` : ""}</Banner>
      ))}
      <div className="flex flex-wrap items-center gap-3">
        <span className="caption flex items-center gap-1.5">
          <Clapperboard size={14} />
          {data.sync.running ? "Aktualisiert gerade…" : last ? `Zuletzt aktualisiert ${relTime(last)}` : "Noch nicht abgerufen"}
          {data.sync.interval_minutes > 0 ? ` · automatisch alle ${data.sync.interval_minutes} min` : " · automatischer Abruf aus"}
        </span>
        <button type="button" className="btn btn-sm" onClick={refresh} disabled={busy || data.sync.running || connected.length === 0}>
          <RefreshCw size={14} className={busy || data.sync.running ? "animate-spin" : ""} /> Jetzt aktualisieren
        </button>
        {msg && <span className="caption" role="status">{msg}</span>}
      </div>
    </div>
  )
}

type SortKey = "posted_at" | "views" | "reach" | "likes" | "comments" | "shares" | "saved" | "er" | "avg_watch_s" | "skip_rate"
const COLS: { key: SortKey; label: string; fmt: (r: Reel) => string; hideSm?: boolean }[] = [
  { key: "views", label: "Views", fmt: (r) => fmtCompact(r.views) },
  { key: "reach", label: "Reichweite", fmt: (r) => fmtCompact(r.reach), hideSm: true },
  { key: "likes", label: "Likes", fmt: (r) => fmtCompact(r.likes) },
  { key: "comments", label: "Komm.", fmt: (r) => fmtCompact(r.comments), hideSm: true },
  { key: "shares", label: "Geteilt", fmt: (r) => fmtCompact(r.shares), hideSm: true },
  { key: "saved", label: "Gespeichert", fmt: (r) => fmtCompact(r.saved), hideSm: true },
  { key: "er", label: "ER", fmt: (r) => fmtPct(r.er) },
  { key: "avg_watch_s", label: "Ø Wiedergabe", fmt: (r) => (r.avg_watch_s == null ? "–" : `${r.avg_watch_s.toLocaleString("de-DE")} s`), hideSm: true },
  { key: "skip_rate", label: "Skip-Rate", fmt: (r) => fmtPct(r.skip_rate), hideSm: true },
]

function reelTitle(r: Reel) {
  return r.title || r.caption?.split("\n")[0] || "Reel ohne Text"
}

export function ReelThumb({ r, size = 40 }: { r: Reel; size?: number }) {
  const [failed, setFailed] = useState(false)
  return r.thumbnail_url && !failed ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={r.thumbnail_url} alt="" width={size} height={Math.round(size * 16 / 9)} loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)}
      className="flex-none rounded-[6px] bg-surface-2 object-cover" style={{ width: size, height: Math.round(size * 16 / 9) }} />
  ) : (
    <span className="flex flex-none items-center justify-center rounded-[6px] bg-surface-2 text-ink-3" style={{ width: size, height: Math.round(size * 16 / 9) }}><Clapperboard size={16} /></span>
  )
}

/** Sortable table of Reels with their Instagram numbers. */
export function ReelTable({ reels, limit, showAccount = true, defaultSort = "views", onOpen }: { reels: Reel[]; limit?: number; showAccount?: boolean; defaultSort?: SortKey; onOpen: (r: Reel) => void }) {
  const { accounts } = useData()
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: defaultSort, desc: true })
  const rows = useMemo(() => {
    const val = (r: Reel) => (sort.key === "posted_at" ? new Date(r.posted_at).getTime() : r[sort.key])
    const out = [...reels].sort((a, b) => {
      const x = val(a), y = val(b)
      if (x == null && y == null) return 0
      if (x == null) return 1
      if (y == null) return -1
      return sort.desc ? (y as number) - (x as number) : (x as number) - (y as number)
    })
    return limit ? out.slice(0, limit) : out
  }, [reels, sort, limit])
  const name = (id: number) => accounts.find((a) => a.id === id)?.name ?? `#${id}`
  const head = (key: SortKey, label: string, cls = "num") => (
    <th className={cls} aria-sort={sort.key === key ? (sort.desc ? "descending" : "ascending") : "none"}>
      <button type="button" className="inline-flex items-center gap-1 font-[inherit] uppercase [letter-spacing:inherit] hover:text-ink" onClick={() => setSort((s) => ({ key, desc: s.key === key ? !s.desc : true }))}>
        {label}{sort.key === key && (sort.desc ? <ArrowDown size={12} /> : <ArrowUp size={12} />)}
      </button>
    </th>
  )
  return (
    <>
    <div className="hidden overflow-x-auto md:block">
      <table className="data-table">
        <thead>
          <tr>
            <th>Reel</th>
            {showAccount && <th className="hidden md:table-cell">Account</th>}
            {head("posted_at", "Gepostet")}
            {COLS.map((c) => <th key={c.key} className={c.hideSm ? "hidden lg:table-cell num" : "num"} aria-sort={sort.key === c.key ? (sort.desc ? "descending" : "ascending") : "none"}>
              <button type="button" className="inline-flex items-center gap-1 font-[inherit] uppercase [letter-spacing:inherit] hover:text-ink" onClick={() => setSort((s) => ({ key: c.key, desc: s.key === c.key ? !s.desc : true }))}>
                {c.label}{sort.key === c.key && (sort.desc ? <ArrowDown size={12} /> : <ArrowUp size={12} />)}
              </button>
            </th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.ig_media_id} className="cursor-pointer hover:bg-hover" onClick={() => onOpen(r)}>
              <td className="max-w-[320px]">
                <button type="button" className="flex min-w-0 items-center gap-3 text-left" onClick={(e) => { e.stopPropagation(); onOpen(r) }}>
                  <ReelThumb r={r} size={28} />
                  <span className="min-w-0">
                    <span className="block truncate font-medium text-ink">{reelTitle(r)}</span>
                    <span className="caption block truncate">{r.subreddit ? `r/${r.subreddit}` : "nicht über ReelsMaxxing gepostet"}</span>
                  </span>
                </button>
              </td>
              {showAccount && <td className="hidden md:table-cell"><span className="flex items-center gap-2 whitespace-nowrap"><AccountDot id={r.account_id} /> {name(r.account_id)}</span></td>}
              <td className="num whitespace-nowrap text-ink-3">{fmtDateTime(r.posted_at)}</td>
              {COLS.map((c) => <td key={c.key} className={`${c.hideSm ? "hidden lg:table-cell " : ""}num whitespace-nowrap ${c.key === "views" ? "font-semibold text-ink" : ""}`}>{c.fmt(r)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
    {/* Phones: one line per Reel with the most important numbers */}
    <ul className="flex flex-col divide-y divide-line md:hidden">
      {rows.map((r) => (
        <li key={r.ig_media_id}>
          <button type="button" className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-hover" onClick={() => onOpen(r)}>
            <ReelThumb r={r} size={32} />
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium text-ink">{reelTitle(r)}</span>
              <span className="caption block truncate">{showAccount ? `${name(r.account_id)} · ` : ""}{fmtDateTime(r.posted_at)}</span>
            </span>
            <span className="flex-none text-right">
              <span className="block font-semibold text-ink tabular">{fmtCompact(r.views)}</span>
              <span className="caption block tabular">{sort.key === "views" || sort.key === "posted_at" ? `ER ${fmtPct(r.er)}` : `${COLS.find((c) => c.key === sort.key)?.label} ${COLS.find((c) => c.key === sort.key)?.fmt(r)}`}</span>
            </span>
          </button>
        </li>
      ))}
    </ul>
    </>
  )
}

/** Drawer with the numbers of one Reel and its growth since posting. */
export function ReelDrawer({ reel, onClose }: { reel: Reel | null; onClose: () => void }) {
  const { accounts } = useData()
  const hist = useApi<ReelHistory>(reel ? `/insights/media/${reel.ig_media_id}` : null)
  const [metric, setMetric] = useState<"views" | "reach" | "likes">("views")
  useEffect(() => {
    if (!reel) return
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose()
    document.addEventListener("keydown", onKey)
    document.body.style.overflow = "hidden"
    return () => {
      document.removeEventListener("keydown", onKey)
      document.body.style.overflow = ""
    }
  }, [reel, onClose])
  const points: Point[] = useMemo(() => {
    const posted = reel ? new Date(reel.posted_at).getTime() : 0
    return (hist.data?.history ?? []).filter((h) => h[metric] != null).map((h) => {
      const hrs = (new Date(h.taken_at).getTime() - posted) / 3_600_000
      const label = hrs < 48 ? `${Math.round(hrs)} h` : `${Math.round(hrs / 24)} T`
      return { label, tip: `${fmtDateTime(h.taken_at)} · ${label} nach dem Posten`, value: h[metric] as number }
    })
  }, [hist.data, metric, reel])
  if (!reel) return null
  const acc = accounts.find((a) => a.id === reel.account_id)
  const cells: [string, string][] = [
    ["Views", fmtCompact(reel.views)], ["Reichweite", fmtCompact(reel.reach)], ["Likes", fmtCompact(reel.likes)],
    ["Kommentare", fmtCompact(reel.comments)], ["Geteilt", fmtCompact(reel.shares)], ["Gespeichert", fmtCompact(reel.saved)],
    ["Engagement-Rate", fmtPct(reel.er)], ["Ø Wiedergabe", reel.avg_watch_s == null ? "–" : `${reel.avg_watch_s.toLocaleString("de-DE")} s`],
    ["Skip-Rate (3 s)", fmtPct(reel.skip_rate)],
  ]
  const unit = { views: "Views", reach: "Reichweite", likes: "Likes" }[metric]
  return (
    <div className="fixed inset-0 z-[55]" role="dialog" aria-modal="true" aria-label={`Reel: ${reelTitle(reel)}`}>
      <button type="button" className="absolute inset-0 bg-[var(--overlay)]" aria-label="Schließen" onClick={onClose} />
      <aside className="absolute inset-0 flex flex-col overflow-y-auto bg-surface shadow-lg md:inset-y-0 md:left-auto md:w-[520px] md:border-l md:border-line">
        <header className="sticky top-0 z-10 flex items-center justify-between gap-3 border-b border-line bg-surface px-5 py-3">
          <span className="flex min-w-0 items-center gap-2"><AccountDot id={reel.account_id} /><span className="truncate font-medium text-ink">{acc?.name ?? "Reel"}</span><span className="caption">· {fmtDateTime(reel.posted_at)}</span></span>
          <button type="button" className="icon-btn" aria-label="Schließen" onClick={onClose} autoFocus><X size={20} /></button>
        </header>
        <div className="flex flex-col gap-5 p-5">
          <div className="flex gap-4">
            <ReelThumb r={reel} size={72} />
            <div className="min-w-0">
              <h2 className="card-title">{reelTitle(reel)}</h2>
              {reel.subreddit && <p className="caption mt-1">Quelle: r/{reel.subreddit}</p>}
              <p className="caption mt-1">Zahlen von {reel.insights_at ? relTime(reel.insights_at) : "–"}</p>
            </div>
          </div>
          <dl className="grid grid-cols-3 gap-2">
            {cells.map(([k, v]) => (
              <div key={k} className="rounded-[10px] border border-line px-3 py-2.5">
                <dt className="caption">{k}</dt>
                <dd className="mt-0.5 text-base font-semibold text-ink tabular">{v}</dd>
              </div>
            ))}
          </dl>
          <section>
            <div className="mb-3 flex items-center justify-between gap-3">
              <h3 className="card-title">Verlauf seit dem Posten</h3>
              <select className="field !min-h-8 !w-auto !py-1 !pl-2.5 text-[13px]" aria-label="Kennzahl" value={metric} onChange={(e) => setMetric(e.target.value as typeof metric)}>
                <option value="views">Views</option>
                <option value="reach">Reichweite</option>
                <option value="likes">Likes</option>
              </select>
            </div>
            {hist.loading && !hist.data ? <Skeleton className="h-[200px]" /> : points.length < 2 ? (
              <p className="caption">Der Verlauf entsteht mit jedem Abruf: in den ersten zwei Tagen stündlich, danach seltener.</p>
            ) : <AreaChart points={points} unit={unit} height={200} />}
          </section>
          <div className="flex flex-wrap gap-2">
            {reel.permalink && <a className="btn" href={reel.permalink} target="_blank" rel="noopener noreferrer"><ExternalLink size={16} /> Auf Instagram öffnen</a>}
          </div>
        </div>
      </aside>
    </div>
  )
}

export function useReelDrawer() {
  const [reel, setReel] = useState<Reel | null>(null)
  const close = useCallback(() => setReel(null), [])
  return { reel, open: setReel, close }
}

/** Card "Top-Reels" (UIDesign.md 7.6 Performance). */
export function TopReelsCard({ data, loading, error, reload, accountId, limit = 10, className = "" }: { data: Insights | null; loading: boolean; error: string | null; reload: () => void; accountId: number | null; limit?: number; className?: string }) {
  const drawer = useReelDrawer()
  return (
    <Card pad={false} className={className}>
      <div className="card-pad !pb-0">
        <CardHeader title="Top-Reels" sub={data ? `Nach Views, ${data.reels.length} Reels erfasst` : undefined}>
          <Link href="/stats?tab=reels" className="btn btn-sm">Alle Reels</Link>
        </CardHeader>
      </div>
      {error && !data ? <ErrorState message={error} onRetry={reload} /> : loading && !data ? <div className="card-pad !pt-0"><SkeletonRows /></div> : !data || data.reels.length === 0 ? (
        <EmptyState icon={Clapperboard} title="Noch keine Reels erfasst" text="Nach dem ersten Abruf stehen hier die Reels mit den meisten Views, auch solche, die nicht über ReelsMaxxing gepostet wurden." />
      ) : (
        <ReelTable reels={data.reels} limit={limit} showAccount={!accountId} onOpen={drawer.open} />
      )}
      <ReelDrawer reel={drawer.reel} onClose={drawer.close} />
    </Card>
  )
}
