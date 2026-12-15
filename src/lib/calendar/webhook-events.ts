import { getEnv } from "@/lib/cloudflare";
import { createLogger } from "@/lib/logger.mjs";
import { moduleHost } from "@/lib/modules/host";
// Binds the payload schemas `emitWebhook` validates against.
import "@/lib/modules/invoke";
import type { CapabilityCallContext } from "@/lib/modules/module-types";
import { notifyUsersOfNewMessage } from "@/lib/realtime/utils";
import {
	CALENDAR_WEBHOOK_EVENTS,
	calendarEventWebhookPayload,
	calendarWebhookContext,
	type CalendarWebhookKind,
	type CalendarWebhookRow,
	type CalendarWebhookUser,
} from "./webhook-event-utils";

const log = createLogger("calendar");

export type CalendarWrite = [CalendarWebhookKind, CalendarWebhookRow & { userId?: string }];

/**
 * Tells each user's open tabs and apps that their calendar changed (`module_changed`, B9 of the macOS plan), so they
 * read `GET /api/calendar/changes` instead of waiting for a poll. Best-effort: a failure is logged, never thrown.
 * Every place that writes `calendar_events` calls this or `emitCalendarWrites` (tests/calendar-writers.test.mjs).
 */
export async function notifyCalendarChanged(userIds: readonly string[]): Promise<void> {
	const recipients = [...new Set(userIds.filter((id) => typeof id === "string" && id))];
	if (recipients.length === 0) return;
	try {
		await notifyUsersOfNewMessage(getEnv(), recipients, { type: "module_changed", moduleId: "calendar" });
	} catch (error) {
		log.warn("calendar.realtime_failed", { error });
	}
}

/**
 * Tells the acting user's webhooks about events that were just written, and the owners of those events' tabs and
 * apps (`notifyCalendarChanged`). A refused or failed delivery is logged and never fails the write that already
 * happened.
 */
export async function emitCalendarWrites(
	who: CalendarWebhookUser | CapabilityCallContext,
	writes: readonly CalendarWrite[],
	trigger: CapabilityCallContext["trigger"] = "api",
): Promise<void> {
	const ctx = "requestId" in who ? who : calendarWebhookContext(who, trigger);
	if (writes.length) {
		const actor = ctx.viewer?.userId;
		await notifyCalendarChanged(writes.map(([, row]) => row.userId ?? actor ?? ""));
	}
	for (const [kind, row] of writes) {
		try {
			await moduleHost.emitWebhook(ctx, "calendar", CALENDAR_WEBHOOK_EVENTS[kind], calendarEventWebhookPayload(row));
		} catch (error) {
			log.warn("calendar.webhook_failed", { kind, error });
		}
	}
}
