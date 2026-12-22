"use client";
// The user's extension tokens with per-token revoke (SPEC §7). Never shows a
// token's value — only its hash is stored.
import { useRouter } from "next/navigation";
import { useState } from "react";

export type TokenListItem = {
	id: number;
	name: string | null;
	paired: boolean;
	/** YYYY-MM-DD, formatted on the server so hydration cannot disagree. */
	created: string;
};

export function TokenList({ tokens }: { tokens: TokenListItem[] }) {
	const router = useRouter();
	const [confirmingId, setConfirmingId] = useState<number | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const revoke = async (id: number) => {
		setBusy(true);
		setError(null);
		try {
			const res = await fetch(`/api/pairing/token/${id}`, { method: "DELETE" });
			// 404 = already revoked elsewhere; the refresh drops the row.
			if (!res.ok && res.status !== 404) {
				throw new Error(`request failed (${res.status})`);
			}
			setConfirmingId(null);
			router.refresh();
		} catch (err) {
			setError(err instanceof Error ? err.message : "unknown error");
		} finally {
			setBusy(false);
		}
	};

	if (tokens.length === 0) {
		return <p className="text-sm text-muted-foreground">No tokens yet.</p>;
	}

	return (
		<div className="flex flex-col gap-2">
			<ul className="divide-y divide-border rounded-md border border-border">
				{tokens.map((token) => {
					const label = token.name ?? "Unnamed token";
					const confirming = confirmingId === token.id;
					return (
						<li key={token.id} className="flex items-center gap-3 px-3 py-2">
							<div className="min-w-0 flex-1">
								<p className="truncate text-sm">{label}</p>
								<p className="text-xs text-muted-foreground">
									{token.paired ? "Paired" : "Waiting for the extension"} ·
									created {token.created}
								</p>
							</div>
							{confirming ? (
								<button
									type="button"
									disabled={busy}
									onClick={() => setConfirmingId(null)}
									className="rounded-md px-2 py-1 text-sm text-muted-foreground hover:text-foreground disabled:opacity-50"
								>
									Cancel
								</button>
							) : null}
							<button
								type="button"
								disabled={busy}
								aria-label={
									confirming ? `Confirm revoking ${label}` : `Revoke ${label}`
								}
								onClick={() =>
									confirming ? revoke(token.id) : setConfirmingId(token.id)
								}
								className={`rounded-md border border-border px-2 py-1 text-sm hover:bg-accent disabled:opacity-50 ${confirming ? "text-destructive" : ""}`}
							>
								{confirming ? "Confirm revoke" : "Revoke"}
							</button>
						</li>
					);
				})}
			</ul>
			{error ? (
				<p className="text-sm text-destructive">
					Could not revoke the token: {error}
				</p>
			) : null}
		</div>
	);
}
