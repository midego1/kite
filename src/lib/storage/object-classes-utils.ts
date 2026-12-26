import type { ObjectClass } from "./types";

const CLASS_PREFIXES: readonly [ObjectClass, readonly string[]][] = [
	["mail", ["inbound/", "imports/", "drafts/", "sent/", "attachments/", "jmap-uploads/", "bodies/"]],
	["drive", ["drive/"]],
	["backups", ["backups/"]],
];

/**
 * The class an object key belongs to, from its prefix. Anything unlisted (avatars, branding, alert state,
 * health checks) is `system`, which always stays on the default store so sign-in and branding never depend on an
 * external store.
 */
export function objectClassOf(key: string): ObjectClass {
	for (const [objectClass, prefixes] of CLASS_PREFIXES) {
		if (prefixes.some((prefix) => key.startsWith(prefix))) return objectClass;
	}
	return "system";
}

/**
 * Synced mail of connected accounts (`externalRawKey`). It is mail to a backup, but not of the Mail class: these
 * files were always written to the default store, and that is where they are read.
 */
const SYNCED_MAIL_PREFIX = "external/";

/** Whether a key names a file of mail, in whichever store it is kept. */
export function isMailObjectKey(key: string): boolean {
	return objectClassOf(key) === "mail" || key.startsWith(SYNCED_MAIL_PREFIX);
}

const DRIVE_KEY_PREFIX = "drive/";

/**
 * The Drive item id a `drive` class key names, or null for anything else: the inverse of `driveObjectKey`
 * (`src/lib/drive/name-utils.ts`), kept here instead of imported from it so storage code never reaches into a
 * module's own files for it.
 */
export function driveItemIdFromObjectKey(key: string): string | null {
	if (!key.startsWith(DRIVE_KEY_PREFIX)) return null;
	const id = key.slice(DRIVE_KEY_PREFIX.length);
	return id || null;
}
