/**
 * The rules of the "Credit lines" pull request check (scripts/credit-lines-check.mjs): which commits and which
 * lines of a pull request's title and text carry a credit for an AI tool. Only the credit forms below count; the
 * word "Claude" on its own is ordinary text, since Kite works with AI models.
 */

/** Whose pull requests are checked. Everyone else's pass. */
export const CHECKED_AUTHOR = "midego1";

// "Claude" or "Claude Code" as words of their own in a name: "Claude Opus 4.5", "claude[bot]" and "Claude-Code" too,
// not "Claudette" or "Jean-Claude".
const TOOL_NAME = /(?<![\p{L}\p{N}_-])claude(?:[ -]?code)?(?![\p{L}\p{N}_-])/iu;
const TOOL_ADDRESS =
	/@(?:[a-z0-9-]+\.)*anthropic\.com(?![a-z0-9-]|\.[a-z0-9])|209825114\+claude\[bot\]@users\.noreply\.github\.com/i;

// The patterns below stay linear on a long line: where one part repeats, no two of its alternatives, and not the part
// after it, can take the same characters in more than one way.

// What may stand before a credit on its line: space, emphasis, the openers of a quote, list, bracket, comment or HTML
// tag, and the robot sign.
const OPENERS =
	/^(?:\s|[>*_~+[(-]|\d{1,3}[.)](?=\s)|<!--|<\/?[a-z][^<>]*>|\u{1F916}\uFE0F?|:robot(?:_face)?:|\(robot\))*/u;

const afterOpeners = (pattern) => new RegExp(OPENERS.source + pattern.source, "iu");

const TRAILER = afterOpeners(/(?:co-authored-by|signed-off-by)[*_~`]*\s*:(.*)$/);
const SESSION_LINE = afterOpeners(/claude-session[*_~`]*\s*:/);
// Only where the line, a link, closing markup or punctuation follows the name: a sentence that goes on passes.
const GENERATED = afterOpeners(
	/generated\s+(?:with|by)\s(?:\s|[*_~`[]|<[^<>]*>)*claude[\s-]+code(?=\s*(?:$|[<([]|-->|https?:)|[.,;:!?)\]*_~`])/,
);
// A link: with a scheme or "www.", as a markdown target, or a session's own address. Not the bare words in prose.
const SESSION_LINK =
	/(?:https?:\/\/(?:www\.)?|\bwww\.|\]\(\s*)claude\.ai\/code(?![a-z0-9-])|(?<![a-z0-9.-])claude\.ai\/code\/session_/i;

/** What is wrong with one line of a commit message or of a pull request's title or text, or null. */
export function lineProblem(line) {
	const trailer = TRAILER.exec(line)?.[1];
	if (trailer !== undefined && (TOOL_ADDRESS.test(trailer) || TOOL_NAME.test(trailer.split("<")[0])))
		return "a co-author or sign-off line for an AI tool";
	if (SESSION_LINE.test(line)) return "a session line of an AI tool";
	if (SESSION_LINK.test(line)) return "a link to an AI tool's session";
	if (GENERATED.test(line)) return 'a "Generated with" line of an AI tool';
	return null;
}

/** Text from a commit or pull request, on one line and cut short, safe to print in a workflow log. */
export function quoted(text) {
	const cut = text.length > 120 ? `${text.slice(0, 117)}...` : text;
	// "##[" starts a workflow command anywhere in a line; JSON.stringify keeps the text on its own line.
	return JSON.stringify(cut).replaceAll("##[", "## [");
}

function lineProblems(text) {
	return (text ?? "").split(/\r\n|\r|\n/).flatMap((line, index) => {
		const problem = lineProblem(line);
		return problem ? [{ number: index + 1, line: line.trim(), problem }] : [];
	});
}

/** Problems of `commits` ({ sha, authorName, authorEmail, committerName, committerEmail, message }). */
export function commitProblems(commits) {
	return commits.flatMap((commit) => {
		const where = `Commit ${commit.sha.slice(0, 10)} ${quoted(commit.message.split("\n")[0])}`;
		const people = [
			["author", commit.authorName, commit.authorEmail],
			["committer", commit.committerName, commit.committerEmail],
		]
			.filter(([, name, email]) => TOOL_NAME.test(name) || TOOL_ADDRESS.test(email))
			.map(([role, name, email]) => `${where}: the ${role} is ${quoted(`${name} <${email}>`)}.`);
		const lines = lineProblems(commit.message).map(
			({ number, line, problem }) => `${where}: line ${number} of its message is ${problem}: ${quoted(line)}.`,
		);
		return [...people, ...lines];
	});
}

/** Problems of a pull request's title and text. */
export function textProblems({ title, body }) {
	return [
		...lineProblems(title).map(({ line, problem }) => `The title has ${problem}: ${quoted(line)}.`),
		...lineProblems(body).map(
			({ number, line, problem }) => `Line ${number} of the pull request text is ${problem}: ${quoted(line)}.`,
		),
	];
}
