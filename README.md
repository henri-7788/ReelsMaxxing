# ReelsMaxxing – Reels-Manager

Holt Videos aus themenpassenden Subreddits, bereitet sie als 9:16-Reel auf und stellt sie für
n8n bereit, das sie über die offizielle Instagram Graph API auf mehreren Accounts postet.

```
n8n (alle 15 min)
  ├─ GET  /api/due                      → welche Accounts haben gerade einen Posting-Slot?
  ├─ POST /api/accounts/{id}/prepare    → Reddit-Video suchen, laden, rendern → video_url + caption
  ├─ Instagram Graph API                → Container (REELS) anlegen, Status abwarten, veröffentlichen
  └─ POST /api/posts/{id}/result        → published / failed melden
Fehler → n8n-Error-Workflow → E-Mail
```

## Was der Container macht

* **Weboberfläche** (`/`): Dashboard mit Kennzahlen, Heatmap der Posting-Zeiten, Verlauf und
  Auslastung des Mini-PCs; dazu Accounts, Warteschlange (Pipeline), Kalender, Statistiken, Quellen,
  Logs, Einstellungen und System. Hell und Dunkel, Standard folgt dem Gerät. Gebaut mit Next.js
  ([`web/`](web)), Design nach [`UIDesign.md`](UIDesign.md).
* **Reddit**: offizielle API (App-only OAuth). Nimmt das Video mit den meisten Upvotes, das noch
  nie gepostet wurde (über alle Accounts hinweg, kein Video doppelt).
* **Rendering** (ffmpeg): 1080×1920, Original mittig auf unscharfem Hintergrund, Titel als Hook
  oben, sichtbare Quellenangabe `Video: u/<autor> · r/<subreddit>`, Lautstärke normalisiert
  (−14 LUFS), H.264/AAC nach Instagram-Vorgaben. Ein Video nach dem anderen, damit der
  Celeron N2930 nicht überlastet. Ca. 1–3 Minuten pro Reel.
* **Medien**: fertige Videos liegen unter `/media/<zufallsname>.mp4` (öffentlich, damit Instagram
  sie laden kann) und werden nach dem Posten bzw. nach 48 h gelöscht.

## Installation mit Portainer

1. **Reddit-App anlegen**: <https://www.reddit.com/prefs/apps> → „create app“ → Typ *script*.
   Client-ID (unter dem Namen) und Secret notieren.
2. **Stack anlegen**: Portainer → Stacks → Add stack → *Repository* →
   `https://github.com/henri-7788/ReelsMaxxing`, Compose-Pfad `docker-compose.yml`.
   Unter „Environment variables“ die Werte aus [`.env.example`](.env.example) eintragen
   (`API_KEY` z. B. mit `openssl rand -hex 32` erzeugen).
3. **Netzwerk zu n8n**: Läuft n8n in einem anderen Stack, im Compose die `networks`-Zeilen
   einkommentieren und den Netzwerknamen von n8n eintragen. n8n ruft dann
   `http://reels-manager:8080/api/...` auf (geht nicht über das Internet).
4. **Cloudflare Tunnel**: Public Hostname, z. B. `reels.deinedomain.de` → `http://reels-manager:8080`
   (bzw. `http://localhost:8090`, Host-Port über `HOST_PORT`, Standard 8090). Diesen Wert als `PUBLIC_BASE_URL` setzen.
5. **Schutz der Oberfläche**: In Cloudflare Zero Trust eine Access-Application für
   `reels.deinedomain.de` (nur deine E-Mail) und eine zweite für `reels.deinedomain.de/media`
   mit Policy **Bypass → Everyone**, sonst kann Instagram die Videos nicht laden.
   Zusätzlich oder alternativ geht `UI_USER`/`UI_PASSWORD` (Basic Auth).
6. **GPU-Encoding (optional)**: `ENCODER=vaapi` setzen und im Compose `devices: /dev/dri`
   einkommentieren. Klappt es nicht, wird automatisch auf CPU (libx264) zurückgefallen.

## Autopilot (Workflow pro Account)

Jeder Account hat einen Schalter **Workflow** (Account-Seite oben, Account-Liste). Ist er an,
läuft alles von selbst im Container: Reddit-Video holen, rendern und zur Posting-Zeit über die
Graph API posten. n8n ist dafür nicht nötig.

* **Veröffentlichung**: entweder *Feste Uhrzeiten* (täglich, das sind Post-Zeiten: gerendert
  wird vorher) oder *Alle X Stunden* (0,5–168 h). Bei *Alle X Stunden* ist die Uhrzeit
  „Erster Workflow-Durchlauf“ der **Start** eines Durchlaufs: um diese Zeit wird das Video geholt
  und gerendert und gepostet, sobald es fertig ist. Der Rhythmus beginnt beim nächsten Mal, wenn
  diese Uhrzeit kommt (nach dem Speichern bzw. Einschalten), und läuft über Mitternacht weiter.
  Mit **Zufälliger Abstand** wird daraus ein Bereich, z. B. 6–8 h: nach jedem Post kommt der
  nächste irgendwann in diesem Bereich (minutengenau). Die Zeitpunkte sind pseudo-zufällig, aber
  fest und schon Tage im Voraus bekannt, damit die Render-Planung sie früh einplanen kann. Sie
  stehen im Kalender, im Render-Plan und unter den Eingabefeldern.
* **Render-Planung**: Für jede kommende Posting-Zeit wird ein Render-Block reserviert, der
  `RENDER_LEAD_MINUTES` (15) vor dem Posten fertig ist. Die Blöcke werden rückwärts von der
  letzten Posting-Zeit verteilt und überlappen nie, auch nicht zwischen Accounts: der Mini-PC
  rendert immer nur ein Video. Die Blockgröße ist mindestens `RENDER_MINUTES` (10) und wächst mit
  den gemessenen Renderzeiten (1,5 × Median). Geplant wird `PLAN_HOURS` (48) im Voraus.
* Ist ein Block zu knapp (z. B. zwei Accounts zur selben Minute), wird er sofort gerendert und
  direkt danach gepostet, solange das Slot-Fenster offen ist. Schlägt ein Render fehl, gibt es
  nach 10 Minuten einen zweiten Versuch.
* Eingeschaltet zählt ab jetzt: verpasste Slots von vorher werden nicht nachgeholt.
* Der Kalender zeigt die Posting-Zeiten, die geplanten Render-Blöcke und eine rote Jetzt-Linie.
* Nach dem Update sind alle Accounts zunächst **aus** (der Schalter hieß früher „Aktiv“ und
  bedeutete nur „n8n darf posten“). Pro Account einmal einschalten.
* Wer weiter n8n nutzen will: `AUTOMATION=n8n` setzen. Dann ist der Autopilot aus und
  `/api/due` funktioniert wie bisher. Im Standard (`internal`) liefert `/api/due` immer eine
  leere Liste, damit nichts doppelt gepostet wird.

## Manuell starten

Auf der Account-Seite startet **Start** (links neben „Vorschau rendern“) den Workflow sofort,
unabhängig vom Zeitplan:

* **Komplett durchlaufen**: Reddit-Video holen, rendern und direkt auf Instagram posten.
* **Fertiges Video posten**: das neueste gerenderte Video (z. B. eine Vorschau oder ein fehlgeschlagener
  Post, dessen Datei noch da ist) ohne neues Rendern posten.

Das Posten macht hier der Container selbst über die Graph API (Container anlegen, Verarbeitung
abwarten, veröffentlichen), n8n ist dafür nicht nötig. Der Fortschritt erscheint live in der
Warteschlange, die geplanten Slots bleiben unverändert. Pro Account läuft höchstens ein
manueller Durchlauf gleichzeitig.

## Instagram-Accounts verbinden (Unified Login)

Neue Meta-Apps bieten nur noch die **Instagram API mit Unified Login** an (Facebook Login for
Business mit einer Konfiguration). Der Login geht wahlweise mit Instagram oder Facebook, eine
Facebook-Seite ist nicht nötig, die App muss aber einem Business-Portfolio gehören. API-Host ist
`graph.facebook.com`. Der Token ist ein Systemnutzer-Token und läuft standardmäßig nie ab.

1. App vom Typ **Business** mit dem Anwendungsfall *Messaging und Content auf Instagram verwalten*.
2. *Anwendungsfälle → Instagram API → Anpassen → API setup with Unified login*:
   **Neue Konfiguration erstellen** (mindestens `instagram_basic`, `instagram_content_publish` und für die Statistiken `instagram_manage_insights`,
   Werbekonto überspringbar), **Use this configuration**, als Weiterleitungs-URL
   `https://reels.deinedomain.de/api/instagram/callback` eintragen und speichern.
   Die Konfigurations-ID merken.
3. *Facebook Login for Business → Einstellungen*: dieselbe URL unter **Gültige OAuth Redirect URIs**,
   außerdem *Autorisierung der Callback-URL widerrufen* = `https://reels.deinedomain.de/api/instagram/deauthorize`
   und *URL der Anfrage zur Löschung von Daten* = `https://reels.deinedomain.de/api/instagram/data-deletion`.
4. Im Stack setzen: `META_APP_ID` und `META_APP_SECRET` (*App-Einstellungen → Allgemeines*) und
   `META_CONFIG_ID` (aus Schritt 2).
   Optional `META_BUSINESS_NAME` (z. B. `ReelsMaxxing`): erscheint in der Checkliste neben dem Button.
5. Jeden Instagram-Account als **Instagram-Tester** einladen (*App-Rollen → Rollen*) und die
   Einladung auf instagram.com annehmen: Einstellungen → Website-Berechtigungen → Apps und Websites →
   Tester-Einladungen. Für eigene Accounts reicht *Standard Access*, ein App Review ist nicht nötig.
6. In der Oberfläche beim Account auf **Mit Instagram verbinden** klicken. Der Login öffnet sich in
   einem neuen Tab, die Account-Seite wartet mit einem Lade-Overlay und aktualisiert sich danach. Werden beim Login mehrere
   Instagram-Konten freigegeben, bekommt jedes seinen Token; fehlende Accounts werden pausiert angelegt.

Deauthorize und Data deletion ruft Meta direkt vom Server auf. Deshalb in Cloudflare Access
(wie bei `/media`) eine Bypass-Application für `reels.deinedomain.de/api/instagram` anlegen.
Die drei Endpunkte sind durch den signierten `state` bzw. Metas `signed_request` geschützt.

## Instagram-Statistiken

Der Container holt selbst Statistiken über die offizielle Graph API (nur lesend), standardmäßig
stündlich (`STATS_INTERVAL_MINUTES`, `0` = aus). Zu sehen unter **Statistiken** (Tabs *Instagram*
und *Reels*), auf dem Dashboard (Ø Views pro Reel, Chart, Heatmap) und auf der Account-Seite.

* **Pro Account**: Follower (Verlauf ab dem ersten Abruf), Views, Reichweite, interagierende Konten,
  Interaktionen, Likes, Kommentare, Geteilt, Gespeichert, neue Follower und Entfolgungen pro Tag
  (die letzten 30 Tage werden beim ersten Mal nachgeholt).
* **Pro Reel** (alle Reels des Accounts, auch nicht über ReelsMaxxing gepostete): Views, Reichweite,
  Likes, Kommentare, Geteilt, Gespeichert, Engagement-Rate, Ø Wiedergabedauer, Skip-Rate, Reposts und
  der Verlauf seit dem Posten. Junge Reels werden stündlich aktualisiert, ältere seltener (ab 2 Tagen
  alle 3 h, ab einer Woche alle 12 h, ab einem Monat täglich, ab 3 Monaten wöchentlich).
* **Auswertungen**: beste Posting-Zeiten nach Ø Views, Ø Views und Engagement je Subreddit, Accounts
  im Vergleich (Follower-Wachstum, Views, Ø Views pro Reel).
* **Rate-Limits**: höchstens `STATS_MAX_CALLS` (40) Aufrufe pro Account und Durchlauf, kurze Pause
  zwischen den Aufrufen. Meldet Meta über die Usage-Header mehr als 75 % Auslastung, hört der
  Durchlauf für den Account auf, ab 90 % oder bei einem Rate-Limit-Fehler pausiert er eine Stunde.
* **Berechtigung**: Views und Reichweite brauchen `instagram_manage_insights` in der Login-Konfiguration
  der Meta-App (siehe oben, Schritt 2). Fehlt sie, zeigt die Statistik-Seite einen Hinweis; Follower,
  Likes und Kommentare kommen trotzdem. Nach dem Hinzufügen den Account einmal neu verbinden.
* Instagram liefert Insights mit bis zu 48 h Verzögerung; Follower-Zahlen pro Tag erst ab 100 Followern.

## API (für n8n)

Alle `/api`-Aufrufe brauchen den Header `X-API-Key: <API_KEY>`. Doku: `/api/docs`.

| Methode | Pfad | Zweck |
|---|---|---|
| GET | `/api/due` | Accounts mit fälligem Slot: `{"due":[{"account_id","name","slot"}]}` |
| POST | `/api/accounts/{id}/prepare` | Body `{"slot": "..."}` → `post_id, ig_user_id, access_token, graph_api_base, video_url, caption` oder `{"skipped": true, "reason": ...}` |
| POST | `/api/posts/{id}/result` | Body `{"status": "publishing|published|failed", "ig_media_id": "...", "error": "..."}` |
| POST | `/api/cleanup` | alte Medien löschen |

Ein Slot ist fällig, sobald seine Uhrzeit erreicht ist, für bis zu 90 Minuten
(`SLOT_WINDOW_MINUTES`). Pro Slot gibt es höchstens 2 Versuche.

## Weboberfläche (`web/`)

Next.js 16 + React 19 + Tailwind 4, Icons von `lucide-react`, Schrift Inter (selbst gehostet).
Die Oberfläche wird als **statischer Export** gebaut (`output: "export"`): Node.js läuft nur beim
Docker-Build (Stage 1), im fertigen Container liefert FastAPI nur noch HTML/JS/CSS aus. Der
Mini-PC hat zur Laufzeit also keinen zusätzlichen Prozess.

* Design-Tokens (Farben, Radien, Schatten, Light/Dark) stehen in `web/app/globals.css`, die
  Vorgaben dazu in [`UIDesign.md`](UIDesign.md).
* Rahmen (Sidebar, Topbar, Tab-Leiste am Handy): `web/components/shell/`. Diagramme als eigenes
  SVG ohne Chart-Bibliothek: `web/components/charts/`.
* Daten holt die Oberfläche über `/ui-api/...` (gleicher Schutz wie die Seiten: Cloudflare Access
  bzw. Basic Auth), u. a. `/ui-api/stats`, `/ui-api/system` und `/ui-api/settings`. Die n8n-API
  unter `/api/...` mit `X-API-Key` ist unverändert.
* Alte Links `/accounts/<id>` leiten auf `/account?id=<id>` um, `/posts` auf den Verlauf in der
  Warteschlange.

## Entwicklung

```bash
pip install -r requirements.txt pytest
DATA_DIR=./data API_KEY=dev uvicorn app.main:app --reload --port 8080
pytest

# Oberfläche mit Hot Reload (leitet /ui-api, /api, /media an :8080 weiter)
cd web && npm install && npm run dev        # http://localhost:3000
# oder einmal bauen und von FastAPI ausliefern lassen
cd web && npm run build && WEB_DIR=web/out uvicorn app.main:app --port 8080
```
