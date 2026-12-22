// Extension pairing token lifecycle — SPEC §7 (Extension pairing).
//
// The raw token is 32 random bytes, base64url-encoded (43 chars, no padding).
// Only its sha256 HEX digest is ever stored (`api_tokens.token_hash`) — the
// same encoding `authenticateApiToken` (apiTokenAuth.ts) hashes Bearer tokens
// with, so a token issued here is found by that lookup verbatim.
//
// A user may hold SEVERAL tokens, one per browser/machine. Issuing one never
// affects the others; each is paired by its own first /api/hello and revoked
// on its own. Revoking hard-deletes the row, so it 401s immediately.
import { createHash, randomBytes } from "node:crypto";
import { and, count, desc, eq, isNull, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { z } from "zod";
import { apiTokens } from "../db/schema";

// Accept any Drizzle Postgres database (postgres-js in prod, PGlite in
// tests) — same pattern as SyncDb in sync.ts.
// biome-ignore lint/suspicious/noExplicitAny: variance of Drizzle's driver-specific generics requires it; the schema/relations generics are irrelevant here.
export type PairingDb = PgDatabase<PgQueryResultHKT, any, any>;

export const TOKEN_BYTES = 32;
export const TOKEN_NAME_MAX = 60;

/** A token id arriving as a string (route param / query string). */
export const tokenIdSchema = z
	.string()
	.regex(/^[1-9]\d*$/, "id must be a positive integer")
	.transform(Number)
	.pipe(z.number().max(Number.MAX_SAFE_INTEGER));

/** Body of POST /api/pairing/token — unknown fields rejected. */
export const issueTokenBodySchema = z.strictObject({
	name: z.string().trim().max(TOKEN_NAME_MAX).optional(),
});

// Cookie set by skipPairingAction when the user dismisses the pairing gate
// on `/` (they can add bookmarks from the site without the extension, m11).
// Purely a UI preference — pairing itself is unaffected and stays available
// in /settings. Checked by the home page alongside getPairingStatus.
export const SKIP_PAIRING_COOKIE = "smultron_skip_pairing";

/** 32 random bytes as base64url — 43 chars, URL-safe, no padding. */
export function generateRawToken(): string {
	return randomBytes(TOKEN_BYTES).toString("base64url");
}

/** sha256 of the raw token, HEX-encoded — the api_tokens.token_hash format. */
export function hashToken(raw: string): string {
	return createHash("sha256").update(raw, "utf8").digest("hex");
}

/**
 * Issues an ADDITIONAL pairing token for the user, unpaired until its own
 * first /api/hello. A blank name is stored as NULL.
 *
 * Returns the RAW token — the only place it ever exists outside the
 * caller's response; it is never stored or logged.
 */
export async function issuePairingToken(
	db: PairingDb,
	userId: string,
	name?: string,
): Promise<{ id: number; token: string }> {
	const token = generateRawToken();
	const [row] = await db
		.insert(apiTokens)
		.values({ userId, name: name?.trim() || null, tokenHash: hashToken(token) })
		.returning({ id: apiTokens.id });
	return { id: row.id, token };
}

/** Sets paired_at on a token's FIRST hello only — later hellos never move it. */
export async function markTokenPaired(
	db: PairingDb,
	tokenId: number,
): Promise<void> {
	await db
		.update(apiTokens)
		.set({ pairedAt: sql`now()` })
		.where(and(eq(apiTokens.id, tokenId), isNull(apiTokens.pairedAt)));
}

/** The user's tokens, newest first. Never includes the hash. */
export async function listPairingTokens(db: PairingDb, userId: string) {
	return db
		.select({
			id: apiTokens.id,
			name: apiTokens.name,
			pairedAt: apiTokens.pairedAt,
			createdAt: apiTokens.createdAt,
		})
		.from(apiTokens)
		.where(eq(apiTokens.userId, userId))
		.orderBy(desc(apiTokens.id));
}

/** Revokes one token; false when the id is unknown or another user's. */
export async function revokePairingToken(
	db: PairingDb,
	userId: string,
	tokenId: number,
): Promise<boolean> {
	const rows = await db
		.delete(apiTokens)
		.where(and(eq(apiTokens.id, tokenId), eq(apiTokens.userId, userId)))
		.returning({ id: apiTokens.id });
	return rows.length > 0;
}

export type PairingStatus = {
	/** At least one token has said hello (paired_at set). */
	paired: boolean;
	/** At least one token exists, paired or not. */
	hasToken: boolean;
};

/**
 * Pairing status across all the user's tokens, or of just `tokenId` — how the
 * UI waits for a NEW token while an older one is already paired.
 */
export async function getPairingStatus(
	db: PairingDb,
	userId: string,
	tokenId?: number,
): Promise<PairingStatus> {
	const [row] = await db
		.select({ tokens: count(), paired: count(apiTokens.pairedAt) })
		.from(apiTokens)
		.where(
			and(
				eq(apiTokens.userId, userId),
				tokenId === undefined ? undefined : eq(apiTokens.id, tokenId),
			),
		);
	return { hasToken: row.tokens > 0, paired: row.paired > 0 };
}
