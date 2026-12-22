// POST /api/pairing/token — SPEC §7. Session-authed (site user, NOT the
// extension token). Issues an ADDITIONAL pairing token — existing tokens keep
// working — and returns `{ id, token }` with the RAW token: the ONLY time it
// ever leaves the server; only its sha256 hex is stored.
import { db } from "../../../../db";
import { getAuthedUser } from "../../../../lib/auth";
import {
	issuePairingToken,
	issueTokenBodySchema,
} from "../../../../lib/pairing";

// Node runtime: the postgres driver and node:crypto need it.
export const runtime = "nodejs";

export async function POST(request: Request) {
	const user = await getAuthedUser();
	if (!user) {
		return Response.json({ error: "unauthorized" }, { status: 401 });
	}

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "invalid_json" }, { status: 400 });
	}

	const parsed = issueTokenBodySchema.safeParse(body);
	if (!parsed.success) {
		return Response.json(
			{ error: "invalid_body", issues: parsed.error.issues },
			{ status: 400 },
		);
	}

	return Response.json(await issuePairingToken(db, user.id, parsed.data.name));
}
