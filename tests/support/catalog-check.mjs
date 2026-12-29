/**
 * What `tests/i18n.test.mjs` holds a catalog to. Everything wrong in a catalog fails for every language. Texts that are
 * missing or no longer used fail only for a language we keep; for one the community keeps they are listed, because a
 * missing text shows in English and must not hold up a change by someone who cannot write that language.
 */

/** A key with the differences a slip of the hand or a retyped text makes taken away. */
const formOf = (key) =>
	key
		.normalize("NFKC")
		.replace(/[‘’]/g, "'")
		.replace(/[“”]/g, '"')
		.replace(/\s+/g, " ")
		.replace(/ ?\| ?/, "|")
		.trim()
		.toLowerCase();

/** Why a translation cannot be used for its source text, one line each. */
function translationProblems(key, translation, required, describeMessage) {
	const source = describeMessage(key);
	const target = describeMessage(translation);
	if (!source) return [`malformed key: ${key}`];
	if (!target) return [`malformed translation of ${key}`];
	const problems = [];
	if (target.names.join() !== source.names.join())
		problems.push(`placeholders of ${key}: {${target.names.join("}, {")}} for {${source.names.join("}, {")}}`);
	if (source.categories.length) {
		const named = target.categories.filter((category) => !category.startsWith("="));
		for (const category of required)
			if (!named.includes(category)) problems.push(`${key} lacks the plural form "${category}"`);
	}
	return problems;
}

/**
 * Checks one catalog file against the keys the code uses. `failures` is what fails the test and `notes` what it only
 * prints; a language we keep has no notes.
 */
export function checkCatalog({ text, keys, language, community, describeMessage }) {
	let catalog;
	try {
		catalog = JSON.parse(text);
	} catch (error) {
		return { failures: [`broken JSON: ${error.message}`], notes: [] };
	}
	if (!catalog || typeof catalog !== "object" || Array.isArray(catalog))
		return { failures: ["a catalog is one JSON object"], notes: [] };

	const required = new Intl.PluralRules(language).resolvedOptions().pluralCategories;
	const used = new Set(keys);
	const forms = new Map([...used].map((key) => [formOf(key), key]));
	const failures = [];
	const unused = [];
	for (const [key, translation] of Object.entries(catalog)) {
		if (!used.has(key)) {
			const meant = forms.get(formOf(key));
			if (meant === undefined || Object.hasOwn(catalog, meant)) unused.push(key);
			else failures.push(`key differs only in form, rename ${JSON.stringify(key)} to ${JSON.stringify(meant)}`);
		}
		if (typeof translation !== "string") failures.push(`not a text: ${key}`);
		// A blank one is a missing one, below.
		else if (translation.trim()) failures.push(...translationProblems(key, translation, required, describeMessage));
	}
	const missing = [...used].filter((key) => !Object.hasOwn(catalog, key) || String(catalog[key]).trim() === "");

	const lines = (label, list) => list.map((key) => `${label}: ${JSON.stringify(key)}`);
	if (!community)
		return { failures: [...failures, ...lines("missing", missing), ...lines("unused", unused)], notes: [] };
	const notes = [];
	if (missing.length)
		notes.push(`${language}: ${missing.length} missing, shown in English`, ...lines("missing", missing));
	if (unused.length) notes.push(`${language}: ${unused.length} no longer used`, ...lines("unused", unused));
	return { failures, notes };
}
