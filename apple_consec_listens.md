# Apple Music Consecutive / Repeat Listen Scrobbling — Research Log

Tracking every known method, open-source/commercial tool, ruled-out endpoint, and unexplored avenue for detecting **consecutive repeat listens** (`Song A → Song A → Song A`) on Apple Music — especially **cloud-based** solutions (no always-on local player required), beyond Apple's privacy data-request CSV import.

> **Current verdict (2026-12-25):** Nobody has published a reliable, pure-cloud real-time way to detect pure consecutive loops (`A → A → A`) from Apple Music's web/REST APIs. Apple deduplicates `/v1/me/recent/played/tracks` in place and omits timestamps, `playCount`, and `lastPlayedDate` from the public web/REST library endpoints.

---

## 1. Landscape Sweep (Open-Source & Commercial)

| Project | Type | How it tracks plays | Non-adjacent repeat (`A → B → A`) | Pure consecutive loop (`A → A → A`) | Notes |
| --- | --- | --- | --- | --- | --- |
| **aScrobble** (this repo) | Open-source (Tauri + Cloudflare Worker) | Polls `/v1/me/recent/played/tracks?types=songs,library-songs` | Yes (position-shift + top-rebound in `worker/src/detect.ts`) | **No** (no API signal at position 0) | Server-side 24/7, tracks catalog + library + radio/autoplay |
| **FoxxMD/multi-scrobbler** | Open-source (Node/Docker) | Polls Apple Music web API (`amp-api` / `recent/played/tracks`) | Yes (`recoverUnchangedTopHistory`, enabled by default) | **No** — explicitly documented as impossible via cloud history | Same underlying API wall as aScrobble |
| **ScrobbleCloud** | Commercial / Cloud | Apple Music Web API server-side | Limited | **No** | Docs explicitly note repeat listens aren't tracked reliably |
| **FastScrobbler** (`kevinlim512/FastScrobbler`) | Open-source (iOS/macOS) | Native recent-tracks recovery + local player state | Yes | Partial (device-local; can disable duplicate-prevention window) | Relies on native OS playback state / manual "Scrobble Now" |
| **Marvis Pro** | Commercial (iOS/iPadOS/macOS) | Native `MPMediaItem` / `MusicKit` (`playCount`, `lastPlayedDate`) or acting as player | Yes | **Yes** (when using device DB or Marvis as player) | Requires Apple device + native Music app DB sync |
| **QuietScrob** | Commercial (iOS) | iOS background polling of local Music library history | Yes | Partial (limited by iOS background scheduling & rapid loops) | Device-bound |
| **Finale for Last.fm** | Open-source (iOS) | Local Apple Music history + manual/batch + Shazam-like listening | Yes | Partial (device-bound / background limits) | Companion app |
| **Cider** | Desktop client (Win/macOS/Linux) | Direct playback event hooks (not polling cloud history) | Yes | Partial (users still report loop edge-case bugs in GitHub issues) | Only tracks Cider playback |
| **dagkan/lastfm-scrobbler** | Open-source (desktop) | OS media session (Windows SMTC / macOS Now Playing) | Yes | Yes (while playing locally) | Device-bound; misses phone/HomePod/TV |

---

## 2. What's Already Confirmed / Ruled Out

- **`GET /v1/me/recent/played/tracks`**
  - Deduplicates repeated tracks in place (moves `A` back to index `0` instead of prepending a second `A` when unchanged).
  - Provides **no play timestamps**.
  - Top-rebound detection (`A → B → A` where tail shifts) works and is already implemented in both `aScrobble` and `multi-scrobbler`.
  - Pure loops (`A → A → A`) produce zero array mutation.
- **`GET /v1/me/library/songs`** (REST / Web API)
  - Does **not** expose `playCount` or `lastPlayedDate` in JSON attributes (unlike native Swift `MPMediaItem` / `MusicLibraryRequest`).
- **Apple Privacy Data Request (`Play Activity.csv` / `Play History Daily Tracks.csv`)**
  - Contains exact historical plays including repeats, **but** it's manual, delayed by days, and not a live/automated cloud solution.
- **Native on-device `MPMediaItem.playCount` / `lastPlayedDate`**
  - Works on iOS/macOS locally (what Marvis Pro uses), **not** exposed to Cloudflare Workers or web clients.

---

## 3. Unexplored / Partially Explored Avenues Worth Testing

### A. Apple Music Replay / Music Summaries Delta Polling (`/v1/me/music-summaries`) — **CONFIRMED REAL `playCount` + `lastPlayed`!**
- **Inspected `replay.har` on 2026-12-25** (`GET https://amp-api.music.apple.com/v1/me/music-summaries/month-2026-7` with `format[resources]=map&views=...,top-songs-for-months&include[monthly-song-period-summaries]=song&limit[top-songs-for-months]=16`):
  - **Returns per-song `monthly-song-period-summaries` with:**
    ```json
    {
      "id": "bW9udGgtMjAyNi03LW1vbnRobHktc29uZy00OTI1MDI4Ng",
      "type": "monthly-song-period-summaries",
      "attributes": {
        "firstPlayed": "2026-07-09T18:56:00Z",
        "lastPlayed": "2026-07-23T01:07:18Z",
        "playCount": 3
      },
      "relationships": {
        "song": { "data": [{ "id": "49250286", "type": "songs" }] }
      }
    }
    ```
  - Also returns `album-period-summaries` and `artist-period-summaries` with `firstPlayed`, `lastPlayed`, `listenTimeInMinutes`, and `playCount`.
  - **`/v1/me/music-summaries/search`** accepts `period=month`, `year=2026`, `timezone=-06:00`, `with=emptyMonths`.
- **Why this is huge:** This is the *only* known Apple cloud REST endpoint that exposes exact per-song `playCount` **and** exact UTC `lastPlayed` / `firstPlayed` timestamps!
- **Live probe result (2026-12-25) — RULED OUT for real-time scrobbling, viable ONLY for monthly backfill:**
  - `GET /v1/me/music-summaries/month-2026-12` (the active month) returned **`404 Resource Not Found`** (`code: "40400"`). Apple only publishes `month-YYYY-M` summaries **after the month closes**.
  - Completed months **do** accept higher limits (`limit[top-songs-for-months]=100`):
    - `month-2026-11`: returned **25 songs** (`top5=[9,9,6,6,5]`, `bottom5=[2,2,2,2,2]`, `view.next=None`).
    - `month-2026-7`: returned **30 songs** (`top5=[13,7,4,4,3]`, `bottom5=[2,2,2,2,2]`, `view.next=None`).
  - **Bottom line:** Cannot detect loops live or even daily. It only returns songs with `playCount >= 2` (capped, no `next` pagination) **once the month is over** — at best a once-a-month "missed repeat reconciliation" report, though note Last.fm rejects scrobbles older than **14 days**, so only repeats from the last ~2 weeks of the previous month could ever be backfilled to Last.fm! (ListenBrainz has no 14-day cap.)

### B. `amp-api.music.apple.com` Private Query Params (`extend=`, `include=`, `views=`)
- **Inspected `apple_har.har` and `replay.har` on 2026-12-25:**
  - `amp-api.music.apple.com/v1/me/account`, `/v1/me/library/pins`, `/v1/me/library/playlist-folders/{id}/children`, `/v1/me/recommendations/...`, `/v1/social/...` — none exposed per-song `playCount` or `lastPlayed`.
  - Playback telemetry is write-only: `POST https://universal-activity-service.itunes.apple.com/play` (no corresponding GET endpoint seen in HARs).
  - Web playback session: `POST https://play.music.apple.com/WebObjects/MZPlay.woa/wa/webPlayback` (only returns `discCount`, `trackCount`, `releaseDate`, no user play history).
  - **Result:** No hidden `extend=` or read-only play-activity endpoint found in either HAR. The real surprise was **`music-summaries`**.

### C. Apple Music Web Player / Client Telemetry Endpoints (Read vs. Write)
- Web/native clients report playback completion events (e.g. `playActivity` / `metrics`) to Apple.
- **Question:** Is there any *read-only* companion endpoint (or response header / cursor) on `amp-api` that exposes recent play-activity events before deduplication?
- **Status:** Unverified — unlikely for privacy reasons, but worth checking in `apple_har.har`.

### D. Hybrid Cloud + Optional Local Companion Ping
- Keep the Cloudflare Worker as the 24/7 backbone (handles HomePod, TV, phone, non-library, radio).
- Optionally let a lightweight local daemon (Windows SMTC, macOS `Music.app` / Now Playing, or iOS Shortcut automation) emit an event to the Worker *only* when a song finishes looping on the same device.
- **Trade-off:** Not 100% pure cloud, so it wouldn't catch HomePod loops, **but** it solves desktop/phone loops without abandoning the cloud architecture.

### E. iCloud Music Library / Legacy DAAP Sync Protocol
- Desktop `Music.app` / iTunes syncs library `playCount` and `lastPlayedDate` across devices via iCloud Music Library (which is how a play on an iPhone updates `playCount` on a Mac).
- **Hypothesis:** That sync protocol might be speakable outside Apple's native apps, allowing a cloud Worker to read `playCount` deltas for **library** tracks.
- **Trade-off:** Probably heavy auth/reverse-engineering, undocumented/fragile, and wouldn't help non-library catalog streams. High effort, worth researching only if someone else has already documented the protocol.

---

## 4. Research Log

### 2026-12-25
- Swept open-source and commercial projects (`multi-scrobbler`, `FastScrobbler`, `ScrobbleCloud`, `Marvis Pro`, `QuietScrob`, `Finale`, `Cider`, `dagkan/lastfm-scrobbler`).
- Confirmed the Dec 2026 consensus remains unchanged:
  - Cloud API polling (`api.music.apple.com/v1/me/recent/played/tracks`) still deduplicates in place and gives no timestamps.
  - `multi-scrobbler`'s `recoverUnchangedTopHistory` is the same top-rebound approach aScrobble already implements; they explicitly document pure loops as unrecoverable via cloud history.
  - `/v1/me/library/songs` REST API still does not expose `playCount` / `lastPlayedDate`.
  - Noted `/v1/me/music-summaries` (Apple Music Replay) as a candidate to check for deferred play-count reconciliation.
- **Sources reviewed:**
  - `FoxxMD/multi-scrobbler` docs (`recoverUnchangedTopHistory` / Apple Music source)
  - `kevinlim512/FastScrobbler`
  - Apple Music API docs (`/v1/me/music-summaries`, `/v1/me/recent/played`, `/v1/me/library/songs`)
  - Community discussions on Cider, Marvis Pro, QuietScrob, Finale, and ScrobbleCloud
- **HAR inspection results (same day):**
  - Inspected `replay.har` (59 entries) and `apple_har.har`: **major finding** — `GET https://amp-api.music.apple.com/v1/me/music-summaries/month-YYYY-M` returns per-song `monthly-song-period-summaries` containing exact **`playCount`**, **`firstPlayed`** (UTC ISO), and **`lastPlayed`** (UTC ISO)!
  - Ruled out `universal-activity-service.itunes.apple.com/play` (POST write-only) and `play.music.apple.com/.../webPlayback` (no user play history).
  - Next step: test `month-2026-12` live with a valid dev token + `Music-User-Token` to measure update latency and max `limit[top-songs-for-months]`.
