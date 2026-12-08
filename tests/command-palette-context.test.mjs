import assert from "node:assert/strict";
import test from "node:test";
import { bundleModules } from "./support/modules-bundle.mjs";

const {
	listMessageCommands,
	listSelectionCommands,
	createPaletteRegistry,
	categoryDigit,
	categoryForDigit,
	listCategories,
	matchesQuery,
} = await bundleModules("kite-command-palette-context-", [
	["listMessageCommands, listSelectionCommands", "src/components/shortcuts/context-command-utils.ts"],
	["createPaletteRegistry", "src/components/shortcuts/palette-registry-utils.ts"],
	["categoryDigit, categoryForDigit, listCategories, matchesQuery", "src/components/shortcuts/palette-utils.ts"],
]);

/** An inbound message in the Inbox of the user's own mailbox, with everything on offer. */
const message = (overrides = {}) => ({
	status: "received",
	direction: "inbound",
	read: true,
	busy: false,
	readOnly: false,
	cannotAnswer: false,
	canReplyAll: true,
	canForward: true,
	snoozable: true,
	deleteForever: false,
	hasUnsubscribeUrl: true,
	canPrint: true,
	printConversation: false,
	translateLabel: "Translate",
	canSummarizeMessage: false,
	listSelectionCount: 0,
	glass: false,
	moduleSlots: [{ id: "finance.track-message", label: "Track as subscription" }],
	...overrides,
});

const extras = (overrides = {}) => ({
	starred: false,
	summary: { scope: "message", available: true },
	notes: { count: 0 },
	printShortcut: "Ctrl P",
	...overrides,
});

const ids = (specs) => specs.map((spec) => spec.id);
const list = (state, more) => ids(listMessageCommands(message(state), extras(more)));
const byId = (specs) => Object.fromEntries(specs.map((spec) => [spec.id, spec]));

test("an inbound message offers every action, Reply first and Delete last", () => {
	assert.deepEqual(list(), [
		"reply",
		"reply-all",
		"forward",
		"archive",
		"snooze",
		"move",
		"mark",
		"star",
		"summarize",
		"translate",
		"notes",
		"slot:finance.track-message",
		"print",
		"pdf",
		"original",
		"unsubscribe",
		"block",
		"spam",
		"phishing",
		"trash",
	]);
});

test("commands carry the reader's keys", () => {
	const specs = byId(listMessageCommands(message(), extras()));
	assert.equal(specs.reply.shortcut, "r");
	assert.equal(specs["reply-all"].shortcut, "a");
	assert.equal(specs.forward.shortcut, "f");
	assert.equal(specs.archive.shortcut, "e");
	assert.equal(specs.spam.shortcut, "!");
	assert.equal(specs.trash.shortcut, "#");
	assert.equal(specs.print.shortcut, "Ctrl P");
	assert.equal(specs.snooze.shortcut, undefined);
});

test("with rows checked, e and # belong to the list and are not shown on the message", () => {
	const specs = byId(listMessageCommands(message({ listSelectionCount: 2 }), extras()));
	assert.equal(specs.archive.shortcut, undefined);
	assert.equal(specs.trash.shortcut, undefined);
	assert.equal(specs.reply.shortcut, "r");
});

test("words follow the message's state", () => {
	const unread = byId(listMessageCommands(message({ read: false }), extras({ starred: true, notes: { count: 2 } })));
	assert.equal(unread.mark.title, "Mark as read");
	assert.equal(unread.star.title, "Remove star");
	assert.equal(unread.notes.title, "Notes");
	const conversation = byId(
		listMessageCommands(
			message({ printConversation: true }),
			extras({ summary: { scope: "thread", available: true } }),
		),
	);
	assert.equal(conversation.mark.title, "Mark as unread");
	assert.equal(conversation.notes.title, "Add a note");
	assert.equal(conversation.summarize.title, "Summarize conversation");
	assert.equal(conversation.print.title, "Print conversation");
	assert.equal(conversation.pdf.title, "Download conversation as PDF");
});

test("AI commands appear only while AI can be used on the message", () => {
	const off = list({ translateLabel: null }, { summary: { scope: "message", available: false } });
	for (const id of ["summarize", "summarize-message", "translate"]) assert.ok(!off.includes(id), id);
	assert.ok(!list({}, { summary: null }).includes("summarize"));
	const thread = { summary: { scope: "thread", available: true } };
	assert.ok(list({ canSummarizeMessage: true }, thread).includes("summarize-message"));
});

test("Unsubscribe needs a list header", () => {
	assert.ok(!list({ hasUnsubscribeUrl: false }).includes("unsubscribe"));
});

test("sent mail is not reported, blocked, unsubscribed or snoozed", () => {
	const sent = list({ status: "sent", direction: "outbound", snoozable: false });
	for (const id of ["unsubscribe", "block", "spam", "phishing", "snooze"]) assert.ok(!sent.includes(id), id);
	for (const id of ["reply", "forward", "archive", "move", "trash"]) assert.ok(sent.includes(id), id);
});

test("read-only mail can be read, marked and printed, never answered, moved or deleted", () => {
	const shared = list({ readOnly: true, cannotAnswer: true });
	assert.deepEqual(shared, [
		"mark",
		"star",
		"summarize",
		"translate",
		"notes",
		"slot:finance.track-message",
		"print",
		"pdf",
		"original",
	]);
});

test("nothing that changes the message is offered while an action runs", () => {
	const busy = list({ busy: true });
	for (const id of ["archive", "snooze", "move", "mark", "unsubscribe", "block", "spam", "phishing", "trash"])
		assert.ok(!busy.includes(id), id);
	assert.ok(busy.includes("print"));
});

test("a draft is continued, not answered or filed", () => {
	const draft = listMessageCommands(
		message({ status: "draft", direction: "outbound", snoozable: false, canReplyAll: false, glass: true }),
		extras(),
	);
	assert.equal(draft[0].id, "edit-draft");
	assert.equal(draft[0].shortcut, "r");
	for (const id of ["reply", "forward", "archive", "move", "mark"]) assert.ok(!ids(draft).includes(id), id);
	assert.ok(ids(draft).includes("trash"));
	assert.equal(listMessageCommands(message({ status: "draft" }), extras())[0].shortcut, undefined);
});

test("trash and spam delete forever, and archived or spam mail drops what it already is", () => {
	const trash = byId(listMessageCommands(message({ status: "trash", deleteForever: true }), extras()));
	assert.equal(trash.trash.title, "Delete forever");
	assert.equal(trash.trash.shortcut, undefined);
	assert.ok(!list({ status: "spam" }).includes("spam"));
	assert.ok(!list({ status: "archived" }).includes("archive"));
});

test("a star or notes the reader does not show are not offered", () => {
	const bare = list({ moduleSlots: [] }, { starred: null, notes: null });
	assert.ok(!bare.includes("star"));
	assert.ok(!bare.includes("notes"));
	assert.ok(!bare.some((id) => id.startsWith("slot:")));
});

const item = (id, action, overrides = {}) => ({
	id,
	action,
	label: id,
	icon: () => null,
	disabled: false,
	...overrides,
});
const selection = (overrides = {}) => ({
	count: 2,
	actions: [item("trash", "trash"), item("archive", "archive"), item("markRead", "read"), item("spam", "spam")],
	moveTargets: [{ value: "archive", label: "Archived", icon: () => null }],
	folders: [],
	phishing: true,
	glass: false,
	run: () => {},
	clear: () => {},
	...overrides,
});

test("a selection offers the toolbar's actions, marking first so Enter never moves mail", () => {
	assert.deepEqual(ids(listSelectionCommands(selection())), [
		"markRead",
		"archive",
		"move",
		"spam",
		"phishing",
		"trash",
		"clear",
	]);
});

test("selection keys are the list's own, and Shift marking is the glass list's", () => {
	const classic = byId(listSelectionCommands(selection()));
	assert.equal(classic.archive.shortcut, "e");
	assert.equal(classic.trash.shortcut, "#");
	assert.equal(classic.markRead.shortcut, undefined);
	assert.equal(byId(listSelectionCommands(selection({ glass: true }))).markRead.shortcut, "Shift I");
});

test("what the toolbar greys out is left out, and drafts only delete", () => {
	const readOnly = selection({
		actions: [item("trash", "trash", { disabled: true }), item("markRead", "read")],
		moveTargets: [],
		phishing: false,
	});
	assert.deepEqual(ids(listSelectionCommands(readOnly)), ["markRead", "clear"]);
	const drafts = selection({ actions: [item("trash", "trash")], moveTargets: [], phishing: false });
	assert.deepEqual(ids(listSelectionCommands(drafts)), ["trash", "clear"]);
});

test("the registry reads each source when asked, the one mounted last first", () => {
	const registry = createPaletteRegistry();
	let changes = 0;
	registry.subscribe(() => changes++);
	let first = { messageId: "a" };
	registry.add("star", () => first);
	const removeSecond = registry.add("star", () => ({ messageId: "b" }));
	registry.add("star", () => null);
	first = { messageId: "a2" };
	assert.deepEqual(
		registry.all("star").map((source) => source.messageId),
		["b", "a2"],
	);
	const before = registry.version();
	removeSecond();
	assert.ok(registry.version() > before);
	assert.equal(changes, 4);
	assert.deepEqual(registry.all("tour"), []);
});

test("the categories of the selection and the open message come right after All", () => {
	const context = [{ id: "message", label: "This message", icon: () => null }];
	const categories = listCategories([], [], [], () => null, context);
	assert.deepEqual(ids(categories).slice(0, 3), ["all", "message", "pages"]);
});

test("a row is found by its words or its keywords", () => {
	const row = { title: "Archiveren", keywords: ["Archive"] };
	assert.ok(matchesQuery(row, "archive"));
	assert.ok(matchesQuery(row, "archiv"));
	assert.ok(matchesQuery(row, "  "));
	assert.ok(!matchesQuery(row, "delete"));
});

test("a running action takes Reply, Reply all and Forward away, as on the toolbar", () => {
	const commands = list({ busy: true });
	for (const id of ["reply", "reply-all", "forward"]) assert.ok(!commands.includes(id), id);
});

test("a one-message conversation lists Summarize once", () => {
	const one = list({ canSummarizeMessage: true });
	assert.ok(one.includes("summarize"));
	assert.ok(!one.includes("summarize-message"));
	const thread = list({ canSummarizeMessage: true }, { summary: { scope: "thread", available: true } });
	assert.ok(thread.includes("summarize"));
	assert.ok(thread.includes("summarize-message"));
});

test("Translate is found by its English word whatever the interface language", () => {
	const { translate } = byId(listMessageCommands(message({ translateLabel: "Vertalen" }), extras()));
	assert.ok(matchesQuery({ title: translate.text, keywords: translate.keywords }, "translate"));
});

test("a category keeps its number key when a message is open or rows are checked", () => {
	const plain = listCategories([], [], [], () => null);
	const context = [
		{ id: "selection", label: "Selected messages", icon: null },
		{ id: "message", label: "This message", icon: null },
	];
	const open = listCategories([], [], [], () => null, context);
	for (let digit = 1; digit <= 9; digit += 1)
		assert.equal(categoryForDigit(open, digit), categoryForDigit(plain, digit), String(digit));
	assert.equal(categoryDigit(open, "pages"), 2);
	assert.equal(categoryDigit(open, "selection"), null);
	assert.equal(categoryDigit(open, "message"), null);
});
