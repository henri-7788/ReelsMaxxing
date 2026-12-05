"""SQLite storage. Small and dependency-free on purpose (the mini-PC has little RAM)."""
import sqlite3
import threading
from contextlib import contextmanager
from datetime import datetime, timezone

from . import events
from .config import settings

SCHEMA = """
CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    ig_user_id TEXT NOT NULL DEFAULT '',
    access_token TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1,
    posting_times TEXT NOT NULL DEFAULT '18:00',
    caption_template TEXT NOT NULL DEFAULT '{title}

🎥 Credit: u/{author} on r/{subreddit}
{hashtags}',
    hashtags TEXT NOT NULL DEFAULT '',
    hook_enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sources (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    subreddit TEXT NOT NULL,
    sort TEXT NOT NULL DEFAULT 'top',
    time_filter TEXT NOT NULL DEFAULT 'day',
    min_score INTEGER NOT NULL DEFAULT 500,
    min_duration INTEGER NOT NULL DEFAULT 5,
    max_duration INTEGER NOT NULL DEFAULT 90,
    allow_nsfw INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    reddit_id TEXT NOT NULL,
    subreddit TEXT NOT NULL,
    title TEXT NOT NULL,
    author TEXT NOT NULL,
    permalink TEXT NOT NULL,
    status TEXT NOT NULL,
    media_file TEXT,
    caption TEXT,
    ig_media_id TEXT,
    error TEXT,
    slot TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS presets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    settings TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
-- Instagram statistics (app/insights.py). Follower count: last value of each local day.
CREATE TABLE IF NOT EXISTS ig_followers (
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    followers INTEGER,
    follows INTEGER,
    media_count INTEGER,
    taken_at TEXT NOT NULL,
    PRIMARY KEY (account_id, date)
);
-- Account insights per local day (period=day, metric_type=total_value)
CREATE TABLE IF NOT EXISTS ig_account_daily (
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    views INTEGER, reach INTEGER, accounts_engaged INTEGER, total_interactions INTEGER,
    likes INTEGER, comments INTEGER, shares INTEGER, saves INTEGER,
    follows INTEGER, unfollows INTEGER, profile_links_taps INTEGER,
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (account_id, date)
);
-- Every Reel on the account (also ones not posted by us), latest numbers
CREATE TABLE IF NOT EXISTS ig_media (
    ig_media_id TEXT PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    permalink TEXT, caption TEXT, thumbnail_url TEXT,
    posted_at TEXT NOT NULL,
    views INTEGER, reach INTEGER, likes INTEGER, comments INTEGER, shares INTEGER, saved INTEGER,
    total_interactions INTEGER, avg_watch_ms INTEGER, skip_rate REAL, reposts INTEGER,
    insights_at TEXT, listed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ig_media_account ON ig_media(account_id, posted_at);
-- Numbers of a Reel over time (growth curve)
CREATE TABLE IF NOT EXISTS ig_media_history (
    ig_media_id TEXT NOT NULL REFERENCES ig_media(ig_media_id) ON DELETE CASCADE,
    taken_at TEXT NOT NULL,
    views INTEGER, reach INTEGER, likes INTEGER, comments INTEGER, shares INTEGER, saved INTEGER,
    PRIMARY KEY (ig_media_id, taken_at)
);
-- Sync state per account
CREATE TABLE IF NOT EXISTS ig_sync (
    account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    last_run TEXT, last_ok TEXT, error TEXT,
    insights_denied TEXT,
    paused_until TEXT,
    daily_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS posts_reddit_unique ON posts(reddit_id);
CREATE INDEX IF NOT EXISTS posts_account_slot ON posts(account_id, slot);
"""

# Columns added after the first release (CREATE TABLE IF NOT EXISTS does not add them to old databases)
MIGRATIONS = (
    ("accounts", "ig_username", "TEXT NOT NULL DEFAULT ''"),
    ("accounts", "token_expires_at", "TEXT NOT NULL DEFAULT ''"),
    ("accounts", "token_refreshed_at", "TEXT NOT NULL DEFAULT ''"),
    ("accounts", "client_business_id", "TEXT NOT NULL DEFAULT ''"),
    # Preset used for renders of this account (NULL = default style)
    ("accounts", "preset_id", "INTEGER"),
    # 1 = the Reddit source has no sound (has_audio false or a silent track)
    ("posts", "muted", "INTEGER NOT NULL DEFAULT 0"),
    # Posting schedule: "times" (fixed daily times) or "interval" (every interval_hours from interval_start)
    ("accounts", "schedule_mode", "TEXT NOT NULL DEFAULT 'times'"),
    ("accounts", "interval_hours", "REAL NOT NULL DEFAULT 6"),
    ("accounts", "interval_start", "TEXT NOT NULL DEFAULT '08:00'"),
    # Upper end of a random gap ("every 6-8 hours"); 0 = fixed gap of interval_hours
    ("accounts", "interval_hours_max", "REAL NOT NULL DEFAULT 0"),
    # "Every X hours": local time of the first workflow run ('YYYY-MM-DD HH:MM'), the rhythm counts from here
    ("accounts", "interval_anchor", "TEXT NOT NULL DEFAULT ''"),
    # When the workflow switch (active) was last turned on; the autopilot ignores older slots
    ("accounts", "workflow_since", "TEXT NOT NULL DEFAULT ''"),
    # Seconds from start of download to finished render, used to plan render times
    ("posts", "render_seconds", "REAL"),
)

_lock = threading.Lock()


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def connect() -> sqlite3.Connection:
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(settings.db_path, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA journal_mode = WAL")
    return conn


@contextmanager
def tx():
    """Serialized transaction (single small process, so a global lock is fine)."""
    with _lock:
        conn = connect()
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()


def init_db() -> None:
    for d in (settings.data_dir, settings.media_dir, settings.work_dir):
        d.mkdir(parents=True, exist_ok=True)
    with tx() as c:
        c.executescript(SCHEMA)
        for table, col, ddl in MIGRATIONS:
            have = {r[1] for r in c.execute(f"PRAGMA table_info({table})")}
            if col not in have:
                c.execute(f"ALTER TABLE {table} ADD COLUMN {col} {ddl}")
                if (table, col) == ("accounts", "workflow_since"):
                    # The switch used to mean "n8n may post". Now it starts the built-in autopilot,
                    # so existing accounts start switched off and are turned on on purpose.
                    c.execute("UPDATE accounts SET active = 0")
        # Renders do not survive a restart: free their slots so they are planned again
        c.execute("UPDATE posts SET status = 'failed', error = 'Abgebrochen (Neustart während des Renderns)'"
                  " WHERE status = 'rendering'")
        _make_presets_global(c)


def _make_presets_global(c: sqlite3.Connection) -> None:
    """Presets used to belong to one account (deleted with it). Now every account can use every preset."""
    if "account_id" not in {r[1] for r in c.execute("PRAGMA table_info(presets)")}:
        return
    c.executescript("""
        CREATE TABLE presets_global (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            settings TEXT NOT NULL DEFAULT '{}',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        INSERT INTO presets_global (id, name, settings, created_at, updated_at)
            SELECT id, name, settings, created_at, updated_at FROM presets;
        DROP TABLE presets;
        ALTER TABLE presets_global RENAME TO presets;
    """)


def rows(sql: str, params=()) -> list[dict]:
    with tx() as c:
        return [dict(r) for r in c.execute(sql, params).fetchall()]


def row(sql: str, params=()) -> dict | None:
    r = rows(sql, params)
    return r[0] if r else None


def execute(sql: str, params=()) -> int:
    with tx() as c:
        cur = c.execute(sql, params)
        return cur.lastrowid


# --- accounts -------------------------------------------------------------
ACCOUNT_FIELDS = ("name", "ig_user_id", "access_token", "active", "posting_times",
                  "caption_template", "hashtags", "hook_enabled", "ig_username", "token_expires_at",
                  "token_refreshed_at", "client_business_id", "preset_id", "schedule_mode",
                  "interval_hours", "interval_start", "interval_hours_max", "interval_anchor", "workflow_since")


def get_account(account_id: int) -> dict | None:
    return row("SELECT * FROM accounts WHERE id = ?", (account_id,))


def list_accounts() -> list[dict]:
    return rows("SELECT * FROM accounts ORDER BY name")


def save_account(data: dict, account_id: int | None = None) -> int:
    values = {k: data[k] for k in ACCOUNT_FIELDS if k in data}
    if account_id is None:
        values.setdefault("name", "Neuer Account")
        cols = list(values) + ["created_at"]
        params = list(values.values()) + [now_iso()]
        return execute(f"INSERT INTO accounts ({', '.join(cols)}) VALUES ({', '.join('?' * len(cols))})", params)
    sets = ", ".join(f"{k} = ?" for k in values)
    execute(f"UPDATE accounts SET {sets} WHERE id = ?", [*values.values(), account_id])
    return account_id


def set_workflow(account_id: int, on: bool) -> None:
    """Workflow switch. Turning it on starts counting slots from now (no catch-up of missed ones)."""
    acc = get_account(account_id)
    if acc and (bool(acc["active"]) != on or (on and not acc["workflow_since"])):
        execute("UPDATE accounts SET active = ?, workflow_since = ? WHERE id = ?",
                (int(on), now_iso() if on else acc["workflow_since"], account_id))


def delete_account(account_id: int) -> None:
    execute("DELETE FROM accounts WHERE id = ?", (account_id,))
    events.posts_changed()


# --- presets --------------------------------------------------------------
def list_presets() -> list[dict]:
    """All presets with the accounts that use them for renders."""
    out = rows("SELECT * FROM presets ORDER BY name COLLATE NOCASE")
    users: dict[int, list[dict]] = {}
    for a in rows("SELECT id, name, preset_id FROM accounts WHERE preset_id IS NOT NULL ORDER BY name"):
        users.setdefault(a["preset_id"], []).append({"id": a["id"], "name": a["name"]})
    for p in out:
        p["used_by"] = users.get(p["id"], [])
    return out


def get_preset(preset_id: int) -> dict | None:
    return row("SELECT * FROM presets WHERE id = ?", (preset_id,))


def create_preset(name: str, settings_json: str) -> int:
    ts = now_iso()
    return execute("INSERT INTO presets (name, settings, created_at, updated_at) VALUES (?, ?, ?, ?)",
                   (name, settings_json, ts, ts))


def update_preset(preset_id: int, name: str, settings_json: str) -> None:
    execute("UPDATE presets SET name = ?, settings = ?, updated_at = ? WHERE id = ?",
            (name, settings_json, now_iso(), preset_id))


def delete_preset(preset_id: int) -> None:
    with tx() as c:
        c.execute("UPDATE accounts SET preset_id = NULL WHERE preset_id = ?", (preset_id,))
        c.execute("DELETE FROM presets WHERE id = ?", (preset_id,))


# --- sources --------------------------------------------------------------
SOURCE_FIELDS = ("subreddit", "sort", "time_filter", "min_score", "min_duration", "max_duration", "allow_nsfw")


def list_sources(account_id: int) -> list[dict]:
    return rows("SELECT * FROM sources WHERE account_id = ? ORDER BY subreddit", (account_id,))


def add_source(account_id: int, data: dict) -> int:
    values = {k: data[k] for k in SOURCE_FIELDS if k in data}
    cols = ["account_id", *values]
    return execute(f"INSERT INTO sources ({', '.join(cols)}) VALUES ({', '.join('?' * len(cols))})",
                   [account_id, *values.values()])


def get_source(source_id: int) -> dict | None:
    return row("SELECT * FROM sources WHERE id = ?", (source_id,))


def update_source(source_id: int, data: dict) -> None:
    values = {k: data[k] for k in SOURCE_FIELDS if k in data}
    if values:
        execute(f"UPDATE sources SET {', '.join(f'{k} = ?' for k in values)} WHERE id = ?", [*values.values(), source_id])


def delete_source(source_id: int) -> None:
    execute("DELETE FROM sources WHERE id = ?", (source_id,))


# --- posts ----------------------------------------------------------------
def reddit_id_known(reddit_id: str) -> bool:
    return row("SELECT 1 AS x FROM posts WHERE reddit_id = ?", (reddit_id,)) is not None


def create_post(account_id: int, item: dict, slot: str | None) -> int:
    ts = now_iso()
    post_id = execute(
        "INSERT INTO posts (account_id, reddit_id, subreddit, title, author, permalink, status, slot, created_at, updated_at)"
        " VALUES (?, ?, ?, ?, ?, ?, 'rendering', ?, ?, ?)",
        (account_id, item["id"], item["subreddit"], item["title"], item["author"], item["permalink"], slot, ts, ts),
    )
    events.posts_changed()
    return post_id


def update_post(post_id: int, **fields) -> None:
    fields["updated_at"] = now_iso()
    sets = ", ".join(f"{k} = ?" for k in fields)
    execute(f"UPDATE posts SET {sets} WHERE id = ?", [*fields.values(), post_id])
    events.posts_changed()


def get_post(post_id: int) -> dict | None:
    return row("SELECT * FROM posts WHERE id = ?", (post_id,))


def list_posts(limit: int = 100, account_id: int | None = None) -> list[dict]:
    if account_id:
        return rows("SELECT p.*, a.name AS account_name FROM posts p JOIN accounts a ON a.id = p.account_id"
                    " WHERE p.account_id = ? ORDER BY p.id DESC LIMIT ?", (account_id, limit))
    return rows("SELECT p.*, a.name AS account_name FROM posts p JOIN accounts a ON a.id = p.account_id"
                " ORDER BY p.id DESC LIMIT ?", (limit,))


def slot_taken(account_id: int, slot: str) -> bool:
    """A slot counts as used unless every attempt for it was skipped/failed before rendering finished."""
    return row("SELECT 1 AS x FROM posts WHERE account_id = ? AND slot = ? AND status IN"
               " ('rendering', 'ready', 'publishing', 'published')", (account_id, slot)) is not None


def post_stats() -> dict:
    """Counts for the dashboard: per status overall, published in the last 7 days."""
    by_status = {r["status"]: r["n"] for r in rows("SELECT status, COUNT(*) AS n FROM posts GROUP BY status")}
    week = row("SELECT COUNT(*) AS n FROM posts WHERE status = 'published' AND datetime(updated_at) >= datetime('now', '-7 days')")
    return {"by_status": by_status, "published_7d": week["n"] if week else 0}
