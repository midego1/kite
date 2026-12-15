/** What the consent screen and Settings → Apps and devices call each app scope. */
const APP_SCOPE_OPTIONS: Readonly<Record<string, { label: string; description: string }>> = {
	"mail:read": {
		label: "Read mail",
		description: "Your mailboxes, folders and messages, with their attachments.",
	},
	"mail:organize": {
		label: "Organize mail",
		description: "Mark as read, star, move, archive and delete messages.",
	},
	"mail:send": {
		label: "Write and send mail",
		description: "Save drafts and send them right away, also from your connected accounts. There is no review in Kite.",
	},
};

/** The label and description of an app scope; an unknown one is shown as it is. */
export function appScopeOption(scope: string): { value: string; label: string; description: string } {
	const option = APP_SCOPE_OPTIONS[scope];
	return option ? { value: scope, ...option } : { value: scope, label: scope, description: "" };
}
