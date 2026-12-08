import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import { requireSessionUser } from "@/lib/api/auth";
import { getEnv } from "@/lib/cloudflare";
import { requireStepUp } from "@/lib/auth/step-up";
import { addressChangeNeedsProof } from "@/lib/auth/step-up-utils";
import type { UpdateForwardingEmailInput } from "./types";
import { parseUpdateForwardingEmailRequest } from "./utils";

export async function PATCH(request: Request) {
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return error;
	let input: UpdateForwardingEmailInput;
	try {
		input = await parseUpdateForwardingEmailRequest(request);
	} catch (error) {
		if (error instanceof ZodError) {
			return NextResponse.json({ error: error.flatten() }, { status: 400 });
		}
		return NextResponse.json({ error: "Invalid request" }, { status: 400 });
	}

	// Every message would also go to this address, so a new one needs a fresh proof.
	if (addressChangeNeedsProof(user.forwardingEmail, input.forwardingEmail)) {
		const stepUp = await requireStepUp(env, request, user);
		if (stepUp) return stepUp;
	}
	await getDb(env).update(users).set({ forwardingEmail: input.forwardingEmail }).where(eq(users.id, user.id));

	return NextResponse.json({ forwardingEmail: input.forwardingEmail });
}
