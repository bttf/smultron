// Drizzle schema for the `smultron` Postgres schema.
// See docs/SPEC.md §3 (Data model) — this file must match it exactly.
//
// `auth.users` is NOT modeled here (drizzle-kit would try to CREATE it).
// user_id columns below are plain uuid; the real foreign keys to
// auth.users(id), plus the pg_trgm extension + trgm indexes, are added by
// the hand-written migration 0001 (see web/drizzle/0001_trgm-fk.sql).
import { sql } from "drizzle-orm";
import {
	bigint,
	check,
	index,
	integer,
	jsonb,
	pgSchema,
	text,
	timestamp,
	unique,
	uuid,
} from "drizzle-orm/pg-core";

export const smultron = pgSchema("smultron");

export const bookmarks = smultron
	.table(
		"bookmarks",
		{
			id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
			userId: uuid("user_id").notNull(),
			// Original URL as sent by Chrome.
			url: text().notNull(),
			// Dedupe key, computed server-side (see normalizeUrl.ts).
			urlNormalized: text("url_normalized").notNull(),
			title: text().notNull().default(""),
			// Absolute URL of the page's favicon, populated by the Firecrawl
			// metadata fetch that follows a web add (m17, SPEC §5). null = never
			// resolved; the UI falls back to Google's s2 service by hostname.
			// Enrichment is NOT a live capture — writing it never bumps
			// updated_at (Hard rule #1).
			faviconUrl: text("favicon_url"),
			// Chrome's bookmark node id (latest seen).
			chromeId: text("chrome_id"),
			// First element = Chrome folder path at insert.
			tags: text().array().notNull().default([]),
			// User note (m10): one per bookmark; null = none. Site-owned
			// annotation — editing it NEVER bumps updated_at (Hard rule #1).
			note: text(),
			// First save (Chrome dateAdded when available).
			createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
			// Recency; feed sort key.
			updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
			// null = live; soft delete.
			archivedAt: timestamp("archived_at", { withTimezone: true }),
			// Pinned to the feed's quick-access shelf (m13); null = not pinned.
			// WHEN the row was pinned — since m21 no longer the shelf's order
			// key (pin_position is). A site edit — setting/clearing it NEVER
			// bumps updated_at (Hard rule #1) — and mutually exclusive with
			// archived_at: archiving unpins, pinning unarchives.
			pinnedAt: timestamp("pinned_at", { withTimezone: true }),
			// m21: the row's slot on the hand-arranged shelf, 0 = first; null
			// iff not pinned (the CHECK below makes that an invariant). A new
			// pin lands at max+1 (the end); `PUT /api/bookmarks/pinned`
			// re-densifies every slot to 0..n-1. Writing it NEVER bumps
			// updated_at (Hard rule #1) and never touches pinned_at.
			pinPosition: integer("pin_position"),
			// m23 (SPEC §15): object path of the page screenshot inside the
			// PUBLIC screenshot bucket (`<userId>/<bookmarkId>/<hex>.jpg`);
			// null = none captured yet. Written ONCE, keep-first
			// (`setScreenshotIfMissing`) — never overwritten, and writing it
			// NEVER bumps updated_at (Hard rule #1). Never serialized: routes
			// return the derived public URL (`screenshotUrl`) instead.
			screenshotPath: text("screenshot_path"),
		},
		(table) => [
			unique().on(table.userId, table.urlNormalized),
			// FTS over title + url_normalized + note. MUST stay identical to
			// the tsvector expression in lib/bookmarks.ts so the index is used.
			index("bookmarks_fts_idx").using(
				"gin",
				sql`to_tsvector('simple', ${table.title} || ' ' || ${table.urlNormalized} || ' ' || coalesce(${table.note}, ''))`,
			),
			// Feed: live bookmarks ordered by recency, per user.
			index("bookmarks_feed_idx")
				.on(table.userId, table.updatedAt.desc())
				.where(sql`${table.archivedAt} is null`),
			// Pinned shelf: a user's pinned rows in their hand-arranged order
			// (m21 — was `(user_id, pinned_at desc)` in m13). Deliberately NOT
			// unique: a reorder rewrites every slot in one statement and would
			// trip a non-deferrable unique index on the transient duplicates a
			// permutation passes through (SPEC §3).
			index("bookmarks_pinned_idx")
				.on(table.userId, table.pinPosition)
				.where(sql`${table.pinnedAt} is not null`),
			// m21: a pinned row always has a slot; an unpinned one never does.
			check(
				"bookmarks_pin_position_check",
				sql`(${table.pinnedAt} is null) = (${table.pinPosition} is null)`,
			),
		],
	)
	.enableRLS();

export const apiTokens = smultron
	.table("api_tokens", {
		// A user may hold several tokens, one per browser/machine (SPEC §7).
		id: bigint("id", { mode: "number" })
			.primaryKey()
			.generatedAlwaysAsIdentity(),
		userId: uuid("user_id").notNull(),
		// Optional user-supplied label; null = unnamed.
		name: text("name"),
		// sha256 of the token; raw token never stored. UNIQUE: the auth lookup key.
		tokenHash: text("token_hash").notNull().unique(),
		// Set on THIS token's first /api/hello.
		pairedAt: timestamp("paired_at", { withTimezone: true }),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.default(sql`now()`),
	})
	.enableRLS();

/**
 * Article pipeline status (SPEC §10). Terminal states are `ready` and
 * `failed`; everything else means a run is (or was) in flight.
 */
export const ARTICLE_STATUSES = [
	"queued",
	"scraping",
	"cleaning",
	"summarizing",
	"ready",
	"failed",
] as const;

export type ArticleStatus = (typeof ARTICLE_STATUSES)[number];

// Stored as plain `text` rather than a pg enum: the status set is expected to
// evolve, and a text column keeps that a code change instead of a migration
// with an ALTER TYPE. The TS union above is the authority.
export const articles = smultron
	.table(
		"articles",
		{
			id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
			userId: uuid("user_id").notNull(),
			// One article per bookmark (unique below) — re-scraping overwrites.
			bookmarkId: bigint("bookmark_id", { mode: "number" })
				.notNull()
				.references(() => bookmarks.id),
			status: text().notNull().default("queued"),
			// Human-readable failure reason; set only alongside status='failed'.
			error: text(),
			// Firecrawl's resolved sourceURL (may differ from the bookmark's
			// after redirects) and the article title it extracted.
			sourceUrl: text("source_url"),
			title: text(),
			// Raw Firecrawl markdown. Kept so a re-run can resume at the clean
			// pass without paying for another scrape (SPEC §10 resume rules).
			rawMarkdown: text("raw_markdown"),
			// Cleaned spoken prose — the read-aloud text and the summary's input.
			transcript: text(),
			// LLM-generated spoken summary of the transcript.
			summary: text(),
			// Word count of `transcript`; null until the clean pass completes.
			wordCount: integer("word_count"),
			createdAt: timestamp("created_at", { withTimezone: true })
				.notNull()
				.default(sql`now()`),
			// The ARTICLE's own progress clock — used for stale-run detection
			// (SPEC §10). Entirely separate from bookmarks.updated_at, which the
			// article pipeline must never touch (Hard rule #1).
			updatedAt: timestamp("updated_at", { withTimezone: true })
				.notNull()
				.default(sql`now()`),
		},
		(table) => [
			unique().on(table.bookmarkId),
			// Resolving a bookmark's article, ownership-scoped.
			index("articles_user_id_bookmark_id_idx").on(
				table.userId,
				table.bookmarkId,
			),
		],
	)
	.enableRLS();

// Synthesized audio for one article, per (kind, voice). Rows are a CACHE over
// Supabase Storage: `storage_path` points at the object, and the row exists
// only once the upload succeeded.
export const articleAudio = smultron
	.table(
		"article_audio",
		{
			id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
			userId: uuid("user_id").notNull(),
			articleId: bigint("article_id", { mode: "number" })
				.notNull()
				.references(() => articles.id),
			// 'summary' | 'transcript' — which text was spoken.
			kind: text().notNull(),
			// OpenAI voice id the audio was rendered with; part of the cache key
			// so changing the voice re-synthesizes instead of serving the old one.
			voice: text().notNull(),
			// Object path WITHIN the audio bucket (bucket name is env config).
			storagePath: text("storage_path").notNull(),
			byteSize: integer("byte_size").notNull(),
			// Characters spoken and how many TTS requests it took (the OpenAI
			// speech endpoint caps input at 4096 chars — see lib/tts.ts).
			charCount: integer("char_count").notNull(),
			segmentCount: integer("segment_count").notNull(),
			createdAt: timestamp("created_at", { withTimezone: true })
				.notNull()
				.default(sql`now()`),
		},
		(table) => [unique().on(table.articleId, table.kind, table.voice)],
	)
	.enableRLS();

/**
 * Browse-event kinds (m19, SPEC §13). The extension captures `nav`,
 * `tab_activated`, `capture_start` and `capture_stop`; `window_focus`,
 * `window_blur` and `idle` are no longer captured (2026-09-27) but stay
 * accepted and stored, because existing rows and batches queued by older
 * builds carry them. Stored as plain `text`, not a pg enum, for the same
 * reason as ARTICLE_STATUSES: the set is expected to evolve and a text
 * column keeps that a code change instead of an ALTER TYPE migration. This
 * TS union is the authority (the API's Zod enum is built from it).
 */
export const BROWSE_EVENT_KINDS = [
	"nav",
	"tab_activated",
	"window_focus",
	"window_blur",
	"idle",
	"capture_start",
	"capture_stop",
] as const;

export type BrowseEventKind = (typeof BROWSE_EVENT_KINDS)[number];

/** `idle` events only (SPEC §13). */
export const IDLE_STATES = ["active", "idle", "locked"] as const;

export type IdleState = (typeof IDLE_STATES)[number];

// Browsing-history capture (m19, SPEC §13). APPEND-ONLY: rows are never
// updated or deleted. COMPLETELY separate from bookmarks — nothing here
// references or touches the bookmarks table, which is why no part of this
// feature can bump `bookmarks.updated_at` (Hard rule #1).
export const browseEvents = smultron
	.table(
		"browse_events",
		{
			id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
			userId: uuid("user_id").notNull(),
			// Extension-minted uuid; the idempotency key that makes at-least-once
			// outbox delivery safe (unique with user_id below, DO NOTHING insert).
			clientEventId: text("client_event_id").notNull(),
			// Capture-session uuid (SPEC §13): groups the events of one capture
			// session; a boot_id change marks a gap the capture could not see.
			bootId: text("boot_id").notNull(),
			// One of BROWSE_EVENT_KINDS.
			kind: text().notNull(),
			// Client clock at capture — the timeline key.
			occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
			// Raw URL as captured (kind-dependent, SPEC §13); null when the kind
			// carries none or the tab lookup failed.
			url: text(),
			// Server-derived (SPEC §4, single implementation); null when url is null.
			urlNormalized: text("url_normalized"),
			// Tab title where known (never on `nav` — at commit time the tab still
			// holds the previous page's title).
			title: text(),
			tabId: integer("tab_id"),
			windowId: integer("window_id"),
			// One of IDLE_STATES; only for kind='idle'.
			idleState: text("idle_state"),
			// nav only: `[transitionType, ...qualifiers].join("|")`.
			transition: text(),
			// nav only: webNavigation documentLifecycle verbatim when present
			// ('prerender' commits are recorded + flagged, filtered retroactively).
			documentLifecycle: text("document_lifecycle"),
			// Server receipt time — kept alongside occurred_at for clock-skew
			// diagnosis.
			createdAt: timestamp("created_at", { withTimezone: true })
				.notNull()
				.default(sql`now()`),
		},
		(table) => [
			// Idempotent batch inserts: a redelivered batch conflicts here and
			// DOes NOTHING.
			unique().on(table.userId, table.clientEventId),
			// The log view's keyset (occurred_at desc, id desc) + retroactive
			// per-user timeline scans.
			index("browse_events_user_id_occurred_at_idx").on(
				table.userId,
				table.occurredAt.desc(),
				table.id.desc(),
			),
		],
	)
	.enableRLS();

export const highlights = smultron
	.table(
		"highlights",
		{
			id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
			userId: uuid("user_id").notNull(),
			bookmarkId: bigint("bookmark_id", { mode: "number" })
				.notNull()
				.references(() => bookmarks.id),
			// Immutable snippet; no edit support.
			text: text().notNull(),
			createdAt: timestamp("created_at", { withTimezone: true })
				.notNull()
				.default(sql`now()`),
		},
		(table) => [
			// Fetching a bookmark's highlights in order.
			index("highlights_bookmark_id_created_at_idx").on(
				table.bookmarkId,
				table.createdAt,
			),
		],
	)
	.enableRLS();

/**
 * Snapshot status (m25, SPEC §17.2). A row is created `uploading` by
 * `POST /api/snapshots` and flips to `complete` once every asset object is
 * present in Storage (`POST /api/snapshots/:id/complete`). A row the
 * extension never completes stays `uploading`; there is no cleanup job.
 * Plain `text`, like ARTICLE_STATUSES; this TS union is the authority.
 */
export const SNAPSHOT_STATUSES = ["uploading", "complete"] as const;

export type SnapshotStatus = (typeof SNAPSHOT_STATUSES)[number];

// Page snapshots (m25, SPEC §17). A user-initiated capture of one page:
// adapter markdown, page metadata, and asset objects (screenshot tiles, raw
// HTML, adapter JSON) in the PRIVATE snapshot bucket. Many per bookmark.
// Immutable once complete; hard-deletable (the soft-delete rule is
// bookmark-scoped). Creating one is a live capture of its bookmark (Hard
// rule #1) — the bump happens on the bookmarks row, not here. The user_id
// FK to auth.users rides the hand-written 0016_snapshots-auth-fk migration.
export const snapshots = smultron
	.table(
		"snapshots",
		{
			id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
			userId: uuid("user_id").notNull(),
			bookmarkId: bigint("bookmark_id", { mode: "number" })
				.notNull()
				.references(() => bookmarks.id),
			// Raw tab URL at capture.
			url: text().notNull(),
			// The adapter's title.
			title: text().notNull(),
			// 'reddit-post' | 'generic' | ... (SPEC §17.5).
			adapterId: text("adapter_id").notNull(),
			adapterVersion: text("adapter_version").notNull(),
			// The export: text-only markdown, pasted into LLM prompts.
			markdown: text().notNull(),
			// PageMetadata (SPEC §17.5).
			metadata: jsonb().notNull(),
			// SnapshotAsset[] (SPEC §17.4), paths server-assigned.
			assets: jsonb().notNull(),
			// One of SNAPSHOT_STATUSES.
			status: text().notNull().default("uploading"),
			// Client clock at capture.
			capturedAt: timestamp("captured_at", { withTimezone: true }).notNull(),
			createdAt: timestamp("created_at", { withTimezone: true })
				.notNull()
				.default(sql`now()`),
		},
		(table) => [
			// A bookmark's snapshots, newest capture first.
			index("snapshots_user_id_bookmark_id_captured_at_idx").on(
				table.userId,
				table.bookmarkId,
				table.capturedAt.desc(),
			),
			// The recent list's keyset (created_at desc, id desc).
			index("snapshots_user_id_created_at_idx").on(
				table.userId,
				table.createdAt.desc(),
				table.id.desc(),
			),
		],
	)
	.enableRLS();
