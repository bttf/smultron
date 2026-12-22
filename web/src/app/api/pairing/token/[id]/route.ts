// DELETE /api/pairing/token/:id — SPEC §7/§8. Session-authed. Revokes ONE of
// the user's tokens: it stops authenticating immediately, the others are
// untouched. `204`; `404` for an unknown or another user's id (user-scoped
// query, never a 403). `id` is a dynamic route param — a Promise in Next 16.
import { db } from "../../../../../db";
import { getAuthedUser } from "../../../../../lib/auth";
import { revokePairingToken, tokenIdSchema } from "../../../../../lib/pairing";

// Node runtime: the postgres driver needs it.
export const runtime = "nodejs";

type Params = { params: Promise<{ id: string }> };

export async function DELETE(_request: Request, { params }: Params) {
	const user = await getAuthedUser();
	if (!user) {
		return Response.json({ error: "unauthorized" }, { status: 401 });
	}

	const id = tokenIdSchema.safeParse((await params).id);
	if (!id.success) {
		return Response.json({ error: "invalid_id" }, { status: 400 });
	}

	const revoked = await revokePairingToken(db, user.id, id.data);
	if (!revoked) {
		return Response.json({ error: "not_found" }, { status: 404 });
	}
	return new Response(null, { status: 204 });
}
