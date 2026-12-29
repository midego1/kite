import { NextResponse } from "next/server";
import { loadBodiesForApps, MessageBodyUnavailableError } from "@/lib/email/bodies";
import { OUT_OF_REACH_HEADERS } from "@/lib/storage/out-of-reach";

type DraftBodies = { id: string; htmlBody: string | null; textBody: string | null };

/**
 * Drafts with their HTML, which for a large imported one is in the Mail store, or the 503 to answer while it cannot be
 * read. With `whole` one body the store does not hand over now is that too; else its row says `bodyUnavailable`. HTML
 * that is gone for good leaves the text.
 */
export async function loadDraftBodies<T extends DraftBodies>(
	env: CloudflareEnv,
	drafts: T[],
	{ whole = false }: { whole?: boolean } = {},
): Promise<(T & { bodyUnavailable?: true })[] | Response> {
	try {
		const { rows } = await loadBodiesForApps(env, drafts);
		if (!whole || !rows.some((row) => row.bodyUnavailable)) return rows;
	} catch (error) {
		if (!(error instanceof MessageBodyUnavailableError)) throw error;
	}
	return NextResponse.json(
		{ error: "The mail storage cannot be reached right now. Try again in a moment.", code: "BODY_UNAVAILABLE" },
		{ status: 503, headers: OUT_OF_REACH_HEADERS },
	);
}
