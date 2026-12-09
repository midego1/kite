import { isActiveNavPath } from "./nav-path-utils";

const primaryOnlyPrefixes = [
	"/agent",
	"/api-keys",
	"/webhooks",
	"/backups",
	"/storage",
	"/branding",
	"/activity",
	"/audit-logs",
	"/general",
	"/ai-usage",
	"/alerts",
	"/modules",
];

/** Whether an admin route is open to the primary admin only. */
export function requiresPrimaryAdmin(pathname: string): boolean {
	return primaryOnlyPrefixes.some((prefix) => isActiveNavPath(pathname, prefix));
}
