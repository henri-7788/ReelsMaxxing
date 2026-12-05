"""Instagram statistics: followers, account insights per day and numbers of every Reel.

A background thread syncs every STATS_INTERVAL_MINUTES (default 60). Per account and sync:

  GET /{ig}?fields=followers_count,...          -> ig_followers (last value of the local day)
  GET /{ig}/media?fields=...                    -> ig_media (all Reels, also ones not posted by us)
  GET /{ig}/insights?period=day&metric_type=total_value&since&until
                                                -> ig_account_daily (today and the two days before
                                                   every 6 h, Meta updates them for up to 48 h;
                                                   missing days of the last 30 are filled in)
  GET /{media}/insights?metric=views,reach,...  -> ig_media + ig_media_history

Reels are refreshed less often the older they get (hourly in the first two days, weekly after three
months). Each account uses at most STATS_MAX_CALLS calls per sync, there is a short pause between
calls, and Meta's usage headers (X-App-Usage, X-Business-Use-Case-Usage) are watched: above 75 %
the sync of that account stops, on a rate limit error it pauses for an hour. Read-only calls of the
official API do not count as "suspicious activity" on the Instagram account.

Insights need the permission instagram_manage_insights in the Facebook Login for Business
configuration. Without it only followers, likes and comments are collected.
"""
import json
import logging
import threading
import time
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import httpx

from . import db, instagram
from .config import settings

log = logging.getLogger("reels.insights")

REEL_METRICS = ["views", "reach", "likes", "comments", "shares", "saved", "total_interactions",
                "ig_reels_avg_watch_time", "reels_skip_rate", "reposts"]
ACCOUNT_METRICS = ["views", "reach", "accounts_engaged", "total_interactions", "likes", "comments",
                   "shares", "saves", "profile_links_taps"]
MEDIA_FIELDS = "id,media_type,media_product_type,permalink,caption,thumbnail_url,timestamp,like_count,comments_count"
RATE_LIMIT_CODES = {4, 17, 32, 613, 80001, 80002}
USAGE_STOP = 75      # percent: stop this account's sync for now
USAGE_PAUSE = 90     # percent: pause this account for an hour
PAUSE_MINUTES = 60
CALL_GAP = 0.6       # seconds between two calls
DAILY_EVERY = timedelta(hours=6)
DAILY_RECENT = 3     # today + the two days before are fetched again (Meta: data delayed up to 48 h)
DAILY_BACKFILL = 30  # days
DENIED_RETRY = timedelta(hours=24)
MANUAL_MIN_GAP = 5 * 60  # seconds between two manual syncs
MEDIA_PAGES_FIRST = 4    # first sync: up to 4 × 50 media, afterwards only the newest 50

# Metrics Meta rejected as invalid (e.g. "in development" ones that are not live for this app/version)
_bad_metrics: set[str] = set()
_run_lock = threading.Lock()
_state = {"running": False, "last_run": None, "next_run": None, "manual_at": 0.0}


class RateLimited(Exception):
    pass


class GraphError(Exception):
    def __init__(self, message: str, code: int | None = None, status: int = 0):
        super().__init__(message)
        self.code = code
        self.status = status

    @property
    def permission(self) -> bool:
        return self.code == 10 or (self.code is not None and 200 <= self.code < 300) or "permission" in str(self).lower()

    @property
    def invalid_metric(self) -> bool:
        return self.code == 100 and "metric" in str(self).lower()


def tz() -> ZoneInfo:
    return ZoneInfo(settings.timezone)


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat(timespec="seconds")


def _parse(ts: str | None) -> datetime | None:
    if not ts:
        return None
    for fmt in ("%Y-%m-%dT%H:%M:%S%z",):
        try:
            return datetime.strptime(ts, fmt)
        except ValueError:
            pass
    try:
        d = datetime.fromisoformat(ts)
        return d if d.tzinfo else d.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def refresh_interval(age: timedelta) -> timedelta:
    """How often the numbers of a Reel are fetched again, by its age."""
    h = age.total_seconds() / 3600
    if h < 48:
        return timedelta(hours=1)
    if h < 24 * 7:
        return timedelta(hours=3)
    if h < 24 * 30:
        return timedelta(hours=12)
    if h < 24 * 90:
        return timedelta(hours=24)
    return timedelta(days=7)


# ------------------------------------------------------------------ Graph calls
class Session:
    """Graph API calls for one account: budget, pause between calls, usage headers."""

    def __init__(self, account: dict, client: httpx.Client, budget: int, sleep=time.sleep):
        self.acc = account
        self.client = client
        self.left = budget
        self.sleep = sleep
        self.calls = 0

    def get(self, path: str, params: dict) -> dict:
        if self.left <= 0:
            raise RateLimited("Budget für diesen Durchlauf aufgebraucht")
        if self.calls:
            self.sleep(CALL_GAP)
        self.left -= 1
        self.calls += 1
        r = self.client.get(f"{instagram.graph_api_base()}/{path}",
                            params={**params, "access_token": self.acc["access_token"]})
        usage = _usage_percent(r.headers)
        try:
            data = r.json()
        except ValueError:
            raise GraphError(f"HTTP {r.status_code}: {r.text[:200]}", status=r.status_code)
        if r.status_code >= 400 or "error" in data:
            err = data.get("error") if isinstance(data.get("error"), dict) else {"message": str(data.get("error") or r.text[:200])}
            code = err.get("code")
            msg = err.get("error_user_msg") or err.get("message") or f"HTTP {r.status_code}"
            if code in RATE_LIMIT_CODES:
                raise RateLimited(msg)
            raise GraphError(msg, code, r.status_code)
        if usage >= USAGE_PAUSE:
            raise RateLimited(f"API-Auslastung {usage:.0f} %")
        if usage >= USAGE_STOP:
            self.left = 0  # finish this call, stop afterwards
        return data


def _usage_percent(headers: httpx.Headers) -> float:
    """Highest usage percentage Meta reports in the rate limit headers."""
    best = 0.0
    for name in ("x-app-usage", "x-business-use-case-usage", "x-ad-account-usage"):
        raw = headers.get(name)
        if not raw:
            continue
        try:
            data = json.loads(raw)
        except ValueError:
            continue
        items = [data] if name == "x-app-usage" else [i for v in data.values() if isinstance(v, list) for i in v] if isinstance(data, dict) else []
        for it in items:
            if not isinstance(it, dict):
                continue
            for k in ("call_count", "total_cputime", "total_time"):
                try:
                    best = max(best, float(it.get(k) or 0))
                except (TypeError, ValueError):
                    pass
    return best


def _metrics(s: Session, path: str, metrics: list[str], extra: dict) -> dict[str, dict]:
    """Request several metrics at once. If Meta rejects one as invalid, find out which (one call each),
    remember it and skip it from now on. Returns {name: data item}."""
    wanted = [m for m in metrics if m not in _bad_metrics]
    if not wanted:
        return {}
    try:
        data = s.get(path, {"metric": ",".join(wanted), **extra})
        return {d["name"]: d for d in data.get("data", [])}
    except GraphError as e:
        if not e.invalid_metric or len(wanted) == 1:
            if e.invalid_metric:
                _bad_metrics.add(wanted[0])
                log.info("Instagram-Metrik %s wird nicht unterstützt: %s", wanted[0], e)
                return {}
            raise
    out = {}
    for m in wanted:
        try:
            data = s.get(path, {"metric": m, **extra})
            out.update({d["name"]: d for d in data.get("data", [])})
        except GraphError as e:
            if not e.invalid_metric:
                raise
            _bad_metrics.add(m)
            log.info("Instagram-Metrik %s wird nicht unterstützt: %s", m, e)
    return out


def _value(item: dict | None):
    """Value of an insights item: total_value.value or the last values[].value."""
    if not item:
        return None
    tv = item.get("total_value")
    if isinstance(tv, dict) and "value" in tv:
        return tv["value"]
    vals = item.get("values") or []
    return vals[-1].get("value") if vals else None


# ------------------------------------------------------------------ sync
def _sync_row(account_id: int) -> dict:
    return db.row("SELECT * FROM ig_sync WHERE account_id = ?", (account_id,)) or {}


def _save_sync(account_id: int, **fields) -> None:
    db.execute("INSERT OR IGNORE INTO ig_sync (account_id) VALUES (?)", (account_id,))
    if fields:
        db.execute(f"UPDATE ig_sync SET {', '.join(f'{k} = ?' for k in fields)} WHERE account_id = ?",
                   (*fields.values(), account_id))


def insights_allowed(acc: dict, sync: dict, now: datetime) -> bool:
    denied = _parse(sync.get("insights_denied"))
    if not denied:
        return True
    reconnected = _parse(acc.get("token_refreshed_at"))
    return (reconnected is not None and reconnected > denied) or now - denied >= DENIED_RETRY


def sync_account(acc: dict, client: httpx.Client | None = None, now: datetime | None = None,
                 sleep=time.sleep, budget: int | None = None) -> dict:
    """Fetch the statistics of one account. Returns a small report (calls, reels, error)."""
    now = now or datetime.now(timezone.utc)
    report = {"account_id": acc["id"], "calls": 0, "reels": 0, "error": None}
    if not acc.get("ig_user_id") or not acc.get("access_token"):
        report["error"] = "nicht mit Instagram verbunden"
        return report
    sync = _sync_row(acc["id"])
    paused = _parse(sync.get("paused_until"))
    if paused and paused > now:
        report["error"] = "pausiert (Rate-Limit)"
        return report
    own = client is None
    c = client or httpx.Client(timeout=30, follow_redirects=True)
    s = Session(acc, c, settings.stats_max_calls if budget is None else budget, sleep)
    fields: dict = {"last_run": _iso(now)}
    try:
        _sync_profile(s, acc, now)
        reels = _sync_media(s, acc, now, first=not db.row("SELECT 1 AS x FROM ig_media WHERE account_id = ?", (acc["id"],)))
        report["reels"] = len(reels)
        if insights_allowed(acc, sync, now):
            try:
                _sync_daily(s, acc, sync, now, fields)
                _sync_reel_insights(s, acc, now)
                fields["insights_denied"] = None
            except GraphError as e:
                if not e.permission:
                    raise
                log.warning("Instagram-Insights für Account %s nicht erlaubt: %s", acc["id"], e)
                fields["insights_denied"] = _iso(now)
        fields.update(last_ok=_iso(now), error=None)
    except RateLimited as e:
        if s.left > 0 or "Budget" not in str(e):
            log.warning("Instagram-Statistiken für Account %s pausiert: %s", acc["id"], e)
            fields.update(paused_until=_iso(now + timedelta(minutes=PAUSE_MINUTES)), error=f"Rate-Limit: {e}")
            report["error"] = str(e)
        else:
            fields.update(last_ok=_iso(now), error=None)
    except (GraphError, httpx.HTTPError) as e:
        msg = str(e) or e.__class__.__name__
        if isinstance(e, GraphError) and e.code == 190:
            msg = "Instagram-Zugang ungültig oder abgelaufen, bitte neu verbinden"
        log.warning("Instagram-Statistiken für Account %s: %s", acc["id"], msg)
        fields["error"] = msg
        report["error"] = msg
    finally:
        if own:
            c.close()
    report["calls"] = s.calls
    _save_sync(acc["id"], **fields)
    return report


def _sync_profile(s: Session, acc: dict, now: datetime) -> None:
    d = s.get(acc["ig_user_id"], {"fields": "followers_count,follows_count,media_count,username"})
    day = now.astimezone(tz()).date().isoformat()
    db.execute("INSERT INTO ig_followers (account_id, date, followers, follows, media_count, taken_at) VALUES (?, ?, ?, ?, ?, ?)"
               " ON CONFLICT(account_id, date) DO UPDATE SET followers = excluded.followers, follows = excluded.follows,"
               " media_count = excluded.media_count, taken_at = excluded.taken_at",
               (acc["id"], day, d.get("followers_count"), d.get("follows_count"), d.get("media_count"), _iso(now)))
    if d.get("username") and d["username"] != acc.get("ig_username"):
        db.save_account({"ig_username": d["username"]}, acc["id"])


def _is_reel(m: dict) -> bool:
    return m.get("media_product_type") == "REELS" or (m.get("media_type") == "VIDEO" and not m.get("media_product_type"))


def _sync_media(s: Session, acc: dict, now: datetime, first: bool) -> list[dict]:
    reels: list[dict] = []
    params = {"fields": MEDIA_FIELDS, "limit": 50}
    path = f"{acc['ig_user_id']}/media"
    for _page in range(MEDIA_PAGES_FIRST if first else 1):
        data = s.get(path, params)
        reels += [m for m in data.get("data", []) if _is_reel(m)]
        after = (data.get("paging") or {}).get("cursors", {}).get("after")
        if not after or not (data.get("paging") or {}).get("next") or s.left <= 4:
            break
        params = {**params, "after": after}
    ts = _iso(now)
    with db.tx() as c:
        for m in reels:
            posted = _parse(m.get("timestamp")) or now
            c.execute(
                "INSERT INTO ig_media (ig_media_id, account_id, permalink, caption, thumbnail_url, posted_at, likes, comments, listed_at)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(ig_media_id) DO UPDATE SET"
                " account_id = excluded.account_id, permalink = excluded.permalink, caption = excluded.caption,"
                " thumbnail_url = excluded.thumbnail_url, listed_at = excluded.listed_at,"
                " likes = COALESCE(excluded.likes, ig_media.likes), comments = COALESCE(excluded.comments, ig_media.comments)",
                (str(m["id"]), acc["id"], m.get("permalink"), (m.get("caption") or "")[:500], m.get("thumbnail_url"),
                 _iso(posted), m.get("like_count"), m.get("comments_count"), ts))
    return reels


def _day_bounds(d: date) -> tuple[int, int]:
    start = datetime(d.year, d.month, d.day, tzinfo=tz())
    return int(start.timestamp()), int((start + timedelta(days=1)).timestamp())


def _sync_daily(s: Session, acc: dict, sync: dict, now: datetime, fields: dict) -> None:
    today = now.astimezone(tz()).date()
    have = {r["date"] for r in db.rows("SELECT date FROM ig_account_daily WHERE account_id = ? AND date >= ?",
                                       (acc["id"], (today - timedelta(days=DAILY_BACKFILL)).isoformat()))}
    last = _parse(sync.get("daily_at"))
    days: list[date] = []
    recent_due = last is None or now - last >= DAILY_EVERY
    for i in range(DAILY_BACKFILL):
        d = today - timedelta(days=i)
        if (i < DAILY_RECENT and recent_due) or d.isoformat() not in have:
            days.append(d)
    followers = db.row("SELECT followers FROM ig_followers WHERE account_id = ? ORDER BY date DESC LIMIT 1", (acc["id"],))
    with_follows = bool(followers and (followers["followers"] or 0) >= 100)  # Meta: only from 100 followers
    path = f"{acc['ig_user_id']}/insights"
    done_recent = 0
    for d in days:
        # keep half of the budget for the Reels
        if s.left <= max(4, settings.stats_max_calls // 2):
            break
        since, until = _day_bounds(d)
        extra = {"period": "day", "metric_type": "total_value", "since": since, "until": until}
        items = _metrics(s, path, ACCOUNT_METRICS, extra)
        follows = unfollows = None
        if with_follows and "follows_and_unfollows" not in _bad_metrics:
            try:
                fu = s.get(path, {"metric": "follows_and_unfollows", "breakdown": "follow_type", **extra})
                for item in fu.get("data", []):
                    for b in (item.get("total_value") or {}).get("breakdowns", []):
                        for res in b.get("results", []):
                            kind = (res.get("dimension_values") or [""])[0].upper()
                            if kind == "FOLLOWER":
                                follows = res.get("value")
                            elif kind == "NON_FOLLOWER":
                                unfollows = res.get("value")
            except GraphError as e:
                if e.permission:
                    raise
                if e.invalid_metric:
                    _bad_metrics.add("follows_and_unfollows")
        v = {m: _value(items.get(m)) for m in ACCOUNT_METRICS}
        db.execute(
            "INSERT INTO ig_account_daily (account_id, date, views, reach, accounts_engaged, total_interactions, likes, comments,"
            " shares, saves, follows, unfollows, profile_links_taps, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
            " ON CONFLICT(account_id, date) DO UPDATE SET views = excluded.views, reach = excluded.reach,"
            " accounts_engaged = excluded.accounts_engaged, total_interactions = excluded.total_interactions,"
            " likes = excluded.likes, comments = excluded.comments, shares = excluded.shares, saves = excluded.saves,"
            " follows = excluded.follows, unfollows = excluded.unfollows, profile_links_taps = excluded.profile_links_taps,"
            " fetched_at = excluded.fetched_at",
            (acc["id"], d.isoformat(), v["views"], v["reach"], v["accounts_engaged"], v["total_interactions"], v["likes"],
             v["comments"], v["shares"], v["saves"], follows, unfollows, v["profile_links_taps"], _iso(now)))
        if (today - d).days < DAILY_RECENT:
            done_recent += 1
    if recent_due and done_recent >= min(DAILY_RECENT, len(days)):
        fields["daily_at"] = _iso(now)


def due_reels(account_id: int, now: datetime) -> list[dict]:
    """Reels whose numbers should be fetched now, never fetched first, then the youngest."""
    out = []
    for m in db.rows("SELECT ig_media_id, posted_at, insights_at FROM ig_media WHERE account_id = ?", (account_id,)):
        posted = _parse(m["posted_at"]) or now
        last = _parse(m["insights_at"])
        # 10 % tolerance so an hourly sync does not miss the hourly refresh by a few seconds
        if last is None or now - last >= refresh_interval(now - posted) * 0.9:
            out.append({**m, "_never": last is None, "_posted": posted})
    out.sort(key=lambda m: (not m["_never"], -m["_posted"].timestamp()))
    return out


def _sync_reel_insights(s: Session, acc: dict, now: datetime) -> None:
    ts = _iso(now)
    for m in due_reels(acc["id"], now):
        if s.left <= 0:
            break
        try:
            items = _metrics(s, f"{m['ig_media_id']}/insights", REEL_METRICS, {})
        except GraphError as e:
            if e.permission:
                raise
            # deleted Reel, or posted before the account became a business account: try again later
            log.info("Keine Insights für Reel %s: %s", m["ig_media_id"], e)
            db.execute("UPDATE ig_media SET insights_at = ? WHERE ig_media_id = ?", (ts, m["ig_media_id"]))
            continue
        v ={k: _value(items.get(k)) for k in REEL_METRICS}
        watch = v["ig_reels_avg_watch_time"]
        db.execute(
            "UPDATE ig_media SET views = COALESCE(?, views), reach = COALESCE(?, reach), likes = COALESCE(?, likes),"
            " comments = COALESCE(?, comments), shares = COALESCE(?, shares), saved = COALESCE(?, saved),"
            " total_interactions = COALESCE(?, total_interactions), avg_watch_ms = COALESCE(?, avg_watch_ms),"
            " skip_rate = COALESCE(?, skip_rate), reposts = COALESCE(?, reposts), insights_at = ? WHERE ig_media_id = ?",
            (v["views"], v["reach"], v["likes"], v["comments"], v["shares"], v["saved"], v["total_interactions"],
             int(watch) if watch is not None else None, v["reels_skip_rate"], v["reposts"], ts, m["ig_media_id"]))
        r = db.row("SELECT views, reach, likes, comments, shares, saved FROM ig_media WHERE ig_media_id = ?", (m["ig_media_id"],))
        db.execute("INSERT OR REPLACE INTO ig_media_history (ig_media_id, taken_at, views, reach, likes, comments, shares, saved)"
                   " VALUES (?, ?, ?, ?, ?, ?, ?, ?)", (m["ig_media_id"], ts, r["views"], r["reach"], r["likes"],
                                                     r["comments"], r["shares"], r["saved"]))


def sync_all(account_id: int | None = None, client: httpx.Client | None = None, sleep=time.sleep) -> list[dict]:
    """One sync of all connected accounts (or one). Never runs twice at the same time."""
    if not _run_lock.acquire(blocking=False):
        return []
    _state["running"] = True
    try:
        accounts = [db.get_account(account_id)] if account_id else db.list_accounts()
        out = [sync_account(a, client=client, sleep=sleep) for a in accounts
               if a and a.get("ig_user_id") and a.get("access_token")]
        _state["last_run"] = time.time()
        return out
    finally:
        _state["running"] = False
        _run_lock.release()


def request_sync(account_id: int | None = None) -> bool:
    """Manual "Jetzt aktualisieren". Runs in the background; at most every 5 minutes."""
    if _state["running"] or time.time() - _state["manual_at"] < MANUAL_MIN_GAP:
        return False
    _state["manual_at"] = time.time()
    threading.Thread(target=sync_all, args=(account_id,), daemon=True, name="insights-manual").start()
    return True


def _loop() -> None:
    time.sleep(90)  # let the app start first
    while True:
        minutes = settings.stats_interval_minutes
        if minutes <= 0:
            time.sleep(600)
            continue
        try:
            sync_all()
        except Exception:
            log.exception("Instagram-Statistiken: Durchlauf fehlgeschlagen")
        _state["next_run"] = time.time() + minutes * 60
        time.sleep(minutes * 60)


def start() -> None:
    threading.Thread(target=_loop, daemon=True, name="insights").start()


def state() -> dict:
    return {"running": _state["running"], "last_run": _state["last_run"], "next_run": _state["next_run"],
            "interval_minutes": settings.stats_interval_minutes, "max_calls": settings.stats_max_calls,
            "manual_wait": max(0, int(MANUAL_MIN_GAP - (time.time() - _state["manual_at"])))}


# ------------------------------------------------------------------ read side
DAILY_KEYS = ("views", "reach", "accounts_engaged", "total_interactions", "likes", "comments", "shares", "saves",
              "follows", "unfollows", "profile_links_taps")


def _er(interactions, reach) -> float | None:
    return round(interactions / reach * 100, 2) if interactions is not None and reach else None


def _interactions(m: dict) -> int | None:
    if m.get("total_interactions") is not None:
        return m["total_interactions"]
    parts = [m.get(k) for k in ("likes", "comments", "shares", "saved")]
    return sum(p for p in parts if p is not None) if any(p is not None for p in parts) else None


def _avg(values: list) -> float | None:
    vals = [v for v in values if v is not None]
    return round(sum(vals) / len(vals), 1) if vals else None


def summary(account_id: int | None = None, days: int = 30, now: datetime | None = None) -> dict:
    local_tz = tz()
    now = now or datetime.now(timezone.utc)
    today = now.astimezone(local_tz).date()
    start = today - timedelta(days=days - 1)
    prev_start = start - timedelta(days=days)
    accounts = [db.get_account(account_id)] if account_id else db.list_accounts()
    accounts = [a for a in accounts if a]
    ids = [a["id"] for a in accounts]
    marks = ",".join("?" * len(ids)) or "NULL"

    daily_rows = db.rows(f"SELECT * FROM ig_account_daily WHERE account_id IN ({marks}) AND date >= ? ORDER BY date",
                         (*ids, prev_start.isoformat()))
    fol_rows = db.rows(f"SELECT account_id, date, followers, media_count FROM ig_followers WHERE account_id IN ({marks}) ORDER BY date",
                       ids)
    media = db.rows(
        f"SELECT m.*, p.id AS post_id, p.subreddit, p.title, p.permalink AS reddit_permalink FROM ig_media m"
        f" LEFT JOIN posts p ON p.ig_media_id = m.ig_media_id WHERE m.account_id IN ({marks})"
        f" ORDER BY m.posted_at DESC LIMIT 1000", ids)
    syncs = {r["account_id"]: r for r in db.rows(f"SELECT * FROM ig_sync WHERE account_id IN ({marks})", ids)}

    # followers per account per day (carried forward)
    fol_by_acc: dict[int, list[tuple[str, int]]] = {}
    for r in fol_rows:
        if r["followers"] is not None:
            fol_by_acc.setdefault(r["account_id"], []).append((r["date"], r["followers"]))

    def followers_at(aid: int, d: str) -> int | None:
        val = None
        for day, f in fol_by_acc.get(aid, []):
            if day > d:
                break
            val = f
        return val

    # daily series of the window
    by_day: dict[str, dict] = {}
    for r in daily_rows:
        cur = by_day.setdefault(r["date"], {})
        for k in DAILY_KEYS:
            if r[k] is not None:
                cur[k] = cur.get(k, 0) + r[k]
    series = []
    for i in range(days):
        d = (start + timedelta(days=i)).isoformat()
        vals = [followers_at(a, d) for a in ids]
        known = [v for v in vals if v is not None]
        series.append({"date": d, **{k: by_day.get(d, {}).get(k) for k in DAILY_KEYS},
                       "followers": sum(known) if known else None})

    def total(lo: date, hi: date) -> dict:
        out = {k: None for k in DAILY_KEYS}
        for d, vals in by_day.items():
            if lo.isoformat() <= d <= hi.isoformat():
                for k, v in vals.items():
                    out[k] = (out[k] or 0) + v
        return out

    # Reels
    reels = []
    for m in media:
        posted = _parse(m["posted_at"]).astimezone(local_tz)
        inter = _interactions(m)
        reels.append({
            "ig_media_id": m["ig_media_id"], "account_id": m["account_id"], "permalink": m["permalink"],
            "caption": m["caption"], "thumbnail_url": m["thumbnail_url"], "posted_at": m["posted_at"],
            "views": m["views"], "reach": m["reach"], "likes": m["likes"], "comments": m["comments"],
            "shares": m["shares"], "saved": m["saved"], "interactions": inter, "er": _er(inter, m["reach"]),
            "avg_watch_s": round(m["avg_watch_ms"] / 1000, 1) if m["avg_watch_ms"] is not None else None,
            "skip_rate": m["skip_rate"], "reposts": m["reposts"], "insights_at": m["insights_at"],
            "post_id": m["post_id"], "subreddit": m["subreddit"], "title": m["title"],
            "_day": posted.date(), "_wd": posted.weekday(), "_h": posted.hour,
        })

    def reel_stats(lo: date, hi: date) -> dict:
        sel = [r for r in reels if lo <= r["_day"] <= hi]
        return {"reels": len(sel), "avg_views": _avg([r["views"] for r in sel]), "avg_er": _avg([r["er"] for r in sel]),
                "avg_watch_s": _avg([r["avg_watch_s"] for r in sel])}

    # Heatmap: average views by posting weekday/hour (all tracked reels of the scope)
    sums = [[0.0] * 24 for _ in range(7)]
    counts = [[0] * 24 for _ in range(7)]
    for r in reels:
        if r["views"] is not None:
            sums[r["_wd"]][r["_h"]] += r["views"]
            counts[r["_wd"]][r["_h"]] += 1
    heat = [[round(sums[d][h] / counts[d][h]) if counts[d][h] else 0 for h in range(24)] for d in range(7)]

    # Subreddits (only Reels we posted ourselves have one)
    subs: dict[tuple[int, str], dict] = {}
    for r in reels:
        if not r["subreddit"]:
            continue
        s = subs.setdefault((r["account_id"], r["subreddit"]), {"account_id": r["account_id"], "subreddit": r["subreddit"],
                                                               "reels": 0, "views": [], "er": []})
        s["reels"] += 1
        s["views"].append(r["views"])
        s["er"].append(r["er"])
    by_sub = sorted(({"account_id": s["account_id"], "subreddit": s["subreddit"], "reels": s["reels"],
                      "total_views": sum(v for v in s["views"] if v is not None), "avg_views": _avg(s["views"]),
                      "avg_er": _avg(s["er"])} for s in subs.values()), key=lambda x: -(x["avg_views"] or 0))

    acc_out = []
    for a in accounts:
        sy = syncs.get(a["id"], {})
        fol = fol_by_acc.get(a["id"], [])
        now_f = fol[-1][1] if fol else None
        before = followers_at(a["id"], (start - timedelta(days=1)).isoformat())
        if before is None and fol and fol[0][0] < today.isoformat():
            before = fol[0][1]  # first value we have inside the window
        mine = [r for r in reels if r["account_id"] == a["id"]]
        win = [r for r in mine if r["_day"] >= start]
        views = sum((r.get("views") or 0) for r in daily_rows if r["account_id"] == a["id"] and r["date"] >= start.isoformat()) \
            if any(r["account_id"] == a["id"] and r["views"] is not None for r in daily_rows) else None
        acc_out.append({
            "account_id": a["id"], "name": a["name"], "username": a.get("ig_username") or "",
            "connected": bool(a.get("ig_user_id") and a.get("access_token")),
            "followers": now_f, "followers_delta": (now_f - before) if now_f is not None and before is not None else None,
            "media_count": next((r["media_count"] for r in reversed(fol_rows) if r["account_id"] == a["id"]), None),
            "reels_tracked": len(mine), "reels_window": len(win), "views": views,
            "avg_views": _avg([r["views"] for r in win]), "avg_er": _avg([r["er"] for r in win]),
            "last_ok": sy.get("last_ok"), "last_run": sy.get("last_run"), "error": sy.get("error"),
            "insights_denied": bool(sy.get("insights_denied")), "paused_until": sy.get("paused_until"),
        })

    known_f = [a["followers"] for a in acc_out if a["followers"] is not None]
    deltas = [a["followers_delta"] for a in acc_out if a["followers_delta"] is not None]
    rs_now = reel_stats(start, today)
    rs_prev = reel_stats(prev_start, start - timedelta(days=1))
    for r in reels:
        for k in ("_day", "_wd", "_h"):
            r.pop(k)
    return {
        "days": days,
        "configured": instagram.configured(),
        "has_data": bool(fol_rows or media),
        "followers": sum(known_f) if known_f else None,
        "followers_delta": sum(deltas) if deltas else None,
        "totals": total(start, today),
        "previous": total(prev_start, start - timedelta(days=1)),
        "reel_stats": rs_now,
        "reel_stats_previous": rs_prev,
        "daily": series,
        "reels": reels,
        "heatmap_views": heat,
        "heatmap_reels": counts,
        "subreddits": by_sub,
        "accounts": acc_out,
        "sync": state(),
    }


def media_detail(media_id: str) -> dict | None:
    m = db.row("SELECT * FROM ig_media WHERE ig_media_id = ?", (media_id,))
    if not m:
        return None
    hist = db.rows("SELECT taken_at, views, reach, likes, comments, shares, saved FROM ig_media_history"
                   " WHERE ig_media_id = ? ORDER BY taken_at", (media_id,))
    return {"ig_media_id": media_id, "posted_at": m["posted_at"], "history": hist}
