/**
 * Drafts as other mail apps write them, each with a picture Kite's own lookup does or does not follow. By `Email/set`
 * (`html`, and `cid` of the one file beside it) or by `Email/import` (`raw`).
 */

/** A message another app uploads to import: its HTML, then the parts beside it. */
const mime = (html, parts, type = "multipart/related") =>
	[
		"From: Member <member@example.com>",
		"To: recipient@example.net",
		"Subject: Imported",
		"MIME-Version: 1.0",
		`Content-Type: ${type}; boundary="r"`,
		"",
		"--r",
		"Content-Type: text/html; charset=utf-8",
		"",
		html,
		...parts.flatMap((part) => ["--r", ...part]),
		"--r--",
		"",
	].join("\r\n");
const image = (...headers) => [
	"Content-Type: image/png",
	...headers,
	"Content-Transfer-Encoding: base64",
	"",
	btoa("png"),
];
const picture = (contentId) => image(`Content-ID: ${contentId}`, 'Content-Disposition: inline; filename="p.png"');

/** A message with its own picture, to attach to another. */
const ATTACHED = mime("<p>Inside</p>", [picture("<in@x>")])
	.replace('boundary="r"', 'boundary="in"')
	.replaceAll("--r", "--in");

export const OTHER_APP_DRAFTS = [
	["the Content-ID in capitals", { html: '<img src="cid:PLAN@x">', cid: "plan@x" }],
	["only the domain in capitals", { html: '<img src="cid:plan@X">', cid: "plan@x" }],
	["an import in capitals", { raw: mime('<img src="cid:LOGO@x">', [picture("<logo@x>")]) }],
	["a srcset that names the file", { html: '<img src="cid:gone@x" srcset="cid:plan@x 1x">', cid: "plan@x" }],
	[
		"a picture source that names the file",
		{ html: '<picture><source srcset="cid:plan@x"><img src="cid:gone@x"></picture>', cid: "plan@x" },
	],
	["angle brackets in the reference", { html: '<img src="cid:<plan@x>">', cid: "plan@x" }],
	["encoded angle brackets", { html: '<img src="cid:%3Cplan@x%3E">', cid: "plan@x" }],
	["a percent sign in the file's Content-ID", { html: '<img src="cid:plan@x">', cid: "plan%40x" }],
	["a comment after the Content-ID", { raw: mime('<img src="cid:logo@x">', [picture("<logo@x> (Logo)")]) }],
	["a file named by its file name", { html: '<img src="cid:p.png">' }],
	// Spelled with what no address holds: `kept` is the address Kite's composer writes for it.
	["a space in a file name", { html: '<img src="cid:my plan.png">', name: "my plan.png", kept: "cid:my%20plan.png" }],
	[
		"a space in the name of a file with another Content-ID",
		{ html: '<img src="cid:my plan.png">', name: "my plan.png", cid: "x@y", kept: "cid:my%20plan.png" },
	],
	["a space in the Content-ID", { html: '<img src="cid:plan one@x">', cid: "plan one@x", kept: "cid:plan%20one@x" }],
	[
		"a space in the Content-ID, in capitals",
		{ html: '<img src="cid:PLAN one@x">', cid: "plan one@x", kept: "cid:PLAN%20one@x" },
	],
	["a space in front of the reference", { html: '<img src=" cid:PLAN@x">', cid: "plan@x", kept: "cid:PLAN@x" }],
	["a line break in the reference", { html: '<img src="cid:PLAN\n@x">', cid: "plan@x", kept: "cid:PLAN@x" }],
	[
		"a no-break space in a file name",
		{ html: '<img src="cid:my\u00a0plan.png">', name: "my\u00a0plan.png", kept: "cid:my%C2%A0plan.png" },
	],
	[
		"a percent sign and a space",
		{ html: '<img src="cid:100% plan.png">', name: "100% plan.png", kept: "cid:100%25%20plan.png" },
	],
	["letters outside ASCII", { html: '<img src="cid:kế hoạch.png">', name: "kế hoạch.png", kept: "cid:kế%20hoạch.png" }],
	[
		"a part with only a Content-Location",
		{ raw: mime('<img src="cid:logo.png">', [image("Content-Location: logo.png")]) },
	],
	[
		"a picture inside an attached message",
		{ raw: mime('<img src="cid:in@x">', [["Content-Type: message/rfc822", "", ATTACHED]], "multipart/mixed") },
	],
	[
		"a signed message",
		{
			raw: mime(
				'<p>Signed</p><img src="cid:gone@x">',
				[["Content-Type: application/pgp-signature", "", "-----BEGIN PGP SIGNATURE-----"]],
				'multipart/signed; protocol="application/pgp-signature"',
			),
		},
	],
];

/** The body of the `Email/set` create for a source without `raw`, with its file uploaded as `blobId`. */
export const otherAppBody = ({ html, cid, name = "p.png" }, blobId) => ({
	htmlBody: [{ partId: "t", type: "text/html" }],
	bodyValues: { t: { value: html } },
	attachments: [{ blobId, type: "image/png", name, cid, disposition: "inline" }],
});
