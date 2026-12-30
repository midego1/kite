import assert from "node:assert/strict";
import test from "node:test";
import { createLogger } from "../src/lib/logger.mjs";
import { bundleModules } from "./support/modules-bundle.mjs";

// worker-utils reads the module manifests, which Node cannot load as raw TypeScript.
const { describeQueueMessage, isInboundQueueMessage, isProviderNotice, queueMetric } = await bundleModules(
	"kite-queue-log-context-",
	[
		["describeQueueMessage, isInboundQueueMessage, queueMetric", "worker-utils.ts"],
		["isProviderNotice", "src/lib/email/provider-notice-utils.ts"],
	],
);

const inbound = {
	from: "sender@example.com",
	to: "private@example.com",
	rawR2Key: "inbound/1700000000000-example_id.eml",
	headers: { subject: "Private subject" },
};

test("queue messages are described by kind without addresses or headers", () => {
	assert.deepEqual(describeQueueMessage(inbound), { kind: "inbound", rawR2Key: inbound.rawR2Key }); // gitleaks:allow not a credential
	assert.deepEqual(describeQueueMessage({ kind: "webhook.retry", deliveryId: "d1" }), { kind: "webhook_retry" });
	assert.deepEqual(describeQueueMessage({ kind: "email.scheduled", jobId: "j1" }), { kind: "outbound" });
	assert.deepEqual(describeQueueMessage({ kind: "agent.draft", jobId: "j1" }), { kind: "agent_draft" });
	assert.deepEqual(describeQueueMessage({ kind: "agent.triage", jobId: "j1" }), { kind: "agent_triage" });
	assert.deepEqual(describeQueueMessage({ kind: "agent.line_summary", jobId: "j1" }), { kind: "agent_line_summary" });
	assert.deepEqual(describeQueueMessage({ kind: "agent.style_backfill", userId: "u1", mailboxId: "m1" }), {
		kind: "agent_style_backfill",
	});
	assert.deepEqual(describeQueueMessage({ kind: "agent.assistant_email", requestId: "aer_1" }), {
		kind: "agent_assistant_email",
	});
	assert.deepEqual(describeQueueMessage({ kind: "import.imap", jobId: "j1" }), { kind: "import" });
	assert.deepEqual(describeQueueMessage({ kind: "search.embed" }), { kind: "search_embed" });
	assert.deepEqual(describeQueueMessage({ kind: "mailbox.purge", mailboxId: "m1" }), { kind: "mailbox_purge" });
	assert.deepEqual(describeQueueMessage({ kind: "backup.run", backupId: "bak_1" }), { kind: "backup" });
	for (const value of [null, "text", 1, {}, { kind: "constructor" }, { kind: "private@example.com" }])
		assert.deepEqual(describeQueueMessage(value), { kind: "unknown" });
});

test("a provider's notice that waited for a restore is work of the inbound queue, and its content stays out of the log", () => {
	const notice = { kind: "inbound.provider_notice", provider: "ses", body: "private", token: "private", cameInAt: 1 };
	assert.ok(isProviderNotice(notice));
	assert.ok(isInboundQueueMessage(notice));
	assert.deepEqual(describeQueueMessage(notice), { kind: "inbound" });
	for (const value of [null, "text", {}, { kind: "email.scheduled" }, inbound])
		assert.equal(isProviderNotice(value), false);
	assert.ok(isInboundQueueMessage(inbound));
	assert.equal(isInboundQueueMessage({ kind: "email.scheduled" }), false);
});

test("an unexpected raw key shape is left out of the context", () => {
	assert.deepEqual(describeQueueMessage({ ...inbound, rawR2Key: "inbound/private@example.com.eml" }), {
		kind: "inbound",
	});
	assert.deepEqual(describeQueueMessage({ ...inbound, rawR2Key: 42 }), { kind: "inbound" });
});

test("queue failure context survives redaction and carries no mail data", () => {
	const lines = [];
	const logger = createLogger("worker", { sink: (line) => lines.push(line) });
	const error = Object.assign(new Error("failed for private@example.com"), { code: "SQLITE_BUSY" });
	logger.error("queue.processing_failed", {
		queue: "kite-inbound",
		messageId: "6f1c0b7e2d",
		attempts: 2,
		...describeQueueMessage(inbound),
		error,
	});
	const entry = JSON.parse(lines[0]);
	assert.deepEqual(entry.fields, {
		queue: "kite-inbound",
		messageId: "6f1c0b7e2d",
		attempts: 2,
		kind: "inbound",
		rawR2Key: inbound.rawR2Key,
		error: { type: "Error", code: "SQLITE_BUSY" },
	});
	assert.doesNotMatch(lines[0], /example\.com|Private subject/);
});

test("inbound enqueue failure context survives redaction", () => {
	const lines = [];
	createLogger("worker", { sink: (line) => lines.push(JSON.parse(line)) }).error("inbound.enqueue_failed", {
		stage: "enqueue",
		rawSize: 2048,
		rawR2Key: inbound.rawR2Key,
		error: new Error("private"),
	});
	assert.deepEqual(lines[0].fields, {
		stage: "enqueue",
		rawSize: 2048,
		rawR2Key: inbound.rawR2Key,
		error: { type: "Error" },
	});
});

test("queue metrics carry kind, queue name and outcome only", () => {
	assert.deepEqual(queueMetric(inbound, "kite-inbound", "retry", 42, 3, "v1"), {
		event: "queue",
		service: "kite",
		name: "inbound",
		detail: "kite-inbound",
		outcome: "retry",
		durationMs: 42,
		attempts: 3,
		version: "v1",
	});
	assert.doesNotMatch(JSON.stringify(queueMetric(inbound, "q", "ack", 1, 1)), /@|Private|inbound\/1700/);
	assert.equal(queueMetric({ kind: "private@example.com" }, "q", "ack", 1, 1).name, "unknown");
});
