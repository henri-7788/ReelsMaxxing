"use client"

import { Rss, Users } from "lucide-react"
import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import { useMemo, useState } from "react"
import { PerformanceCard, PostingTimesCard, statsPath } from "@/components/cards"
import { InsightsKpis, ReelDrawer, ReelTable, SyncStatus, TopReelsCard, useInsights, useReelDrawer } from "@/components/insights"
import { AccountDot, Card, CardHeader, EmptyState, ErrorState, Segmented, SkeletonRows } from "@/components/ui/kit"
import { fmt, fmtCompact, fmtPct, parseTimes, relTime, type Stats } from "@/lib/api"
import { useApi, useData } from "@/lib/data"

type Tab = "instagram" | "reels" | "performance" | "times" | "sources" | "accounts"
const TABS: Tab[] = ["instagram", "reels", "performance", "times", "sources", "accounts"]
const DAYS = ["Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag", "Sonntag"]

function Bar({ value, max, tone = "primary" }: { value: number; max: number; tone?: "primary" | "danger" }) {
  return (
    <span className="flex items-center justify-end gap-2">
      <span className="hidden h-1.5 w-20 overflow-hidden rounded-full bg-surface-2 sm:block" aria-hidden="true">
        <span className="block h-full rounded-full" style={{ width: `${max ? (value / max) * 100 : 0}%`, background: tone === "danger" ? "var(--danger)" : "var(--primary-600)" }} />
      </span>
      <span className="w-8 tabular">{value}</span>
    </span>
  )
}

export default function StatsPage() {
  const params = useSearchParams()
  const router = useRouter()
  const { accounts, account, accountId, allPosts } = useData()
  const tab = (TABS.includes(params.get("tab") as Tab) ? params.get("tab") : "instagram") as Tab
  const stats = useApi<Stats>(statsPath(accountId, 30), 60_000)
  const s = stats.data
  const [days, setDays] = useState<7 | 30 | 90>(30)
  const ig = useInsights(accountId, days)
  const ins = ig.data
  const drawer = useReelDrawer()
  const igSub = (accountId: number, sub: string) => ins?.subreddits.find((x) => x.account_id === accountId && x.subreddit === sub)
  const igAcc = (id: number) => ins?.accounts.find((x) => x.account_id === id)
  const name = (id: number) => accounts.find((a) => a.id === id)?.name ?? `#${id}`

  // Best times by average views (at least 2 Reels in the hour), otherwise by number of posts
  const byViews = !!ins?.heatmap_reels.some((r) => r.some((v) => v >= 2))
  const best = useMemo(() => {
    if (byViews && ins) {
      const cells = ins.heatmap_views.flatMap((row, d) => row.map((v, h) => ({ d, h, v, n: ins.heatmap_reels[d][h] }))).filter((c) => c.n >= 2)
      return cells.sort((a, b) => b.v - a.v).slice(0, 5)
    }
    if (!s) return []
    const cells = s.heatmap.flatMap((row, d) => row.map((v, h) => ({ d, h, v, n: v }))).filter((c) => c.v > 0)
    return cells.sort((a, b) => b.v - a.v).slice(0, 5)
  }, [s, ins, byViews])

  const perAccount = useMemo(() => {
    const week = Date.now() - 7 * 86_400_000
    return accounts.map((a) => {
      const mine = allPosts.filter((p) => p.account_id === a.id)
      const recent = mine.filter((p) => new Date(p.updated_at).getTime() >= week)
      const pub = mine.filter((p) => p.status === "published").length
      const fail = mine.filter((p) => p.status === "failed").length
      return { a, pub7: recent.filter((p) => p.status === "published").length, pub, fail, rate: pub + fail ? (fail / (pub + fail)) * 100 : 0, perDay: parseTimes(a.posting_times).length }
    })
  }, [accounts, allPosts])

  return (
    <div className="flex flex-col gap-4 md:gap-6">
      <div className="max-w-full overflow-x-auto">
        <Segmented<Tab> label="Bereich" value={tab} onChange={(t) => router.replace(`/stats?tab=${t}`, { scroll: false })} options={[{ value: "instagram", label: "Instagram" }, { value: "reels", label: "Reels" }, { value: "performance", label: "Uploads" }, { value: "times", label: "Posting-Zeiten" }, { value: "sources", label: "Quellen" }, { value: "accounts", label: "Accounts im Vergleich" }]} />
      </div>

      {(tab === "instagram" || tab === "reels" || tab === "accounts") && (
        <div className="flex flex-wrap items-start justify-between gap-3">
          <SyncStatus data={ins} accountId={accountId} onRefreshed={ig.reload} />
          <Segmented<"7" | "30" | "90"> label="Zeitraum" value={String(days) as "7" | "30" | "90"} onChange={(v) => setDays(+v as 7 | 30 | 90)} options={[{ value: "7", label: "7 Tage" }, { value: "30", label: "30 Tage" }, { value: "90", label: "90 Tage" }]} />
        </div>
      )}

      {tab === "instagram" && (
        <>
          {ig.error && !ins ? <Card><ErrorState message={ig.error} onRetry={ig.reload} /></Card> : <InsightsKpis data={ins} loading={ig.loading} days={days} />}
          <PerformanceCard accountId={accountId} footerLink={false} height={320} />
          <TopReelsCard data={ins} loading={ig.loading} error={ig.error} reload={ig.reload} accountId={accountId} />
        </>
      )}

      {tab === "reels" && (
        <Card pad={false}>
          {ig.error && !ins ? <ErrorState message={ig.error} onRetry={ig.reload} /> : ig.loading && !ins ? <div className="p-4"><SkeletonRows /></div> : !ins || ins.reels.length === 0 ? (
            <EmptyState icon={Rss} title="Noch keine Reels erfasst" text="Nach dem ersten Abruf von Instagram stehen hier alle Reels der Accounts mit Views, Reichweite, Likes und mehr." />
          ) : (
            <>
              <ReelTable reels={ins.reels} showAccount={!accountId} defaultSort="posted_at" onOpen={drawer.open} />
              <p className="caption border-t border-line px-4 py-3">{fmt(ins.reels.length)} Reels. Junge Reels werden stündlich aktualisiert, ältere seltener (ab einer Woche alle 12 h, ab einem Monat täglich). Klick auf ein Reel zeigt den Verlauf.</p>
            </>
          )}
          <ReelDrawer reel={drawer.reel} onClose={drawer.close} />
        </Card>
      )}

      {tab === "performance" && (
        <>
          <PerformanceCard accountId={accountId} footerLink={false} height={340} initialMetric="published" />
        </>
      )}

      {tab === "times" && (
        <div className="grid grid-cols-12 gap-4 md:gap-6">
          <PostingTimesCard accountId={accountId} account={account} className="col-span-12 xl:col-span-8" />
          <Card className="col-span-12 xl:col-span-4">
            <CardHeader title="Häufigste Zeiten" sub={account ? account.name : "Alle Accounts"} />
            {stats.loading && !s ? <SkeletonRows rows={4} /> : best.length === 0 ? (
              <p className="text-ink-3">Noch zu wenig Daten. Nach etwa einer Woche Posten erscheinen hier Muster.</p>
            ) : (
              <ol className="flex flex-col divide-y divide-line">
                {best.map((b, i) => (
                  <li key={i} className="flex items-center gap-3 py-2.5">
                    <span className="caption w-4 tabular">{i + 1}.</span>
                    <span className="flex-1 font-medium text-ink">{DAYS[b.d]}, {String(b.h).padStart(2, "0")}:00</span>
                    <span className="font-semibold text-ink tabular">{byViews ? <>Ø {fmtCompact(b.v)} Views <span className="caption font-normal">({b.n} Reels)</span></> : `${b.v} Reels`}</span>
                  </li>
                ))}
              </ol>
            )}
            <p className="caption mt-4">{byViews ? "Stunden mit mindestens zwei Reels, sortiert nach Ø Views von Instagram." : "Noch zu wenige Reels mit Views von Instagram, deshalb zählt die Liste, wann gepostet wurde."}</p>
          </Card>
        </div>
      )}

      {tab === "sources" && (
        <Card pad={false}>
          {stats.error && !s ? <ErrorState message={stats.error} onRetry={stats.reload} /> : stats.loading && !s ? <div className="p-4"><SkeletonRows /></div> : !s || s.sources.length === 0 ? (
            <EmptyState icon={Rss} title="Noch keine Videos" text="Sobald Videos aus den Subreddits geholt wurden, steht hier, welche Quelle wie viel liefert." />
          ) : (
            <div className="overflow-x-auto">
              <table className="data-table">
                <thead><tr><th>Subreddit</th><th>Account</th><th className="num">Videos</th><th className="num">Gepostet</th><th className="num">Fehler</th><th className="num">Ø Views</th><th className="num">Ø ER</th><th className="num">Zuletzt</th></tr></thead>
                <tbody>
                  {s.sources.map((r) => {
                    const max = Math.max(...s.sources.map((x) => x.total))
                    return (
                      <tr key={`${r.account_id}-${r.subreddit}`}>
                        <td className="font-medium text-ink">r/{r.subreddit}</td>
                        <td><Link href={`/account?id=${r.account_id}&tab=content`} className="flex items-center gap-2 whitespace-nowrap hover:text-primary-700"><AccountDot id={r.account_id} /> {name(r.account_id)}</Link></td>
                        <td className="num"><Bar value={r.total} max={max} /></td>
                        <td className="num">{r.published}</td>
                        <td className="num"><Bar value={r.failed} max={max} tone="danger" /></td>
                        <td className="num font-semibold text-ink">{fmtCompact(igSub(r.account_id, r.subreddit)?.avg_views)}</td>
                        <td className="num">{fmtPct(igSub(r.account_id, r.subreddit)?.avg_er)}</td>
                        <td className="num whitespace-nowrap text-ink-3">{relTime(r.last)}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      {tab === "accounts" && (
        <Card pad={false}>
          {accounts.length === 0 ? <EmptyState icon={Users} title="Keine Accounts" /> : (
            <div className="overflow-x-auto">
              <table className="data-table">
                <thead><tr><th>Account</th><th className="num">Follower</th><th className="num">Follower ({days} T)</th><th className="num">Views ({days} T)</th><th className="num">Ø Views/Reel</th><th className="num">Ø ER</th><th className="num">Slots pro Tag</th><th className="num">Gepostet (7 Tage)</th><th className="num">Gepostet gesamt</th><th className="num">Fehlerquote</th></tr></thead>
                <tbody>
                  {perAccount.map((r) => (
                    <tr key={r.a.id}>
                      <td><Link href={`/account?id=${r.a.id}`} className="flex items-center gap-2 whitespace-nowrap font-medium text-ink hover:text-primary-700"><AccountDot id={r.a.id} /> {r.a.name}{!r.a.active && <span className="caption">pausiert</span>}</Link></td>
                      <td className="num font-semibold text-ink">{fmtCompact(igAcc(r.a.id)?.followers)}</td>
                      <td className={`num ${(igAcc(r.a.id)?.followers_delta ?? 0) > 0 ? "text-success" : (igAcc(r.a.id)?.followers_delta ?? 0) < 0 ? "text-danger" : ""}`}>{igAcc(r.a.id)?.followers_delta != null ? `${igAcc(r.a.id)!.followers_delta! > 0 ? "+" : ""}${fmt(igAcc(r.a.id)!.followers_delta!)}` : "–"}</td>
                      <td className="num">{fmtCompact(igAcc(r.a.id)?.views)}</td>
                      <td className="num">{fmtCompact(igAcc(r.a.id)?.avg_views)}</td>
                      <td className="num">{fmtPct(igAcc(r.a.id)?.avg_er)}</td>
                      <td className="num">{r.perDay}</td>
                      <td className="num"><Bar value={r.pub7} max={Math.max(1, ...perAccount.map((x) => x.pub7))} /></td>
                      <td className="num">{r.pub}</td>
                      <td className={`num ${r.rate > 25 ? "font-semibold text-danger" : ""}`}>{r.rate.toLocaleString("de-DE", { maximumFractionDigits: 1 })} %</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="caption border-t border-line px-4 py-3">Follower, Views und Engagement von Instagram (Zeitraum oben rechts, aktuell {days} Tage). Posts und Fehlerquote: die letzten 300 Videos.</p>
        </Card>
      )}
    </div>
  )
}
