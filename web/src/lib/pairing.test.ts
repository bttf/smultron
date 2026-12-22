// Pairing token lifecycle tests against REAL Postgres semantics: an
// in-memory PGlite database with the production migrations from web/drizzle/
// applied in journal order (same harness as sync.test.ts).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { eq, sql } from "drizzle-orm";
import { drizzle, type PgliteDatabase } from "drizzle-orm/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as schema from "../db/schema";
import { apiTokens } from "../db/schema";
import {
	generateRawToken,
	getPairingStatus,
	hashToken,
	issuePairingToken,
	issueTokenBodySchema,
	listPairingTokens,
	markTokenPaired,
	revokePairingToken,
} from "./pairing";

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";

const drizzleDir = join(
	dirname(fileURLToPath(import.meta.url)),
	"../../drizzle",
);

let client: PGlite;
let db: PgliteDatabase<typeof schema>;

beforeAll(async () => {
	client = new PGlite({ extensions: { pg_trgm } });

	// Stub the Supabase-managed auth schema the FK migrations reference.
	await client.exec(
		"CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY);",
	);

	// Apply the real production migrations in journal order.
	const journal = JSON.parse(
		readFileSync(join(drizzleDir, "meta/_journal.json"), "utf8"),
	) as { entries: Array<{ tag: string }> };
	for (const entry of journal.entries) {
		const migration = readFileSync(
			join(drizzleDir, `${entry.tag}.sql`),
			"utf8",
		);
		for (const statement of migration.split("--> statement-breakpoint")) {
			await client.exec(statement);
		}
	}

	await client.exec(
		`INSERT INTO auth.users (id) VALUES ('${USER_A}'), ('${USER_B}');`,
	);

	db = drizzle(client, { schema });
});

afterAll(async () => {
	await client.close();
});

beforeEach(async () => {
	await db.execute(sql`DELETE FROM smultron.api_tokens`);
});

/**
 * authenticateApiToken-style lookup: sha256-hex the raw token and find the
 * row by token_hash (apiTokenAuth.ts does exactly this against the prod db).
 */
async function lookupByRawToken(raw: string) {
	const rows = await db
		.select({ userId: apiTokens.userId, pairedAt: apiTokens.pairedAt })
		.from(apiTokens)
		.where(eq(apiTokens.tokenHash, hashToken(raw)))
		.limit(1);
	return rows[0] ?? null;
}

async function tokenRow(id: number) {
	const rows = await db.select().from(apiTokens).where(eq(apiTokens.id, id));
	return rows[0];
}

describe("generateRawToken", () => {
	it("is 43 chars of base64url with no padding", () => {
		const raw = generateRawToken();
		// 32 bytes -> ceil(32*8/6) = 43 base64url chars, '=' never present.
		expect(raw).toMatch(/^[A-Za-z0-9_-]{43}$/);
	});

	it("decodes to exactly 32 bytes", () => {
		expect(Buffer.from(generateRawToken(), "base64url")).toHaveLength(32);
	});

	it("never repeats across generations", () => {
		const tokens = new Set(
			Array.from({ length: 100 }, () => generateRawToken()),
		);
		expect(tokens.size).toBe(100);
	});
});

describe("hashToken", () => {
	it("is the hex-encoded sha256 of the raw token", () => {
		const raw = "some-raw-token";
		expect(hashToken(raw)).toBe(
			createHash("sha256").update(raw, "utf8").digest("hex"),
		);
		expect(hashToken(raw)).toMatch(/^[0-9a-f]{64}$/);
	});
});

describe("issuePairingToken", () => {
	it("stores the sha256 hex of the returned raw token, unpaired", async () => {
		const { id, token } = await issuePairingToken(db, USER_A, "  Laptop ");
		expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

		const row = await tokenRow(id);
		expect(row.tokenHash).toBe(hashToken(token));
		expect(row.name).toBe("Laptop");
		expect(row.pairedAt).toBeNull();
		expect(Math.abs(row.createdAt.getTime() - Date.now())).toBeLessThan(10_000);
	});

	it("stores a blank or missing name as NULL", async () => {
		const blank = await issuePairingToken(db, USER_A, "  ");
		const missing = await issuePairingToken(db, USER_A);
		expect((await tokenRow(blank.id)).name).toBeNull();
		expect((await tokenRow(missing.id)).name).toBeNull();
	});

	it("adds a token without invalidating or un-pairing the existing one", async () => {
		const first = await issuePairingToken(db, USER_A);
		await markTokenPaired(db, first.id);
		const before = await tokenRow(first.id);

		const second = await issuePairingToken(db, USER_A);

		expect(await tokenRow(first.id)).toEqual(before);
		expect((await lookupByRawToken(first.token))?.userId).toBe(USER_A);
		expect(await lookupByRawToken(second.token)).toEqual({
			userId: USER_A,
			pairedAt: null,
		});
		expect(await lookupByRawToken(generateRawToken())).toBeNull();
	});
});

describe("issueTokenBodySchema", () => {
	it("accepts an optional name; rejects unknown fields and long names", () => {
		expect(issueTokenBodySchema.safeParse({}).success).toBe(true);
		expect(issueTokenBodySchema.safeParse({ name: "Work" }).success).toBe(true);
		expect(issueTokenBodySchema.safeParse({ nope: 1 }).success).toBe(false);
		expect(
			issueTokenBodySchema.safeParse({ name: "x".repeat(61) }).success,
		).toBe(false);
	});
});

describe("markTokenPaired", () => {
	it("pairs only the given token and never moves its first pairing time", async () => {
		const a = await issuePairingToken(db, USER_A);
		const b = await issuePairingToken(db, USER_A);
		await markTokenPaired(db, a.id);
		expect((await tokenRow(a.id)).pairedAt).not.toBeNull();
		expect((await tokenRow(b.id)).pairedAt).toBeNull();

		const past = new Date("2024-01-15T12:00:00.000Z");
		await db
			.update(apiTokens)
			.set({ pairedAt: past })
			.where(eq(apiTokens.id, a.id));
		await markTokenPaired(db, a.id);
		expect((await tokenRow(a.id)).pairedAt).toEqual(past);
	});
});

describe("getPairingStatus", () => {
	it("tracks no token -> unpaired token -> paired", async () => {
		expect(await getPairingStatus(db, USER_A)).toEqual({
			paired: false,
			hasToken: false,
		});
		const { id } = await issuePairingToken(db, USER_A);
		expect(await getPairingStatus(db, USER_A)).toEqual({
			paired: false,
			hasToken: true,
		});
		await markTokenPaired(db, id);
		expect(await getPairingStatus(db, USER_A)).toEqual({
			paired: true,
			hasToken: true,
		});
	});

	it("is per token when an id is given, and scoped to the user", async () => {
		const old = await issuePairingToken(db, USER_A);
		await markTokenPaired(db, old.id);
		const fresh = await issuePairingToken(db, USER_A);

		expect((await getPairingStatus(db, USER_A)).paired).toBe(true);
		expect((await getPairingStatus(db, USER_A, fresh.id)).paired).toBe(false);
		expect((await getPairingStatus(db, USER_A, old.id)).paired).toBe(true);
		expect(await getPairingStatus(db, USER_B, old.id)).toEqual({
			paired: false,
			hasToken: false,
		});
	});
});

describe("listPairingTokens", () => {
	it("lists only the user's tokens, newest first, without hashes", async () => {
		const a1 = await issuePairingToken(db, USER_A, "one");
		const a2 = await issuePairingToken(db, USER_A, "two");
		await issuePairingToken(db, USER_B, "other");

		const rows = await listPairingTokens(db, USER_A);
		expect(rows.map((r) => r.id)).toEqual([a2.id, a1.id]);
		expect(rows[0]).not.toHaveProperty("tokenHash");
	});
});

describe("revokePairingToken", () => {
	it("stops only that token from authenticating", async () => {
		const a = await issuePairingToken(db, USER_A);
		const b = await issuePairingToken(db, USER_A);

		expect(await revokePairingToken(db, USER_A, a.id)).toBe(true);
		expect(await lookupByRawToken(a.token)).toBeNull();
		expect((await lookupByRawToken(b.token))?.userId).toBe(USER_A);
		expect(await revokePairingToken(db, USER_A, a.id)).toBe(false);
	});

	it("cannot revoke another user's token", async () => {
		const a = await issuePairingToken(db, USER_A);
		expect(await revokePairingToken(db, USER_B, a.id)).toBe(false);
		expect((await lookupByRawToken(a.token))?.userId).toBe(USER_A);
	});
});

describe("0017_multiple-api-tokens", () => {
	it("keeps an existing paired token intact", async () => {
		const old = new PGlite({ extensions: { pg_trgm } });
		try {
			await old.exec(
				"CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY);",
			);
			const journal = JSON.parse(
				readFileSync(join(drizzleDir, "meta/_journal.json"), "utf8"),
			) as { entries: Array<{ tag: string }> };
			for (const { tag } of journal.entries) {
				if (tag === "0017_multiple-api-tokens") {
					await old.exec(`
						INSERT INTO auth.users (id) VALUES ('${USER_A}');
						INSERT INTO smultron.api_tokens (user_id, token_hash, paired_at, created_at)
						VALUES ('${USER_A}', 'existing-hash', '2026-01-02Z', '2026-01-01Z');`);
				}
				await old.exec(readFileSync(join(drizzleDir, `${tag}.sql`), "utf8"));
			}
			const rows = await drizzle(old, { schema }).select().from(apiTokens);
			expect(rows).toEqual([
				{
					id: 1,
					userId: USER_A,
					name: null,
					tokenHash: "existing-hash",
					pairedAt: new Date("2026-01-02Z"),
					createdAt: new Date("2026-01-01Z"),
				},
			]);

			const insert = (user: string, hash: string) =>
				old.exec(
					`INSERT INTO smultron.api_tokens (user_id, token_hash) VALUES ('${user}', '${hash}')`,
				);
			await insert(USER_A, "second-hash");
			await expect(insert(USER_A, "existing-hash")).rejects.toThrow(/unique/);
			// The FK to auth.users survives the primary-key swap.
			await expect(insert(USER_B, "third-hash")).rejects.toThrow(/foreign key/);
		} finally {
			await old.close();
		}
	});
});
