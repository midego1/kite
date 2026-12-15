import type { NextResponse } from "next/server";
import type { users } from "@/db/schema";
import type { ApiAuthResult } from "@/lib/api/key-auth-types";

/** Who called: an API key (`key`), a native app's token (`app`), or a session (both null). */
export type CalendarPrincipal = {
	key: ApiAuthResult | null;
	app: NonNullable<ApiAuthResult["app"]> | null;
};

export type CalendarAuthorization =
	| ({ user: typeof users.$inferSelect; error: null } & CalendarPrincipal)
	| { user: null; key: null; app: null; error: NextResponse };
