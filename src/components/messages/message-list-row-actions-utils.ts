import { showActionToast } from "@/components/ui/undo-toast";
import { authFetch } from "@/lib/auth/client";
import { announceMessagesLeftView } from "./left-view-utils";
import type { MessageCountsDelta } from "@/hooks/types";
import {
	dateFromZonedFields,
	formatUserDate,
	formatUserDateTimeLocal,
	getUserTimeZone,
	parseUserDateTimeLocal,
	zonedDateFields,
} from "@/lib/time/utils";
import { t } from "@/lib/i18n/translator";
import { setCachedMessageSnooze } from "@/lib/messages/detail-cache";
import { patchKeptMessages } from "@/lib/local-copy/local-copy";

export type SnoozePreset = {
	label: string;
	value: string;
};

export function formatSnoozeDateTime(date: Date): string {
	return formatUserDateTimeLocal(date);
}

export function getSnoozePresets(now = new Date()): SnoozePreset[] {
	const today = zonedDateFields(now, getUserTimeZone());
	const tomorrow = new Date(today);
	tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
	const nextWeek = new Date(today);
	nextWeek.setUTCDate(nextWeek.getUTCDate() + 7);
	const nextMonth = new Date(today);
	nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);

	return [
		{ label: t("Tomorrow"), value: formatSnoozeDateTime(dateFromZonedFields(tomorrow, getUserTimeZone())) },
		{ label: t("Next week"), value: formatSnoozeDateTime(dateFromZonedFields(nextWeek, getUserTimeZone())) },
		{ label: t("Next month"), value: formatSnoozeDateTime(dateFromZonedFields(nextMonth, getUserTimeZone())) },
	];
}

export function formatSnoozePresetHint(value: string): string {
	const parsed = parseUserDateTimeLocal(value);
	if (!parsed) return "";
	return formatUserDate(parsed, {
		weekday: "short",
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
	});
}

export async function snoozeMessage(messageId: string, snoozedUntil: string) {
	const parsed = parseUserDateTimeLocal(snoozedUntil);
	if (!parsed) throw new Error("Choose a valid snooze time");
	const previous = await setSnooze(messageId, parsed.toISOString());
	// The glass design offers to take a snooze back, like its other moves.
	if (document.documentElement.dataset.inbox === "glass") offerSnoozeUndo(messageId, snoozedUntil, previous);
}

/** Snoozes until `until` (an ISO time) and returns when the message was snoozed until before, if it was. */
async function setSnooze(messageId: string, until: string): Promise<string | null> {
	const response = await authFetch(`/api/messages/${messageId}/snooze`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ snoozedUntil: until }),
	});
	if (!response.ok) throw new Error("Unable to snooze message");
	const result = (await response.json().catch(() => null)) as { previousSnoozedUntil?: string | null } | null;
	setCachedMessageSnooze(messageId, until);
	window.dispatchEvent(new CustomEvent("kite:messages-changed", { detail: { changedIds: [] } }));
	// Snoozed mail leaves the Inbox until it wakes up; Snoozed, Starred and folders keep listing it.
	announceMessagesLeftView({ kind: "snooze", ids: [messageId] });
	return result?.previousSnoozedUntil ?? null;
}

/** Undo wakes the message, or gives it back the time it was snoozed until before. */
function offerSnoozeUndo(messageId: string, snoozedUntil: string, previous: string | null) {
	showActionToast(
		t("Snoozed until {time}", { time: formatSnoozePresetHint(snoozedUntil) }),
		t("Undo"),
		async () => {
			if (previous && isMessageSnoozed(previous)) await setSnooze(messageId, previous);
			else await unsnoozeMessage(messageId);
		},
		t("Could not undo. Please try again."),
	);
}

export function isMessageSnoozed(snoozedUntil?: string | null): boolean {
	return !!snoozedUntil && new Date(snoozedUntil) > new Date();
}

export async function unsnoozeMessage(messageId: string) {
	const response = await authFetch(`/api/messages/${messageId}/snooze`, { method: "DELETE" });
	if (!response.ok) throw new Error("Unable to unsnooze message");
	setCachedMessageSnooze(messageId, null);
	window.dispatchEvent(new CustomEvent("kite:messages-changed", { detail: { changedIds: [] } }));
	announceMessagesLeftView({ kind: "unsnooze", ids: [messageId] });
}

export async function toggleMessageStar(messageId: string) {
	const response = await authFetch(`/api/messages/${messageId}/star`, { method: "POST" });
	if (!response.ok) throw new Error("Unable to update message star");
	const result = (await response.json()) as { starred: boolean };
	patchKeptMessages([messageId], { starred: result.starred });
	window.dispatchEvent(new Event("kite:message-counts-changed"));
	return result;
}

export function dispatchMessageCountsDelta(detail: MessageCountsDelta) {
	window.dispatchEvent(new CustomEvent<MessageCountsDelta>("kite:message-counts-delta", { detail }));
}
