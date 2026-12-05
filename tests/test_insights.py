import json
from datetime import datetime, timedelta, timezone

import httpx
import pytest

from app import db, insights
from app.config import settings

NOW = datetime(2026, 12, 5, 12, 0, tzinfo=timezone.utc)


@pytest.fixture(autouse=True)
def reset(monkeypatch):
    insights._bad_metrics.clear()
    monkeypatch.setattr(settings, "stats_max_calls", 60)


def account(**kw):
    return db.get_account(db.save_account({"name": "Tiere", "ig_user_id": "17841", "access_token": "tok", **kw}))


def fake_graph(calls, reel_error=None, account_error=None, usage=None, followers=250, bad_metric=None):
    def handler(req: httpx.Request) -> httpx.Response:
        calls.append(req)
        p = req.url.params
        assert p["access_token"] == "tok"
        headers = {"x-app-usage": json.dumps({"call_count": usage or 5, "total_time": 1, "total_cputime": 1})}
        path = req.url.path.split("/", 2)[2]  # strip /vXX.0/
        if path == "17841":
            return httpx.Response(200, headers=headers, json={"followers_count": followers, "follows_count": 3, "media_count": 2, "username": "tiere"})
        if path == "17841/media":
            return httpx.Response(200, headers=headers, json={"data": [
                {"id": "m1", "media_type": "VIDEO", "media_product_type": "REELS", "permalink": "https://ig/p/1",
                 "timestamp": "2026-12-05T08:00:00+0000", "like_count": 4, "comments_count": 1, "caption": "hi"},
                {"id": "m2", "media_type": "IMAGE", "media_product_type": "FEED", "timestamp": "2026-12-01T08:00:00+0000"},
                {"id": "m3", "media_type": "VIDEO", "media_product_type": "REELS", "timestamp": "2026-10-01T08:00:00+0000"},
            ]})
        if path == "17841/insights":
            if account_error:
                return httpx.Response(400, json={"error": account_error})
            metrics = p["metric"].split(",")
            if bad_metric and bad_metric in metrics:
                return httpx.Response(400, json={"error": {"code": 100, "message": f"(#100) metric[0] must be one of the following values: x ({bad_metric})"}})
            if metrics == ["follows_and_unfollows"]:
                return httpx.Response(200, json={"data": [{"name": "follows_and_unfollows", "total_value": {"breakdowns": [{"results": [
                    {"dimension_values": ["FOLLOWER"], "value": 7}, {"dimension_values": ["NON_FOLLOWER"], "value": 2}]}]}}]})
            return httpx.Response(200, headers=headers, json={"data": [{"name": m, "period": "day", "total_value": {"value": 10}} for m in metrics]})
        if path in ("m1/insights", "m3/insights"):
            if reel_error:
                return httpx.Response(400, json={"error": reel_error})
            metrics = p["metric"].split(",")
            if bad_metric and bad_metric in metrics:
                return httpx.Response(400, json={"error": {"code": 100, "message": f"(#100) metric[0] must be one of the following values ({bad_metric})"}})
            vals = {"views": 1000, "reach": 800, "likes": 50, "comments": 5, "shares": 7, "saved": 3, "total_interactions": 65,
                    "ig_reels_avg_watch_time": 4200, "reels_skip_rate": 31.5, "reposts": 1}
            return httpx.Response(200, headers=headers, json={"data": [{"name": m, "period": "lifetime", "values": [{"value": vals[m]}]} for m in metrics]})
        return httpx.Response(404, json={"error": {"message": "unexpected " + path}})
    return httpx.Client(transport=httpx.MockTransport(handler))


def test_refresh_interval_by_age():
    assert insights.refresh_interval(timedelta(hours=3)) == timedelta(hours=1)
    assert insights.refresh_interval(timedelta(days=3)) == timedelta(hours=3)
    assert insights.refresh_interval(timedelta(days=20)) == timedelta(hours=12)
    assert insights.refresh_interval(timedelta(days=60)) == timedelta(hours=24)
    assert insights.refresh_interval(timedelta(days=400)) == timedelta(days=7)


def test_full_sync_stores_everything():
    acc = account()
    calls = []
    rep = insights.sync_account(acc, client=fake_graph(calls), now=NOW, sleep=lambda s: None)
    assert rep["error"] is None and rep["reels"] == 2
    f = db.row("SELECT * FROM ig_followers")
    assert f["followers"] == 250 and f["date"] == "2026-12-05"
    m1 = db.row("SELECT * FROM ig_media WHERE ig_media_id = 'm1'")
    assert m1["views"] == 1000 and m1["reach"] == 800 and m1["avg_watch_ms"] == 4200 and m1["skip_rate"] == 31.5
    assert db.row("SELECT COUNT(*) AS n FROM ig_media")["n"] == 2  # the photo is not a Reel
    assert db.row("SELECT COUNT(*) AS n FROM ig_media_history")["n"] == 2
    today = db.row("SELECT * FROM ig_account_daily WHERE date = '2026-12-05'")
    assert today["views"] == 10 and today["follows"] == 7 and today["unfollows"] == 2
    # budget: never more than the limit, half of it is reserved for the Reels
    assert rep["calls"] <= 60
    assert db.get_account(acc["id"])["ig_username"] == "tiere"


def test_second_sync_only_fetches_what_is_due():
    acc = account()
    insights.sync_account(acc, client=fake_graph([]), now=NOW, sleep=lambda s: None)
    # fill the backfill completely
    for _ in range(3):
        insights.sync_account(acc, client=fake_graph([]), now=NOW, sleep=lambda s: None)
    calls = []
    insights.sync_account(acc, client=fake_graph(calls), now=NOW + timedelta(minutes=30), sleep=lambda s: None)
    paths = [c.url.path for c in calls]
    # profile + media list, no account insights (6 h), no Reel insights (refreshed < 1 h ago)
    assert len(paths) == 2
    calls = []
    insights.sync_account(acc, client=fake_graph(calls), now=NOW + timedelta(hours=1), sleep=lambda s: None)
    paths = [c.url.path.split("/", 2)[2] for c in calls]
    assert "m1/insights" in paths and "m3/insights" not in paths  # m3 is two months old: daily


def test_missing_permission_keeps_basic_numbers():
    acc = account()
    err = {"code": 10, "message": "(#10) Application does not have permission for this action"}
    rep = insights.sync_account(acc, client=fake_graph([], account_error=err), now=NOW, sleep=lambda s: None)
    assert rep["error"] is None
    sync = db.row("SELECT * FROM ig_sync")
    assert sync["insights_denied"]
    m1 = db.row("SELECT * FROM ig_media WHERE ig_media_id = 'm1'")
    assert m1["likes"] == 4 and m1["views"] is None
    # not tried again within 24 h ...
    calls = []
    insights.sync_account(acc, client=fake_graph(calls), now=NOW + timedelta(hours=2), sleep=lambda s: None)
    assert not any("insights" in c.url.path for c in calls)
    # ... unless the account was connected again
    db.save_account({"token_refreshed_at": (NOW + timedelta(hours=3)).isoformat()}, acc["id"])
    acc = db.get_account(acc["id"])
    calls = []
    insights.sync_account(acc, client=fake_graph(calls), now=NOW + timedelta(hours=4), sleep=lambda s: None)
    assert any("insights" in c.url.path for c in calls)
    assert db.row("SELECT * FROM ig_sync")["insights_denied"] is None


def test_rate_limit_pauses_account():
    acc = account()
    rep = insights.sync_account(acc, client=fake_graph([], usage=95), now=NOW, sleep=lambda s: None)
    assert "Auslastung" in rep["error"]
    sync = db.row("SELECT * FROM ig_sync")
    assert sync["paused_until"] > NOW.isoformat()
    calls = []
    rep = insights.sync_account(acc, client=fake_graph(calls), now=NOW + timedelta(minutes=10), sleep=lambda s: None)
    assert calls == [] and "pausiert" in rep["error"]


def test_rate_limit_error_code():
    acc = account()
    err = {"code": 4, "message": "Application request limit reached"}
    rep = insights.sync_account(acc, client=fake_graph([], reel_error=err), now=NOW, sleep=lambda s: None)
    assert rep["error"]
    assert db.row("SELECT * FROM ig_sync")["paused_until"]


def test_budget_is_respected(monkeypatch):
    monkeypatch.setattr(settings, "stats_max_calls", 5)
    acc = account()
    calls = []
    rep = insights.sync_account(acc, client=fake_graph(calls), now=NOW, sleep=lambda s: None)
    assert len(calls) <= 5 and rep["error"] is None


def test_invalid_metric_is_skipped_from_then_on():
    acc = account()
    calls = []
    insights.sync_account(acc, client=fake_graph(calls, bad_metric="reels_skip_rate"), now=NOW, sleep=lambda s: None)
    assert "reels_skip_rate" in insights._bad_metrics
    m1 = db.row("SELECT * FROM ig_media WHERE ig_media_id = 'm1'")
    assert m1["views"] == 1000 and m1["skip_rate"] is None


def test_deleted_reel_does_not_break_sync():
    acc = account()
    err = {"code": 100, "message": "Unsupported get request. Object with ID 'm1' does not exist"}
    rep = insights.sync_account(acc, client=fake_graph([], reel_error=err), now=NOW, sleep=lambda s: None)
    assert rep["error"] is None
    assert db.row("SELECT insights_at FROM ig_media WHERE ig_media_id = 'm1'")["insights_at"]


def test_invalid_token():
    acc = account()

    def handler(req):
        return httpx.Response(400, json={"error": {"code": 190, "message": "Error validating access token"}})
    rep = insights.sync_account(acc, client=httpx.Client(transport=httpx.MockTransport(handler)), now=NOW, sleep=lambda s: None)
    assert "neu verbinden" in rep["error"]


def test_summary_joins_posts_and_computes_rates():
    acc = account()
    insights.sync_account(acc, client=fake_graph([]), now=NOW, sleep=lambda s: None)
    pid = db.create_post(acc["id"], {"id": "r1", "subreddit": "aww", "title": "Katze", "author": "u", "permalink": "/r/aww/1"}, None)
    db.update_post(pid, status="published", ig_media_id="m1")
    s = insights.summary(acc["id"], 30, now=NOW)
    assert s["followers"] == 250
    m1 = next(r for r in s["reels"] if r["ig_media_id"] == "m1")
    assert m1["subreddit"] == "aww" and m1["er"] == round(65 / 800 * 100, 2) and m1["avg_watch_s"] == 4.2
    assert s["subreddits"][0]["subreddit"] == "aww" and s["subreddits"][0]["avg_views"] == 1000
    assert s["reel_stats"]["reels"] == 1  # m3 is older than 30 days
    assert s["daily"][-1]["views"] == 10 and s["daily"][-1]["followers"] == 250
    assert s["totals"]["views"] >= 10
    # Saturday 5 Dec 2026, 09:00 Berlin
    assert s["heatmap_reels"][5][9] == 1 and s["heatmap_views"][5][9] == 1000
    assert s["accounts"][0]["reels_tracked"] == 2


def test_api_endpoints():
    from fastapi.testclient import TestClient
    from app.main import app
    acc = account()
    insights.sync_account(acc, client=fake_graph([]), now=datetime.now(timezone.utc), sleep=lambda s: None)
    c = TestClient(app)
    r = c.get("/ui-api/insights?days=7")
    assert r.status_code == 200 and r.json()["followers"] == 250
    r = c.get("/ui-api/insights/media/m1")
    assert r.status_code == 200 and len(r.json()["history"]) == 1
    assert c.get("/ui-api/insights/media/nope").status_code == 404


def test_deleting_account_removes_stats():
    acc = account()
    insights.sync_account(acc, client=fake_graph([]), now=NOW, sleep=lambda s: None)
    db.delete_account(acc["id"])
    assert db.row("SELECT COUNT(*) AS n FROM ig_media")["n"] == 0
    assert db.row("SELECT COUNT(*) AS n FROM ig_media_history")["n"] == 0
