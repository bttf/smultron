// Pairing routes — SPEC §7/§8. Real Postgres (PGlite with the production
// migrations) and real Bearer auth; only the site session is faked.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { sql } from "drizzle-orm";
import { drizzle, type PgliteDatabase } from "drizzle-orm/pglite";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import * as schema from "../../../db/schema";

const mocks = vi.hoisted(() => ({
	// biome-ignore lint/suspicious/noExplicitAny: the PGlite drizzle instance is installed after the mock is registered.
	dbRef: { current: null as any },
	user: { current: null as { id: string } | null },
}));

vi.mock("../../../db", () => ({
	db: new Proxy(
		{},
		{
			get(_target, prop, receiver) {
				return Reflect.get(mocks.dbRef.current as object, prop, receiver);
			},
		},
	),
}));
vi.mock("../../../lib/auth", () => ({
	getAuthedUser: async () => mocks.user.current,
}));

const { POST: issue } = await import("./token/route");
const { DELETE: revoke } = await import("./token/[id]/route");
const { GET: status } = await import("../pairing-status/route");
const { POST: hello } = await import("../hello/route");

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";

const drizzleDir = join(
	dirname(fileURLToPath(import.meta.url)),
	"../../../../drizzle",
);

let client: PGlite;
let db: PgliteDatabase<typeof schema>;

beforeAll(async () => {
	client = new PGlite({ extensions: { pg_trgm } });
	await client.exec(
		"CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY);",
	);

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
	mocks.dbRef.current = db;
});

afterAll(async () => {
	await client.close();
});

beforeEach(async () => {
	await db.execute(sql`DELETE FROM smultron.api_tokens`);
	mocks.user.current = { id: USER_A };
});

const post = (body: unknown, headers: Record<string, string> = {}) =>
	new Request("http://test/", {
		method: "POST",
		headers,
		body: JSON.stringify(body),
	});

async function issueToken(name?: string) {
	const res = await issue(post({ name }));
	expect(res.status).toBe(200);
	return (await res.json()) as { id: number; token: string };
}

const sayHello = (token: string) =>
	hello(post({}, { authorization: `Bearer ${token}` }));

const revokeId = (id: string | number) =>
	revoke(new Request("http://test/", { method: "DELETE" }), {
		params: Promise.resolve({ id: String(id) }),
	});

const getStatus = (query = "") =>
	status(new Request(`http://test/api/pairing-status${query}`));

describe("pairing routes", () => {
	it("401 without a session", async () => {
		mocks.user.current = null;
		expect((await issue(post({}))).status).toBe(401);
		expect((await revokeId(1)).status).toBe(401);
		expect((await getStatus()).status).toBe(401);
	});

	it("issue rejects unknown fields", async () => {
		expect((await issue(post({ nope: 1 }))).status).toBe(400);
	});

	it("hello pairs only the token that authenticated", async () => {
		const a = await issueToken("a");
		const b = await issueToken("b");
		expect((await sayHello(a.token)).status).toBe(200);

		expect(await (await getStatus(`?tokenId=${a.id}`)).json()).toEqual({
			paired: true,
			hasToken: true,
		});
		expect(await (await getStatus(`?tokenId=${b.id}`)).json()).toEqual({
			paired: false,
			hasToken: true,
		});
		expect(await (await getStatus()).json()).toEqual({
			paired: true,
			hasToken: true,
		});
	});

	it("status rejects malformed ids and unknown params", async () => {
		for (const query of [
			"?tokenId=0",
			"?tokenId=01",
			"?tokenId=1e3",
			"?tokenId=-1",
			"?tokenId=",
			"?tokenId=9007199254740992",
			"?nope=1",
		]) {
			expect((await getStatus(query)).status, query).toBe(400);
		}
	});

	it("revoke 401s that token only, and status reports it gone", async () => {
		const a = await issueToken();
		const b = await issueToken();
		expect((await revokeId(a.id)).status).toBe(204);

		expect((await sayHello(a.token)).status).toBe(401);
		expect((await sayHello(b.token)).status).toBe(200);
		expect(await (await getStatus(`?tokenId=${a.id}`)).json()).toEqual({
			paired: false,
			hasToken: false,
		});
		expect((await revokeId(a.id)).status).toBe(404);
	});

	it("revoke 400s a bad id and 404s another user's token", async () => {
		const a = await issueToken();
		expect((await revokeId("abc")).status).toBe(400);
		mocks.user.current = { id: USER_B };
		expect((await revokeId(a.id)).status).toBe(404);
		expect((await sayHello(a.token)).status).toBe(200);
	});
});
