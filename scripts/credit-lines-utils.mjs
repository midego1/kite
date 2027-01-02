/**
 * The rules of the "Credit lines" pull request check (scripts/credit-lines-check.mjs): which commits and which
 * lines of a pull request's title and text carry a credit for an AI tool. Only the credit forms below count; the
 * word "Claude" on its own is ordinary text, since Kite works with AI models.
 */

/** Whose pull requests are checked. Everyone else's pass. */
export const CHECKED_AUTHOR = "midego1";

const TOOL_ACCOUNT = /^claude(\[bot\])?$/i;
const TOOL_ADDRESS = /@(?:[a-z0-9-]+\.)*anthropic\.com(?![a-z0-9-]|\.[a-z0-9])/i;
// "Claude" as a word of its own in a co-author's name: not "Claudette" or "Jean-Claude".
const TOOL_IN_NAME = /(?<![\p{L}\p{N}_-])claude(?![\p{L}\p{N}_-])/iu;

const CO_AUTHOR = /^\s*co-authored-by\s*:(.*)$/i;
const SESSION_LINE = /^\s*claude-session\s*:/i;
// A link: with a scheme or "www.", as a markdown target, or a session's own address. Not the bare words in prose.
const SESSION_LINK =
	/(?:https?:\/\/(?:www\.)?|\bwww\.|\]\(\s*)claude\.ai\/code(?![a-z0-9-])|(?<![a-z0-9.-])claude\.ai\/code\/session_/i;
// At the start of a line, after at most emphasis marks and the robot sign, with a capital G as the credit has.
const GENERATED =
	/^[\s*_~]*(?:(?:\u{1F916}\uFE0F?|:robot(?:_face)?:)[\s*_~]*)?Generated\s+(?:with|by)\s+[\s*_~`[]*[Cc]laude[\s-]+[Cc]ode(?![\p{L}\p{N}_])/u;

/** What is wrong with one line of a commit message or of a pull request's title or text, or null. */
export function lineProblem(line) {
	const coAuthor = CO_AUTHOR.exec(line)?.[1];
	if (coAuthor !== undefined && (TOOL_ADDRESS.test(coAuthor) || TOOL_IN_NAME.test(coAuthor.split("<")[0])))
		return "a co-author line for an AI tool";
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
			.filter(([, name, email]) => TOOL_ACCOUNT.test(name.trim()) || TOOL_ADDRESS.test(email))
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
