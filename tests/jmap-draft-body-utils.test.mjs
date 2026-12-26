import assert from "node:assert/strict";
import test from "node:test";
import { bundleModules } from "./support/modules-bundle.mjs";

/** The reader of an `Email/set` create's body and files (issue #673): src/lib/jmap/draft-body-utils.ts. */
const { draftContent } = await bundleModules("kite-jmap-draft-body-", [
	["draftContent", "src/lib/jmap/draft-body-utils.ts"],
]);

const PLAIN = { type: "text/plain", partId: "t" };
const HTML = { type: "text/html", partId: "h" };
const VALUES = { t: { value: "Hello text" }, h: { value: '<p>Hello <img src="cid:logo"></p>' } };
const IMAGE = { type: "image/png", blobId: "up~upl_image", cid: "logo", disposition: "inline", name: "logo.png" };
const FILE = { type: "application/pdf", blobId: "up~upl_file", disposition: "attachment", name: "a.pdf" };

const multipart = (subtype, ...subParts) => ({ type: `multipart/${subtype}`, subParts });
const alternative = (...parts) => multipart("alternative", ...parts);
const related = (...parts) => multipart("related", ...parts);
const mixed = (...parts) => multipart("mixed", ...parts);

const read = (bodyStructure, rest = {}) => draftContent({ bodyStructure, bodyValues: VALUES, ...rest });

/** What a layout keeps: which bodies, and each file as `name:disposition:cid`. */
function kept(bodyStructure) {
	const result = read(bodyStructure);
	assert.equal(result.error, undefined, JSON.stringify(result.error));
	assert.equal(result.structured, true);
	return [
		result.text,
		result.html,
		...result.files.map((file) => `${file.name}:${file.disposition}:${file.cid ?? ""}`),
	];
}

function refused(bodyStructure, rest) {
	const { error } = read(bodyStructure, rest);
	// The message is built only on failure: the deepest structure here cannot be written out.
	if (!error) assert.fail(`accepted ${JSON.stringify(bodyStructure)}`);
	return error;
}

const T = VALUES.t.value;
const H = VALUES.h.value;
const LOGO = "logo.png:inline:logo";
const PDF = "a.pdf:attachment:";

test("every layout a mail app makes keeps its text, HTML and files", () => {
	for (const [name, structure, expected] of [
		["plain alone", PLAIN, [T, null]],
		["HTML alone", HTML, [null, H]],
		["a part without a type is plain text", { partId: "t" }, [T, null]],
		["type in capitals with a parameter", { type: "TEXT/Plain; charset=utf-8", partId: "t" }, [T, null]],
		["an inline body with empty extras", { ...PLAIN, disposition: "Inline", blobId: null, subParts: [] }, [T, null]],
		["alternative", alternative(PLAIN, HTML), [T, H]],
		["alternative of plain alone", alternative(PLAIN), [T, null]],
		["related with HTML", related(HTML, IMAGE), [null, H, LOGO]],
		["related with an alternative", related(alternative(PLAIN, HTML), IMAGE), [T, H, LOGO]],
		["alternative with a related HTML", alternative(PLAIN, related(HTML, IMAGE)), [T, H, LOGO]],
		["mixed with plain", mixed(PLAIN, FILE), [T, null, PDF]],
		["mixed with HTML", mixed(HTML, FILE), [null, H, PDF]],
		["mixed with an alternative", mixed(alternative(PLAIN, HTML), FILE), [T, H, PDF]],
		["mixed with a related", mixed(related(HTML, IMAGE), FILE), [null, H, LOGO, PDF]],
		["mixed, related, alternative", mixed(related(alternative(PLAIN, HTML), IMAGE), FILE), [T, H, LOGO, PDF]],
		["mixed, alternative, related", mixed(alternative(PLAIN, related(HTML, IMAGE)), FILE), [T, H, LOGO, PDF]],
		["mixed with only the body", mixed(PLAIN), [T, null]],
	]) {
		assert.deepEqual(kept(structure), expected, name);
	}
});

test("a file keeps its cid and disposition, and one the HTML shows is inline so its cid is sent", () => {
	const image = (extra) => ({ type: "image/png", blobId: "up~upl_image", name: "i.png", ...extra });
	for (const [name, structure, expected] of [
		["mixed keeps a cid on a file the HTML does not show", mixed(HTML, image({ cid: "other" })), "attachment:other"],
		["inline without a cid is a file", mixed(PLAIN, image({ disposition: "inline" })), "attachment:"],
		["inline without a cid in a related", related(HTML, image({ disposition: "inline" })), "attachment:"],
		["a cid that is only brackets", mixed(PLAIN, image({ disposition: "inline", cid: "<>" })), "attachment:"],
		["mixed keeps inline with a cid", mixed(PLAIN, image({ disposition: "Inline", cid: "x" })), "inline:x"],
		["mixed, shown by the HTML", mixed(HTML, image({ cid: "logo" })), "inline:logo"],
		["a cid in angle brackets", mixed(HTML, image({ cid: "<logo>" })), "inline:logo"],
		[
			"shown, though called an attachment",
			related(HTML, image({ cid: "logo", disposition: "attachment" })),
			"inline:logo",
		],
		["related with a cid and no disposition", related(HTML, image({ cid: "other" })), "inline:other"],
		[
			"related called an attachment",
			related(HTML, image({ cid: "other", disposition: "attachment" })),
			"attachment:other",
		],
		["related without a cid", related(HTML, image({})), "attachment:"],
		["an unknown disposition", mixed(PLAIN, image({ disposition: "form-data" })), "attachment:"],
	]) {
		const [file] = read(structure).files;
		assert.equal(`${file.disposition}:${file.cid ?? ""}`, expected, name);
	}
	const [bare] = read(mixed(PLAIN, { blobId: "up~upl_file", type: "", name: "", cid: "" })).files;
	assert.deepEqual([bare.type, bare.name, bare.cid], [undefined, undefined, undefined]);
});

test("only an HTML that shows the whole cid makes a file marked as an attachment inline", () => {
	for (const [name, html, cid, disposition] of [
		["a cid that starts another one", '<img src="cid:12">', "1", "attachment"],
		["the other one", '<img src="cid:12">', "12", "inline"],
		["percent-encoded", '<img src="cid:logo%40kite">', "logo@kite", "inline"],
		["a bad percent sign", '<img src="cid:50%">', "50%", "inline"],
		["a bad percent sign elsewhere", '<img src="cid:50%"><img src="cid:logo">', "logo", "inline"],
		["the scheme in capitals", '<img src="CID:logo">', "logo", "inline"],
		["the cid in another case", '<img src="cid:LOGO">', "logo", "attachment"],
		["an entity", '<img src="cid:a&amp;b">', "a&b", "inline"],
		["a CSS background", '<div style="background-image: url(cid:bg)"></div>', "bg", "inline"],
		["a link", '<a href="cid:doc">report</a>', "doc", "attachment"],
		["text", "cid:doc", "doc", "attachment"],
	]) {
		const [file] = draftContent({
			bodyStructure: mixed(HTML, { blobId: "up~upl_file", disposition: "attachment", cid }),
			bodyValues: { h: { value: html } },
		}).files;
		assert.deepEqual([file.disposition, file.cid], [disposition, cid], name);
	}
});

test("text that no body property names is refused on bodyValues", () => {
	for (const [name, value] of [
		["bodyValues alone", { bodyValues: VALUES }],
		["empty lists", { textBody: [], htmlBody: [], bodyValues: VALUES }],
		["null everywhere", { textBody: null, htmlBody: null, bodyStructure: null, bodyValues: VALUES }],
		["files do not name it", { attachments: [{ blobId: "up~upl_file" }], bodyValues: VALUES }],
		["one value with text among empty ones", { bodyValues: { a: { value: "" }, b: { value: " " } } }],
		["an entry that is the string itself", { bodyValues: { t: "Hello" } }],
	]) {
		const { error } = draftContent(value);
		assert.equal(error?.type, "invalidProperties", name);
		assert.deepEqual(error.properties, ["bodyValues"], name);
		assert.ok(error.description, name);
	}
});

test("a layout a draft cannot keep as sent is refused on bodyStructure", () => {
	for (const [name, structure] of [
		["two plain texts in a row", mixed(PLAIN, PLAIN)],
		["plain then HTML in mixed", mixed(PLAIN, HTML)],
		["HTML before plain", alternative(HTML, PLAIN)],
		["a related HTML before plain", alternative(related(HTML, IMAGE), PLAIN)],
		["two plain versions", alternative(PLAIN, PLAIN)],
		["two HTML versions", alternative(HTML, HTML)],
		["three versions", alternative(PLAIN, HTML, { type: "text/calendar", partId: "t" })],
		["a calendar version", alternative(PLAIN, { type: "text/calendar", partId: "t" })],
		["an unknown multipart", multipart("signed", PLAIN, FILE)],
		["mixed inside mixed", mixed(mixed(PLAIN, FILE), FILE)],
		["a multipart after the body", mixed(PLAIN, related(HTML, IMAGE))],
		["a multipart as a file", mixed(PLAIN, { type: "multipart/mixed", blobId: "up~upl_file" })],
		["an alternative in an alternative", alternative(PLAIN, alternative(HTML))],
		["related in related", related(related(HTML, IMAGE), IMAGE)],
		["a related HTML inside a related's alternative", related(alternative(PLAIN, related(HTML, IMAGE)), IMAGE)],
		["related with a plain root", related(PLAIN, IMAGE)],
		["related without HTML", related(alternative(PLAIN), IMAGE)],
		["only files", mixed(FILE)],
		["a file alone", FILE],
		["a body that is an attachment", { ...PLAIN, disposition: "attachment" }],
		["a body by blobId", { type: "text/plain", blobId: "up~upl_text" }],
		["a body with both partId and blobId", { ...PLAIN, blobId: "up~upl_text" }],
		["a body with subParts", { ...PLAIN, subParts: [HTML] }],
		["a partId that bodyValues lacks", { type: "text/plain", partId: "missing" }],
		["a partId of the object prototype", { type: "text/plain", partId: "toString" }],
		["a body without partId", { type: "text/plain" }],
		["a file by partId", mixed(PLAIN, { type: "text/plain", partId: "t" })],
		["a file without blobId", mixed(PLAIN, { type: "image/png" })],
		["a file with a numeric blobId", mixed(PLAIN, { blobId: 7 })],
		["a file with partId and blobId", mixed(PLAIN, { ...FILE, partId: "t" })],
		["a file with subParts", mixed(PLAIN, { ...FILE, subParts: [PLAIN] })],
		["a multipart with a partId", { ...alternative(PLAIN), partId: "t" }],
		["a multipart without subParts", { type: "multipart/alternative" }],
		["a multipart with no parts", mixed()],
		["a part that is not an object", mixed(PLAIN, null)],
		["subParts that are not a list", { type: "multipart/mixed", subParts: "no" }],
		["a structure that is a string", "text/plain"],
		["a structure that is a list", [PLAIN]],
		["a type that is a number", { type: 7, partId: "t" }],
		["a disposition that is a number", mixed(PLAIN, { ...FILE, disposition: 1 })],
		["a cid that is an object", related(HTML, { ...IMAGE, cid: {} })],
		["a name that is a number", mixed(PLAIN, { ...FILE, name: 1 })],
	]) {
		const error = refused(structure);
		assert.equal(error.type, "invalidProperties", name);
		assert.deepEqual(error.properties, ["bodyStructure"], name);
		assert.ok(error.description, name);
	}
});

test("a structure with a truncated value, odd bodyValues or a flat property is refused", () => {
	for (const bodyValues of [
		null,
		"text",
		{ t: "Hello" },
		{ t: { value: 1 } },
		{ t: { value: "Hel", isTruncated: true } },
		{ t: { value: "Hel?", isEncodingProblem: true } },
	]) {
		assert.equal(refused(PLAIN, { bodyValues }).type, "invalidProperties", JSON.stringify(bodyValues));
	}
	for (const property of ["textBody", "htmlBody", "attachments"]) {
		assert.deepEqual(refused(PLAIN, { [property]: [] }).properties, ["bodyStructure", property]);
	}
	// A client that writes every property, unset ones as null.
	assert.equal(read(PLAIN, { textBody: null, htmlBody: null, attachments: null }).text, T);
});

test("more than ten files, or a very wide or deep structure, is refused without reading further", () => {
	const files = (count) => Array.from({ length: count }, () => FILE);
	assert.equal(read(mixed(PLAIN, ...files(10))).files.length, 10);
	assert.equal(refused(mixed(PLAIN, ...files(11))).type, "tooLarge");
	assert.equal(refused(mixed(related(HTML, ...files(6)), ...files(5))).type, "tooLarge");
	// As a list, since that many arguments would not fit on the test's own stack.
	assert.equal(refused({ type: "multipart/mixed", subParts: [PLAIN, ...files(200_000)] }).type, "tooLarge");
	let deep = PLAIN;
	for (let level = 0; level < 100_000; level += 1) deep = mixed(alternative(related(deep)));
	assert.equal(refused(deep).type, "invalidProperties");
});

test("an empty value stays an empty body", () => {
	const result = draftContent({ bodyStructure: PLAIN, bodyValues: { t: { value: "" } } });
	assert.deepEqual([result.text, result.html], [null, null]);
});

test("the flat form keeps an empty draft and its files as before", () => {
	for (const value of [
		{},
		{ textBody: null, htmlBody: null },
		{ textBody: [], htmlBody: [] },
		{ textBody: [PLAIN], bodyValues: { t: { value: "" } } },
		{ bodyValues: null },
		{ bodyValues: "text" },
		{ bodyValues: {} },
		{ bodyValues: { t: { value: "" }, h: { value: "" }, x: {}, y: null, z: { value: 1 } } },
		{ bodyStructure: null },
	]) {
		assert.deepEqual(
			draftContent(value),
			{ text: null, html: null, files: [], structured: false },
			JSON.stringify(value),
		);
	}
	const file = { blobId: "att~x", name: "a.pdf", type: "application/pdf", disposition: "attachment", cid: "a" };
	assert.deepEqual(draftContent({ textBody: [PLAIN], htmlBody: [HTML], bodyValues: VALUES, attachments: [file] }), {
		text: T,
		html: H,
		files: [file],
		structured: false,
	});
	assert.equal(draftContent({ attachments: [{ blobId: "att~x" }] }).files[0].blobId, "att~x");
	// A numeric partId names its value, and a partId is read when a blobId comes with it.
	assert.equal(draftContent({ textBody: [{ partId: 1 }], bodyValues: { 1: { value: "one" } } }).text, "one");
	assert.equal(draftContent({ textBody: [{ ...PLAIN, blobId: "up~upl_x" }], bodyValues: VALUES }).text, T);
});

test("a textBody or htmlBody part that cannot be read is refused on that property", () => {
	for (const [name, list, bodyValues = VALUES] of [
		["a partId that bodyValues lacks", [{ partId: "missing" }]],
		["no bodyValues", [PLAIN], null],
		["a partId of the object prototype", [{ partId: "constructor" }]],
		["a blobId instead of a partId", [{ type: "text/plain", blobId: "up~upl_text" }]],
		["a value that is not a string", [PLAIN], { t: { value: ["a"] } }],
		["an entry that is not an object", [PLAIN], { t: "Hello" }],
		["two parts", [PLAIN, HTML]],
		["a part that is null", [null]],
		["a list that is an object", PLAIN],
		["a list that is a string", "Hello"],
	]) {
		for (const property of ["textBody", "htmlBody"]) {
			const { error } = draftContent({ [property]: list, bodyValues });
			assert.equal(error?.type, "invalidProperties", `${name}: ${property}`);
			assert.deepEqual(error.properties, [property], name);
		}
	}
});

test("a file in attachments that is no blob is refused, never left out", () => {
	for (const attachments of [
		"a",
		[null],
		[{ type: "application/pdf" }],
		[{ ...FILE, partId: "t" }],
		[{ ...FILE, type: "multipart/mixed" }],
		[{ ...FILE, disposition: 1 }],
	]) {
		const { error } = draftContent({ attachments });
		assert.deepEqual(
			[error?.type, error?.properties],
			["invalidProperties", ["attachments"]],
			JSON.stringify(attachments),
		);
	}
	assert.equal(draftContent({ attachments: Array.from({ length: 11 }, () => FILE) }).error.type, "tooLarge");
});

test("a file's name and cid lose control characters, and a malformed type is plain bytes", () => {
	const bytes = "application/octet-stream";
	for (const [name, part, expected] of [
		[
			"line breaks",
			{ type: "a/b\r\nX: y", cid: "a\r\nX: y", name: "a\u0000.pdf\r\nX: y" },
			[bytes, "aX: y", "a.pdfX: y"],
		],
		["DEL and C1", { type: "a/b\u0085", cid: "a\u007f", name: "\u0085a" }, [bytes, "a", "a"]],
		["only control characters", { type: "\t", cid: "\n", name: "\u0001" }, [bytes, undefined, undefined]],
		["no subtype", { type: "pdf" }, [bytes, "logo", "logo.png"]],
		["a control character in a parameter", { type: "a/b; c=d\te" }, [bytes, "logo", "logo.png"]],
		["well formed", { type: "Text/Calendar; method=REQUEST" }, ["Text/Calendar; method=REQUEST", "logo", "logo.png"]],
		["a structured suffix", { type: "image/svg+xml" }, ["image/svg+xml", "logo", "logo.png"]],
	]) {
		const file = { ...IMAGE, ...part };
		for (const value of [{ attachments: [file] }, { bodyStructure: mixed(PLAIN, file), bodyValues: VALUES }]) {
			const [read] = draftContent(value).files;
			assert.deepEqual([read.type, read.cid, read.name], expected, name);
		}
	}
});

test("text that no part names is refused when the named parts are empty, and so is a body over the import limits", () => {
	const empty = { t: { value: "" }, h: { value: "" }, x: { value: "Lost" } };
	for (const value of [{ textBody: [PLAIN], htmlBody: [HTML] }, { bodyStructure: alternative(PLAIN, HTML) }])
		assert.deepEqual(draftContent({ ...value, bodyValues: empty }).error.properties, ["bodyValues"]);
	// Beside a part that holds something it is left alone.
	assert.equal(draftContent({ textBody: [PLAIN], bodyValues: { ...VALUES, x: { value: "Extra" } } }).text, T);
	const text = "x".repeat(2 * 1024 * 1024);
	assert.equal(draftContent({ textBody: [PLAIN], bodyValues: { t: { value: text } } }).text.length, text.length);
	assert.equal(draftContent({ textBody: [PLAIN], bodyValues: { t: { value: `${text}x` } } }).error.type, "tooLarge");
	assert.equal(draftContent({ htmlBody: [HTML], bodyValues: { h: { value: `${text}x` } } }).error, undefined);
	assert.equal(
		draftContent({ htmlBody: [HTML], bodyValues: { h: { value: `${text}${text}x` } } }).error.type,
		"tooLarge",
	);
});
