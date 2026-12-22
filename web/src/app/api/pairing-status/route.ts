// GET /api/pairing-status — SPEC §7/§8. Session-authed. `paired` is true
// once ANY of the user's tokens has said /api/hello (paired_at set), or, with
// `?tokenId=`, once THAT token has. `hasToken` is false when
// there is no such token (never issued, or revoked). Polled every ~3s.
import { z } from "zod";
import { db } from "../../../db";
import { getAuthedUser } from "../../../lib/auth";
import { getPairingStatus, tokenIdSchema } from "../../../lib/pairing";

// Node runtime: the postgres driver needs it.
export const runtime = "nodejs";

const querySchema = z.strictObject({ tokenId: tokenIdSchema.optional() });

export async function GET(request: Request) {
	const user = await getAuthedUser();
	if (!user) {
		return Response.json({ error: "unauthorized" }, { status: 401 });
	}

	const parsed = querySchema.safeParse(
		Object.fromEntries(new URL(request.url).searchParams),
	);
	if (!parsed.success) {
		return Response.json(
			{ error: "invalid_query", issues: parsed.error.issues },
			{ status: 400 },
		);
	}

	return Response.json(
		await getPairingStatus(db, user.id, parsed.data.tokenId),
	);
}
