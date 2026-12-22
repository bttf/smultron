// POST /api/hello — SPEC §8. Extension pairing handshake: token auth, body
// exactly `{}`, sets THIS token's paired_at on its FIRST hello only (§3: "set on first
// /api/hello" — subsequent hellos must not move the pairing time).
import { z } from "zod";
import { db } from "../../../db";
import { authenticateApiToken } from "../../../lib/apiTokenAuth";
import { markTokenPaired } from "../../../lib/pairing";

// Node runtime: the postgres driver (and node:crypto) need it.
export const runtime = "nodejs";

// Body must be exactly {} — unknown fields rejected (repo convention).
const bodySchema = z.strictObject({});

export async function POST(request: Request) {
	const auth = await authenticateApiToken(request);
	if (!auth) {
		return Response.json({ error: "unauthorized" }, { status: 401 });
	}

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "invalid_json" }, { status: 400 });
	}

	const parsed = bodySchema.safeParse(body);
	if (!parsed.success) {
		return Response.json(
			{ error: "invalid_body", issues: parsed.error.issues },
			{ status: 400 },
		);
	}

	await markTokenPaired(db, auth.tokenId);

	return Response.json({ ok: true });
}
