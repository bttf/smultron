# Smultronstället — Spec

> Lives at `docs/SPEC.md`. AGENTS.md points here. This is the source of truth for behavior.

## 1. Overview

Single-user-in-practice bookmarks app. A Chrome MV3 extension observes the user's bookmarks and syncs them (insert-only) to a Next.js site backed by Supabase Postgres. The site shows a live feed sorted by recency with fast search, and owns all edits after insert.

-   **Chrome is the source of truth via inserts only.** No updates or deletes propagate from Chrome. Once a bookmark is inserted, editing (title, tags) and deleting happen only on the site.
-   Auth is Supabase Google OAuth (multi-user capable), gated to `ALLOWED_EMAIL`.
-   Data model and API are multi-user shaped (`user_id` everywhere) even though one user is expected.

## 2. Architecture

```
Chrome bookmarks API
      │  onCreated (live) / getTree (backfill + startup sweep)
      ▼
MV3 service worker ──► outbox queue (chrome.storage.local)
      │  POST /api/sync  (Authorization: Bearer <api token>)
      ▼
Next.js API routes (Vercel) ── service-role ──► Supabase Postgres, schema `smultron`
      ▲
      │  GET /api/bookmarks (search/feed), PATCH /api/bookmarks/:id
Site UI (SWR polling ~10s)
```

## 3. Data model (schema `smultron`)

```sql
create table smultron.bookmarks (
  id             bigint generated always as identity primary key,
  user_id        uuid not null references auth.users(id),
  url            text not null,          -- original, as sent by Chrome
  url_normalized text not null,         -- dedupe key, computed server-side
  title          text not null default '',
  favicon_url    text,                   -- m17: page's own icon, filled from Firecrawl after a web add; null = never resolved
  chrome_id      text,                   -- Chrome's bookmark node id (latest seen)
  tags           text[] not null default '{}',  -- first element = leafmost Chrome folder name at insert (none for default root containers)
  note           text,                   -- user note (m10); null = none; one note per bookmark
  created_at     timestamptz not null,   -- first save (Chrome dateAdded when available)
  updated_at     timestamptz not null,   -- recency; feed sort key
  archived_at    timestamptz,            -- null = live; soft delete
  pinned_at      timestamptz,            -- m13: null = not pinned (when the row was pinned; NOT the shelf order since m21)
  pin_position   integer,                -- m21: the row's slot on the shelf, 0 = first; null iff not pinned (CHECK below)
  screenshot_path text,                  -- m23 (§15): object path in the public screenshot bucket; null = none yet. Written ONCE (keep-first), never by a live capture path
  unique (user_id, url_normalized),
  check ((pinned_at is null) = (pin_position is null))  -- m21: a pinned row always has a slot, an unpinned one never does
);

create table smultron.api_tokens (
  id          bigint generated always as identity primary key,
  user_id     uuid not null references auth.users(id),  -- several tokens per user, one per browser/machine
  name        text,                      -- optional label; null = unnamed
  token_hash  text not null unique,      -- sha256 of the token; raw token never stored
  paired_at   timestamptz,               -- set on THIS token's first /api/hello
  created_at  timestamptz not null default now()
);

-- m19: browsing-history events (§13). Append-only;
-- COMPLETELY separate from bookmarks — nothing here references or touches
-- the bookmarks table.
create table smultron.browse_events (
  id                 bigint generated always as identity primary key,
  user_id            uuid not null references auth.users(id),  -- FK rides a hand-written migration (auth.users is unmodeled in Drizzle; 0001 pattern)
  client_event_id    text not null,       -- extension-minted uuid; idempotency key for at-least-once delivery
  boot_id            text not null,       -- capture-session uuid (§13); a boot_id change marks a gap the capture could not see
  kind               text not null,       -- 'nav' | 'tab_activated' | 'capture_start' | 'capture_stop'; legacy, no longer captured: 'window_focus' | 'window_blur' | 'idle'
  occurred_at        timestamptz not null, -- client clock at capture; the timeline key
  url                text,                -- raw, as captured (kind-dependent, §13)
  url_normalized     text,                -- server-derived (§4); null when url is null
  title              text,                -- tab title where known (§13)
  tab_id             integer,             -- Chrome tab id (kind-dependent)
  window_id          integer,             -- Chrome window id (kind-dependent)
  idle_state         text,                -- 'active' | 'idle' | 'locked'; only for kind='idle' (legacy)
  transition         text,                -- nav only: transition type + qualifiers, '|'-joined
  document_lifecycle text,                -- nav only: webNavigation documentLifecycle verbatim when present ('prerender' navs are recorded, flagged, filtered retroactively)
  created_at         timestamptz not null default now(),  -- server receipt time (clock-skew diagnosis)
  unique (user_id, client_event_id)
);

create table smultron.highlights (
  id           bigint generated always as identity primary key,
  user_id      uuid not null references auth.users(id),
  bookmark_id  bigint not null references smultron.bookmarks(id),
  text         text not null,            -- immutable snippet; no edit support
  created_at   timestamptz not null default now()
);

-- m12: scraped article + read-aloud pipeline (§10). One row per bookmark.
create table smultron.articles (
  id            bigint generated always as identity primary key,
  user_id       uuid not null references auth.users(id),
  bookmark_id   bigint not null references smultron.bookmarks(id) unique,
  status        text not null default 'queued',  -- queued|scraping|cleaning|summarizing|ready|failed
  error         text,                    -- failure reason, shown verbatim in the UI
  source_url    text,                    -- Firecrawl's resolved URL (post-redirect)
  title         text,                    -- title Firecrawl extracted
  raw_markdown  text,                    -- Firecrawl output; kept so a re-run can skip the scrape
  transcript    text,                    -- cleaned spoken prose
  summary       text,                    -- LLM spoken summary of the transcript
  word_count    integer,                 -- words in `transcript`
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()  -- the ARTICLE's progress clock (§10)
);

-- Synthesized audio, cached per (article, kind, voice).
create table smultron.article_audio (
  id            bigint generated always as identity primary key,
  user_id       uuid not null references auth.users(id),
  article_id    bigint not null references smultron.articles(id),
  kind          text not null,           -- 'summary' | 'transcript'
  voice         text not null,           -- OpenAI voice id; part of the cache key
  storage_path  text not null,           -- object path within the audio bucket
  byte_size     integer not null,
  char_count    integer not null,
  segment_count integer not null,        -- TTS requests it took (4096-char cap, §10)
  created_at    timestamptz not null default now(),
  unique (article_id, kind, voice)
);
```

`articles.updated_at` is **not** a feed sort key and has nothing to do with `bookmarks.updated_at` — it is the article run's own progress clock, used only for stale-run detection (§10). The article pipeline never writes `bookmarks.updated_at` (Hard rule #1): scraping is a site-initiated enrichment, not a live capture, and must not resurface a bookmark.

`status` is plain `text`, not a pg enum — the status set is expected to evolve and that keeps it a code change rather than an `ALTER TYPE` migration. The TS union `ARTICLE_STATUSES` in `db/schema.ts` is the authority; an unrecognized value read back is treated as `failed`.

Highlights are **hard-deleted** (the soft-delete rule is scoped to bookmarks): a highlight is a low-stakes, easily-recreated capture, not deliberate curation. Duplicate texts per bookmark are allowed (no unique constraint).

`smultron.snapshots` (m25) is specified in §17.2.

Indexes:

-   `unique (bookmark_id)` on `articles` (one article per bookmark) and `btree (user_id, bookmark_id)` for the ownership-scoped lookup
-   `unique (article_id, kind, voice)` on `article_audio`
-   `unique (user_id, url_normalized)` (above)
-   GIN on `to_tsvector('simple', title || ' ' || url_normalized || ' ' || coalesce(note, ''))` for FTS (note included since m10 — the query expression in `bookmarks.ts` must stay byte-identical or the index goes unused)
-   `gin (title gin_trgm_ops)` and `gin (url_normalized gin_trgm_ops)` via `pg_trgm` for fuzzy/substring
-   btree on `(user_id, updated_at desc) where archived_at is null` for the feed
-   btree on `(user_id, pin_position) where pinned_at is not null` for the pinned shelf (m21 — replaced m13's `(user_id, pinned_at desc)` partial index when the shelf's order key moved from `pinned_at` to `pin_position`). Deliberately NOT unique: the reorder rewrites every pinned row's slot in one statement, and a non-deferrable unique index would trip on the transient duplicates a permutation passes through. Slots are dense `0..n-1` by construction (§8); `id desc` breaks ties defensively.
-   btree on `highlights (bookmark_id, created_at)` for fetching a bookmark's highlights in order
-   `unique (user_id, client_event_id)` on `browse_events` (idempotent batch inserts) and btree on `browse_events (user_id, occurred_at desc, id desc)` covering the log view's keyset + retroactive analysis (m19)

Extensions required: `pg_trgm`. RLS: `alter table ... enable row level security` with **no policies** — the service role bypasses RLS; nothing else can read. Do not add the `smultron` schema to Supabase's "Exposed schemas" (PostgREST must not see it).

## 4. URL normalization (server-side only)

Applied to compute `url_normalized`; the original is stored untouched in `url`.

1. Parse; on failure, fall back to trimmed original.
2. Lowercase scheme and host.
3. Keep the fragment, minus any text-fragment directive: everything from the first `:~:` inside the fragment is stripped, and a fragment left empty by that (or a bare trailing `#`) is dropped. Everything before `:~:` survives in the parser's canonical encoding — `#inbox`, `#/settings`, `#section` all stay part of the dedupe key, for every scheme. (m22, approved 2026-08-30; until then the entire fragment was stripped, which collapsed every page of a fragment-routed SPA into one row — bookmarking the Gmail inbox bumped+unarchived a years-old bookmark for one specific email, and archiving that row just meant the next save resurrected it. A kept anchor at worst splits one page into two rows; a stripped route makes a page un-bookmarkable, so the fragment stays. The `:~:` directive is the one provably-safe strip: browsers remove it before page scripts run, so it can never carry routing state — and Chrome's "copy link to highlight" plus our own highlight link-outs (§9) mint such URLs constantly, so keeping it would dupe rows the app itself already owns.)
4. Remove tracking params: any `utm_*`, `fbclid`, `gclid`. **Keep all other query params** (often meaningful). Preserve remaining param order.
5. Strip a single trailing slash from the path (but keep root `/` as-is: `https://x.com/` → `https://x.com`). Strip only when the path ends in exactly one slash — a path ending in multiple slashes (`/a//`) is left untouched, keeping normalization idempotent (approved 2026-08-01).

One implementation in `web/src/lib/normalizeUrl.ts`, exhaustively unit-tested.

Migration `0013_keep-fragments` (m22) recomputed `url_normalized` from the stored raw `url` for ALL pre-existing rows — `bookmarks` and `browse_events` alike (the derived column follows this section's single implementation wherever it appears; the browse-events payload itself stays untouched, §13). Recomputation can only split old keys, never collide two rows: the old key is exactly the new key with its fragment removed, so equal new keys imply equal old keys, which the unique index already forbade. Rows whose stored `url_normalized` already contains `#` (the parse-failure fallback — the trimmed raw value stored verbatim, fragment included) are left alone. The migration cannot un-merge rows the old rule already collapsed — the surviving row keeps whichever raw `url` it last saw; §8's `url` patch is the manual fix for one that kept the wrong spelling.

## 5. Sync semantics

Two write modes, distinguished by a `mode` field in the sync payload:

### `live` (from `chrome.bookmarks.onCreated`)

Upsert on `(user_id, url_normalized)`:

-   **Insert** if new: `created_at = updated_at = now()` (or event's `dateAdded` if present), tags derived from `folderPath` (approved 2026-08-02): the **leafmost folder name only** — and NO tag when the path is a single segment exactly matching one of Chrome's default root containers by name (`Bookmarks Bar`, `Other Bookmarks`, `Mobile Bookmarks` — name-matched, not structural, so a user's own top-level folder still tags; English names, localized Chrome would tag its containers). The extension keeps sending the full raw path (§6); the server derives (`folderTags` in `sync.ts`). Applies to backfill inserts identically. Existing rows were retagged by data migration `0004_leaf-folder-tags`.
-   **On conflict (re-save)**: `updated_at = now()`, `archived_at = null` (unarchive), `title = excluded.title`, `chrome_id = excluded.chrome_id`, `url = excluded.url` (the raw form refreshes to the newest spelling; approved 2026-08-01). Tags are NOT touched on re-save (site-owned after insert); neither is `pinned_at` (pins are site-owned, m13 — a re-save keeps the row wherever it sat on the shelf).

#### Favicon on live captures (RED-205)

A live capture carries `faviconUrl`: the `favIconUrl` of the open tab showing the page, read at enqueue time (§6). Chrome hangs the icon off the tab, never off the bookmark node, so this is the only place the page's OWN icon is available — without it the row stores `favicon_url = null` and both renderers fall back to a hostname-keyed icon service, which answers with the DOMAIN's icon (`calendar.google.com` → the Google "G").

-   The tab is found by listing ALL tabs (`chrome.tabs.query({})`) and comparing `tab.url` as a STRING — deliberately NOT `query({url})`, whose argument is a **match pattern**, not a URL: a pattern containing `#` matches nothing (Chromium matches the path against `GURL::PathForRequest()`, fragment dropped) and returns `[]` without throwing, so every SPA-route bookmark (`mail.google.com/mail/u/0/#inbox`, `docs.google.com/…/edit#gid=0`) would silently lose its favicon; a `*` in the URL would act as a wildcard and pull an unrelated tab's icon; userinfo (`https://u@host/`) is not a valid pattern at all. String equality has none of those semantics. When several tabs share the URL the ACTIVE one wins (it is the one the user just bookmarked), falling back to any other matching tab that has an icon.
-   The extension sends the value RAW and unvalidated beyond "non-empty string" (hard rule #3's spirit: judgment is the server's). No tab open on the URL, no icon, or a failed `tabs.query` simply omits the field — the lookup never blocks or fails the enqueue.
-   The server validates with `validFaviconUrl` (`lib/firecrawl.ts`) — the SAME rule as the m17 metadata fill, one implementation: absolute http(s) only, ≤2048 chars, no `data:`/relative/other-scheme URLs, and no `/favicon.ico` guessing. Anything rejected stores as null and the UI's hostname fallback (§9) stands.
-   **Insert**: the validated value is stored. **On conflict (live re-save)**: `favicon_url = coalesce(bookmarks.favicon_url, excluded.favicon_url)` — fill-when-null, exactly like the m17 fill. A resolved icon is site-owned and survives a re-save; a re-save carrying no favicon never erases one.
-   **Backfill never carries it and never writes it.** The tree walk (`flattenTree`) omits the field, and `applySync` ignores any favicon in `backfill` mode — backfill inserts write null (the column default) and backfill conflicts stay `DO NOTHING`, byte-identical on `updated_at`.

Live captures — this path, web adds (below), highlight inserts (below), and snapshot creates (m25, §17.8) — are the ONLY paths that bump `updated_at`.

### `web add` (site composer, via `POST /api/bookmarks`, m11)

A deliberate user save in the site's Add composer is a live capture. Session-authed upsert on `(user_id, url_normalized)` from a raw URL:

-   **Insert** if new: `created_at = updated_at = now()`, `title` autofilled server-side from the hostname (`www.` stripped), no tags, no `chrome_id`.
-   **On conflict**: `updated_at = now()`, `archived_at = null` — bump + unarchive ONLY. Title/tags/url/chrome_id/created_at stay untouched: unlike a Chrome live re-save, there is no fresher title or raw spelling to trust over what the site already owns.

#### Metadata fill (m17)

A Chrome capture arrives with the tab's real title; a URL typed into the Add composer (or shared from Android) arrives with nothing but its hostname. So every web add is followed by a Firecrawl fetch (`scrapePageMetadata`, `lib/firecrawl.ts` — `formats: ["summary"]`, the same client and error mapping as §10's scrape) that writes the page's `title` and `favicon_url` onto the row and seeds its `note` (`enrichBookmarkMetadata`, `lib/bookmarkMetadata.ts`). Title and favicon come from the response's `metadata` object — Firecrawl parses the page and resolves the favicon to an absolute URL itself (approved 2026-08-09, replacing the earlier rawHtml + hand-parsed `<title>`/`<link rel=icon>` design; no client-side HTML parsing remains). Our validation still applies before storing: `data:`/non-http(s)/oversized favicon URLs are dropped and no `/favicon.ico` is guessed — a stored URL that 404s is worse than none, since the UI falls back to a hostname-derived icon (§9). The summary format costs no extra Firecrawl credits over the old rawHtml scrape (1 credit either way) but adds LLM latency on cache misses (~5-15s) — acceptable because the deadline/`after()` path below already covers slow fills.

-   The fill is **not** a live capture: it NEVER bumps `bookmarks.updated_at` (Hard rule #1), exactly like the article pipeline. The add itself already bumped it.
-   It never overwrites a title the user owns: only a row whose title is empty or still the hostname placeholder is eligible, and the guard is re-checked in the UPDATE, so an edit made while the fetch was in flight wins. `favicon_url` is only ever filled when null.
-   It never fails the add and never throws — a failed scrape leaves the bookmark with its hostname title.
-   **Note seeding (approved 2026-08-09)**: the same scrape's `summary` is written to `note` — ONLY when `note` is NULL, with the guard re-checked in the UPDATE exactly like the title's (a note typed while the fetch was in flight wins). Trimmed; hard-capped at the note's 10 000-char limit. Seeding makes a web add immediately findable by content (m10 note search) and gives the log row its one-line preview.
-   It doesn't scrape at all when the row already has a real title and a favicon, so re-adding a known URL stays instant. A missing note alone NEVER triggers a scrape — note seeding is opportunistic on scrapes that happen anyway, which is what keeps a deleted seeded note deleted when the URL is re-added.
-   **Nothing waits on it (m18 — replaced m17's bounded 12s wait)**: `POST /api/bookmarks` returns the row IMMEDIATELY (hostname title, null favicon/note) and the fill ALWAYS completes in `after()`, reaching the feed on a subsequent poll. The Android share target (`GET /share`, m16) was always like this. The client owns the "still filling" affordance (§9) — the server keeps no fill-status state; a failed fill simply leaves the hostname title, indistinguishable from (and handled identically to) a slow one.

### `backfill` (initial full import and startup reconciliation sweep)

Upsert on `(user_id, url_normalized)`:

-   **Insert** if new: `created_at = updated_at = dateAdded` when available, else `now()`.
-   **On conflict**: `DO NOTHING`. Never bump, never unarchive, never overwrite title/tags.

### `highlight` (from the context menu, via `POST /api/highlights`)

Server normalizes the URL and looks up `smultron.bookmarks` by `(user_id, url_normalized)`:

-   **Found**: insert the highlight row, and on the bookmark set `updated_at = now()`, `archived_at = null` — a highlight is a live capture in Chrome, so it resurfaces and unarchives the bookmark exactly like a live re-save (approved 2026-08-01). Title/tags/created_at untouched.
-   **Missing**: `409` — the extension drops the event (poison rule, §6) instead of retrying forever. Normally unreachable: the outbox's FIFO ordering guarantees the bookmark's insert is either acked or queued ahead of the highlight.

### Other Chrome events

`onChanged`, `onMoved`, `onRemoved`: **ignored** by design.

## 6. Extension (`extension/`, WXT, MV3)

-   `manifest`: permissions `bookmarks`, `storage`, `alarms`, `contextMenus` (later milestones added `activeTab`, `tabs`, `webNavigation`, and — m23 — `unlimitedStorage`; m19's `idle` was removed on 2026-09-27); `host_permissions` for `APP_URL` and — m23 — `<all_urls>`. **Least privilege, and the two recorded exceptions**: `tabs` (m15, below) reads the active tab's URL passively; `<all_urls>` (m23, §15) exists because `chrome.tabs.captureVisibleTab` may only capture a tab whose origin the extension holds a host permission for, and a Ctrl+D save is not an extension invocation, so it grants no `activeTab` — without `<all_urls>` a save-time screenshot is impossible. The install warning escalates to "read and change all your data on all websites"; the extension never injects scripts or reads a tab's content, only pixels of the tab being bookmarked (the one page read anywhere is the m24 speed-dial metadata fill, §16.2: an uncredentialed GET from the Options page of a URL the user typed there). `unlimitedStorage` (no install warning) keeps queued screenshots from exhausting `chrome.storage.local`'s default 10 MB quota, which would make every outbox write — bookmark syncs included — fail. `history` is still deliberately absent. **m25 amendment (§17)**: the extension adds `scripting` and `debugger` and DOES read page content, but only in the active tab and only after the user clicks `Snapshot` in the popup — it injects the snapshot script, which may make same-origin requests with the user's session, and captures the full page over CDP (§17.1, §17.7). Nothing else injects or reads.
-   **Service worker**:
    -   `onCreated` listener → enqueue `{mode:'live', bookmark}` in outbox → (m23) capture the page screenshot and enqueue a `screenshot` entry BEHIND it (§15) → flush. The live entry also carries `faviconUrl` when a tab is open on the URL (`chrome.tabs.query({})` + exact `tab.url` string match, active tab preferred — NEVER a `{url}` match pattern, which drops fragments; pure helper `src/favicon.ts`, unit-tested) — see §5. Backfill entries never carry it.
    -   `chrome.runtime.onStartup` + `onInstalled` → reconciliation sweep: `chrome.bookmarks.getTree()`, flatten (skip folders; capture each bookmark's folder path), send in batches of ~500 as `{mode:'backfill', bookmarks:[...]}` → also flush outbox.
    -   Folder path = `/`-joined ancestor folder titles, e.g. `Bookmarks Bar/Dev/Postgres`.
-   **Highlights capture**: context-menu item ("Add highlight in Smultronstället", `contexts: ['selection']`, fixed id, re-created idempotently on `onInstalled`). `onClicked`:
    1.  Read `info.selectionText` (truncated to 10 000 chars) and `info.pageUrl`.
    2.  `chrome.bookmarks.search({url: pageUrl})`; if not bookmarked, `chrome.bookmarks.create(...)` (default folder, i.e. "Other Bookmarks") and enqueue its live entry DIRECTLY via the shared enqueue helper — don't rely on the `onCreated` listener's relative timing; its independent duplicate enqueue is harmless (live re-save is idempotent). A URL-variant miss in `search` creating a second Chrome bookmark is acceptable — the server dedupes by normalized URL.
    3.  Enqueue `{kind:'highlight', url: pageUrl, text}` after the bookmark entry, then flush. FIFO ordering guarantees the server sees the bookmark first.
-   **Outbox** (`chrome.storage.local`): append event → attempt POST → delete on 2xx. On failure keep queued; retry via `chrome.alarms` (e.g. every 5 min) with the queue flushed FIFO. Queue survives worker death and browser restarts. Entries route by kind: sync entries → `/api/sync`, highlight entries → `/api/highlights`, `browse` entries → `/api/browse-events` (m19), `screenshot` entries → `/api/bookmarks/by-url/screenshot` (m23, §15). **Poison rule (highlight entries ONLY, approved 2026-08-01; extended to `browse` in m19 and `screenshot` in m23)**: a definitive 4xx (anything except 401) drops the entry and continues the flush; 401/5xx/network errors keep it queued. Sync entries keep the original halt-on-any-failure behavior. Pre-existing queued entries (no `kind` field) are treated as sync entries. `screenshot` entries additionally carry an attempt counter (§15) so a persistent Storage-side 5xx cannot wedge the queue ahead of bookmark syncs.
-   **Options page**: fields for API token and API base URL (default prod, overridable for dev). On save, send `POST /api/hello` with the token; show success/failure. Since m24 the page also holds the **Speed dial** editor (§16), below the pairing form — it is independent of pairing and works without a token.
-   **Popup (m10)**: browser-action popup (`entrypoints/popup/`, vanilla TS; manifest adds `activeTab` — broad `tabs` arrived later with the m15 icon watcher, below). Looks up the active tab via `GET /api/bookmarks/by-url` and shows: unpaired → open-settings prompt; non-http(s) tab → "Nothing to bookmark here."; not bookmarked → a **"Bookmark this page" CTA** (auto-bookmark-on-open was approved 2026-08-02 and REVERTED in m15 — opening the popup must not mutate anything, in Chrome or the DB): clicking the CTA runs `chrome.bookmarks.search({url})` first, `chrome.bookmarks.create` only on a miss (default folder — the `onCreated` live-capture path syncs + bumps; the search guard keeps repeat clicks from minting duplicate Chrome rows while sync lags), then polls by-url (~800ms, 12s cap) until the row lands and swaps to the editing card; if create or the poll fails the CTA re-renders with the error; bookmarked/archived → editing card (title, tag chips, note textarea, `saved <relative>` line). Title and note edits accumulate locally; **Save** sends ONE `PATCH /api/bookmarks/by-url {url, title, tags, note}` with "Saved ✓" feedback only on 2xx; Archive/Restore patches `archived`. **Tag mutations save immediately (m15)**: every mutation (⏎ add, suggestion pick, ✕ remove, Backspace pop) repaints the chips at once and PATCHes the full tags array — a state toggle like pin/archive, matching the web panel's per-mutation semantics. Sends COALESCE: at most one PATCH in flight, a mutation during flight marks a trailing send that carries the latest full array (intermediate arrays may never be sent); the coalescing serializer is a pure helper in `extension/src/` (no Chrome imports), unit-tested. A failed tag PATCH surfaces in the error line and the local chips stand — the accumulated **Save** (which still sends `tags` too) is the retry path. The m13 `★ Pin`/`★ Pinned` toggle also patches immediately (`pinned` — a state toggle like Archive, not an accumulated edit), repainting in place so unsaved edits survive; if pinning unarchived the row (§8), the card re-renders from the response so the status header follows. All popup traffic is DIRECT fetch (never the outbox — the user is present; feedback must be truthful). **Tag autocomplete (m14)**: when the editing card renders, the popup fires one `GET /api/tags` (direct fetch, non-blocking — the card never waits on it; on failure suggestions are silently absent) and the add-tag input gets the shared suggestion-dropdown behavior specified in §9. **Header link (m15)**: the "Smultronstället" header text is a button that opens the site (the configured API base URL) in a new tab via `chrome.tabs.create` — available in every popup state, paired or not (unpaired falls back to the default base URL).
-   **Action-icon tracked state (m15)**: the toolbar icon shows the **full-color strawberry** when the ACTIVE tab's page is tracked — a live (non-archived) bookmark row exists for its URL — and a **grey (desaturated) strawberry** otherwise; archived, not bookmarked, unpaired, and non-http(s) are all grey (never color on uncertainty). The icon is always full size — the states differ ONLY in color (approved 2026-08-09, replacing the golden-glow/outline design). The background watches `tabs.onActivated` + `tabs.onUpdated` + `windows.onFocusChanged` (manifest gains broad `tabs` — required to read tab URLs passively; this deliberately supersedes the original activeTab-only stance and adds Chrome's "read browsing history" install warning). Tracked-state resolves via `GET /api/bookmarks/by-url` (raw URL — Hard rule #3) through a per-URL cache (~30s TTL; pure helper in `extension/src/`, unit-tested). Optimistic overrides keep the icon truthful ahead of the TTL: `bookmarks.onCreated` marks the URL tracked; the popup pings the background via `runtime.sendMessage` after archive (untracked), restore & pin-unarchive (tracked), and CTA create (tracked) — fire-and-forget, popup behavior never blocks on the ping. The tracked state is simply the packaged color icon (a `path` setIcon). The grey state renders at runtime from the base PNGs on an `OffscreenCanvas` — full size, per-pixel luma desaturation, per-size `ImageData` cached for the worker's life — applied per-tab via `action.setIcon`; no separate icon-state asset files. A grey-render failure falls back to the packaged color icon (rare, and equivalent to the pre-m15 toolbar).
-   **Browsing-history capture (m19)**: opt-in browse-event capture per §13. Manifest adds the `webNavigation` permission ONLY (m19 also added `idle`; it was removed on 2026-09-27 with the legacy §13 kinds). `history` is deliberately not requested: nothing reads Chrome's history store, its install warning is an escalation over `tabs`', and an unused permission is contrary to least-privilege. Listeners (registered top-level per MV3, gated INSIDE the handler on the §13 toggle): `webNavigation.onCommitted` + `onHistoryStateUpdated` (main frame only) → `nav`; `tabs.onActivated` → `tab_activated`. Events append to a storage-backed buffer and drain into outbox `browse` entries of ≤500 — buffer discipline (single mutex over append AND drain, enqueue-before-clear, drop-oldest caps) per §13. Outbox `browse` entries POST to `/api/browse-events` and follow the HIGHLIGHT failure semantics (poison rule: definitive 4xx except 401 drops the entry and continues — telemetry must never wedge the queue ahead of bookmark syncs; 401/5xx/network halt). The popup owns the toggle (§13).
-   **New tab page (m20)**: `entrypoints/newtab/` replaces Chrome's new tab via `chrome_url_overrides.newtab` (wired by WXT's reserved `newtab` entrypoint name — no manifest edit). **Unconditional, and deliberately NOT toggleable** (approved 2026-08-30): Chrome exposes no runtime switch for a new-tab override, so a "disabled" state could only render a blank extension page — which is not Chrome's default new tab either. The alternative (no override; the background redirects new tabs while a toggle is on) was rejected for the visible flash and the lost empty-omnibox behavior. Installing the extension therefore takes over the new tab, and Chrome says so at install time.
    -   Vanilla TS + one HTML file like the popup, reusing the popup's `:root` token palette and media-query dark mode (§9 theming).
    -   Content, top to bottom: since m24 a **SPEED DIAL** row (§16 — extension-local, not part of the `GET /api/bookmarks` response or the snapshot cache), then a **PINNED shelf** (the response's `pinned` array — favicon + host + 2-line-clamped title cards, click opens the bookmark; since m23 a card whose row carries a `screenshotUrl` renders it as the card's background, §15), then a **RECENT log** (the live feed's first page, dense rows: `updated_at` time, favicon, host, title, tag chips; since m22 it includes pinned rows — a server-side change it inherits for free — marked with the same accent `★` the site's log rows carry). Both come from ONE `GET /api/bookmarks` with the pairing token (§8) — the page never queries the DB and never uses the outbox (it is a read surface with a user present, like the popup: direct fetch, truthful outcomes).
    -   **Instant paint, then revalidate.** A new tab must never show a spinner, so the last response is cached in `chrome.storage.local` under its own `newtab` key (pins + up to 30 recent rows + `fetchedAtMs`) and painted from that read alone — before any network work — with the fetch replacing it when it lands. Only a FEED page is ever cached, never a search result: the cache stands in for the default view, not for one query's answer. A failed refresh keeps the cached rows on screen behind a muted `offline` marker rather than blanking the page — cache reads are total, so a corrupt or absent value simply means "no cache" (pure helpers in `extension/src/`, unit-tested). The cache is a render cache only: it is never a write path and never a sync input.
    -   **Search** reuses `GET /api/bookmarks?q=` (debounced ~150ms, same endpoint and ranking as the site), replacing the recent log with the ranked page while the shelf stays put; out-of-order responses are discarded (latest-wins), and Escape or an emptied box restores the feed. `/` focuses the box — the page NEVER autofocuses it, because Chrome focuses the omnibox on a new tab and stealing that focus would swallow a URL the user is already typing.
    -   States: unpaired (no token) → the same open-settings prompt the popup shows; empty account → a message pointing at both capture paths; `401` → the unpaired prompt (a revoked token, §7).
    -   **Shelf reordering (m21)**: the shelf's cards are drag-and-drop sortable with NATIVE HTML5 drag and drop — no library: this page only ever runs in desktop Chrome (Android Chrome has no extensions), where native DnD is dependable, and the site's dnd-kit is a React library the vanilla page can't share. Cards are `draggable`; the favicon `<img>` inside is `draggable=false` so a drag that starts on the icon lifts the card rather than the image. `dragstart` marks the source card (`effectAllowed = 'move'`, a `text/plain` payload of the bookmark id — deliberately NOT the URL, so a stray drop elsewhere in Chrome never receives a link) and dims it; `dragenter`/`dragover` on another card `preventDefault`s and moves the source into that card's slot live (a pure `moveItem(list, fromIndex, toIndex)` helper in `extension/src/pinOrder.ts`, unit-tested), so the grid reflows as the pointer crosses cards; `drop` on the grid commits; `dragend` without a commit reverts to the pre-drag order. While a card drag is in progress a document-level `dragover`/`drop` handler `preventDefault`s everything outside the grid: a drop on the page body must revert, NEVER navigate the tab to the dragged card's URL (Chrome's default for a dropped link). Commit = the new order painted at once, then ONE `PUT /api/bookmarks/pinned` with the Bearer token (`putPinnedOrder` in `pinOrder.ts`, fetch-injected and tested like `fetchBookmarksPage`: 401 vs other statuses vs network failure) — the request path is in `pinOrder.ts`, not `newtab.ts`, which stays the read-only module its header promises. Success → the response's shelf becomes `feedPage.pinned` and the snapshot is rewritten so the NEXT new tab paints the new order (still a render cache: it holds what the server confirmed); `401` → the unpaired prompt; any other failure → the shelf reverts to its pre-drag order and the meta line shows `couldn't save order` (cleared by the next successful reorder or refresh). A reorder's response is newer than any listing fetch started before it: the page must never paint an earlier fetch's `pinned` over a confirmed reorder (sequence them — the init fetch racing a fast first drag is the case). The shelf is query-independent, so dragging works during a search too; snapshot-painted (not yet revalidated) and `offline` shelves are draggable as well — the PUT's own outcome is the truth, as everywhere on this page.
-   Extension sends **raw** URLs and Chrome's `dateAdded` (ms epoch) as-is.

## 7. Auth & pairing

### Site auth

-   Supabase Google OAuth via `@supabase/ssr` (PKCE, cookie sessions).
-   Post-login gate: if `session.user.email !== ALLOWED_EMAIL`, sign out and show a "not allowed" page. `ALLOWED_EMAIL` is optional (approved 2026-08-01): unset/empty disables the gate — any Google account may sign in, with per-user data isolation; set = single-user gate as above.

### Extension pairing

-   After first login, if none of the user's `api_tokens` rows has `paired_at` set, the site blocks the happy path with a dialog:
    1. Server generates a random token (32 bytes, base64url), stores its sha256 in `smultron.api_tokens`, shows the raw token once with a copy button + extension install/options instructions.
    2. Dialog polls `GET /api/pairing-status` every few seconds.
    3. Extension options page saves the token and sends `POST /api/hello`; server verifies hash, sets that token's `paired_at`.
    4. Dialog sees `paired: true` → unlocks the feed.
-   **Multiple tokens (2026-12-22):** a user may hold several tokens, one per browser/machine. Site settings lists them (name, paired state, created date — never the value), adds new ones, and revokes them individually. Adding a token never affects existing ones; revoking hard-deletes the row, so only the extension using it starts getting 401s. This replaces the original single "Regenerate token". While waiting for a new token, settings polls `GET /api/pairing-status?tokenId=<id>`, because the user-level status is already `paired` when any other token is.
-   The gate is **skippable** (since m11 web adds work without the extension): a "Skip for now" CTA sets a long-lived `smultron_skip_pairing` cookie via a server action and `/` renders the feed while unpaired. Purely a per-browser UI preference — pairing state is untouched, token generation/pairing stays available in settings, and Bearer endpoints still 401 until a real pairing. (2026-08-03.)

### API auth

-   `/api/sync`, `/api/hello`, `POST /api/browse-events` (m19), `POST /api/bookmarks/by-url/screenshot` (m23, §15), and `POST /api/highlights`: `Authorization: Bearer <token>` → sha256 → lookup in `api_tokens` → resolve `user_id`. 401 otherwise. `/api/sync`, `/api/hello`, `/api/bookmarks/by-url` (a prefix — the m23 screenshot route beneath it is excluded by the same pattern), and `/api/tags` are excluded from the proxy matcher; `/api/highlights` stays matched because the same path carries the session-authed DELETE, and `/api/browse-events` stays matched because the same path carries the session-authed GET (harmless — the proxy never redirects `/api/*`).
-   `/api/bookmarks*`: Supabase session cookie (site user).

## 8. API

All inputs Zod-validated; unknown fields rejected.

-   `POST /api/hello` — body `{}`; token auth; sets the authenticating token's `paired_at` (first hello only); returns `{ok:true}`.
-   `POST /api/pairing/token` — session auth; body `{ name?: string }` (≤ 60 chars, blank → null); adds a token, returns `{ id, token }` (the raw token, shown once).
-   `GET /api/pairing-status` — session auth; optional `?tokenId=`; returns `{ paired, hasToken }` across all the user's tokens, or for just that one (`hasToken: false` = no such token, e.g. revoked). Unknown params → 400.
-   `DELETE /api/pairing/token/:id` — session auth; revokes one token (hard delete). `204`; `404` for an unknown or another user's id.
-   `POST /api/sync` — token auth; body:
    ```ts
    { mode: 'live' | 'backfill',
      bookmarks: Array<{ url: string; title: string; chromeId: string;
                         dateAddedMs?: number; folderPath?: string;
                         faviconUrl?: string }> }  // max 500
    ```
    Server normalizes URLs and applies §5 semantics. Returns `{inserted, bumped, skipped}`.
-   `GET /api/bookmarks?q=&cursor=&archived=&tag=` — session auth, **or the extension's Bearer token** (m20; same scheme as `/api/sync`, resolved by `authenticateRequest` in `requestAuth.ts` — an `Authorization` header wins, otherwise the session). Both callers get the identical response shape and the same per-user scoping; the token grants READ only here (POST stays session-only). Unlike the other token endpoints this path stays INSIDE the proxy matcher: its prefix is shared with the session-authed POST and `/api/bookmarks/:id`, and matched `/api/*` is never redirected — harmless, exactly as for `/api/highlights`. No `q`: feed ordered `updated_at desc`, cursor-paginated (50/page), `archived_at is null` unless `archived=1` (`archived=1` returns ONLY archived rows — it is the archived view, not an "include archived" flag). The feed (no-`q`) branch includes pinned rows like any others since m22 (m13–m21 excluded them in favor of the shelf, which left a pinned row visible ONLY as a shelf card — uneditable in place and absent from the log's chronology; the shelf is quick access, not the row's new home). With `q`: FTS (`websearch_to_tsquery('simple', q)`) OR trgm similarity/substring on title + url_normalized, ordered by rank then recency; search returns a single page of 50 with no cursor, and INCLUDES pinned rows (they stay findable). (Recorded from implementation, 2026-08-01.) Since m10, `q` also matches note text via FTS + ILIKE substring (NOT trgm similarity — no trgm index on note; similarity over prose is noise). All bookmark responses carry `note: string | null`, `pinnedAt: string | null` (m13), `faviconUrl: string | null` (m17) and `screenshotUrl: string | null` (m23, §15 — the public Storage URL computed server-side from `screenshot_path`; every serialized bookmark row, bare or nested, on every route that returns one, carries it — the client never builds a Storage URL).
    -   `tag` is repeatable (`?tag=a&tag=b`), AND semantics (`tags @> ARRAY[...]`, exact string match — no trimming/case-folding); empty values are 400. Applies to feed and search alike, and composes with `cursor`. (m9, approved 2026-08-01.)
    -   Every response (cursor pages included — uniform shape) carries view aggregates: `total` (rows in the current view — user + archived state — ignoring `q`/`tag`), `matching` (what the LOG query can reach, full uncapped count: view + `q` + `tag`; since m22 the feed branch no longer excludes pinned rows from it — it did m13–m21 — so on the plain live feed `matching = total`), and `facets: Array<{tag, count}>` (view + `q`, IGNORING the active tag filter so a selected tag keeps its count — pinned rows still count here; ordered count desc then tag asc; uncapped). Aggregate queries per request over `unnest(tags)`; no new indexes — personal scale. (m9.)
    -   **Pinned shelf (m13)**: every response also carries `pinned: Bookmark[]` — ALL of the user's pinned rows (a pinned row is always live: archiving unpins), ordered `pin_position asc` then `id desc` (m21 — the user's hand-arranged order; until m21 it was `pinned_at desc`), independent of `q`/`tag`/`archived`. The client renders it as the shelf above the live feed's log. `pin_position` itself is NOT serialized: the array's order is the contract, and every client reads it positionally.
-   `PUT /api/bookmarks/pinned` (m21) — session auth **or the extension's Bearer token** (resolved by `authenticateRequest` exactly like `GET /api/bookmarks`; the new tab page reorders with the pairing token, so this is the second token WRITE after `PATCH /api/bookmarks/by-url`). Body `{ ids: number[] }` — the caller's pinned bookmark ids in the order the shelf should take; 1..1000 positive integers, unknown fields rejected, duplicates are a 400 (`invalid_body`). Static segment, so it wins over `[id]` like `by-url` does; it stays INSIDE the proxy matcher for the same reason `GET /api/bookmarks` does (shared prefix; matched `/api/*` is never redirected — harmless). Semantics, in one transaction scoped to the caller: the rows listed that ARE currently pinned get dense `pin_position = 0..k-1` in list order; ids that are not (or no longer) pinned — or not the caller's — are silently ignored; pinned rows MISSING from the list keep their relative order and follow the listed ones. Lenient by design: the shelf can change under a drag (a popup pin or unpin mid-gesture), and the user's intent — "these, in this order" — survives either race without a retry loop; nothing is created, unpinned or archived by this call. Returns `{ pinned: Bookmark[] }` — the whole shelf in its new order, the same shape (highlights nested) as the listing's `pinned`, so a client can swap it in verbatim. NEVER bumps `updated_at` (Hard rule #1: a reorder is a site edit) and NEVER touches `pinned_at`.
-   `POST /api/bookmarks` (m11) — session auth; body `{ url: string }` (max 2048, unknown fields rejected). Server trims and requires a parseable http(s) URL with a dotted hostname (400 `invalid_url` otherwise — the UI prepends `https://` to scheme-less input before sending), then applies §5 web-add semantics. Returns `{ bookmark, created }` (bare row, no nested highlights); `201` when created, `200` when an existing row was bumped. The response returns immediately (m18 — m17's bounded 12s wait was removed): `bookmark` carries the hostname title and null `faviconUrl`/`note` on a fresh insert, and the metadata fill (§5) always completes in `after()`. `maxDuration = 60` (for the `after()` work).
-   `PATCH /api/bookmarks/:id` — session auth; body subset of `{ url, title, tags, note, archived, pinned }` (`url` (m22): the ONE way to correct a bookmark's URL, on the `:id` route ONLY — `by-url` resolves rows BY url and deliberately cannot edit one. Trimmed and validated exactly like a web add's (parseable http(s), dotted hostname, ≤2048 chars — 400 `invalid_url` otherwise; a `chrome://`-style bookmark's URL is therefore not editable, accepted), then the row's `url` is replaced and `url_normalized` recomputed (§4). If the new key collides with ANOTHER of the caller's rows: `409 {error: "duplicate_url", conflict: <bare row>}` and nothing changes — never a silent merge, because reconciling two rows' tags/highlights/pins has no right answer; the client shows the conflict. When the new URL's host differs from the old one's (unparseable old URL counts as different), `favicon_url` is cleared to null — the stored icon belongs to the OLD site, and the hostname-derived fallback (§9) is instantly right; title, tags, note, pins, highlights, and any article stay untouched (a stale article is a manual `re-scrape`). `archived: true|false` sets/clears `archived_at`; `note` max 10 000 chars, trimmed server-side, empty-after-trim stores NULL; `pinned: true` on an UNPINNED row sets `pinned_at = now()` and `pin_position = max(the caller's pin positions) + 1` — the new pin lands at the END of the shelf (m21; m13 put it at the front and let a re-pin refresh `pinned_at` to jump there again — retired because once the order is hand-arranged a new pin must not shove every card over). `pinned: true` on an already-pinned row is a no-op on BOTH columns (idempotent — the row keeps its slot and its original `pinned_at`). `pinned: false` clears both to null; so does archiving. Slots are never compacted on unpin — gaps are harmless because the shelf sorts by position, and the next reorder (`PUT /api/bookmarks/pinned`) re-densifies.) Pinned and archived are mutually exclusive: archiving unpins, pinning unarchives, and `{archived: true, pinned: true}` in one body is a 400. Site edits — notes and pins included — NEVER bump `updated_at`; only live captures do (§5).
-   `GET /api/bookmarks/by-url?url=` + `PATCH /api/bookmarks/by-url` (m10) — token auth (same Bearer scheme as `/api/sync`); the extension popup lives in URL-space: raw URL in, normalized server-side (§4), resolved by `(user_id, url_normalized)`. GET returns `{ bookmark: bare | null }` (200 even when null; bare = no nested highlights). PATCH body `{ url, title?, tags?, note?, archived?, pinned? }` (≥1 editable field, constraints — the pinned/archived exclusion included — mirror `:id`; `url` here is the row SELECTOR, never an edit — URL editing is the `:id` route's alone, m22), 404 when no bookmark; same never-bump patch semantics. Excluded from the proxy matcher; `/api/highlights` deliberately is NOT (its prefix is shared with the session-authed DELETE `/api/highlights/:id`; matched `/api/*` is never redirected, so this is harmless — see `proxy.ts`).
-   `POST /api/bookmarks/by-url/screenshot?url=<raw>` (m23) — token auth (same Bearer scheme as `/api/sync`; excluded from the proxy matcher under the `by-url` prefix). The request body is the JPEG itself (`Content-Type: image/jpeg`, raw bytes, ≤ 2 MiB); the bookmark is addressed by its RAW URL in the query string exactly like `GET /api/bookmarks/by-url` (normalized server-side, §4; the extension never learns a bookmark id on the live path — `/api/sync` returns counts — and FIFO outbox order guarantees the row exists by the time this request is sent, the same argument `/api/highlights` rests on). Full semantics, status codes and the response shape in §15. Keep-first: a row that already has a screenshot is a `200` no-op. Writes `screenshot_path` and NOTHING else — never `updated_at` (Hard rule #1).
-   `GET /api/tags` (m14) — token auth (same Bearer scheme as `/api/sync`); no parameters. Returns `{ tags: string[] }`: the caller's distinct tags across ALL bookmark rows (archived included — a previously used tag stays autocomplete-worthy), ordered by usage count desc then tag asc, uncapped (personal scale, like facets). Excluded from the proxy matcher like `by-url`.
-   `POST /api/browse-events` (m19) — token auth (same Bearer scheme as `/api/sync`); body `{ events: BrowseEventInput[] }`, max 500 events, unknown fields rejected at every level. Per-event shape, per-kind field requirements, and the validation bounds that guarantee a malformed payload is a 400 (never a DB-level 500 the outbox would retry forever) in §13. Server normalizes `url` (§4) into `url_normalized` and inserts append-only with `ON CONFLICT (user_id, client_event_id) DO NOTHING` — at-least-once outbox delivery makes duplicate batches routine, not errors. Returns `{inserted, deduped}`. NEVER touches the bookmarks table.
-   `GET /api/browse-events` (m19) — session auth; params `q` (optional; case-insensitive substring over `url` + `title` — plain ILIKE, no FTS/trgm at this scale), `kind` (repeatable, values from the §13 kind set, unknown values 400), `cursor` (opaque base64url keyset over `(occurred_at, id)`, same style as the feed's). Returns `{ events, nextCursor, total }`: 100/page ordered `occurred_at desc, id desc`; `total` is the full uncapped count for the current filter. Event JSON: `{id, kind, occurredAt, bootId, url, urlNormalized, title, tabId, windowId, idleState, transition, documentLifecycle, createdAt}` (absent fields null).
-   `POST /api/highlights` — token auth (same as `/api/sync`); body `{ url: string; text: string }` (`text`: `min(1).max(10000)`), unknown fields rejected. Applies §5 highlight semantics (insert + bump + unarchive); `409` when no bookmark matches the normalized URL. Returns the created highlight `{id, bookmarkId, text, createdAt}`.
-   `DELETE /api/highlights/:id` — session auth; ownership-checked hard delete; `404` when not found/not owned.
-   `GET /api/bookmarks` responses include each bookmark's `highlights: Array<{id, text, createdAt}>` ordered `created_at asc` (nested — no separate fetch; approved 2026-08-01).
-   `POST /api/bookmarks/:id/article` (m12) — session auth; body `{ refresh?: boolean }` (empty body allowed, unknown fields rejected). Claims a pipeline run and returns `202 { article, started }`; `started: false` means a run was already in flight and nothing new was scheduled. `refresh: true` discards cached scrape/transcript output and forces a full re-scrape. `404` when the bookmark isn't the caller's. `maxDuration = 300`; the work runs in `after()` (§10).
-   `GET /api/bookmarks/:id/article` (m12) — session auth; returns `200 { article: {...} | null }` (null = never scraped, a normal state). The article payload carries `status`, `error`, `sourceUrl`, `title`, `transcript`, `summary`, `wordCount`, `audioKinds` (kinds already synthesized for the current voice), and timestamps. `raw_markdown` is deliberately never serialized. `404` when the bookmark isn't the caller's — the endpoint can't be used to probe which ids exist.
-   `POST /api/bookmarks/:id/article/audio` (m12) — session auth; body `{ kind: 'summary' | 'transcript' }`, unknown fields rejected. Returns `{ kind, voice, url, expiresAt, byteSize, segmentCount, cached }` with a signed URL (§10). `409 not_ready` unless the article's status is `ready`; `409 no_text` when the requested form is empty; `404 no_article` when nothing has been scraped. Synthesis failures are `503` when retryable, `502` otherwise.

## 9. UI (site)

-   **Feed (v2 "log view", m9 — from the approved Claude Design mock `Feed v2 - Log View.dc.html`)**: dense reverse-chron log rows in a full-viewport shell (header + search toolbar fixed; the log pane and facets aside scroll internally). Each row: expand caret, `updated_at` timestamp (`Aug 1 09:14`; year instead of time outside the current year), favicon (the row's own `faviconUrl` when the m17 fill resolved one, else Google s2 by hostname — and s2 again if the stored icon fails to load, nothing if both do), host, title, `✱ N` highlight-count pill, a Gmail-style muted one-line note preview after the title (m10; whitespace-collapsed, title keeps space priority, preview truncates first — replaced the earlier `▤` pill), clickable tag chips (toggle that tag filter), Archive/Restore. Clicking a row expands an inline panel (single row expanded at a time): full URL link-out, `saved <created_at> · <relative>` line, inline title editing, chip-based tag editing (m10: ✕ removes, "add tag ⏎" input appends — each mutation is one PATCH of the full tags array), a NOTE section (m10: `SET NOTES` button → textarea editor, Enter saves / Shift+Enter newline / Esc cancels, trimmed-empty deletes; saved note renders as a click-to-edit card), highlight cards. SWR polling ~10s on page 1; deeper pages via an IntersectionObserver infinite-scroll sentinel (feed only — search is a single ranked page). Instant search via `/api/bookmarks?q=` (debounced ~150ms). Stale-while-revalidate on key changes (`keepPreviousData`): toggling tags/search/view keeps the previous response rendered (facet sidebar and counts stay stable — facets are tag-independent server-side) with the stale rows dimmed until the new page lands; the infinite-scroll sentinel is parked during the stale window so the old key's cursor is never paged under new filters.
-   **Tag facets (m9)**: left sidebar lists every tag in the current view+search with counts (from the API's `facets`), a Datadog-style filter input under the heading (client-side case-insensitive substring over the facet list only — never part of the API key), multi-select AND filtering (chips in rows toggle too), `clear` resets; toolbar shows `matching of total`. Switching the live/archived view clears the tag filter and collapses the expanded row. Fixed presentation defaults: compact density, facets visible (hidden below `md` along with the host column).
-   **Theming**: dark mode follows the SYSTEM preference (`prefers-color-scheme`) on both the web client and the extension popup; palettes from the approved Claude Design dark variants. On the web client the system preference is the DEFAULT, not the only option: a `system | light | dark` preference (Settings → Appearance, `localStorage` key `smultron:theme`, default `system`) resolves to a light/dark value that is written onto `<html data-theme>` by a blocking inline script in `<head>` before first paint, and `globals.css` keys its single dark token block off `:root[data-theme="dark"]` (plus `color-scheme` per resolved value, so native controls follow a pinned scheme too). The explicit options exist because the scheme a browser reports is not always the OS setting — Chrome's own appearance setting, Android's dark-theme mode and the force-dark flag all override it, and a media-query-only palette leaves the user stuck in dark with no way out from inside the page. While the preference is `system`, a live scheme change re-resolves the attribute (`matchMedia` listener). The extension popup/options pages stay media-query-only: an extension popup is expected to follow the browser's own theme. The whole log view + popup draw color from CSS variables (`--log-*` in `globals.css`; `:root` vars in the popup HTML) — never hardcode colors in components. Accent is strawberry raspberry-pink `oklch(0.51 0.2 8)` (≈`#bb0a50`), OKLCH depth-matched to the mock's indigo (its 0.23 chroma is out of sRGB gamut for reds — 0.2 is the max); dark-mode text/border accent brightens to `oklch(0.68 0.158 8)` while solid fills keep the deep value. `#4F46E5` in the design mocks maps to this accent at implementation time.
-   **Add composer (m11 — from the approved Claude Design mock `Smultron Feed - Add Bookmark.dc.html`)**: an accent-solid `+ Add` button at the toolbar's right edge toggles an inline composer bar pinned above the log (`+` glyph, autofocused URL input in mono, Save button, `esc` closer). Enter/Save: the client prepends `https://` to scheme-less input, validates (parseable, dotted hostname — inline mono "not a valid URL" error otherwise), then renders the bookmark IMMEDIATELY, before `POST /api/bookmarks` is in flight (m18 optimistic add — this replaced m17's blocking composer AND m18's first cut, which still waited on the POST plus a full revalidation before anything rendered): the composer closes at once, the view switches to the live feed (search/tag filters are kept), and an optimistic temp row (negative client-side id; the same hostname title the server autofills per §5; enriching status chip already on) lands at the top of the log, flashing (`rowflash` keyframe fading from `--log-facet-active`). Invalid input (inline mono "not a valid URL") still keeps the composer open. The temp row does NOT auto-expand and cannot be expanded manually: the panel's editors and article section need a real, PATCHable id, and a duplicate's actual tags/note must be showing before the user may edit them (a tag save computed against the temp row's empty state would clobber a resurfaced duplicate's existing tags). The POST reconciles the row when it returns (one round trip later): the server's row replaces the temp row (flash and the enriching snapshot follow the real id), the row auto-expands, and a NEWLY created bookmark focuses the panel's add-tag input (tagging is the expected next action); a PATCH issued against a temp id (collapsed-row affordances only) awaits the pending POST's real id; (the m13-era special case for a PINNED duplicate — leaving the log for the shelf without expanding — is retired in m22: pinned rows live in the log again, so a pinned duplicate flashes and expands like any other); a failed POST rolls the temp row back and reopens the composer with the draft preserved and an inline error. Overlay rows are released once a page-1 response carries their id, and dropped on ANY SWR-key change (search text, tag toggle, view switch) except the submit's own archived→live switch. A duplicate URL resurfaces the existing row (bump + unarchive, §5) with the same flash+expand. Esc or `esc` closes and clears. **Enriching state (m18)**: while the §5 fill is out, a freshly added row shows an EXPLICIT status chip in the note-preview slot — an accent spinner plus `fetching page info…` in mono (colors from the `--log-*` vars / `text-destructive`). The title and favicon render normally (the hostname title and hostname-derived fallback icon are honest content; the note preview is suppressed while the chip is up), from the moment the optimistic row renders; a resurfaced duplicate drops the chip as soon as the POST identifies it (`created: false` — its metadata already exists, no fill is coming). The client snapshots the row's `{title, faviconUrl, note}` (re-snapshotted from the POST's row at reconcile) and clears the state when a poll delivers a row where ANY of the three differs from the snapshot. If nothing has changed by a 30s deadline (comfortably past the fill's own timeout — the server keeps no fill status by design, so the deadline is the client's only failure signal), the chip switches to a destructive `✗ couldn't fetch page info` notice that retires itself after ~10s: the bookmark is saved and fine, the notice explains the hostname title rather than demanding action, and a fill that lands late still replaces it via the snapshot diff. While the chip is in its loading phase the client revalidates on a short interval (~2s, page-1 key only) so the fill lands visibly fast (the interval stops in the failed phase); the row stays fully interactive (expand, tag, archive), and a USER edit of the row's title or note ends the chip immediately — they own the field now (§5's mid-flight guard already protects the write side).
-   **Tag autocomplete (m14)**: the expanded panel's add-tag input suggests existing tags while typing. Suggestions come from the current response's `facets` list (the same tags the sidebar shows — already in memory, no new session endpoint; ordered count desc / tag asc by the server). Shared behavior spec (web + popup): dropdown appears only when the trimmed draft is non-empty and ≥1 tag matches; matching is case-insensitive with prefix matches ranked before substring matches (stable within each group, source order); tags already on the bookmark are excluded; capped at 8. Keyboard: `↓`/`↑` move the highlight (`↓` from none → first, `↑` from none → last, wrapping), Enter adds the highlighted suggestion if one is highlighted else the raw draft (existing behavior), Escape closes an open dropdown first (draft kept), typing refilters and resets the highlight. With no dropdown open, Escape keeps each surface's pre-m14 behavior: on the web it clears the draft and blurs; in the popup it falls through to Chrome's default (which closes the popup — the extension does not intercept it). Pointer selection commits on `mousedown`/`pointerdown` (before the input blurs); blur closes the dropdown. After any add: input clears, dropdown closes, focus stays in the input. ARIA combobox pattern (`role="combobox"` + `aria-expanded`/`aria-activedescendant` on the input, `role="listbox"`/`role="option"` on the list). The filter is a pure helper `filterTagSuggestions(available, applied, draft, cap=8)` implemented per package (no shared workspace package — the ~15 duplicated lines are deliberate), unit-tested in both.
-   **Highlights (expanded panel)**: each highlight card has a hard-delete button (no confirmation — low stakes) and links out to the bookmark URL with a generated `#:~:text=` fragment (built at render time from the stored text by `web/src/lib/textFragment.ts`: exact match for short selections ≲150 chars, `textStart,textEnd` word-boundary split for longer ones, percent-encoding `-`/`&`/`,` per the text-fragment spec; unit-tested). Highlight text is NOT in feed search (v1).
-   **Read-aloud section (expanded panel, m12)**: a `READ ALOUD` block below the note section, mounted only for the open row so collapsed rows never fetch. States: never scraped → `scrape & prepare audio`; running → a pulsing dot and the step in the user's terms ("fetching the page", "cleaning up the text", "writing the summary"), polled every 2s until terminal; failed → the error verbatim plus `try again` (resumes) and `start over` (re-scrapes); ready → the summary as a card, `▸ listen to summary` / `▸ listen to full article` buttons, a native `<audio controls>` (seeking for free), a collapsible transcript, the word count, and a `re-scrape` link. The active kind's button takes the accent fill. A fresh signed URL is fetched per kind on demand and dropped whenever `updatedAt` changes (a re-scrape invalidates the audio behind it). Colors come from the `--log-*` CSS variables like the rest of the log view.
-   **Pinned shelf (m13 — from the approved Claude Design mocks `Feed with Pins.dc.html` + `Extension Popup.dc.html`)**: a quick-access shelf above the live feed's log. A `PINNED` strip (label, count, `hide ▴`/`show ▾` toggle — per-load UI state) over a collapsible `auto-fill minmax(180px,1fr)` card grid on the panel background; each card = favicon + domain line with an unpin `✕`, and a 2-line-clamped title; clicking a card opens the bookmark in a new tab. Pinned rows appear in the feed log AND in search results (since m22 — m13–m21 excluded them from the log server-side, §8); the shelf stays visible during search and is live-view-only (pins are never archived). Pinning happens from the expanded row panel's `★ Pin` button (next to Archive; reads `Unpin` on a pinned row surfaced by search) or the extension popup's toggle; a new pin joins the END of the shelf (m21 — was most-recently-pinned-first until the order became hand-arranged). `matching of total` in the toolbar reflects the log — which since m22 includes pins, so nothing subtracts and the m13 "Everything is pinned." empty state is retired along with the exclusion that made it reachable.
-   **Shelf reordering (m21)**: the shelf's cards are drag-and-drop sortable, on the site via `@dnd-kit/core` + `@dnd-kit/sortable` (`rectSortingStrategy` — the grid reflows live as the lifted card crosses its neighbours; the lifted card follows the pointer at reduced opacity, the others slide). Three ways to lift a card: mouse drag anywhere on the card with an 8px activation distance (`MouseSensor`, not `PointerSensor` — paired with `TouchSensor` per dnd-kit's guidance so a touch swipe can't out-race the hold below) (a plain click still opens the bookmark, and a COMPLETED drag never opens it — the drop's trailing click is swallowed); touch with a ~200ms hold and 5px tolerance (a swipe still scrolls the page); and the keyboard, through a `⋮⋮` grip that sits with the unpin `✕` in the card's host line (revealed on hover/focus-within like the rest of the card's affordances; `aria-label` "Reorder"; Space/Enter lifts, arrow keys move the card one slot, Space/Enter drops, Escape cancels — dnd-kit's `KeyboardSensor` + `sortableKeyboardCoordinates`; dnd-kit's live-region announcements name the card by title). The card body stays a plain open-on-click surface; only the grip is a focusable drag affordance, so the card's own Enter/Space keep opening the bookmark. On drop the new order renders IMMEDIATELY through a client-side order override laid over the server's shelf (a pure, unit-tested `orderShelf(serverPinned, override)` helper: ids the server no longer lists are dropped from the override, server rows the override doesn't know are appended after it in server order — the same "released once a poll confirms it" contract as the m13 pin/unpin overlays: the override clears when a response's `pinned` order already matches it), then ONE `PUT /api/bookmarks/pinned` with the full id list. The response's `pinned` replaces the shelf (and the SWR cache's, via `mutate`, so the next poll can't flash the old order back); a failed PUT clears the override — the cards snap back to the server's order — and shows a mono destructive `couldn't save order` line under the PINNED strip until the next successful reorder. A collapsed shelf (`hide ▴`) has nothing to drag. Unpin `✕` keeps working mid-hover (it's a button inside the sortable card, not a drag surface: `stopPropagation` on `mousedown`/`touchstart` — the events the Mouse/Touch sensors actually activate on — so a press that starts on it never lifts). Keyboard events from the grip or `✕` bubble to the card but are ignored there (`target !== currentTarget`), so a keyboard lift/drop never doubles as "open".
-   **Pins in the log + shelf edit-in-place + URL editing (m22)**: pinned rows render in the feed log like any other row (server-side, §8), marked by a small accent `★` immediately before the title (color-only state, full-size artwork; `title="Pinned"`); a pinned log row expands and edits exactly like any other. Each shelf card gains a `✎` edit button in the host line beside the unpin `✕` and the `⋮⋮` grip (revealed on hover/focus-within like the card's other affordances; `aria-label` "Edit"; like them it never lifts a drag and never opens the bookmark — `stopPropagation` on the sensor events, keyboard events ignored at the card). Clicking `✎` opens THE SAME expanded editor panel the log rows use — extracted into a shared component, article section and all — full-width directly beneath the shelf grid. At most ONE expanded editor is open across shelf + log: opening a shelf editor collapses an expanded log row and vice versa; `✎` again, the panel's collapse affordance, or Escape closes it; a card that leaves the shelf (unpin, or the SWR poll dropping it) closes its editor. **URL editing**: the expanded panel's full-URL line gains click-to-edit (mono input, matching the composer: the client prepends `https://` to scheme-less input and shows an inline mono "not a valid URL"; Enter saves via PATCH `url`, Esc cancels). A `409 duplicate_url` renders an inline mono error naming the conflicting bookmark by title (or URL when untitled) — nothing saved; success re-renders the row with the new URL, host, and (on a host change) the fallback favicon.
-   **Screenshot cards (m23)**: a shelf card whose row carries a `screenshotUrl` renders the screenshot as its background — on the site shelf and on the extension's new tab shelf alike. Exact layering, motion, and reduced-motion rules in §15; a card without a screenshot is unchanged. Log rows and the popup never render screenshots.
-   **Clear screenshot (expanded panel, RED-206)**: the panel's button row (`★ Pin` / `Archive`) gains a `Clear screenshot` button, rendered ONLY when the row's `screenshotUrl` is non-null — the panel never offers to remove nothing. A plain keyboard-accessible `<button>`; no confirm dialog, since the capture is re-takeable (the row goes back to being eligible for an upload the moment its path is null) so a mis-click costs one page visit, not data. It is disabled while the request is in flight (a double click must not fire two DELETEs) and reads "Couldn't clear" on failure rather than silently leaving the card unchanged. The overlay is a PARTIAL override — `screenshotUrl: null` merged onto whatever the row already has pending — laid into the feed's `overrides` map, so the shelf card reverts to the plain style immediately (the shelf applies `overrides` too, m22) without waiting for the 10 s poll. It is RELEASED on confirmation like the m13 pin overlays and the m21 order override: `releaseClearedScreenshots` (`web/src/lib/screenshotOverride.ts`, pure + unit-tested) drops the `screenshotUrl` key — and only that key — from every override whose row the server's log page or shelf now reports as having none. Holding it longer would spread `null` over the screenshot the extension backfills next, and the card would stay plain until a reload. The panel is the same one under a log row and under the shelf grid, so both mount points get the control.
-   **Browse-events log view (m19)**: `/events`, session-authed like the feed. A dense Datadog-style event log of the captured browsing history (§13), searchable over URL and title. Full-viewport shell like the feed: fixed toolbar (text filter input → the API's `q`, debounced ~150ms; kind filter chips toggling the repeatable `kind` param; `matching` count from `total`), internally scrolling log pane. One row per event: `occurred_at` time (`HH:MM:SS`, date dividers between days), compact kind badge (color per kind from the `--log-*` palette), host, title (URL fallback), detail column (`transition` for nav, `idle_state` for legacy idle rows), tab id. SWR polling ~10s on page 1, `keepPreviousData` so the view is NEVER blank during refetch (stale rows dim exactly like the feed); cursor infinite scroll via the same IntersectionObserver sentinel pattern. A small `events` link in the feed header navigates there. No realtime (Hard rule #6).
-   **Empty state**: at 0 bookmarks the feed's empty message points at both capture paths (`+ Add` and saving in Chrome); pairing dialog if unpaired and not skipped (§7).
-   Dark-mode friendly, keyboard-first search (`/` focuses the box). Keep it minimal — this is a personal tool.

## 10. Read-aloud pipeline (m12)

Ad-hoc, per-bookmark: scrape the page into readable Markdown, clean it into spoken prose, summarize it, and synthesize audio for either form. Triggered from the feed row's expanded panel; nothing runs automatically on capture.

```
POST /api/bookmarks/:id/article        → 202, work runs in after()
   Firecrawl v2 /scrape  → raw_markdown
   Claude clean pass     → transcript      (per-chunk, rejoined)
   Claude summary pass   → summary
GET  /api/bookmarks/:id/article        → poll status until terminal
POST /api/bookmarks/:id/article/audio  → OpenAI TTS → Supabase Storage → signed URL
```

### Why three steps and not two

Firecrawl's `onlyMainContent` markdown is *readable*, not *speakable*. It still carries link syntax, image alt text, figure captions, "Share this", newsletter interstitials, footnote markers, code fences, and tables — all of which a TTS engine reads aloud verbatim as noise. The **clean pass** rewrites the article into continuous spoken prose: link text without URLs, headings as spoken transitions, lists as flowing sentences, tables stated in a sentence, numbers and abbreviations spelled as spoken. It is explicitly **not** a summary — every substantive claim, example, and quote survives, and the output is close in length to the article's prose. The summary is then generated **from the transcript**, never from the raw markdown, so it can't quote scrape cruft.

### Status machine

`queued → scraping → cleaning → summarizing → ready` (or `failed` from any step). `ready` and `failed` are terminal. `articles.updated_at` is refreshed on every transition.

### Execution and resume

The `POST` claims the row and returns `202` immediately; the pipeline runs in Next's `after()` within the same invocation (`maxDuration = 300`). The client polls `GET` every 2s while non-terminal.

Each step is **skipped when its output is already persisted** — so a run killed mid-flight (function timeout, deploy, crash) costs only the steps that hadn't finished:

-   `raw_markdown` present → skip the scrape
-   `transcript` present → skip the scrape and the clean pass
-   `POST {refresh: true}` clears all three and forces a genuine re-scrape

A failed run therefore keeps its completed work: a rate-limited summary step leaves the transcript intact, and "try again" resumes at the summary. **Stale-run detection**: a row in a non-terminal status whose `updated_at` is older than 10 minutes is assumed dead (its invocation will never write again) and can be re-claimed. Within that window a second `POST` is a no-op that reports current state (`started: false`) rather than starting a duplicate pipeline.

### Chunking

Two hard limits, one boundary-aware splitter (`lib/chunk.ts`, unit-tested):

-   **Clean pass** — an article can exceed one request's output budget, so markdown is split at heading/blank-line boundaries into ~24 000-char chunks, each cleaned separately and rejoined. Each chunk is told its position (so it writes no mid-article opening or sign-off) and receives the tail of the previous *cleaned* chunk for a continuous seam. Beyond 12 chunks the article is truncated and the transcript says so — a silently partial article would be worse.
-   **TTS** — OpenAI's `/v1/audio/speech` caps `input` at **4096 characters**, so the transcript is segmented at sentence/paragraph boundaries and the resulting mp3s concatenated (mp3 is a stream of self-contained frames, so byte concatenation needs no re-encode). Segments are synthesized with bounded concurrency and written **by index**: order is load-bearing. Any segment failing fails the whole synthesis — partial audio that looks complete is worse than a visible error.

### Models and providers

-   **Scrape**: Firecrawl `POST /v2/scrape`, `formats: ["markdown"]`, `onlyMainContent`, `maxAge` 24h (a same-day re-scrape reuses their cache). A page whose `statusCode` is non-2xx, or that yields under 200 chars, fails rather than being transcribed.
-   **Clean + summary**: Claude `claude-opus-5` via the Anthropic SDK, adaptive thinking, `effort: medium`, **streamed** (`.stream()` + `.finalMessage()`) — the clean pass emits article-length output and a non-streaming request at that size risks an SDK HTTP timeout. `stop_reason: "refusal"` is checked before reading content.
-   **TTS**: OpenAI `gpt-4o-mini-tts`, mp3, voice from `TTS_VOICE` (default `sage`, unrecognized values fall back rather than failing). The model's free-text `instructions` set a measured narration style — the reason for choosing it over `tts-1`.

### Audio storage

Private Supabase Storage bucket (`ARTICLE_AUDIO_BUCKET`, default `article-audio`), reached over the **Storage REST API with the service-role key** — not supabase-js, so Hard rule #5 needs no exception. The bucket is created idempotently on first upload — "already exists" is the steady state, and Supabase reports it inconsistently (a duplicate create comes back as HTTP `400` wrapping `{"statusCode":"409","code":"BucketAlreadyExists"}`), so the create's *body* is inspected and any unrecognized failure is settled by a bucket-existence check before the job is failed. Playback is via signed URLs (6h TTL); the key never reaches a browser. Objects are keyed `{user_id}/{article_id}/{kind}-{voice}.mp3`, so changing the voice writes a new object rather than shadowing the old one.

Audio synthesis is **synchronous** (unlike the article pipeline): a summary is one TTS call, and a transcript's segments are synthesized concurrently. First press shows "preparing…"; every later press hits the `article_audio` cache and re-signs the stored object.

### Failure reporting

Every external step throws `PipelineError` (`lib/pipelineError.ts`) carrying a step, a machine code, and a `retryable` flag. `runArticleJob` never rejects — it writes `failed` + `"{step}: {message}"` to the row, because it runs fire-and-forget in `after()` where a rejection would be swallowed and leave the row stuck. The audio route maps retryable causes to `503` and the rest to `502`.

## 11. Google OAuth setup (one-time, manual)

1. Google Cloud Console → create OAuth 2.0 Client ID (Web application).
    - Authorized redirect URI: `https://<project-ref>.supabase.co/auth/v1/callback`.
2. Supabase Dashboard → Authentication → Providers → Google → enable; paste client ID + secret.
3. Supabase Auth URL config: Site URL `https://smultron.redpine.software`; add `http://localhost:3000` to additional redirect URLs.
4. Vercel: add the domain `smultron.redpine.software`; add a CNAME for `smultron` at the DNS host for `redpine.software`.

## 12. Milestones

1. Scaffold monorepo (pnpm workspaces, web + extension via WXT, Biome, Vitest).
2. Drizzle schema + migrations for `smultron` (tables, indexes, `pg_trgm`), RLS enabled.
3. `normalizeUrl` + upsert semantics (`live`/`backfill`) with unit tests; `/api/sync`, `/api/hello`.
4. Extension: onCreated capture, outbox + alarm retry, startup reconciliation sweep, options page.
5. Auth: Google OAuth + `ALLOWED_EMAIL` gate; pairing dialog + token lifecycle.
6. Feed UI + search + edit/archive.
7. Deploy: Vercel + domain, load extension unpacked, run initial backfill, verify end-to-end.
8. Highlights: `highlights` schema + migrations; `/api/highlights` + §5 highlight semantics + nested feed highlights; extension context-menu capture + outbox kind-routing + poison rule; feed UI (expandable list, delete, `#:~:text=` link-out).
9. Feed v2 "log view": dense reverse-chron rows, tag filter + view aggregates on `GET /api/bookmarks`, facet sidebar with counts (§8, §9).
10. Notes: `note` column + patch semantics (never bumps `updated_at`), note-aware search, `/api/bookmarks/by-url` GET+PATCH, feed note UI + chip tag editing, extension popup (§3, §5, §6, §8, §9).
11. Web add composer: `POST /api/bookmarks` + §5 web-add semantics, inline composer bar with flash+expand (§5, §8, §9).
12. Read-aloud: `articles` + `article_audio` schema + migrations; Firecrawl scrape → Claude clean pass → Claude summary, resumable and polled; OpenAI TTS into a private Supabase Storage bucket with signed URLs; expanded-panel listen UI (§3, §8, §9, §10).
13. Pinned bookmarks: `pinned_at` column + shelf index; `pinned` on both PATCH routes (never bumps `updated_at`, mutually exclusive with archiving) and the `pinned` shelf on `GET /api/bookmarks` with feed-log exclusion; feed shelf UI + popup pin toggle (§3, §5, §6, §8, §9).
14. Tag autocomplete: `GET /api/tags` (token auth, distinct tags, usage order); suggestion dropdown on the feed panel's add-tag input (fed from `facets`) and the popup's add-tag input (fed from `/api/tags`), shared `filterTagSuggestions` behavior per package (§6, §8, §9).
15. Popup & icon refinements: immediate tag-mutation saves (coalesced PATCHes via a tested pure serializer), revert of auto-bookmark-on-open (the "Bookmark this page" CTA returns; opening the popup mutates nothing), header links out to the site, action-icon tracked state — grey vs full-color strawberry (`tabs` permission, TTL cache + optimistic overrides, runtime OffscreenCanvas grey render) (§6).
16. PWA: web app manifest (installable, standalone, icon set), a no-op service worker, and an Android share target (`GET /share`) that runs the §5 web add.
17. Web-add metadata fill: `favicon_url` column; `scrapePageMetadata` (Firecrawl `summary` format → response `metadata` title/favicon + page summary, no HTML parsing) and `enrichBookmarkMetadata` (never bumps `updated_at`, never clobbers an owned title or an existing note, seeds `note` from the summary only when NULL, never throws); `POST /api/bookmarks` waits on it (bounded, finishing in `after()`), `/share` fills in the background; composer pending state + stored-favicon rendering with the s2 fallback (§3, §5, §8, §9).
18. Instant web add: `POST /api/bookmarks` returns immediately (m17's bounded wait removed — the fill always completes in `after()`); the composer closes and an optimistic temp row (status chip already on) renders before the POST is in flight, reconciled to the server's row on return (temp-id swap, rollback + reopened composer on failure); client-owned enriching status chip on the new row (spinner `fetching page info…` → timed `couldn't fetch page info` fail notice at the 30s deadline) with snapshot-diff clearing and short-interval revalidation (§5, §8, §9).
19. Attention tracking, collection infrastructure: `browse_events` schema + migrations; `POST`/`GET /api/browse-events`; extension capture (nav + tab-activation + window-focus + idle edges, storage-backed buffer draining into outbox `browse` entries) behind the popup's opt-in toggle (default OFF, off = zero capture); `/events` log view (§3, §6, §8, §9, §13). Detectors, sessionization, history backfill, and toasts were RED-92/RED-93 — explicitly not this milestone. The attention-tracking project was canceled on 2026-09-27; the capture stays as a browsing history, narrowed to nav + tab-activation + session events (§13).
20. New tab page: `chrome_url_overrides.newtab` (unconditional — no toggle, §6); Bearer-token read access on `GET /api/bookmarks`; pinned shelf + recent log + instant search painted from a `chrome.storage.local` snapshot cache and revalidated on load (§6, §8).
21. Pinned shelf reordering: `pin_position` column + CHECK + shelf index swap, with a data migration that seats existing pins in their m13 order; the shelf sorts by position, a new pin joins the end, re-pin is idempotent; `PUT /api/bookmarks/pinned` (session or token, lenient full-order write, never bumps `updated_at`/`pinned_at`); drag-and-drop on the site's shelf (dnd-kit: pointer, touch, keyboard grip; optimistic order override) and on the extension's new tab shelf (native HTML5 DnD, snapshot rewritten on success) (§3, §6, §8, §9).
22. URL fidelity + pin editability: fragment-keeping normalization (`:~:` directive stripped, bare `#` dropped) with the `0013_keep-fragments` recompute of `url_normalized` for bookmarks AND browse_events; `url` on `PATCH /api/bookmarks/:id` (web-add validation, 409 `duplicate_url` with the conflicting row, `favicon_url` cleared on host change, never bumps `updated_at`) + click-to-edit URL in the expanded panel; pinned rows return to the feed log (accent `★` marker, `matching` no longer subtracts pins, "Everything is pinned." empty state retired, pinned-duplicate composer special case retired, new-tab log inherits + `★`); shelf-card `✎` opening the shared expanded editor beneath the shelf (§3, §4, §6, §8, §9, §13).
23. Page screenshots (RED-206): `screenshot_path` column (`0014_screenshot-path`, add-column only); a PUBLIC Supabase Storage bucket bootstrapped by the generalized `ensureBucket`; `POST /api/bookmarks/by-url/screenshot` (token auth, raw JPEG body, keep-first, never bumps `updated_at`); `screenshotUrl` on every bookmark row; extension capture-on-save (`<all_urls>` + `unlimitedStorage`, `captureVisibleTab` → OffscreenCanvas downscale → `screenshot` outbox kind with a blob side-store, drop-oldest cap, poison rule + attempt counter); opportunistic backfill for bookmarked pages without a screenshot, gated on the m19 toggle; screenshot-backed pinned cards on the site shelf (react-spring scale + CSS pan) and the new tab shelf (CSS only), with the m20 snapshot cache carrying `screenshotUrl` (§3, §6, §8, §9, §13, §15).
24. Speed dial (RED-244): a row of round site icons at the top of the new tab page, configured from the Options page (add by URL, remove) and reordered by dragging on the new tab page; extension-local in `chrome.storage.local` — no server, schema or permission change (§6, §16).
25. Page snapshots (RED-407): user-initiated snapshot from the popup — in-page extraction by site adapters (reddit first) with a Readability generic fallback, full-page CDP screenshot tiles, metadata, raw HTML; `snapshots` table (`0015_snapshots`) attached to the bookmark as a live capture; a PRIVATE bucket with direct-to-Storage signed uploads; `/api/snapshots` routes; feed pill, panel section, and `/snapshots/:id` page with Copy markdown (§17). Lighter process.

## 13. Browsing history: browse-event capture (m19)

The extension records the pages the user visits into `browse_events`, and `/events` (§9) lists them, searchable over URL and title. m19 built this as the collection infrastructure for an attention-tracking project (Linear "Smultron: Attention Tracking", RED-90–94, RED-200). That project was canceled on 2026-09-27: no detectors, categories or toasts will be built. The capture stays as a browsing-history feature, narrowed to the events a history needs. The code lives in `extension/src/browseEvents.ts` (gate, session store, event constructors, buffer) and `extension/src/browseCapture.ts` (orchestration); the files were renamed from their m19 `attention*` names on 2026-09-27. The toggle's storage key is still the m19 string `attention` (`CAPTURE_TOGGLE_KEY`), because a new key would read as disabled and switch off a running capture.

### Principles

-   **Opt-in, and off means OFF.** Capture is gated on an explicit toggle (default disabled). Off = no events observed, buffered, or sent. The single `capture_stop` event emitted AT disable time is the capture's own final event, not capture-while-off; already-captured events still drain (they were captured while on).
-   **Completely separate from bookmarks.** Browse events never read or write the bookmarks table; nothing in this feature can bump `bookmarks.updated_at` (Hard rule #1) because nothing in it touches bookmarks at all.

### Event kinds

Each event carries `clientEventId` (extension-minted UUID — the idempotency key), `bootId` (the capture session it belongs to, below), and `occurredAtMs` (client clock at capture; `webNavigation` events use the event's own `timeStamp`). Kind-specific fields:

| kind | required | optional | source |
| --- | --- | --- | --- |
| `nav` | `tabId`, `url` | `windowId`, `transition`, `documentLifecycle` | `webNavigation.onCommitted` + `onHistoryStateUpdated`, main frame only — filtered on `frameType === "outermost_frame"`, falling back to `frameId === 0` only when the event carries no `frameType` (pre-Chrome-106). NOT `frameId === 0` alone: a prerendered outermost frame commits with a NONZERO frameId (the reason `frameType`/`documentLifecycle` were added), and activation fires no second `onCommitted`, so the frameId test would drop the prerendered page's only nav edge — exactly the loss the `documentLifecycle` clause below exists to prevent. `onHistoryStateUpdated` is what catches SPA navigations (YouTube, Twitter). No `title`: at commit time the tab still has the previous page's. `documentLifecycle` is recorded verbatim when the event carries it — prerendered commits (Speculation Rules; routine on Google Search) are captured WITH the flag rather than dropped, because dropping risks losing the only nav for a later-activated page; the log view shows it in the detail column. |
| `tab_activated` | `tabId`, `windowId` | `url`, `title` | `tabs.onActivated` (`activeInfo` always carries both ids), enriched via `tabs.get` (url/title omitted if the lookup fails — the activation is still recorded). |
| `capture_start` | — | — | Capture (re)starting: browser startup with the toggle on, or the toggle flipping on. Always the first event of a `bootId`. |
| `capture_stop` | — | — | The toggle flipping OFF — emitted (same `bootId`) as the capture's own final event before capture ceases. |

`transition` is `[transitionType, ...transitionQualifiers].join("|")` (e.g. `link`, `typed|from_address_bar`, `link|forward_back`).

**Legacy kinds.** m19 also captured `window_focus` (`windowId`; optional `tabId`, `url`, `title`), `window_blur` (no fields) and `idle` (`idleState`: `active`\|`idle`\|`locked`) from `windows.onFocusChanged` and `idle.onStateChanged`. They existed only to reconstruct dwell time for the attention project, and the extension stopped capturing them on 2026-09-27 (the `idle` permission went with them). The server still accepts and stores all three with their m19 field rules, and the extension's wire types still carry them, because existing rows and batches queued by older builds contain them: an `idle` event reaching the server without its `idleState` would 400 and poison-drop its whole batch. The log view keeps their filter chips for the old rows.

### Capture sessions

Every event carries a **`bootId`**: a UUID minted at capture-session start and kept in `chrome.storage.session` (survives service-worker death, resets on browser restart). A new `bootId` is minted, and `capture_start` emitted, on: browser startup with the toggle enabled (storage.session came up empty), and the toggle flipping to enabled. The toggle flipping off emits `capture_stop` under the current `bootId`, clears the stored id, then capture ceases. Service-worker death/revival mid-session keeps its `bootId` and emits nothing. A `bootId` change marks a gap the capture could not see (MV3 gives no shutdown event on browser quit). m19 also emitted a synthetic `tab_activated` right after `capture_start` as a dwell starting point; that was removed with the legacy kinds.

### Capture pipeline (extension)

Listener → toggle gate → buffer append (`chrome.storage.local`) → drain into outbox `browse` entries (≤500 events each; triggers: buffer ≥50 after an append, a 1-minute alarm, startup) → `POST /api/browse-events` with the highlight-style poison rule (§6). At-least-once delivery end to end; the server dedupes on `(user_id, client_event_id)`.

**Buffer discipline (loss-proofing):** appends AND drains serialize through the SAME in-worker promise-chain mutex (pure helper in `src/`, unit-tested) — an append interleaving into a drain's read→clear window would otherwise be silently lost. A drain enqueues the outbox entry FIRST, then removes exactly the drained events from the buffer by id: worker death between the two steps yields a duplicate batch (safe — server dedupes), never a lost one. **Backlog caps (drop-oldest, telemetry only):** the buffer caps at 2000 events and the outbox at 20 `browse` entries; beyond either, the OLDEST browse data is dropped. Sync/highlight entries are never touched by the caps — a halted flush (broken pairing, long offline stretch) must degrade telemetry, not storage-quota-wedge bookmark capture.

The opt-in toggle lives in `chrome.storage.local` under its own key (`attention`, `{enabled: boolean}`; missing = disabled — NOT in the options-page config object, which is rewritten wholesale on save). The popup renders it in every paired state (it's a global setting, not per-tab) as a switch labeled "Browsing history". m19's session-grade placeholder beneath it was removed with the attention project. The background reacts to the key via `storage.onChanged` (`capture_start` on enable, `capture_stop` on disable); the popup itself never captures anything. Since m23 the same toggle also gates the opportunistic screenshot BACKFILL (§15): it is the one "may the extension observe my browsing" switch, and a passive capture of a page the user merely visited is exactly that. The save-time screenshot is NOT gated by it — saving is an explicit act.

### Server semantics

`applyBrowseEvents` (web `lib/browseEvents.ts`): normalize `url` → `url_normalized` (§4, same single implementation), insert append-only, `ON CONFLICT (user_id, client_event_id) DO NOTHING`, return `{inserted, deduped}`. The FK to `auth.users` rides a hand-written migration (the `0001_trgm-fk.sql` pattern — `auth.users` is deliberately unmodeled in Drizzle). `listBrowseEvents` powers the log view (§8, §9). Rows are never updated or deleted (append-only telemetry; retention is a future decision) — with one recorded exception: migration `0013_keep-fragments` (m22, §4) recomputed the DERIVED `url_normalized` column from each row's stored raw `url` so the dedupe/join key follows §4's single implementation everywhere; the captured payload itself has never been touched. Fragment-keeping is a straight win here: SPA navigations (`onHistoryStateUpdated`) differ mostly BY fragment, which the old rule collapsed.

**Validation bounds (Zod, strict at every level):** a malformed batch must be a deterministic 400 — never a payload that passes Zod but dies in Postgres, because that 5xx would halt-and-retry the same batch forever, wedging the outbox behind it. Bounds: `clientEventId`/`bootId` UUID format; `kind` from the enum; `occurredAtMs` integer in `[0, 253_402_300_799_999]` (the last millisecond of year 9999 — the earlier `8_640_000_000_000_000` bound, JS's max representable Date, was unsound: from year 10000 on `toISOString()` emits expanded-year form (`+010000-…`) that Postgres rejects, so a value passing Zod would 5xx at INSERT. `/api/sync`'s `dateAddedMs` carries the same latent hazard and is a separate follow-up); `tabId`/`windowId` 32-bit integers; `idleState` from its enum; `url` ≤ 8192 chars, `title` ≤ 4096, `transition` ≤ 256, `documentLifecycle` ≤ 64, and none of those four free-text fields may contain a NUL byte (`\u0000`) — Postgres `text` cannot store one, so it is the same 400-not-500 concern; per-kind required/forbidden fields enforced per the table above (required means present; fields not listed for a kind are rejected). The same `[0, year 9999]` window bounds the timestamp inside a `GET` keyset cursor, so a forged-but-JS-parseable date is a 400 rather than a 500. The extension's own unit tests keep batches well-formed; the poison rule cleans up if they ever aren't.

## 14. Out of scope (v1)

Embeddings/semantic search, realtime, multi-user onboarding, mobile capture. The schema and API shapes should not preclude these.

Page-content fetching, transcript clean-up, and summaries **were** out of scope for v1 and shipped in m12 (§10) — deliberately ad-hoc and per-bookmark, never automatic on capture.

## 15. Page screenshots (m23, RED-206)

When a bookmark is saved through the extension, the extension captures what the tab shows at that moment and uploads it. Pinned cards (site shelf, §9; new tab shelf, §6) render the screenshot as their background. Bookmarks that have no screenshot get one opportunistically when the user later visits the page. Decisions below were fixed by the user on 2026-09-07; the rest were settled from the code and are recorded here so implementation and review have one contract.

### 15.1 Storage and schema

-   **Column**: `bookmarks.screenshot_path text` (nullable; §3). The object path within the screenshot bucket, e.g. `2f1c…-uuid/1234/9b3e…16-bytes-hex.jpg`. Null = no screenshot yet. There is deliberately NO `screenshot_captured_at`: nothing reads it, and the Storage object carries its own upload time if a refresh policy ever needs one.
-   **Migration** `0014_screenshot-path`: `ALTER TABLE … ADD COLUMN "screenshot_path" text` and nothing else — no index, no backfill, no recompute. Generated by `pnpm db:generate --name screenshot-path`, never hand-edited.
-   **Bucket**: a **PUBLIC** Supabase Storage bucket, name from `BOOKMARK_SCREENSHOT_BUCKET` (optional; default `bookmark-screenshots`), created at runtime by `ensureBucket` in `web/src/lib/storage.ts` on the first upload, with `public: true`, `allowed_mime_types: ["image/jpeg"]`, `file_size_limit: 2097152`. `ensureBucket` is generalized for this: it takes the bucket's create options and memoizes readiness PER BUCKET NAME (a `Set`, replacing the single `readyBucket` variable — the audio bucket and the screenshot bucket coexist in one process). The "already exists is the steady state" handling (§10: plain 409, the 400-wrapped `BucketAlreadyExists` body, the existence-check fallback) is unchanged and applies to both.
-   **Object path**: `<userId>/<bookmarkId>/<32 lowercase hex chars>.jpg`, the hex being 16 bytes from `crypto.randomBytes` (128 bits). Uploaded with `Content-Type: image/jpeg` and `cache-control: max-age=31536000` — the path is random and never rewritten, so the object is immutable and cacheable forever. No `x-upsert`.
-   **Privacy model = URL secrecy.** The bucket is public, so anyone holding an object URL can fetch it; the URL contains 128 random bits and surfaces ONLY in authenticated API responses (`screenshotUrl`, below). No signed URLs, no Storage RLS policies (none are created; the anon role cannot LIST the bucket, and a public bucket exposes exactly "GET a path you already know"). This is the same model as an unlisted link and is accepted for a personal tool: it keeps `<img src>` cacheable and free of expiry handling on two render surfaces. It is recorded here so nobody later mistakes the bucket for a private one. Hard rule #5 needs no exception: Storage is reached over its REST API with the service-role key, exactly as in §10.
-   **Public URL**: `${NEXT_PUBLIC_SUPABASE_URL}/storage/v1/object/public/${bucket}/${screenshot_path}`. Computed SERVER-SIDE ONLY, in SQL, as part of the bookmark column set (`BOOKMARK_COLUMNS` in `lib/bookmarks.ts`, which becomes a function evaluated per query so the base is read at request time): `screenshotUrl = <base>::text || screenshot_path`, which is NULL whenever `screenshot_path` is NULL. The base comes from a `screenshotPublicBase()` helper in `storage.ts`; when Storage is unconfigured (no `NEXT_PUBLIC_SUPABASE_URL`) the helper returns null and every `screenshotUrl` is null. The path alphabet (`uuid`, digits, hex, `/`, `.`) needs no URL encoding, which is what makes plain concatenation correct. Because the expression lives in the shared column set, EVERY route that serializes a bookmark row — the listing and its `pinned` array, `POST /api/bookmarks`, both PATCH routes, `GET /api/bookmarks/by-url`, `PUT /api/bookmarks/pinned`, the share target — carries `screenshotUrl: string | null` with no per-route mapping. Clients never build Storage URLs. `screenshot_path` itself is never serialized.

### 15.2 Upload endpoint

`POST /api/bookmarks/by-url/screenshot?url=<raw>` — route file `web/src/app/api/bookmarks/by-url/screenshot/route.ts`, `runtime = "nodejs"`.

-   **Auth**: `Authorization: Bearer <token>` via `authenticateApiToken` (the by-url scheme), 401 otherwise. Token-only — there is no session caller. The path sits under the `by-url` prefix, so the proxy matcher already excludes it (§7).
-   **Addressing**: `url` query parameter, non-empty string (400 `invalid_url` otherwise), resolved to the caller's row by `(user_id, url_normalized)` through `normalizeUrl` — hard rule #3, the by-url lookup's own resolution. No row → 404 `not_found`. Another user's row is invisible by construction (the lookup is user-scoped), so it is also a 404, never a 403. Archived rows are accepted like live ones (the shelf never shows an archived row, and refusing would only add a state to reason about).
-   **Body**: the JPEG bytes, raw. Chosen over multipart (needs a boundary parser for one field) and base64 JSON (inflates the payload by a third and forces the server to decode). Checks, in order, each a deterministic 4xx so the outbox poison rule can drop a bad payload instead of retrying it: `Content-Type` must be exactly `image/jpeg` (parameters ignored) → 415 `unsupported_media_type`; a `Content-Length` above `2_097_152` (2 MiB) → 413 `too_large`; the body is read with `request.arrayBuffer()` and its ACTUAL length re-checked against the same cap → 413; an empty body or one not starting with the JPEG SOI marker bytes `FF D8 FF` → 400 `invalid_image`. No image decoding on the server — the magic-number check is the whole allow-list.
-   **Keep-first, checked BEFORE the upload**: if the row already has a `screenshot_path`, respond `200 { bookmark, stored: false }` immediately; nothing is uploaded and nothing is written. Otherwise: `ensureBucket` → upload to a fresh random path → `UPDATE bookmarks SET screenshot_path = $path WHERE id = $id AND user_id = $user AND screenshot_path IS NULL`. If that UPDATE touches 0 rows a concurrent upload won: best-effort delete the object just uploaded (a failed delete only leaks an unreferenced 200 KB object), then respond `200 { bookmark, stored: false }` with the row's current state. Otherwise `200 { bookmark, stored: true }`. `bookmark` is the bare row (no nested highlights, like `GET /api/bookmarks/by-url`) and carries the new `screenshotUrl`. This endpoint never overwrites a stored screenshot; removing one is the separate `DELETE` below, which is what makes a recapture possible.
-   **Hard rule #1**: the UPDATE writes `screenshot_path` and NOTHING else. `updated_at`, `pinned_at`, `pin_position`, `archived_at`, `favicon_url`, `title` are byte-identical before and after, on the live-save path and the backfill path alike — the server cannot tell them apart and does not try. The lib function (`setScreenshotIfMissing(db, userId, bookmarkId, path)` in `lib/bookmarks.ts`) is tested against the real migrations on PGlite for exactly this.
-   **Storage failures**: `ensureBucket`/upload throw `PipelineError` (§10); the route maps retryable ones (5xx from Storage, network) to 503 and the rest to 502, both with `{ error: "storage", message }`. Both are 5xx, so the extension keeps the entry and retries — subject to the attempt counter in 15.3.
-   **Interaction with other writes**: a URL edit (m22, `url` on `PATCH /api/bookmarks/:id`) leaves `screenshot_path` untouched even on a host change — the m22 contract ("writes `url` + `url_normalized`, nulling `favicon_url` on a host change, and nothing else") stays byte-for-byte as recorded; a stale screenshot after a rare URL correction is accepted. Archiving, pinning, re-saves, the metadata fill and the article pipeline never read or write the column.

**`DELETE /api/bookmarks/:id/screenshot`** (RED-206) — route file `web/src/app/api/bookmarks/[id]/screenshot/route.ts`, `runtime = "nodejs"`. The site's "Clear screenshot" action (§9): a wrong, blank or unwanted capture goes away and the row becomes eligible for a fresh upload, since keep-first only refuses a slot that is already full.

-   **Auth**: SESSION only, `getAuthedUser` — exactly like `PATCH /api/bookmarks/:id`. 401 unauthenticated. This is a site edit; the Bearer/by-url family deliberately has no overwrite path, so the extension can never replace a screenshot. A non-integer `id` is a 400 `invalid_id`; a row that is not the caller's or does not exist is a 404 `not_found` (user-scoped query — never a 403).
-   **Write**: `clearScreenshot(db, userId, bookmarkId)` in `lib/bookmarks.ts` — `UPDATE bookmarks SET screenshot_path = NULL WHERE id = $id AND user_id = $user AND screenshot_path IS NOT NULL`, returning the OLD path. Read-then-write inside one transaction, the read taking `FOR UPDATE`, because RETURNING reports the new row and Storage needs the old path. No upload can slip between the two (`setScreenshotIfMissing` only ever writes a row whose path is NULL, and the path read here is not), and the row lock serializes concurrent clears — without it two clears racing an upload could leave the row NULL with the second object never deleted.
-   **Object**: best-effort `deleteScreenshot(oldPath)` AFTER the row stops pointing at it. A failed delete NEVER fails the request — it leaks an unreferenced object, which beats a card still showing a screenshot the user asked to remove.
-   **Response**: `200 { bookmark }` — the bare row (no nested highlights), `screenshotUrl: null`. A row that had no screenshot answers the same way with nothing written and nothing deleted: clearing is IDEMPOTENT, because a double click must not become an error.
-   **Hard rule #1**: the UPDATE writes `screenshot_path` and NOTHING else — `updated_at`, `pinned_at`, `pin_position`, `archived_at` byte-identical before and after, proven on PGlite against the real migrations. Removing a screenshot is no more a live capture than adding one was.

### 15.3 Extension: capture on save

All logic that is not Chrome glue lives in `extension/src/screenshot.ts` (pure, dependency-injected, no Chrome imports, unit-tested); `entrypoints/background.ts` wires it.

-   **Trigger**: the `bookmarks.onCreated` listener, AFTER `enqueueLiveBookmark(node)` has enqueued the sync entry and BEFORE `flush()` — so the `screenshot` entry always sits behind the sync entry for the same URL in the FIFO outbox, and the server has the row by the time the upload arrives (the `/api/highlights` argument, §5). ONLY the `onCreated` listener captures; `enqueueLiveBookmark` itself does not, so the highlight flow's direct enqueue (§6) yields one capture, not two. NOT gated by the m19 toggle: saving is an explicit act (§13).
-   **Which tab**: `chrome.tabs.query({})`, then `tab.url === node.url` as a STRING (never a `{url}` match pattern — the favicon lookup's reasoning, §5, applies verbatim), and the tab must be `active` in its window. No such tab → no capture, silently: a bookmark created from the bookmark manager, a drag, or a sync from another device has no visible page to photograph. Non-http(s) URLs are never captured (`isTrackableUrl`). The screenshot is therefore always of the page the user is looking at AND is bookmarking — never of an unrelated tab.
-   **Capture**: `chrome.tabs.captureVisibleTab(windowId, { format: "jpeg", quality: 80 })` — the visible viewport of that window's active tab, as a JPEG data URL. Any rejection (window minimized, a page Chrome refuses to capture such as the Web Store, the per-second rate limit) → no capture. Chrome's own bookmark bubble is browser UI, not tab content, and does not appear in the image.
-   **Downscale** (`downscaleJpeg` — the ONE piece needing DOM APIs, so it lives in the background entrypoint and is INJECTED into the pure helper, like the m15 grey-icon render): decode with `createImageBitmap`; if the bitmap is ≤ 1280 px wide, keep Chrome's JPEG bytes as they are; otherwise draw it onto an `OffscreenCanvas` at 1280 px wide (height proportional, rounded) and `convertToBlob({ type: "image/jpeg", quality: 0.8 })`. A DPR-2 display always downscales. **Byte cap**: if the result exceeds `1_048_576` bytes (1 MiB), re-encode the same bitmap at quality `0.6`; if it still exceeds the cap, give up (no capture). **Blank-page floor** (RED-206): whichever encode is settled on is then refused when it is under `SCREENSHOT_MIN_BYTES = 12_288` (12 KiB) AND at least `SCREENSHOT_MIN_BYTES_WIDTH = 1000` px wide — a client-rendered app photographed before it paints encodes to a few KB of flat colour, and since the upload endpoint keeps the FIRST screenshot a blank one is permanent. Both halves are required: a narrow viewport encodes small for honest reasons, so the floor only judges captures wide enough for the inference to hold. It applies on the save-time path and the backfill path alike — a blank is a blank. The pure sizing function `fitWidth(width, height, max)` and the `looksBlank(encoded)` predicate are unit-tested; the encoder is injected and tests use a fake that returns chosen byte lengths and widths (`EncodedJpeg` carries `width`: the downscale target, or the source bitmap's width when Chrome's bytes are kept).
-   **Outbox entry** (`extension/src/types.ts`): `{ id, kind: "screenshot", url: string, blobKey: string, attempts: number }` where `url` is the RAW bookmark URL (`node.url`, hard rule #3), `blobKey = "screenshot:" + id`, and `attempts` starts at 0. **The bytes are NOT in the entry**: the base64 JPEG (no `data:` prefix) is stored under `blobKey` as its own `chrome.storage.local` key — a blob side-store — so the outbox array stays small and every other outbox read/write (each sync enqueue, each flush step re-reads the whole queue) is not dragged through megabytes of image data. `KeyValueStorage` gains `remove(key)` for it. **Write order is load-bearing** (worker death between any two steps must leave no orphan blob and no phantom entry): enqueue = append the entry THEN write the blob; a flush that finds a `screenshot` entry whose blob is missing drops the entry and continues; on ack or drop = remove the blob THEN remove the entry. Every death window therefore resolves to "entry with a missing blob", which the next flush cleans up.
-   **Caps**: `SCREENSHOT_OUTBOX_ENTRY_CAP = 10`, drop-oldest among `screenshot` entries ONLY, applied at enqueue time exactly like the m19 `browse` cap — sync, highlight and browse entries and their relative order are never touched, and a dropped entry's blob is removed. Worst-case queued image data is 10 × 1 MiB × 4/3 (base64) ≈ 13.3 MiB, which is why the manifest adds `unlimitedStorage` (§6).
-   **Flush**: routed to `${baseUrl}/api/bookmarks/by-url/screenshot?url=${encodeURIComponent(url)}`, `POST`, headers `Authorization: Bearer <token>` and `Content-Type: image/jpeg`, body = the decoded bytes (`atob` → `Uint8Array`); `FetchLike.body` widens to `string | Uint8Array`. Failure semantics: the highlight/browse poison rule (definitive 4xx except 401 → remove blob, drop entry, continue) PLUS an attempt counter: a 5xx increments `attempts` (persisted) and halts the flush like any 5xx; when `attempts` reaches `SCREENSHOT_MAX_ATTEMPTS = 5` the entry is dropped (blob removed) and the flush continues. 401 and network errors halt WITHOUT counting — a revoked token or an offline stretch is not the screenshot's fault. This bounds how long a persistent Storage-side failure can hold bookmark syncs behind it to five retry alarms.
-   **Manifest**: `host_permissions` adds `<all_urls>`, `permissions` adds `unlimitedStorage` (§6 records why).

### 15.4 Extension: opportunistic backfill

Pure helper `extension/src/screenshotBackfill.ts` (`createScreenshotBackfill(deps)`), Chrome glue in `background.ts`.

-   **Gate, checked first**: the m19 browsing-history toggle (`attention` key, `isCaptureEnabled`, §13). Off → the helper returns before looking anything up: zero lookups, captures, or enqueues attributable to backfill. Any storage failure reads as off.
-   **Trigger**: `tabs.onUpdated` with `changeInfo.status === "complete"` on a tab that is `active` (the m15 watcher already filters for exactly this) — no other event triggers a backfill (not `onActivated`, not focus changes: the page must have just finished loading, so what is captured is a loaded page).
-   **Lookup**: the m15 tracked lookup (`GET /api/bookmarks/by-url`, raw URL) already runs for the icon; it is extended to keep the row's `id` and `screenshotUrl !== null` alongside `tracked`. The tracked cache (`trackedCache.ts`) stores `{ tracked, bookmarkId?, hasScreenshot? }` instead of a bare boolean: a lookup stores all three; the optimistic overrides (`onCreated`, popup pings) store `{ tracked }` only, and an entry with `hasScreenshot === undefined` NEVER triggers a backfill (uncertainty means "do nothing", the m15 never-glow rule's sibling). The icon watcher's own logic is unchanged — it reads `tracked` as before. The backfill consults the cache first and performs a lookup only on a miss, so the common case costs no extra request.
-   **Decision**: attempt iff the toggle is on, the URL is http(s), the row is tracked (exists, not archived), `hasScreenshot === false`, and `bookmarkId` is not in the worker's `attempted` set. The id is added to the set THE MOMENT the decision is made — before the settle, before the capture — so a bookmark gets **at most one attempt per worker lifetime** whatever the outcome (a minimized window, a capture rejection, or a page that navigated away all consume the attempt; the next worker may try again). The set is in-memory: a worker restart clears it by design.
-   **Settle**: wait `SCREENSHOT_SETTLE_MS = 2500` (injected `sleep`; 1000 ms until RED-206 — an SPA such as Linear reports `status: "complete"` with an empty shell on screen, and the shorter settle filed 7 KB blanks permanently. Waiting longer costs at most a lost attempt when the user navigates on; the §15.3 byte floor catches what still slips through), then re-verify with `tabs.get(tabId)` that the tab is still `active` and still on the SAME raw URL; otherwise abandon (the attempt is spent). Then the same `captureForUrl` path as 15.3 (string-equal tab match, `captureVisibleTab`, downscale, enqueue behind whatever is queued) and a flush.
-   **Relation to the live path**: after a live save the cache holds `{ tracked: true }` with unknown screenshot state, so no backfill fires for it; once that entry expires (30 s) a later `complete` event on the same page looks the row up again and, if the upload has not landed yet, spends one backfill attempt on it. The server's keep-first makes the second upload a `stored: false` no-op — one wasted capture at most, accepted.

### 15.5 Card UI

Both shelves render a card with `screenshotUrl !== null` the same way; a card without one is unchanged (m21/m22 markup, §6/§9).

-   **Layers**, bottom to top: (1) the screenshot as an `<img>` (`alt=""`, `aria-hidden`, `loading="lazy"`, `decoding="async"`, `draggable=false` so a press on it lifts the CARD under both DnD implementations), `object-fit: cover`, `object-position: 50% 0%` — the top of the page is the recognizable part; (2) a black overlay at opacity `0.45`; (3) the card's existing content — host line, `✎`/`⋮⋮`/`✕` affordances, title — with the title in white and the host line/affordances in a translucent white, all above the overlay. The card gets `position: relative; overflow: hidden` and keeps its m21 border radius. A broken image (`error` event) removes the img and the overlay, restoring the plain card.
-   **Fill**: the image always COVERS the card — `object-fit: cover` on a box that spans the card's whole padding area, so a landscape capture and a portrait one both fill it edge to edge and are cropped rather than fitted. The box is sized by its own insets (site: `absolute inset-0 h-full w-full` on the `<img>` itself; new tab: `.card-shot { position: absolute; inset: 0; width: 100%; height: 100% }`), never by a percentage height resolving through a wrapper.
-   **Hover — the card grows** (also `:focus-within`, so keyboard users see it): the WHOLE card scales to **1.03**, screenshot card or not. The growth belongs to the card, not to the picture: a card that only grew its background would read as a photo inside a frame. On the site it is a `@react-spring/web` `useSpring` (`scale: hovered ? 1.03 : 1`, config `{ mass: 1, tension: 280, friction: 18 }` — under-damped, so it settles with one soft overshoot); on the new tab a CSS `transition: transform 250ms ease-out`. The hovered card's root takes `z-index: 2` (below the dragging `z-10`) so a grown card rides over its neighbours rather than under them. **The transform is never on the dnd-kit sortable root**: on the site the root stays a bare positioning shell carrying `setNodeRef`, the drag listeners and dnd-kit's own `transform`/`transition` (m21), and an inner wrapper carries the border, background, padding, layers and the scale — two transforms on one element would fight. On the new tab the root IS the native drag source, where a transform is fine; `.card.dragging` drops it with no transition so the drag image Chrome snapshots is the card at its true size. During a drag (`isDragging` on the site; the `.dragging` class on the new tab) the hover motion is suppressed.
-   **Hover — the pan pauses**: the image pans between `object-position: 50% 0%` and `50% 100%` at a constant speed of one full sweep per **8 s, linear**. Leaving the card FREEZES the pan where it stands — it never slides back — and the next hover picks it up from there, so a resumed leg takes only its pro-rata share of the 8 s. When the pan reaches an end, the next hover heads for the other one (ping-pong): a card never sticks against an edge. On the site the position is a spring value (`useSpring({ y })` interpolated into `50% <y>%` on an `animated.img`); hover starts it with `config: { duration, easing: linear }` and hover-out calls `stop()`, which leaves the value untouched — `pause()` would too, but it refuses a later `start()` until `resume()`, and each leg needs a fresh target and duration anyway. On the new tab the pan is driven from `main.ts`: `pointerleave`/`focusout`/`dragstart` read the interpolated `object-position` back out of the computed style, pin it inline and set `transition: none`; `pointerenter`/`focusin` set `transition: object-position <remaining>ms linear` and the target end. The bookkeeping is the pure `nextPan({ current, direction, reduced })` in `extension/src/newtab.ts` (with `panPercent` for reading the computed value back), unit-tested.
-   **Overlay**: black at opacity **0.45**. The host line stays at 90% white — against the worst case, a white page, that is ~3.1:1 rather than the ~4.2:1 the 0.55 overlay gave.
-   **Reduced motion**: under `prefers-reduced-motion: reduce` there is NO pan and NO growth — the card stays at scale 1 and the image at its rest position (site: the existing `reduceMotion` prop, `immediate: true` on both springs and `y` pinned to 0; new tab: a `@media (prefers-reduced-motion: reduce)` block zeroing the card's transform and the image's transition, AND the JS gate — `nextPan` returns null, so no inline `object-position` is ever written, since an inline value would outrank the media block). The overlay and white text stay — they are not motion.
-   **New tab snapshot cache (m20)**: `NewTabBookmark` gains `screenshotUrl: string | null`; `asBookmark` reads it as `string | null` (anything else → null), so a snapshot written by an older build, which lacks the field, still parses with no screenshot rather than being discarded, and `writeSnapshot`/`readSnapshot` round-trip it. The site's `ApiBookmark` type gains the same field and the m18 optimistic temp row sets it to `null`.

## 16. Speed dial (m24, RED-244)

A row of round site icons at the top of the new tab page. Each icon is a plain link to a site the user chose. The list is edited on the Options page and reordered on the new tab page.

### 16.1 Storage

-   **Extension-local.** The list lives in `chrome.storage.local` under the `speedDial` key as `{ dials: [{ id, name, url, iconUrl? }] }`, in display order. There is no server table, no API route and no sync: a speed dial is browser furniture, not a bookmark, and it must work on an unpaired extension. It never touches the outbox, the `newtab` snapshot cache or the `bookmarks` table. No manifest change: `storage` and `<all_urls>` are already held.
-   `id` is a `crypto.randomUUID()` string minted at add time. `url` is the parsed `URL.href`. `name` is a display label (tooltip + `alt`). `iconUrl` is the site's touch icon when the metadata fill found one (§16.3); absent otherwise.
-   **Reads are total** (`readSpeedDial`, like `readSnapshot`): a missing or non-object value, or a non-array `dials`, is an empty list; an entry that is not `{id: non-empty string, name: string, url: http(s) URL string}` is skipped; an `iconUrl` that is not an absolute http(s) URL string is dropped from the entry (the entry stays); a repeated `id` keeps the first. It never throws.
-   **Cap: 24 dials.** `readSpeedDial` truncates to the cap; an add past it is refused.
-   All writes are read-modify-write against a fresh read. The WRITERS use a strict read: a rejected `storage.get` fails the write (the caller shows its `couldn't save` state) instead of reading as an empty list — a total read feeding a writer would turn one transient failure into an erased list. The Options page and a new tab can both write; last write wins, and the rules below keep either writer from resurrecting a removed dial.

### 16.2 Adding and removing (Options page)

-   Input handling (`parseDialUrl`, pure): trim; an empty draft is a no-op (no error); a draft without an `http://`/`https://` scheme prefix (case-insensitive) gets `https://` prepended; it must then parse as a URL whose protocol is `http:` or `https:`, which carries no userinfo (`mailto:a@example.com` would otherwise survive the prepend as credentials on `example.com`), and whose hostname contains a `.` or is `localhost`. Anything else → the error `not a valid URL`. The stored URL is `URL.href`.
-   `addDial` refuses a URL whose `href` is already in the list (`already added`) and an add past the cap (`speed dial is full`). Otherwise it appends `{ id, name, url }` with `name` = the hostname minus a leading `www.`, and the row appears at once. The draft clears on success; an error shows under the input in the page's error color (`--err`) and clears on the next keystroke. Enter in the input adds.
-   **Metadata fill** (best effort, after the add has been written): ONE `fetch(url, { credentials: "omit" })` with a 5 s abort (`fetchDialMetadata` → `{ title?, iconUrl? }`); a non-2xx, a non-`text/html` content type, a network failure or a timeout all mean "nothing found". Only the first 512 KiB of the body is READ: the body is streamed and the reader cancelled at the limit, so a huge or endless response costs at most that much memory, and the 5 s abort covers the body read as well as the headers. Extraction is linear-time on hostile input — a `<link>` tag body is bounded at 2 KiB (a longer tag is skipped) and the title is found by index search, not a lazy regex — because the page is untrusted and the work runs on the Options page's main thread. The title comes from the first `<title>` element (`extractTitle`, pure: basic entity decoding — `&amp; &lt; &gt; &quot; &#39; &apos;` and numeric references — whitespace collapsed, trimmed, capped at 80 characters, empty → none). The touch icon comes from the page's `<link>` tags (`extractTouchIcon`, §16.3). The write-back (`fillDialMetadata`) re-reads the list and, for a dial with that `id` that still exists, sets `name` only when it still equals the hostname default and `iconUrl` only when it is absent — a removed dial stays removed, and nothing already filled is overwritten. It never throws. The Options page serializes its writes (add, remove, fill) through one promise chain, so a double-activated Add cannot store a URL twice and a fill cannot overwrite a concurrent add. This is the one place the extension reads a page's content; it is an uncredentialed GET of a URL the user just typed, from the Options page only.
-   `removeDial(id)` writes immediately — there is no save button for this section. An unknown id is a no-op.
-   Empty list → `No sites yet — add one below.`

### 16.3 Icon

-   **The icon is the site's touch icon** (approved 2026-09-19): the large, opaque, square art a site ships for home screens, which fills a circle without upscale blur and without the transparent margins a favicon has.
-   `extractTouchIcon(html, baseUrl)` (pure): scans `<link>` tags whose `rel` token list contains `apple-touch-icon` or `apple-touch-icon-precomposed` (case-insensitive; attribute order and quoting style free). With several, the one with the largest declared `sizes` edge wins (`180x180` → 180; a missing or unparseable `sizes` counts as 0; ties keep the first). The `href` is entity-decoded and resolved against `baseUrl` — the fetch's FINAL `response.url`, so a redirect to `www.` resolves relative hrefs correctly — and must come out absolute http(s); otherwise that tag is skipped. No matching tag → undefined.
-   Render order (`dialIconSources(dial)` → the ordered list of image URLs): the stored `iconUrl` when present, then the touch-icon service `dialIconUrl(url)` = `https://t3.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=<encodeURIComponent(origin)>&size=128`, which resolves a site's touch-icon-grade art by origin and covers sites that ship `/apple-touch-icon.png` without a `<link>` tag, dials whose fill failed, and a stored icon that later 404s. Each image `error` advances to the next source; when the list is exhausted the frame shows the first character of `name`, uppercased (never a broken-image glyph). The service answers an origin it knows nothing about with a generic globe image rather than an error, so in practice the letter appears only when the service itself is unreachable. The anchor carries `aria-label` = `name`, so its accessible name does not depend on which of these rendered. The s2 favicon endpoint the log rows use is NOT a source here: it serves 16–32 px favicons.
-   A stored `iconUrl` is chosen by the site and may point at any http(s) host; it is only ever an `<img src>`, requested with `referrerpolicy="no-referrer"`. It is still an ordinary image request on each new tab (subject to HTTP caching) to a host the dialled site picked — accepted: the user dials that site by choice.
-   The image is `object-fit: cover` with rounded corners, PADDED inside a circular, 1 px-bordered frame so the circle never crops the art (approved 2026-09-20): a 48 px frame with 7 px padding (a 32 px icon) on the new tab page, 30 px with 4 px in the Options list. The padding plus the corner radius keep the icon's corners inside the circle.

### 16.4 New tab row

-   A `SPEED DIAL` section between the search box and the PINNED shelf, same section-label style; hidden entirely while the list is empty. The dials are spaced evenly across the page width: a grid of equal `auto-fit` columns with each dial centred in its column, so a row that wraps lines up under the one above. Each dial is an `<a href>` (same-tab navigation, like a shelf card) with `title` = `name`; hover scales it to 1.06 and tints the border with the accent, 250 ms ease-out; no scale under `prefers-reduced-motion`.
-   Painted from the storage read alone, at the top of `init` — before the pairing check and before any network work. It is shown in EVERY page state, unpaired and `401` included, and a search leaves it in place.
-   The page listens to `storage.onChanged` for the `speedDial` key and repaints, so an Options edit shows up in an already-open new tab. A repaint that arrives mid-drag is held until `dragend` (rebuilding the row would cancel the native drag), exactly like the shelf's held paint.
-   **Reordering** follows the m21 shelf rules with a storage write in place of the PUT: native HTML5 DnD; the `<img>` is `draggable=false`; `dragstart` sets `effectAllowed = 'move'` and a `text/plain` payload of the dial **id** — never the URL; `dragenter`/`dragover` on another dial moves the EXISTING nodes through `moveItem` (`src/pinOrder.ts`); `drop` on the row commits; `dragend` without a commit reverts. The document-level `dragover`/`drop` guard covers a dial drag as well as a card drag — a drop outside the row must never navigate the tab. A dial drag and a card drag are separate gestures: a dial dragged over the shelf (or a card over the dial row) does nothing.
-   Commit = ONE `reorderSpeedDial(storage, ids)` write, lenient like `reorderPinned` (§8): it re-reads the list, places the listed ids first in list order, drops ids that no longer exist (a dial removed in Options mid-drag is not resurrected), ignores repeated ids after the first, and appends dials missing from the list in their stored order. An unchanged order writes nothing. A rejected storage read or write repaints the row from storage and shows `couldn't save order` in the meta line; the mark clears on the next successful dial reorder or the next repaint from a storage change. The page's own write echoes back through `storage.onChanged`; an echo whose list equals what is on screen (ids, names, icons, order) paints nothing, so a commit never rebuilds the row it just arranged.

### 16.5 Code layout and tests

-   Pure logic in `extension/src/speedDial.ts` with storage, fetch and the id minter injected — no Chrome imports (extension/AGENTS.md). Chrome/DOM wiring only in `entrypoints/options/main.ts` and `entrypoints/newtab/main.ts`. Both pages reuse their existing `:root` tokens, so dark mode follows.
-   Vitest covers: `parseDialUrl` (scheme prepend, case-insensitive scheme, non-http(s) rejected, userinfo rejected — `mailto:` included — dotless host rejected, `localhost` accepted, empty → no-op, `href` canonical form); `readSpeedDial` totality (absent, corrupt, bad entries skipped, duplicate ids, cap); `addDial` (append order, hostname default with `www.` stripped, duplicate, cap, minted id); `removeDial` (unknown id no-op); `reorderSpeedDial` (listed first, unknown dropped, repeats ignored, unlisted appended in stored order, unchanged order → no write); `extractTitle` (entities, whitespace, attributes on the tag, cap, absent/empty → undefined, only the first 512 KiB considered); `extractTouchIcon` (both rel values, rel token lists and case, largest `sizes` wins, missing `sizes` = 0, relative href resolved against the final URL, entity-decoded href, non-http(s) href skipped, none → undefined); `fetchDialMetadata` (`credentials: "omit"`, resolves against `response.url`, non-2xx / non-HTML / network failure / abort → empty result, never throws); `fillDialMetadata` (name filled only while it is still the hostname default, `iconUrl` filled only when absent, a removed dial is not resurrected); `readSpeedDial` dropping a bad `iconUrl` but keeping the entry; `dialIconUrl` (origin encoded, exact URL form) and `dialIconSources` ordering (incl. a stored icon equal to the service URL listed once); the strict read (a rejected `get` fails `addDial`/`removeDial`/`reorderSpeedDial` without writing; `fillDialMetadata` returns false without writing); the bounded body read (reader cancelled at 512 KiB, abort during the body → empty result); linear-time extraction (512 KiB of an unclosed `<link`, of one long attribute-less word run, and of unclosed `<title>` each finish well under a second); `sameDials` equality used for the echo skip.

## 17. Page snapshots (m25, RED-407)

A snapshot is a user-initiated capture of one page: clean markdown extracted IN the page by a site adapter (generic fallback for unknown sites), a full top-to-bottom screenshot, the page metadata, the raw HTML, and the adapter's structured output. Snapshots attach to the page's bookmark; a bookmark can have many (an archive over time). The markdown is the primary export, copied and pasted into LLM prompts, so it must be text-only and keep thread structure unambiguous. Decisions fixed by the user on 2026-10-01: a snapshot is a live capture (it creates or bumps the bookmark); the read-aloud pipeline (§10) is not involved; m25 runs a lighter process (no separate review pass; tests only where §17.10 lists them). Replaces the canceled standalone Spatula project.

### 17.1 Principles

-   **Explicit user action only.** The only trigger is the popup's `Snapshot` button. Nothing snapshots automatically, on save, or in the background.
-   **Page reads are scoped to that action.** The extension injects a script and reads the DOM ONLY in the active tab, ONLY after the click (§6 amended). Adapters may make same-origin requests with the user's session (e.g. reddit's `.json` endpoints) — that is the point of extracting in the browser rather than with Firecrawl, which sees the logged-out page.
-   **No outbox.** A snapshot is interactive: the service worker runs it so closing the popup does not cancel it, the popup shows progress and errors, and a failure is retried by clicking again. One snapshot in flight at a time.
-   Snapshots are immutable once complete and hard-deletable (like highlights; the soft-delete rule is bookmark-scoped).

### 17.2 Data model

```sql
create table smultron.snapshots (
  id              bigint generated always as identity primary key,
  user_id         uuid not null references auth.users(id),   -- FK via hand-written migration (0001 / browse_events pattern)
  bookmark_id     bigint not null references smultron.bookmarks(id),
  url             text not null,          -- raw tab URL at capture
  title           text not null,          -- the adapter's title
  adapter_id      text not null,          -- 'reddit-post' | 'generic' | ...
  adapter_version text not null,
  markdown        text not null,          -- the export
  metadata        jsonb not null,         -- PageMetadata (§17.5)
  assets          jsonb not null,         -- SnapshotAsset[] (§17.4)
  status          text not null default 'uploading',  -- 'uploading' | 'complete'
  captured_at     timestamptz not null,   -- client clock at capture
  created_at      timestamptz not null default now()
);
```

-   Indexes: btree `(user_id, bookmark_id, captured_at desc)` (a bookmark's snapshots), btree `(user_id, created_at desc, id desc)` (recent list). RLS enabled, no policies (§3).
-   Migration `0015_snapshots` via `pnpm db:generate --name snapshots`; the `auth.users` FK follows the browse_events pattern.
-   `status` is plain text like `articles.status`. A row stays `uploading` if the extension never completes it; the UI shows it as incomplete. No cleanup job.

### 17.3 Storage

-   A **PRIVATE** Supabase Storage bucket, name from `SNAPSHOT_BUCKET` (optional; default `page-snapshots`), created by the generalized `ensureBucket` with `public: false`, `allowed_mime_types: ["image/webp", "image/jpeg", "text/html", "application/json"]`, `file_size_limit: 52428800` (50 MiB). Private, unlike the §15 screenshot bucket, because a snapshot can hold logged-in content.
-   Object path: `<userId>/<snapshotId>/<name>`, names `screenshot-<idx>.webp` (`.jpg` for JPEG), `page.html`, `data.json`. Server-assigned; the client never chooses a path.
-   **Uploads go from the extension straight to Storage** through signed upload URLs (`POST /storage/v1/object/upload/sign/<bucket>/<path>` with the service-role key, server-side; the extension `PUT`s the bytes to the returned URL). Reason: Vercel rejects request bodies over 4.5 MB, and tall screenshots and HTML exceed that. The service-role key never leaves the server.
-   Reads use signed URLs (6 h TTL, like audio) minted per API response. The signing helper is generalized to take a bucket.
-   Delete removes the objects best-effort, then the row. A Storage failure does not block the row delete.

### 17.4 Assets

```ts
type SnapshotAsset = {
  kind: "screenshot" | "html" | "data";
  idx: number;        // screenshot tile order, top to bottom, from 0; 0 for html/data
  path: string;       // server-assigned object path (§17.3)
  mime: string;       // image/webp | image/jpeg | text/html | application/json
  byteSize: number;
  width?: number;     // screenshots only, image pixels
  height?: number;
};
```

-   `screenshot`: tiles at most 8000 px tall each (GPU texture limits on long pages), WebP quality 80. Zero tiles is allowed (capture failed; §17.7).
-   `html`: `document.documentElement.outerHTML` at extraction time, UTF-8.
-   `data`: the adapter's structured output as JSON (e.g. the normalized reddit tree). Omitted when the adapter returns none.
-   At most 64 assets per snapshot.

### 17.5 Extension: adapters

Pure code in `extension/src/adapters/` — DOM APIs only, no Chrome APIs (extension/AGENTS.md), so it runs in the injected script and in Vitest (jsdom/linkedom).

```ts
type AdapterContext = { document: Document; url: URL; fetch: typeof fetch };  // fetch = the page's, same-origin with the user's session
type AdapterOutput = { title: string; markdown: string; data?: unknown };
type Adapter = {
  id: string;           // stable kebab-case; stored on every snapshot; the enable/disable key
  name: string;         // shown in Options
  description: string;
  version: string;      // bump when the output format changes
  matches(url: URL): boolean;
  extract(ctx: AdapterContext): Promise<AdapterOutput>;
};
type ScrapeResult = AdapterOutput & { adapterId: string; adapterVersion: string };
```

-   `index.ts`: `siteAdapters` (priority order), `genericAdapter`, `allAdapters`, `findAdapter(url, disabledIds)`, `runAdapter(ctx, disabledIds)`. The first enabled site adapter whose `matches` is true runs; otherwise the generic adapter. A site adapter that throws falls back to the generic adapter, with `data: { fallbackFrom, error }`.
-   **Enable/disable**: Options lists `allAdapters` with a checkbox each; the generic adapter is always on. Stored as `disabledAdapters: string[]` in `chrome.storage.sync` (missing = all enabled, so a new adapter ships enabled).
-   `metadata.ts`: `collectMetadata(document): PageMetadata` —

```ts
type PageMetadata = {
  url: string; canonicalUrl?: string; title: string; description?: string; lang?: string;
  siteName?: string; author?: string; publishedAt?: string; modifiedAt?: string; favicon?: string;
  meta: Array<{ name?: string; property?: string; httpEquiv?: string; charset?: string; content?: string }>;
  openGraph: Record<string, string | string[]>;  // og:* without the prefix; repeats become arrays
  twitter: Record<string, string>;               // twitter:* without the prefix
  jsonLd: unknown[];                             // parsed blocks; unparseable blocks skipped
  links: Array<{ rel: string; href: string; type?: string; hreflang?: string; title?: string }>;
  viewport: { width: number; height: number; devicePixelRatio: number };
  scrollHeight: number; userAgent: string; capturedAt: string;  // ISO
};
```

-   **Generic adapter** (`generic/`): Mozilla Readability on a cloned document, then Turndown + GFM tables. Output: `# <title>`, a header line (URL, byline, site, published date), a blank line, the article markdown. Images become `![alt](absolute-src)`; no data URIs. If Readability finds nothing, cleaned `body.innerText`.
-   Dependencies: `@mozilla/readability`, `turndown`, `turndown-plugin-gfm` in `extension/`.

### 17.6 Reddit adapter

`id: "reddit-post"`. Matches `reddit.com` hosts (`www.`, `old.`, `new.`, bare) with paths `/r/<sub>/comments/<id>/…`.

-   **Source**: `<origin><permalink>.json?limit=500&raw_json=1` (the page's own origin, so old reddit works; a `sort` param on the page URL is passed through). Expand `kind: "more"` stubs with `/api/morechildren.json?api_type=json&link_id=t3_<id>&children=<ids>&raw_json=1&limit_children=false` in batches of ≤ 100, inserting results by `parent_id`. A "continue this thread" stub (`more` with id `_` / count 0) fetches the parent comment's permalink `.json`. Caps: 2000 comments and 150 requests (raised from 50 on 2026-10-01: reddit returns ~20 comments per morechildren call, so 50 requests ended large threads well short of 2000 comments); hitting a cap adds a truncation note to the markdown.
-   **Fallback**: if the JSON fetch fails, read the rendered DOM (`shreddit-post`, `shreddit-comment` with `author`, `depth`, `score`, `thingid`, `parentid`, `permalink`). No expansion.
-   **Format**:

```
# <post title>

r/<sub> · u/<author> · <score> points · <ISO date> · <N> comments · flair: <flair>
<permalink>

<selftext markdown | link URL | gallery image URLs | "crosspost of <source permalink>">

---

## Comments

**[1]** u/alice · 120 points · 2026-09-30
Top-level comment text.

> **[1.1]** u/bob · 40 points · 2026-09-30
> Reply text.
>
> > **[1.1.1]** u/alice (OP) · 12 points · 2026-09-30 · edited
> > Reply to the reply.
> > Second line of the same comment.

**[2]** [deleted] · 3 points · 2026-09-30
[removed]
```

-   Each comment has a hierarchical path label (`[1.2.3]`) so the tree survives a paste that loses indentation. Nesting is blockquote depth, with EVERY line of a multi-line body prefixed, so the markdown also renders correctly. Markers: `(OP)`, `[deleted]`/`[removed]`, `(mod)`/`(admin)` for distinguished, `stickied`, `edited`. Sibling order is reddit's order for the requested sort.
-   `data`: the normalized post and comment tree as JSON.

### 17.7 Extension: capture flow

-   **Permissions** added: `scripting` (no new install warning — `<all_urls>` is already held) and `debugger` (adds the "access the page debugger backend" warning; Chrome disables the extension on update until the user re-approves, and shows a "started debugging this browser" bar while a capture runs).
-   **Popup**: a `Snapshot` button, enabled on http(s) tabs. Click → message to the service worker with the tab id. The popup renders the in-flight state from `chrome.storage.session` key `snapshotState` (`{ tabId, url, step, error?, snapshotId?, screenshotFailed? }`) on open and on `storage.onChanged`. Steps shown in plain words: reading the page, capturing the screenshot, uploading, done. Done shows `Copy markdown` (primary; the markdown is kept in the worker's session state until the next snapshot) and `Open` (`${APP_URL}/snapshots/<id>`). Below it, the five most recent snapshots (`GET /api/snapshots?limit=5`), each with `Copy` (fetches `GET /api/snapshots/:id`) and `Open`.
-   **Service worker**, in order:
    1. `chrome.scripting.executeScript` of the WXT unlisted script `snapshot` into the tab's top frame. It runs `runAdapter({ document, url: new URL(location.href), fetch }, disabledAdapters)` and `collectMetadata(document)`, and reads `outerHTML`; it returns `{ result, metadata, html }`.
    2. Full-page screenshot over CDP: `chrome.debugger.attach` (protocol 1.3), `Page.getLayoutMetrics` for the content size, then `Page.captureScreenshot({ format: "webp", quality: 80, captureBeyondViewport: true, clip: { x: 0, y, width, height: ≤8000, scale: 1 } })` per tile; `detach` in `finally`. A failure here does not fail the snapshot: it continues with zero tiles and sets `screenshotFailed`.
    3. `POST /api/snapshots` with the manifest (§17.8) → `{ snapshot, uploads }`.
    4. `PUT` each asset's bytes to its `uploadUrl` with its mime type (up to 3 concurrent).
    5. `POST /api/snapshots/:id/complete`.
-   A 401 surfaces as "not paired" with a link to Options, like the rest of the popup.

### 17.8 API

All inputs Zod-validated, unknown fields rejected (`metadata` is validated as a JSON object ≤ 512 KB serialized, not field by field).

-   `POST /api/snapshots` — token auth. Body:

```ts
{
  url: string;               // raw tab URL, ≤ 2048, http(s)
  title: string;             // ≤ 1000
  faviconUrl?: string;       // the tab's favIconUrl, raw (validated server-side like RED-205)
  adapterId: string; adapterVersion: string;
  markdown: string;          // ≤ 1,000,000 chars
  metadata: PageMetadata;
  capturedAt: string;        // ISO 8601
  assets: Array<{ kind: "screenshot" | "html" | "data"; idx: number; mime: string; byteSize: number; width?: number; height?: number }>;  // ≤ 64
}
```

    In one transaction: (1) the bookmark upsert as a **live capture** on `(user_id, url_normalized)` — insert with `created_at = updated_at = now()`, `title` from the body, no tags, no `chrome_id`, validated `favicon_url`; on conflict `updated_at = now()`, `archived_at = null`, `favicon_url = coalesce(bookmarks.favicon_url, excluded.favicon_url)`, and nothing else (title, tags, url, pins, note, screenshot untouched); (2) insert the snapshot with `status = 'uploading'` and server-assigned asset paths. Then mint one signed upload URL per asset. Returns `201 { snapshot: SnapshotSummary, uploads: Array<{ kind, idx, path, uploadUrl }> }`. Storage unconfigured or signing failed → `503`.
-   `POST /api/snapshots/:id/complete` — token auth. Lists the snapshot's Storage prefix; if every asset path is present, sets `status = 'complete'` and returns `200 { snapshot }`; otherwise `409 { error: "missing_assets", missing: string[] }`. Idempotent on a complete row. `404` for an unknown or another user's id.
-   `GET /api/snapshots?bookmarkId=&limit=&cursor=` — session or token (`authenticateRequest`). Summaries, `created_at desc, id desc`, keyset cursor like the feed's; `limit` default 20, max 100. `bookmarkId` filters to one bookmark.
-   `GET /api/snapshots/:id` — session or token. The full snapshot: summary fields + `markdown`, `metadata`, and `assets` each with a signed read `url` and `expiresAt`. `404` for an unknown or another user's id.
-   `DELETE /api/snapshots/:id` — session auth. Hard delete per §17.3. `204`; `404` when not found/not owned.
-   `GET /api/bookmarks` rows gain `snapshotCount: number` (a correlated count; personal scale, no new index beyond §17.2).
-   Recorded from implementation (RED-409): the `auth.users` FK is its own hand-written migration `0016_snapshots-auth-fk`, after the generated `0015_snapshots`, as `0010`/`0011` did for browse_events. `snapshotCount` sits in the shared bookmark column set, so every serialized bookmark row carries it. `GET /api/snapshots` returns `{ snapshots: SnapshotSummary[], nextCursor: string | null }`. `POST /api/snapshots` ensures the bucket BEFORE the transaction (an unconfigured Storage writes nothing); if signing fails after the commit, the new snapshot row is deleted again (the bookmark bump stands) and the route answers `503`. Upload URLs are minted without `x-upsert`: each path is written once. U+0000 is stripped from `title`, `markdown` and every `metadata` string (Postgres rejects it). In `GET /api/snapshots/:id` an asset that cannot be signed (its object is missing, or Storage is unreachable) carries `url: null, expiresAt: null`; the markdown is still returned. `POST /api/snapshots/:id/complete` maps a listing failure to `503` (retryable) or `502`.

```ts
type SnapshotSummary = {
  id: number; bookmarkId: number; url: string; title: string;
  adapterId: string; adapterVersion: string; status: "uploading" | "complete";
  capturedAt: string; createdAt: string;
  markdownChars: number; screenshotCount: number;
};
```

### 17.9 UI (site)

-   **Feed row**: a snapshot-count pill beside the `✱ N` highlight pill when `snapshotCount > 0`.
-   **Expanded panel**: a `SNAPSHOTS` section (mounted only for the open row, like read-aloud): one line per snapshot — captured time, adapter name, size in characters, an `incomplete` mark for `uploading` rows — with `Copy markdown` and `Open`.
-   **`/snapshots/:id`** (session-authed page): title, URL link-out, captured time, adapter; `Copy markdown` as the primary button; the markdown in a wrapping monospace block; the screenshot tiles stacked vertically at full width, lazy-loaded; metadata as a collapsible key/value list plus raw JSON; `Download HTML`; `Delete` (returns to the feed).
-   Copy is `navigator.clipboard.writeText` with a brief "Copied" confirmation.
-   Recorded from implementation (RED-410): the pill reads `▣ N`. The SNAPSHOTS section mounts only when the row's `snapshotCount > 0` (snapshots come from the extension alone, so an empty section is noise) and refetches when the count changes; its `Copy markdown` fetches `GET /api/snapshots/:id` on click, and `Open` opens the page in a new tab so the feed keeps its state. The page fetches once (no revalidation: every response re-signs the asset URLs, which would reload the tiles). `Download HTML` is the signed URL plus Supabase's `download` query parameter, since a cross-origin `<a download>` is ignored. `Delete` takes two clicks (the first arms it for 4 s): a snapshot of a page that has since changed cannot be re-taken. A tile whose URL could not be signed shows a placeholder line.

### 17.10 Tests (lighter process)

Vitest only for: the reddit renderer (path labels, blockquote nesting, multi-line bodies at depth, OP/deleted/removed/distinguished/edited markers, truncation note — from fixture JSON, no network); `runAdapter` selection, disabled ids, and generic fallback on a throwing site adapter; and `POST /api/snapshots`'s bookmark upsert on PGlite with the real migrations (insert, bump + unarchive, favicon fill-when-null, title/tags/pins untouched on conflict, user scoping). Everything else is verified by hand.
