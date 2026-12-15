import type { PasskeySummary } from "@/lib/auth/passkeys-types";

export type PasskeyList = {
	/** False until migration 0112 is applied. */
	available: boolean;
	passkeys: PasskeySummary[];
	/** For admins only: why passkeys may fail with the current APP_URL. */
	appUrlWarning: string | null;
};
