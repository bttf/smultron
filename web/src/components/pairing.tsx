"use client";
// Pairing UI (SPEC §7): token generation with one-time raw display + copy,
// and polling of /api/pairing-status until the extension says hello.
// Talks ONLY to the pairing API routes — never to the DB (Hard rule #2).
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { skipPairingAction } from "../lib/pairingActions";

type GenerateState =
	| { phase: "idle" }
	| { phase: "loading" }
	// The one and only time the raw token is visible.
	| { phase: "revealed"; id: number; token: string }
	| { phase: "error"; message: string };

const POLL_MS = 3000;

/**
 * Polls `url` (/api/pairing-status) every ~3s, null = off; on paired -> true
 * it refreshes the route so the server component re-renders. `paired` is about
 * the CURRENT url, so a new token starts waiting afresh. `onGone` fires when a
 * polled `?tokenId=` no longer exists (revoked while waiting); pass a stable
 * function.
 */
function usePairingPoll(url: string | null, onGone?: () => void): boolean {
	const router = useRouter();
	const [pairedUrl, setPairedUrl] = useState<string | null>(null);
	const paired = url !== null && pairedUrl === url;

	useEffect(() => {
		if (url === null || paired) {
			return;
		}
		let cancelled = false;

		const tick = async () => {
			try {
				const res = await fetch(url, { cache: "no-store" });
				if (!res.ok) {
					return;
				}
				const body = (await res.json()) as {
					paired?: boolean;
					hasToken?: boolean;
				};
				if (cancelled) {
					return;
				}
				if (body.paired) {
					setPairedUrl(url);
					router.refresh();
				} else if (body.hasToken === false) {
					onGone?.();
				}
			} catch {
				// Transient network error — next tick retries.
			}
		};

		const id = setInterval(tick, POLL_MS);
		tick();
		return () => {
			cancelled = true;
			clearInterval(id);
		};
	}, [url, paired, router, onGone]);

	return paired;
}

function CopyButton({ text }: { text: string }) {
	const [copied, setCopied] = useState(false);
	return (
		<button
			type="button"
			className="shrink-0 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-accent"
			onClick={async () => {
				try {
					await navigator.clipboard.writeText(text);
					setCopied(true);
					setTimeout(() => setCopied(false), 2000);
				} catch {
					// Clipboard unavailable — the token is selectable text.
				}
			}}
		>
			{copied ? "Copied" : "Copy"}
		</button>
	);
}

/**
 * Generate button + one-time token reveal. Every generate ADDS a token;
 * existing ones keep working.
 *
 * `poll`: "always" polls from mount for ANY paired token (the gate on `/` — a
 * token from a previous visit may get paired while this page is open);
 * "after-generate" waits for the newly revealed token specifically (settings,
 * where another token is usually paired already).
 */
export function PairingTokenPanel({
	poll,
	hasUnusedToken = false,
}: {
	poll: "always" | "after-generate";
	/** Explains that an earlier token still works, until a new one is shown. */
	hasUnusedToken?: boolean;
}) {
	const router = useRouter();
	const [state, setState] = useState<GenerateState>({ phase: "idle" });
	const [name, setName] = useState("");
	const reset = useCallback(() => setState({ phase: "idle" }), []);
	const paired = usePairingPoll(
		poll === "always"
			? "/api/pairing-status"
			: state.phase === "revealed"
				? `/api/pairing-status?tokenId=${state.id}`
				: null,
		poll === "after-generate" ? reset : undefined,
	);

	const generate = async () => {
		setState({ phase: "loading" });
		try {
			const res = await fetch("/api/pairing/token", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ name }),
			});
			if (!res.ok) {
				throw new Error(`request failed (${res.status})`);
			}
			const body = (await res.json()) as { id?: number; token?: string };
			if (!body.token || body.id === undefined) {
				throw new Error("no token in response");
			}
			setState({ phase: "revealed", id: body.id, token: body.token });
			setName("");
			router.refresh(); // the settings list shows the new row
		} catch (err) {
			setState({
				phase: "error",
				message: err instanceof Error ? err.message : "unknown error",
			});
		}
	};

	if (paired && poll === "always") {
		return (
			<p className="text-sm text-muted-foreground">Paired. Reloading&hellip;</p>
		);
	}

	if (paired) {
		return (
			<div className="flex items-center gap-3">
				<p className="text-sm text-muted-foreground">Extension paired.</p>
				<button
					type="button"
					onClick={reset}
					className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-accent"
				>
					Add another token
				</button>
			</div>
		);
	}

	return (
		<div className="flex flex-col gap-3">
			{state.phase === "revealed" ? (
				<>
					<div className="flex items-start gap-2">
						<code className="min-w-0 flex-1 break-all rounded-md border border-border bg-muted px-3 py-2 font-mono text-sm">
							{state.token}
						</code>
						<CopyButton text={state.token} />
					</div>
					<p className="text-sm text-muted-foreground">
						Copy it now — it won&apos;t be shown again. Waiting for the
						extension to connect&hellip;
					</p>
				</>
			) : (
				<>
					{hasUnusedToken ? (
						<p className="text-sm text-muted-foreground">
							You already generated a token that hasn&apos;t connected yet. It
							still works; generate another if you no longer have it.
						</p>
					) : null}
					<form
						className="flex gap-2"
						onSubmit={(event) => {
							event.preventDefault();
							generate();
						}}
					>
						<input
							type="text"
							value={name}
							onChange={(event) => setName(event.target.value)}
							maxLength={60}
							aria-label="Token name (optional)"
							placeholder="Name, e.g. Work laptop (optional)"
							className="min-w-0 flex-1 rounded-md border border-border bg-background px-3 py-2 text-sm"
						/>
						<button
							type="submit"
							disabled={state.phase === "loading"}
							className="shrink-0 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
						>
							{state.phase === "loading" ? "Generating…" : "Generate token"}
						</button>
					</form>
					{state.phase === "error" ? (
						<p className="text-sm text-destructive">
							Could not generate a token: {state.message}
						</p>
					) : null}
				</>
			)}
		</div>
	);
}

/**
 * Full-screen block rendered by `/` while unpaired — explains the flow and
 * unlocks (via router.refresh) once /api/pairing-status reports paired.
 */
export function PairingGate({ hasToken }: { hasToken: boolean }) {
	return (
		<main className="mx-auto flex w-full max-w-lg flex-1 flex-col justify-center gap-6 p-8">
			<div>
				<h1 className="text-2xl font-semibold tracking-tight">
					Pair the extension
				</h1>
				<p className="mt-2 text-sm text-muted-foreground">
					Smultronstället needs its Chrome extension to capture your bookmarks.
				</p>
			</div>

			<ol className="list-decimal space-y-2 pl-5 text-sm">
				<li>Install the Smultronstället Chrome extension.</li>
				<li>Generate a pairing token below and copy it.</li>
				<li>
					Open the extension&apos;s options page, paste the token, and save.
				</li>
				<li>This page unlocks automatically once the extension connects.</li>
			</ol>

			<PairingTokenPanel poll="always" hasUnusedToken={hasToken} />

			<form action={skipPairingAction} className="border-t border-border pt-4">
				<button
					type="submit"
					className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
				>
					I know what I&apos;m doing, skip.
				</button>
			</form>
		</main>
	);
}
