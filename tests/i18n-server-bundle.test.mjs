import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

test("every catalog is imported behind the check that keeps it out of the Worker", () => {
	const source = readFileSync(new URL("../src/lib/i18n/catalogs.ts", import.meta.url), "utf8");
	const catalogs = readdirSync(new URL("../src/locales", import.meta.url)).filter((file) => file.endsWith(".json"));
	const guarded = [
		...source.matchAll(
			/typeof window === "undefined"\s*\?\s*new Promise<never>\(\(\) => \{\}\)\s*:\s*import\("@\/locales\/([\w-]+\.json)"\)/g,
		),
	].map((match) => match[1]);
	assert.deepEqual(guarded.sort(), catalogs.sort());
	assert.equal(source.match(/import\("@\/locales\//g)?.length, catalogs.length, "an import without the check");
});
