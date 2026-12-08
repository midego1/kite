import { getEnv } from "@/lib/cloudflare";
import { getCurrentUser } from "@/lib/auth/cookies";
import { confirmAgentSend } from "@/lib/agent/approvals/utils";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { SuppressedRecipientError, suppressedRecipientBody } from "@/lib/email/suppression-utils";

type Params = { params: Promise<{ id: string }> };

/** Listed addresses the reviewer confirmed sending to anyway, from an optional JSON body. */
async function confirmedSuppressed(request: Request): Promise<string[] | undefined> {
	const body = (await request.json().catch(() => null)) as { confirmedSuppressed?: unknown } | null;
	const list = body?.confirmedSuppressed;
	return Array.isArray(list)
		? list.filter((value): value is string => typeof value === "string" && value.length <= 320).slice(0, 50)
		: undefined;
}

export async function POST(request: Request, { params }: Params) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
	if (!hasValidSessionMutationOrigin(request)) return Response.json({ error: "Invalid origin" }, { status: 403 });
	try {
		const confirmed = await confirmedSuppressed(request);
		return Response.json(await confirmAgentSend(env, user, (await params).id, new URL(request.url).origin, confirmed));
	} catch (error) {
		if (error instanceof SuppressedRecipientError)
			return Response.json(suppressedRecipientBody(error), { status: 409 });
		return Response.json(
			{ error: error instanceof Error ? error.message : "Send could not be confirmed" },
			{ status: 409 },
		);
	}
}
