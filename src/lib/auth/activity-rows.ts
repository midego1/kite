import { CLIENT_MODULES } from "@/lib/modules/client-data";
import { DOMAIN_SWITCH_ACTIONS, SWITCHED_OFF_ACTION, SWITCHED_ON_ACTION } from "@/lib/domains/switched-off-utils";
import { FILES_LEFT_ACTION } from "@/lib/drive/audit-utils";
import { MAIL_FILES_LEFT_ACTION } from "@/lib/email/object-deletes-utils";
import { NOTICE_REFUSED_ACTION } from "@/lib/email/provider-notice-utils";
import { UNSUBSCRIBE_ONE_CLICK_ACTION } from "@/lib/email/one-click-attempts-utils";
import {
	APP_SIGN_OUT_REASONS,
	APP_SIGNED_IN_ACTION,
	APP_SIGNED_OUT_ACTION,
	type AppSignOutReason,
} from "@/lib/mcp/oauth/audit-actions";
import type { ActivityIcon, ActivityMetadata, ActivityText } from "./activity-types";

/**
 * The words Admin → Activity shows for an audit row, worked out on the server and sent with the row, so the page's
 * client chunk carries no label table (every byte of client code is downloaded by every admin who opens it).
 */
type ActivityRow = { action: string; metadata: string | null; targetEmail?: string | null };

const LABELS: Record<string, string> = {
	"auth.login": "Login",
	"auth.logout": "Logout",
	"auth.passkey_added": "Passkey added",
	"auth.passkey_removed": "Passkey removed",
	"auth.mfa_reset": "Two-factor reset",
	[APP_SIGNED_IN_ACTION]: "App signed in",
	[APP_SIGNED_OUT_ACTION]: "App signed out",
	"module.enabled": "Module on",
	"module.disabled": "Module off",
	"module.user_access": "Module access",
	[SWITCHED_ON_ACTION]: "Domain on",
	[SWITCHED_OFF_ACTION]: "Domain off",
	"telemetry.enabled": "Usage statistics on",
	"telemetry.disabled": "Usage statistics off",
	"agent.provider_added": "AI provider added",
	"agent.provider_updated": "AI provider edited",
	"agent.provider_switched": "AI provider switched",
	"agent.provider_deleted": "AI provider deleted",
	[UNSUBSCRIBE_ONE_CLICK_ACTION]: "One-click unsubscribe",
	[FILES_LEFT_ACTION]: "Files left behind",
	[MAIL_FILES_LEFT_ACTION]: "Files left behind",
	[NOTICE_REFUSED_ACTION]: "Mail notice refused",
};

/** Besides the module changes. */
const FILES_LEFT_ACTIONS = [FILES_LEFT_ACTION, MAIL_FILES_LEFT_ACTION];
const DEVICELESS = [
	...DOMAIN_SWITCH_ACTIONS,
	UNSUBSCRIBE_ONE_CLICK_ACTION,
	NOTICE_REFUSED_ACTION,
	...FILES_LEFT_ACTIONS,
];

function getActivityLabel(action: string): string {
	return Object.hasOwn(LABELS, action) ? LABELS[action] : action;
}

const UNSUBSCRIBE_OUTCOMES: Record<string, string> = {
	done: "Sent; the sender confirmed",
	pending: "Sending",
	duplicate: "Not sent: already sent for this message a few minutes before",
	rate_limited: "Not sent: too many requests",
	refused_url: "Not sent: the link is not a public https address",
	timeout: "Sent; the sender did not answer in time",
	network: "Could not reach the sender",
	redirect: "Sent; the sender answered with a redirect",
	http_error: "Sent; the sender answered with an error",
};

/** One plain sentence for a one-click unsubscribe request, or null for any other activity. Never the link. */
function describeUnsubscribeActivity(action: string, metadata: ActivityMetadata): string | null {
	if (action !== UNSUBSCRIBE_ONE_CLICK_ACTION) return null;
	const key = metadata.outcome ?? "pending";
	const outcome = Object.hasOwn(UNSUBSCRIBE_OUTCOMES, key) ? UNSUBSCRIBE_OUTCOMES[key] : "Sent";
	return typeof metadata.status === "number" && metadata.outcome !== "done"
		? `${outcome} (HTTP ${metadata.status})`
		: outcome;
}

/** One plain sentence for an app sign-in or sign-out (Settings → Apps and devices), or null for any other activity. */
function describeAppActivity(action: string, metadata: ActivityMetadata): string | null {
	const name = metadata.appName || "An app";
	if (action === APP_SIGNED_IN_ACTION) return `${name} signed in`;
	if (action !== APP_SIGNED_OUT_ACTION) return null;
	const reason = metadata.reason;
	return reason && Object.hasOwn(APP_SIGN_OUT_REASONS, reason)
		? `${name} ${APP_SIGN_OUT_REASONS[reason as AppSignOutReason]}`
		: `${name} signed out`;
}

/** One plain sentence for a saved AI provider change, or null for any other activity. */
function describeAgentProviderActivity(action: string, metadata: ActivityMetadata): string | null {
	const name = metadata.name ?? "an AI provider";
	if (action === "agent.provider_added") return `Saved ${name}`;
	if (action === "agent.provider_deleted") return `Deleted ${name}`;
	if (action === "agent.provider_updated")
		return metadata.keyReplaced ? `Edited ${name} and replaced its API key` : `Edited ${name}`;
	if (action !== "agent.provider_switched") return null;
	return metadata.previous ? `Switched from ${metadata.previous} to ${name}` : `Switched to ${name}`;
}

function isModuleActivity(action: string): boolean {
	return action.startsWith("module.");
}

/** One plain sentence for a module change, or null for any other activity. */
function describeModuleActivity(row: ActivityRow, metadata: ActivityMetadata): string | null {
	if (!isModuleActivity(row.action)) return null;
	const name = CLIENT_MODULES.find((manifest) => manifest.id === metadata.moduleId)?.name ?? "a module";
	if (row.action === "module.enabled") return `Turned on ${name}`;
	if (row.action === "module.disabled") return `Turned off ${name}`;
	const user = row.targetEmail ?? "a user";
	return metadata.allowed ? `Allowed ${user} to use ${name}` : `Restricted ${user} from ${name}`;
}

/** One plain sentence for a domain switched on or off, or null for any other activity. */
function describeDomainActivity(action: string, metadata: ActivityMetadata): string | null {
	if (!DOMAIN_SWITCH_ACTIONS.includes(action)) return null;
	return `Switched ${metadata.hostname ?? "a domain"} ${action === SWITCHED_ON_ACTION ? "on" : "off"}`;
}

/** One plain sentence for files that stayed in their store, or null for any other activity. */
function describeFilesLeftActivity(action: string, metadata: ActivityMetadata): string | null {
	if (!FILES_LEFT_ACTIONS.includes(action)) return null;
	const files = metadata.files === 1 ? "1 file" : `${metadata.files ?? "Some"} files`;
	const from = action === FILES_LEFT_ACTION ? "Deleted from Drive" : "Mail deleted for good";
	return `${from}; ${files} may still be in the storage (${metadata.storeId ?? "unknown store"})`;
}

/** One plain sentence for a notice that waited for a restore and was then refused, or null for any other activity. */
function describeNoticeActivity(action: string, metadata: ActivityMetadata): string | null {
	if (action !== NOTICE_REFUSED_ACTION) return null;
	const from = metadata.provider === "ses" ? "Amazon SES" : "Resend";
	return `A notice of mail at ${from} waited for a restore; the restored settings do not accept it`;
}

function activityIcon(action: string): ActivityIcon {
	if ([...DOMAIN_SWITCH_ACTIONS, ...FILES_LEFT_ACTIONS].includes(action)) return "module";
	if (isModuleActivity(action) || action === NOTICE_REFUSED_ACTION) return "module";
	if (action === UNSUBSCRIBE_ONE_CLICK_ACTION) return "unsubscribe";
	return action === "auth.logout" || action === APP_SIGNED_OUT_ACTION ? "signOut" : "signIn";
}

function parseActivityMetadata(value: string | null): ActivityMetadata {
	if (!value) return {};
	try {
		return JSON.parse(value) as ActivityMetadata;
	} catch {
		return {};
	}
}

/** The label, the plain sentence (null shows the place), the icon and whether the row has a device to show. */
export function describeActivity(row: ActivityRow): ActivityText {
	const metadata = parseActivityMetadata(row.metadata);
	const summary =
		describeModuleActivity(row, metadata) ??
		describeDomainActivity(row.action, metadata) ??
		describeAgentProviderActivity(row.action, metadata) ??
		describeAppActivity(row.action, metadata) ??
		describeUnsubscribeActivity(row.action, metadata) ??
		describeNoticeActivity(row.action, metadata) ??
		describeFilesLeftActivity(row.action, metadata);
	return {
		label: getActivityLabel(row.action),
		summary,
		icon: activityIcon(row.action),
		deviceless: isModuleActivity(row.action) || DEVICELESS.includes(row.action),
		...(metadata.cleanUp ? { actorEmail: "Daily clean-up" } : {}),
	};
}
