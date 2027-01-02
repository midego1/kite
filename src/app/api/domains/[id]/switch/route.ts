import { NextResponse } from "next/server";
import { requireSessionAdmin } from "@/lib/api/auth";
import { canManageDomains } from "@/lib/auth/admin";
import { getEnv } from "@/lib/cloudflare";
import { getDomainProvisioningError } from "@/lib/domains/errors";
import { getDomainForUser } from "@/lib/domains/service";
import { switchOffImpact } from "@/lib/domains/switch";

type Params = { params: Promise<{ id: string }> };

/** What switching the domain off would stop, for the question the Domains page asks first. It changes nothing. */
export async function GET(request: Request, { params }: Params) {
	const { id } = await params;
	const env = getEnv();
	const { user, error } = await requireSessionAdmin(env, request, canManageDomains);
	if (error) return error;
	const domain = await getDomainForUser(env, user.id, id);
	if (!domain) return NextResponse.json({ error: "Not found" }, { status: 404 });
	try {
		return NextResponse.json(await switchOffImpact(env, domain), { headers: { "Cache-Control": "no-store" } });
	} catch (err) {
		const failure = getDomainProvisioningError(err, "Failed to read the domain", 500);
		return NextResponse.json({ error: failure.message, code: failure.code }, { status: failure.status });
	}
}
