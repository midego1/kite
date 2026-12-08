import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { ZodError } from "zod";
import { getEnv } from "@/lib/cloudflare";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import { requireSessionUser } from "@/lib/api/auth";
import { syncPersonalIdentity } from "@/lib/profile/sync";
import { requireStepUp } from "@/lib/auth/step-up";
import { revokeResetLinks } from "@/lib/auth/session";
import { addressChanged, addressChangeNeedsProof } from "@/lib/auth/step-up-utils";
import type { UpdateProfileInput } from "./types";
import { parseUpdateProfileRequest } from "./utils";

export async function PATCH(request: Request) {
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return error;
	let parsed: UpdateProfileInput;
	try {
		parsed = await parseUpdateProfileRequest(request);
	} catch (err) {
		if (err instanceof ZodError) {
			return NextResponse.json({ error: err.flatten() }, { status: 400 });
		}
		return NextResponse.json({ error: "Invalid request" }, { status: 400 });
	}

	const forwardingEmail = parsed.forwardingEmail === undefined ? user.forwardingEmail : parsed.forwardingEmail;
	if (
		addressChangeNeedsProof(user.resetEmail, parsed.resetEmail) ||
		addressChangeNeedsProof(user.forwardingEmail, forwardingEmail)
	) {
		const stepUp = await requireStepUp(env, request, user);
		if (stepUp) return stepUp;
	}
	const db = getDb(env);
	await syncPersonalIdentity(db, {
		userId: user.id,
		name: parsed.name,
		avatarKey: user.avatarKey,
	});
	// A reset link already mailed to the old recovery address stops working with the change, in the same batch.
	await db.batch([
		db.update(users).set({ resetEmail: parsed.resetEmail, forwardingEmail }).where(eq(users.id, user.id)),
		...(addressChanged(user.resetEmail, parsed.resetEmail) ? [revokeResetLinks(db, user.id)] : []),
	]);

	return NextResponse.json({
		user: {
			id: user.id,
			email: user.email,
			name: parsed.name,
			resetEmail: parsed.resetEmail,
			forwardingEmail,
		},
	});
}
