import { NextResponse } from "next/server";
import { loadBodiesForApps, MessageBodyUnavailableError } from "@/lib/email/bodies";
import { OUT_OF_REACH_HEADERS } from "@/lib/storage/out-of-reach";

type DraftBodies = { id: string; htmlBody: string | null; textBody: string | null };

/**
 * A draft with its HTML, which for a large imported one is in the Mail store, or the 503 to answer while that HTML
 * cannot be read but may still come. HTML that is gone for good leaves the text.
 */
export async function loadDraftBody<T extends DraftBodies>(env: CloudflareEnv, draft: T): Promise<T | Response> {
	try {
		const { rows } = await loadBodiesForApps(env, [draft]);
		if (!rows[0].bodyUnavailable) return rows[0];
	} catch (error) {
		if (!(error instanceof MessageBodyUnavailableError)) throw error;
	}
	return NextResponse.json(
		{ error: "The mail storage cannot be reached right now. Try again in a moment.", code: "BODY_UNAVAILABLE" },
		{ status: 503, headers: OUT_OF_REACH_HEADERS },
	);
}
