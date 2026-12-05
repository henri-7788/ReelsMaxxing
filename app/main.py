"""Reels-Manager: web UI + API for n8n."""
import asyncio
import base64
import html
import json
import logging
import secrets
import threading
from datetime import datetime, timedelta
from urllib.parse import urlencode
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
from fastapi import APIRouter, Depends, FastAPI, Header, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import autopilot, db, events, insights, instagram, pipeline, presets, reddit, scheduler, stats, system
from .config import settings
from .reddit import RedditError

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("reels")

BASE = Path(__file__).parent


@asynccontextmanager
async def lifespan(_app: FastAPI):
    db.init_db()
    pipeline.cleanup_media()
    system.start_sampler()
    autopilot.start()
    insights.start()
    yield


app = FastAPI(title="Reels-Manager", docs_url="/api/docs", openapi_url="/api/openapi.json", lifespan=lifespan)
# Prebuilt Next.js static export (web/ -> `next build` -> copied here in the Dockerfile)
WEB_DIR = Path(settings.web_dir) if settings.web_dir else BASE / "web"
if (WEB_DIR / "_next").is_dir():
    app.mount("/_next", StaticFiles(directory=WEB_DIR / "_next"), name="next-assets")

PUBLIC_PREFIXES = ("/media/", "/health", "/api/")


@app.middleware("http")
async def ui_basic_auth(request: Request, call_next):
    """Optional basic auth for the UI. /api uses its own key, /media must stay public for Instagram."""
    if settings.ui_user and not request.url.path.startswith(PUBLIC_PREFIXES):
        ok = False
        header = request.headers.get("authorization", "")
        if header.startswith("Basic "):
            try:
                user, _, pw = base64.b64decode(header[6:]).decode().partition(":")
                ok = secrets.compare_digest(user, settings.ui_user) and secrets.compare_digest(pw, settings.ui_password)
            except Exception:
                ok = False
        if not ok:
            return HTMLResponse("Login erforderlich", status_code=401,
                                headers={"WWW-Authenticate": 'Basic realm="Reels-Manager"'})
    return await call_next(request)


def require_api_key(x_api_key: str = Header(default="")) -> None:
    if not settings.api_key:
        raise HTTPException(503, "API_KEY ist nicht gesetzt")
    if not secrets.compare_digest(x_api_key, settings.api_key):
        raise HTTPException(401, "Falscher API-Key")


# --------------------------------------------------------------------- media
@app.get("/media/{name}")
def media(name: str):
    path = (settings.media_dir / name).resolve()
    if path.parent != settings.media_dir.resolve() or not path.is_file() or path.suffix != ".mp4":
        raise HTTPException(404)
    return FileResponse(path, media_type="video/mp4")


@app.get("/health")
def health():
    return {"ok": True}


# ----------------------------------------------------------------------- API
class PrepareBody(BaseModel):
    slot: str | None = None


class ResultBody(BaseModel):
    status: str
    ig_media_id: str | None = None
    error: str | None = None


@app.get("/api/due", dependencies=[Depends(require_api_key)])
def api_due():
    system.mark_n8n_poll()
    if autopilot.enabled():
        return {"due": []}  # the built-in autopilot posts; n8n must not post the same slots again
    return {"due": scheduler.due_accounts()}


@app.post("/api/accounts/{account_id}/prepare", dependencies=[Depends(require_api_key)])
def api_prepare(account_id: int, body: PrepareBody | None = None):
    slot = body.slot if body else None
    try:
        return pipeline.prepare(account_id, slot)
    except KeyError as e:
        raise HTTPException(404, str(e))
    except pipeline.NothingFound as e:
        return {"skipped": True, "reason": str(e), "account_id": account_id}
    except RedditError as e:
        raise HTTPException(502, f"Reddit: {e}")
    except Exception as e:  # render/download errors -> n8n error workflow
        log.exception("prepare fehlgeschlagen")
        raise HTTPException(500, f"Vorbereitung fehlgeschlagen: {e}")


@app.post("/api/posts/{post_id}/result", dependencies=[Depends(require_api_key)])
def api_result(post_id: int, body: ResultBody):
    try:
        return pipeline.report_result(post_id, body.status, body.ig_media_id, body.error)
    except KeyError as e:
        raise HTTPException(404, str(e))
    except ValueError as e:
        raise HTTPException(400, str(e))


# ----------------------------------------------------------- Instagram Login
# These are public (no API key / basic auth): Instagram redirects the browser here, Meta calls the
# other two server-to-server. They are protected by the signed state / signed_request instead.
def _back_to_ui(account_id: int | None, result: str, message: str = "") -> HTMLResponse:
    """Result page in the login tab: tells the account page (BroadcastChannel / opener) and closes itself.

    If it was not opened from the UI (no opener / close blocked), it falls back to a redirect.
    """
    params = {"ig": result}
    if message:
        params["ig_message"] = message[:300]
    target = (f"/account?id={account_id}&" if account_id else "/accounts?") + urlencode(params)
    payload = json.dumps({"type": "reels-instagram", "ig": result, "message": message[:300],
                          "account_id": account_id, "target": target}).replace("<", "\\u003c")
    title = "Instagram verbunden" if result == "connected" else "Verbindung fehlgeschlagen"
    body = html.escape(message or ("Du kannst diesen Tab schließen." if result == "connected" else ""))
    return HTMLResponse(f"""<!doctype html><html lang="de"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>{title}</title>
<style>body{{font:15px system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;color:#1c1c1e}}
@media (prefers-color-scheme:dark){{body{{background:#111214;color:#f2f2f7}}}}a{{color:#235EE8}}</style></head>
<body><main style="text-align:center;padding:24px"><h1 style="font-size:20px">{title}</h1><p>{body}</p>
<p><a href="{html.escape(target)}">Zurück zum Reels-Manager</a></p></main>
<script>
const r = {payload};
let told = false;
try {{ const bc = new BroadcastChannel("reels-instagram"); bc.postMessage(r); bc.close(); told = true; }} catch (e) {{}}
try {{ if (window.opener && !window.opener.closed) {{ window.opener.postMessage(r, location.origin); told = true; }} }} catch (e) {{}}
// Login ran in this same tab (popup blocked): go back to the UI the classic way.
// Otherwise the account page got the result: close, or stay on this page if the browser refuses.
let sameTab = false;
try {{ sameTab = sessionStorage.getItem("ig-same-tab") === "1"; sessionStorage.removeItem("ig-same-tab"); }} catch (e) {{}}
if (sameTab || !told) location.replace(r.target); else window.close();
</script></body></html>""", headers={"Cache-Control": "no-store"})


@app.get("/api/instagram/callback")
def api_instagram_callback(code: str = "", state: str = "", error: str = "", error_description: str = ""):
    if not instagram.configured():
        raise HTTPException(503, "META_APP_ID / META_APP_SECRET / META_CONFIG_ID sind nicht gesetzt")
    try:
        account_id = instagram.read_state(state)
    except instagram.InstagramError as e:
        raise HTTPException(400, str(e))
    if error or not code:
        return _back_to_ui(account_id, "error", error_description or error or "Kein Code von Instagram erhalten")
    try:
        touched = instagram.connect(account_id, code)
    except (instagram.InstagramError, httpx.HTTPError) as e:
        log.warning("Instagram-Verbindung fehlgeschlagen: %s", e)
        return _back_to_ui(account_id, "error", str(e))
    return _back_to_ui(touched[0], "connected", f"{len(touched)} Instagram-Konten verbunden" if len(touched) > 1 else "")


async def _signed_request(request: Request) -> dict:
    form = await request.form()
    try:
        return instagram.parse_signed_request(str(form.get("signed_request", "")))
    except (instagram.InstagramError, ValueError) as e:
        raise HTTPException(400, str(e))


@app.post("/api/instagram/deauthorize")
async def api_instagram_deauthorize(request: Request):
    instagram.disconnect(await _signed_request(request))
    return {"ok": True}


@app.post("/api/instagram/data-deletion")
async def api_instagram_data_deletion(request: Request):
    instagram.disconnect(await _signed_request(request))
    code = secrets.token_hex(8)
    return {"url": f"{settings.public_base_url}/api/instagram/data-deletion?code={code}", "confirmation_code": code}


@app.get("/api/instagram/data-deletion")
def api_instagram_data_deletion_status(code: str = ""):
    return {"confirmation_code": code, "status": "Der Instagram-Token wurde gelöscht."}


@app.post("/api/cleanup", dependencies=[Depends(require_api_key)])
def api_cleanup():
    return {"removed": pipeline.cleanup_media()}


# -------------------------------------------------------- UI (JSON for web/)
# Same protection as the pages (basic auth / Cloudflare Access), not the n8n API key.
ui = APIRouter(prefix="/ui-api")

SORTS = {"top", "hot", "new", "rising"}
TIME_FILTERS = {"hour", "day", "week", "month", "year", "all"}


class AccountBody(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    ig_user_id: str = ""
    access_token: str = ""  # empty = keep the stored token
    active: bool = True
    posting_times: str = "18:00"
    schedule_mode: str = "times"  # "times" (fixed daily times) or "interval" (every X hours)
    interval_hours: float = 6
    interval_start: str = "08:00"
    interval_hours_max: float = 0  # > interval_hours: random gap between the two ("every 6-8 hours")
    caption_template: str = "{title}"
    hashtags: str = ""
    hook_enabled: bool = True


class SourceBody(BaseModel):
    subreddit: str
    sort: str = "top"
    time_filter: str = "day"
    min_score: int = 500
    min_duration: int = 5
    max_duration: int = 90
    allow_nsfw: bool = False


def _public_account(a: dict) -> dict:
    """Never send the Instagram token to the browser."""
    out = {k: v for k, v in a.items() if k != "access_token"}
    out["has_token"] = bool(a.get("access_token"))
    out["active"] = bool(a["active"])
    out["hook_enabled"] = bool(a["hook_enabled"])
    out["next_slot"] = scheduler.next_slot(a) if a["active"] else None
    # "Every X hours" depends on the stored anchor (and random gaps): send the next run times along
    out["upcoming_slots"] = ([scheduler.slot_key(t) for t in scheduler.slots_between(
        a, scheduler.now_local().replace(hour=0, minute=0, second=0, microsecond=0), scheduler.now_local() + timedelta(days=2))]
        if a.get("schedule_mode") == "interval" else [])
    # Profile picture: cached file, or fetchable because the account is connected. The UI falls back to the letter.
    version = instagram.avatar_version(a["id"])
    out["avatar_url"] = (f"/ui-api/accounts/{a['id']}/avatar?v={version or 0}"
                         if version or (out["has_token"] and a.get("ig_user_id")) else None)
    return out


def _account_or_404(account_id: int) -> dict:
    acc = db.get_account(account_id)
    if not acc:
        raise HTTPException(404, "Account nicht gefunden")
    return acc


@ui.get("/overview")
def ui_overview():
    accounts = [_public_account(a) for a in db.list_accounts()]
    for a in accounts:
        a["sources"] = db.list_sources(a["id"])
    return {"accounts": accounts, "posts": db.list_posts(15), "due": scheduler.due_accounts(),
            "stats": db.post_stats()}


EVENT_TICK = 0.5  # seconds between checks of the change feed
EVENT_KEEPALIVE = 15.0  # comment line so proxies and the browser keep the stream open


def _sse(event: str, data) -> str:
    return f"event: {event}\ndata: {json.dumps(data, separators=(',', ':'))}\n\n"


async def _event_stream(request: Request):
    """Push post changes and render progress to the browser (Server-Sent Events)."""
    yield "retry: 3000\n\n"
    version, progress = events.version(), events.progress()
    yield _sse("hello", {"version": version})
    yield _sse("progress", progress)
    idle = 0.0
    while not await request.is_disconnected():
        await asyncio.sleep(EVENT_TICK)
        idle += EVENT_TICK
        v, p = events.version(), events.progress()
        if v != version:
            version, idle = v, 0.0
            yield _sse("posts", {"version": v})
        if p != progress:
            progress, idle = p, 0.0
            yield _sse("progress", p)
        if idle >= EVENT_KEEPALIVE:
            idle = 0.0
            yield ": ping\n\n"


@ui.get("/events")
async def ui_events(request: Request):
    return StreamingResponse(_event_stream(request), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@ui.get("/posts")
def ui_posts(limit: int = 200, account_id: int | None = None):
    return {"posts": db.list_posts(max(1, min(limit, 500)), account_id)}


@ui.get("/stats")
def ui_stats(account_id: int | None = None, days: int = 30):
    return stats.summary(account_id, max(1, min(days, 366)))


@ui.get("/insights")
def ui_insights(account_id: int | None = None, days: int = 30):
    """Instagram statistics (followers, views, Reels) collected by app/insights.py."""
    return insights.summary(account_id, max(1, min(days, 366)))


class InsightsRefreshBody(BaseModel):
    account_id: int | None = None


@ui.post("/insights/refresh")
def ui_insights_refresh(body: InsightsRefreshBody | None = None):
    started = insights.request_sync(body.account_id if body else None)
    return {"started": started, "sync": insights.state()}


@ui.get("/insights/media/{media_id}")
def ui_insights_media(media_id: str):
    d = insights.media_detail(media_id)
    if not d:
        raise HTTPException(404, "Reel nicht gefunden")
    return d


@ui.get("/system")
def ui_system():
    return system.snapshot()


@ui.get("/instagram/connect")
def ui_instagram_connect(account_id: int | None = None):
    """Start Instagram Login for an account (or without id: create a new account from the login)."""
    if not instagram.configured():
        raise HTTPException(503, "META_APP_ID, META_APP_SECRET und META_CONFIG_ID im Container setzen, dann geht der Login")
    if account_id is not None:
        _account_or_404(account_id)
    return RedirectResponse(instagram.authorize_url(account_id), status_code=303)


@ui.post("/accounts/{account_id}/instagram/disconnect")
def ui_instagram_disconnect(account_id: int):
    _account_or_404(account_id)
    instagram.clear_token(account_id)
    return _public_account(db.get_account(account_id))


@ui.get("/accounts/{account_id}/avatar")
def ui_account_avatar(account_id: int):
    """Instagram profile picture from the local cache (downloaded again when older than a day)."""
    path = instagram.refresh_avatar(_account_or_404(account_id))
    if not path:
        raise HTTPException(404, "Kein Profilbild")
    head = path.read_bytes()[:12]
    media_type = "image/png" if head.startswith(b"\x89PNG") else "image/webp" if head[8:12] == b"WEBP" else "image/jpeg"
    return FileResponse(path, media_type=media_type, headers={"Cache-Control": "private, max-age=3600"})


@ui.get("/reddit/subreddits")
def ui_subreddit_search(q: str = "", nsfw: bool = True):
    """Subreddit suggestions while typing in the add-source form."""
    try:
        return {"subreddits": reddit.search_subreddits(q, include_nsfw=nsfw)}
    except (RedditError, httpx.HTTPError) as e:
        log.info("Subreddit-Suche fehlgeschlagen: %s", e)
        raise HTTPException(502, "Reddit-Suche gerade nicht erreichbar")


@ui.get("/settings")
def ui_settings():
    """Read-only view of the configuration. Secrets are never sent, only whether they are set."""
    return {
        "reddit": {"configured": bool(settings.reddit_client_id and settings.reddit_client_secret),
                   "client_id_set": bool(settings.reddit_client_id), "secret_set": bool(settings.reddit_client_secret),
                   "user_agent": settings.reddit_user_agent},
        "instagram": {"configured": instagram.configured(), "app_id": settings.meta_app_id,
                      "config_id": settings.meta_config_id,
                      "redirect_uri": instagram.redirect_uri(),
                      "deauthorize_url": f"{settings.public_base_url}/api/instagram/deauthorize",
                      "data_deletion_url": f"{settings.public_base_url}/api/instagram/data-deletion",
                      "graph_api_base": instagram.graph_api_base()},
        "api": {"key_set": bool(settings.api_key), "public_base_url": settings.public_base_url,
                "last_n8n_poll": system.snapshot()["last_n8n_poll"]},
        "ui_auth": bool(settings.ui_user),
        "render": {"encoder": settings.encoder, "x264_preset": settings.x264_preset, "width": 1080, "height": 1920,
                   "loudness_lufs": -14, "preset_defaults": presets.DEFAULTS},
        "automation": {"mode": settings.automation, "render_minutes": autopilot.render_estimate_seconds() // 60,
                       "render_lead_minutes": settings.render_lead_minutes, "plan_hours": settings.plan_hours,
                       "slot_window_minutes": settings.slot_window_minutes,
                       "max_attempts_per_slot": scheduler.MAX_ATTEMPTS_PER_SLOT,
                       "media_retention_hours": settings.media_retention_hours},
        "timezone": settings.timezone,
        "data_dir": str(settings.data_dir),
    }


@ui.get("/render-font")
def ui_render_font():
    """The font ffmpeg draws the overlays with, so the editor preview uses the same letter widths."""
    path = Path(settings.font_file)
    if not path.is_file():
        raise HTTPException(404, "Schrift nicht gefunden")
    return FileResponse(path, media_type="font/ttf", headers={"Cache-Control": "max-age=86400"})


@ui.post("/cleanup")
def ui_cleanup():
    return {"removed": pipeline.cleanup_media()}


@ui.get("/accounts/{account_id}")
def ui_account(account_id: int):
    acc = _account_or_404(account_id)
    return {"account": _public_account(acc), "sources": db.list_sources(account_id),
            "posts": db.list_posts(30, account_id),
            "presets": _presets(), "preset_defaults": presets.DEFAULTS,
            "instagram_setup": {"configured": instagram.configured(), "business_name": settings.meta_business_name,
                                "app_id": settings.meta_app_id, "business_id": settings.meta_business_id}}


def _save(body: AccountBody, account_id: int | None) -> dict:
    try:
        scheduler.validate(body.schedule_mode, body.posting_times, body.interval_hours, body.interval_start,
                           body.interval_hours_max)
    except ValueError as e:
        raise HTTPException(400, str(e))
    start = ""
    if body.schedule_mode == "interval":
        hh, mm = scheduler.parse_time(body.interval_start)
        start = f"{hh:02d}:{mm:02d}"
    data = {"name": body.name.strip(), "ig_user_id": body.ig_user_id.strip(),
            "posting_times": body.posting_times.strip(), "schedule_mode": body.schedule_mode,
            "interval_hours": round(body.interval_hours, 2),
            "interval_hours_max": round(body.interval_hours_max, 2) if body.interval_hours_max > body.interval_hours else 0, **({"interval_start": start} if start else {}), "caption_template": body.caption_template.replace("\r\n", "\n"),
            "hashtags": body.hashtags.strip(), "hook_enabled": int(body.hook_enabled)}
    if body.access_token.strip():
        # Pasted manually: expiry unknown
        data.update(access_token=body.access_token.strip(), token_expires_at="", token_refreshed_at="")
    old = db.get_account(account_id) if account_id else None
    new_id = db.save_account(data, account_id)
    # "Every X hours" starts its rhythm at the next interval_start: when the start time or mode changes
    # or the workflow is switched on (not on every save, so the running rhythm is kept)
    if body.schedule_mode == "interval" and (
            not old or not old["interval_anchor"] or old["schedule_mode"] != "interval"
            or old["interval_start"] != start or (body.active and not old["active"])):
        db.save_account({"interval_anchor": scheduler.next_anchor(start)}, new_id)
    db.set_workflow(new_id, body.active)
    return _public_account(db.get_account(new_id))


class WorkflowBody(BaseModel):
    on: bool


@ui.put("/accounts/{account_id}/workflow")
def ui_account_workflow(account_id: int, body: WorkflowBody):
    """Workflow switch: on = the autopilot fetches, renders and posts this account by itself."""
    acc = _account_or_404(account_id)
    if body.on and not acc["active"] and acc["schedule_mode"] == "interval":
        # Fresh start: the first run is the next time interval_start comes
        db.save_account({"interval_anchor": scheduler.next_anchor(acc["interval_start"])}, account_id)
    db.set_workflow(account_id, body.on)
    return _public_account(db.get_account(account_id))


@ui.get("/plan")
def ui_plan(start: str = "", days: int = 7, account_id: int | None = None):
    """Posting slots and planned render blocks for the calendar, from start (YYYY-MM-DD) for days."""
    now = scheduler.now_local()
    try:
        first = datetime.strptime(start, "%Y-%m-%d").replace(tzinfo=scheduler.tz()) if start else now.replace(hour=0, minute=0, second=0, microsecond=0)
    except ValueError:
        raise HTTPException(400, "start muss YYYY-MM-DD sein")
    last = first + timedelta(days=max(1, min(days, 62)))
    slots = []
    for a in db.list_accounts():
        if account_id not in (None, a["id"]) or not a["active"]:
            continue
        since = max(first, now - timedelta(minutes=settings.slot_window_minutes))
        slots += [{"account_id": a["id"], "slot": scheduler.slot_key(t)} for t in scheduler.slots_between(a, since, last)]
    slots.sort(key=lambda x: (x["slot"], x["account_id"]))
    out = {"slots": slots, "now": now.isoformat(timespec="seconds"), "automation": settings.automation,
           "renders": [], "blocked": [], "render_minutes": None, "lead_minutes": settings.render_lead_minutes}
    if autopilot.enabled() and last > now:
        plan = autopilot.plan(now, until=min(last, now + timedelta(days=14)))
        out.update(plan)
        lo, hi = first.isoformat(), last.isoformat()
        out["renders"] = [r for r in plan["renders"] if account_id in (None, r["account_id"]) and r["end"] >= lo and r["start"] < hi]
        out["blocked"] = [b for b in plan["blocked"] if account_id in (None, b["account_id"])]
    return out


@ui.get("/autopilot")
def ui_autopilot(account_id: int | None = None):
    return autopilot.state(account_id)


@ui.post("/accounts")
def ui_account_create(body: AccountBody):
    return _save(body, None)


@ui.put("/accounts/{account_id}")
def ui_account_update(account_id: int, body: AccountBody):
    _account_or_404(account_id)
    return _save(body, account_id)


@ui.delete("/accounts/{account_id}")
def ui_account_delete(account_id: int):
    db.delete_account(account_id)
    instagram.delete_avatar(account_id)
    return {"ok": True}


def _source_values(body: SourceBody) -> dict:
    sub = body.subreddit.strip().removeprefix("r/").strip("/ ")
    if not sub:
        raise HTTPException(400, "Subreddit fehlt")
    return {
        "subreddit": sub, "sort": body.sort if body.sort in SORTS else "top",
        "time_filter": body.time_filter if body.time_filter in TIME_FILTERS else "day",
        "min_score": max(0, body.min_score), "min_duration": max(0, body.min_duration),
        "max_duration": min(max(1, body.max_duration), 900), "allow_nsfw": int(body.allow_nsfw),
    }


@ui.post("/accounts/{account_id}/sources")
def ui_source_add(account_id: int, body: SourceBody):
    _account_or_404(account_id)
    db.add_source(account_id, _source_values(body))
    return {"sources": db.list_sources(account_id)}


@ui.put("/sources/{source_id}")
def ui_source_update(source_id: int, body: SourceBody):
    src = db.get_source(source_id)
    if not src:
        raise HTTPException(404, "Quelle nicht gefunden")
    db.update_source(source_id, _source_values(body))
    return {"sources": db.list_sources(src["account_id"])}


@ui.delete("/sources/{source_id}")
def ui_source_delete(source_id: int):
    db.delete_source(source_id)
    return {"ok": True}


class PresetBody(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    settings: dict = {}


class ActivePresetBody(BaseModel):
    preset_id: int | None = None


def _presets() -> list[dict]:
    return [{**p, "settings": presets.from_json(p["settings"])} for p in db.list_presets()]


def _preset_or_404(preset_id: int) -> dict:
    p = db.get_preset(preset_id)
    if not p:
        raise HTTPException(404, "Preset nicht gefunden")
    return p


# Presets are global: every account can pick any of them for its renders
@ui.get("/presets")
def ui_presets():
    return {"presets": _presets(), "defaults": presets.DEFAULTS}


@ui.post("/presets")
def ui_preset_create(body: PresetBody):
    pid = db.create_preset(body.name.strip(), presets.to_json(body.settings))
    return {"presets": _presets(), "id": pid}


@ui.put("/presets/{preset_id}")
def ui_preset_update(preset_id: int, body: PresetBody):
    _preset_or_404(preset_id)
    db.update_preset(preset_id, body.name.strip(), presets.to_json(body.settings))
    return {"presets": _presets(), "id": preset_id}


@ui.delete("/presets/{preset_id}")
def ui_preset_delete(preset_id: int):
    _preset_or_404(preset_id)
    db.delete_preset(preset_id)
    return {"presets": _presets()}


@ui.put("/accounts/{account_id}/preset")
def ui_preset_activate(account_id: int, body: ActivePresetBody):
    """Preset used for this account's renders (null = default style)."""
    _account_or_404(account_id)
    if body.preset_id is not None:
        _preset_or_404(body.preset_id)
    db.save_account({"preset_id": body.preset_id}, account_id)
    return {"presets": _presets(), "account": _public_account(db.get_account(account_id))}


def _preview_job(account_id: int) -> None:
    try:
        res = pipeline.prepare(account_id, slot=None)
        db.update_post(res["post_id"], status="preview")
    except Exception as e:
        log.warning("Vorschau für Account %s fehlgeschlagen: %s", account_id, e)


@ui.post("/accounts/{account_id}/preview")
def ui_preview(account_id: int):
    _account_or_404(account_id)
    threading.Thread(target=_preview_job, args=(account_id,), daemon=True).start()
    return {"started": True}


class RunBody(BaseModel):
    mode: str = "full"  # "full": Reddit -> render -> Instagram, "post": post the newest rendered video


def _run_info(account_id: int) -> dict:
    nxt = pipeline.latest_unposted(account_id)
    return {**pipeline.run_state(account_id),
            "postable": {k: nxt[k] for k in ("id", "title", "subreddit", "status", "created_at")} if nxt else None}


@ui.get("/accounts/{account_id}/run")
def ui_run_state(account_id: int):
    _account_or_404(account_id)
    return _run_info(account_id)


@ui.post("/accounts/{account_id}/run")
def ui_run(account_id: int, body: RunBody):
    """Start button: run the whole workflow now, outside the schedule. Progress shows in the queue."""
    acc = _account_or_404(account_id)
    if body.mode not in {"full", "post"}:
        raise HTTPException(400, "mode muss full oder post sein")
    if not acc["ig_user_id"] or not acc["access_token"]:
        raise HTTPException(400, "Account ist nicht mit Instagram verbunden")
    post_id = None
    if body.mode == "full":
        if not db.list_sources(account_id):
            raise HTTPException(400, "Der Account hat noch keine Subreddits")
    else:
        post = pipeline.latest_unposted(account_id)
        if not post:
            raise HTTPException(400, "Kein fertig gerendertes Video zum Posten vorhanden")
        post_id = post["id"]
    if not pipeline.claim_run(account_id):
        raise HTTPException(409, "Für diesen Account läuft schon ein manueller Durchlauf")
    threading.Thread(target=pipeline.manual_run, args=(account_id, body.mode, post_id), daemon=True).start()
    return {"started": True, "mode": body.mode, "post_id": post_id}


app.include_router(ui)


# --------------------------------------------------------------- UI (pages)
def _page(name: str):
    path = WEB_DIR / name
    if not path.is_file():
        return HTMLResponse("Weboberfläche nicht gebaut (web/ → npm run build). Die API läuft trotzdem.",
                            status_code=503)
    return FileResponse(path, media_type="text/html", headers={"Cache-Control": "no-cache"})


@app.api_route("/", methods=["GET", "HEAD"], response_class=HTMLResponse)
def page_dashboard():
    return _page("index.html")


@app.api_route("/posts", methods=["GET", "HEAD"], response_class=HTMLResponse)
def page_posts():
    return _page("posts.html")


@app.api_route("/account", methods=["GET", "HEAD"], response_class=HTMLResponse)
def page_account():
    return _page("account.html")


# Old links from the previous UI
@app.get("/accounts/new")
def page_account_new():
    return RedirectResponse("/account", status_code=307)


@app.get("/accounts/{account_id:int}")
def page_account_legacy(account_id: int):
    return RedirectResponse(f"/account?id={account_id}", status_code=307)


@app.api_route("/{path:path}", methods=["GET", "HEAD"])
def web_file(path: str):
    """Everything else of the export: icon, RSC payloads for client-side navigation (*.txt) ..."""
    root = WEB_DIR.resolve()
    target = (root / path).resolve()
    if not target.is_relative_to(root) or not target.is_file() or target.suffix == ".html":
        html = (root / f"{path}.html").resolve()
        if path and html.is_relative_to(root) and html.is_file():
            return _page(html.name if html.parent == root else str(html.relative_to(root)))
        raise HTTPException(404)
    return FileResponse(target)


@app.exception_handler(404)
def not_found(request: Request, exc):
    if request.url.path.startswith(("/api/", "/ui-api/", "/media/", "/_next/")):
        return JSONResponse({"detail": getattr(exc, "detail", "Not Found")}, status_code=404)
    page = WEB_DIR / "404.html"
    if page.is_file():
        return HTMLResponse(page.read_text(encoding="utf-8"), status_code=404)
    return HTMLResponse("Nicht gefunden", status_code=404)
