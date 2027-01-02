import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

// Admin → Activity's words are worked out by the server and sent with each row (src/lib/auth/activity-rows.ts), so
// the page's client chunk carries no label table.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = makeBundleDirectory("kite-activity-rows-");
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: [join(root, "src/lib/auth/activity-rows.ts")],
	outfile: join(outDir, "activity-rows.mjs"),
	bundle: true,
	sourcemap: "inline",
	platform: "node",
	format: "esm",
	target: "node22",
	logLevel: "silent",
});
const { describeActivity } = await import(pathToFileURL(join(outDir, "activity-rows.mjs")).href);

const row = (action, metadata = null, targetEmail = null) => ({
	action,
	metadata: metadata === null ? null : JSON.stringify(metadata),
	targetEmail,
});

test("a sign-in shows its place and device; a sign-out has its own icon", () => {
	assert.deepEqual(describeActivity(row("auth.login", { city: "Leiden" })), {
		label: "Login",
		summary: null,
		icon: "signIn",
		deviceless: false,
	});
	assert.equal(describeActivity(row("auth.logout")).icon, "signOut");
	assert.equal(describeActivity(row("auth.passkey_added")).label, "Passkey added");
	assert.equal(describeActivity(row("auth.mfa_reset")).label, "Two-factor reset");
	assert.equal(describeActivity(row("telemetry.enabled")).label, "Usage statistics on");
});

test("a notice that was refused after a restore names its provider", () => {
	const refused = (provider) =>
		describeActivity(row("email.provider_notice_refused", { provider, reason: "Forbidden" }));
	assert.deepEqual(refused("ses"), {
		label: "Mail notice refused",
		summary: "A notice of mail at Amazon SES waited for a restore; the restored settings do not accept it",
		icon: "module",
		deviceless: true,
	});
	assert.match(refused("resend").summary, /at Resend waited/);
});

test("files that stayed in the storage name the store, and the daily clean-up when nobody chose it", () => {
	const left = { storeId: "sto_1", files: 2, objects: ["drive/a", "drive/b"] };
	assert.deepEqual(describeActivity(row("drive.files_left_in_storage", { ...left, cleanUp: true })), {
		label: "Files left behind",
		summary: "Deleted from Drive; 2 files may still be in the storage (sto_1)",
		icon: "module",
		deviceless: true,
		actorEmail: "Daily clean-up",
	});
	assert.ok(!("actorEmail" in describeActivity(row("drive.files_left_in_storage", left))));
	assert.equal(
		describeActivity(row("email.files_left_in_storage", left)).summary,
		"Mail deleted for good; 2 files may still be in the storage (sto_1)",
	);
});

test("app sign-ins and sign-outs name the app and why it ended", () => {
	assert.deepEqual(describeActivity(row("auth.app_signed_in", { appName: "Kite for Mac" })), {
		label: "App signed in",
		summary: "Kite for Mac signed in",
		icon: "signIn",
		deviceless: false,
	});
	const out = describeActivity(row("auth.app_signed_out", { appName: "Kite for Mac", reason: "expired" }));
	assert.equal(out.label, "App signed out");
	assert.equal(out.summary, "Kite for Mac signed out: not used for 30 days");
	assert.equal(out.icon, "signOut");
	assert.equal(
		describeActivity(row("auth.app_signed_out", { reason: "settings" })).summary,
		"An app signed out in Settings",
	);
	assert.equal(describeActivity(row("auth.app_signed_out", { reason: "unknown" })).summary, "An app signed out");
	assert.equal(describeActivity(row("auth.app_signed_out", { reason: "toString" })).summary, "An app signed out");
});

test("module changes name the module and, for access, the user; they have no device", () => {
	const on = describeActivity(row("module.enabled", { moduleId: "calendar" }));
	assert.equal(on.label, "Module on");
	assert.equal(on.summary, "Turned on Calendar");
	assert.equal(on.icon, "module");
	assert.equal(on.deviceless, true);
	assert.equal(describeActivity(row("module.disabled", { moduleId: "nope" })).summary, "Turned off a module");
	assert.equal(
		describeActivity(row("module.user_access", { moduleId: "calendar", allowed: true }, "ann@example.com")).summary,
		"Allowed ann@example.com to use Calendar",
	);
	assert.equal(
		describeActivity(row("module.user_access", { moduleId: "calendar", allowed: false })).summary,
		"Restricted a user from Calendar",
	);
});

test("AI provider changes name the provider", () => {
	assert.equal(describeActivity(row("agent.provider_added", { name: "Claude" })).summary, "Saved Claude");
	assert.equal(describeActivity(row("agent.provider_deleted")).summary, "Deleted an AI provider");
	assert.equal(describeActivity(row("agent.provider_updated", { name: "Claude" })).summary, "Edited Claude");
	assert.equal(
		describeActivity(row("agent.provider_updated", { name: "Claude", keyReplaced: true })).summary,
		"Edited Claude and replaced its API key",
	);
	assert.equal(
		describeActivity(row("agent.provider_switched", { name: "Claude", previous: "Local" })).summary,
		"Switched from Local to Claude",
	);
	assert.equal(describeActivity(row("agent.provider_switched", { name: "Claude" })).summary, "Switched to Claude");
	assert.equal(describeActivity(row("agent.provider_switched")).label, "AI provider switched");
});

test("one-click unsubscribe says how it ended, never the link, and has no device", () => {
	const done = describeActivity(row("message.unsubscribe_one_click", { outcome: "done", status: 200 }));
	assert.equal(done.summary, "Sent; the sender confirmed");
	assert.equal(done.icon, "unsubscribe");
	assert.equal(done.deviceless, true);
	assert.equal(
		describeActivity(row("message.unsubscribe_one_click", { outcome: "http_error", status: 500 })).summary,
		"Sent; the sender answered with an error (HTTP 500)",
	);
	assert.equal(describeActivity(row("message.unsubscribe_one_click")).summary, "Sending");
	assert.equal(describeActivity(row("message.unsubscribe_one_click", { outcome: "other" })).summary, "Sent");
	assert.equal(describeActivity(row("message.unsubscribe_one_click", { outcome: "constructor" })).summary, "Sent");
});

test("an unknown action shows itself, and unreadable metadata reads as none", () => {
	assert.equal(describeActivity(row("something.else")).label, "something.else");
	assert.equal(describeActivity(row("constructor")).label, "constructor");
	assert.deepEqual(describeActivity({ action: "auth.login", metadata: "{not json" }), {
		label: "Login",
		summary: null,
		icon: "signIn",
		deviceless: false,
	});
	assert.equal(
		describeActivity({ action: "agent.provider_added", metadata: "{not json" }).summary,
		"Saved an AI provider",
	);
});
