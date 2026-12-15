import type { ActivityMetadata, ActivityText } from "@/lib/auth/activity-types";

export type { ActivityMetadata };

/** A row of `/api/activity`, with its words worked out on the server (`describeActivity`). */
export type ActivityLog = ActivityText & {
	id: string;
	action: "auth.login" | "auth.logout" | string;
	metadata: string | null;
	createdAt: string;
	actorEmail: string | null;
	targetEmail?: string | null;
};
