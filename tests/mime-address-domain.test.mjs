import assert from "node:assert/strict";
import test from "node:test";
import { bundleModules } from "./support/modules-bundle.mjs";

/**
 * postal-mime 4.2.1 reads the whitespace and comments around a dot of an address's domain as obsolete
 * folding (RFC 5322 4.4), so the From shown and matched is the domain a DMARC verifier reads, not the
 * part before the space (Mailflare 15281e6e moved to the same release).
 */
const { parseRawMime } = await bundleModules("kite-mime-address-domain-", [["parseRawMime", "src/lib/email/parse.ts"]]);

const message = (from) =>
	new TextEncoder().encode(
		[
			`From: ${from}`,
			"To: someone@example.com",
			"Subject: Hello",
			"Message-ID: <a@example.net>",
			"Content-Type: text/plain; charset=utf-8",
			"",
			"Hi",
			"",
		].join("\r\n"),
	).buffer;

test("a domain with whitespace around a dot is read as one domain", async () => {
	const parsed = await parseRawMime(message("Billing <billing@victim.example .allowed.example>"));
	assert.match(parsed.fromAddr, /billing@victim\.example\.allowed\.example/);
});

test("a plain address is unchanged", async () => {
	const parsed = await parseRawMime(message("Billing <billing@victim.example>"));
	assert.match(parsed.fromAddr, /<billing@victim\.example>$/);
});
