import { z } from "zod";
import { getEmailAddress, splitEmailAddressList } from "@/lib/email/address";
import { FOLDER_COLOR_VALUES } from "@/lib/folders/colors";
import { isUndoSendSeconds } from "@/lib/email/undo-send-utils";
import { AGENT_MAX_STEPS_MAX, AGENT_MAX_STEPS_MIN } from "@/lib/agent/step-limit-utils";
import { TASK_INSTRUCTIONS_MAX_CHARS } from "@/lib/agent/instruction-utils";
import { ASSISTANT_EMAIL_DAILY_LIMIT_MAX, ASSISTANT_EMAIL_DAILY_LIMIT_MIN } from "@/lib/agent/email/daily-limit-utils";
import { instructionText } from "@/lib/agent/instruction-schema";
import { isPublicHttpUrl } from "@/lib/security/outbound-url";
import { WEBHOOK_EVENT_VALUES } from "@/lib/modules/webhook-events-utils";

/**
 * Recipients arrive either as one comma-separated header string (the composer)
 * or as an array (the public API). Both normalise to a trimmed list of entries
 * that still carry their display names.
 */
const recipientListSchema = z
	.union([z.string().max(5000), z.array(z.string().trim().min(3).max(500)).max(50)])
	.transform((value) => (Array.isArray(value) ? value : splitEmailAddressList(value)))
	.refine((list) => list.length <= 50, "A message can have at most 50 recipients per field")
	.refine((list) => list.every((entry) => getEmailAddress(entry).includes("@")), "Enter valid email addresses");

const messageIdListSchema = z
	.union([z.string().max(5000), z.array(z.string().max(998)).max(50)])
	.transform((value) => (Array.isArray(value) ? value.join(" ") : value));

export const sendEmailSchema = z.object({
	from: z.string().min(3).max(500),
	to: recipientListSchema.refine((list) => list.length > 0, "At least one recipient is required"),
	cc: recipientListSchema.optional(),
	bcc: recipientListSchema.optional(),
	subject: z.string().min(1).max(500),
	inReplyTo: z.string().max(998).optional(),
	references: messageIdListSchema.optional(),
	threadId: z.string().max(998).optional(),
	html: z
		.string()
		.max(2 * 1024 * 1024)
		.optional(),
	text: z
		.string()
		.max(2 * 1024 * 1024)
		.optional(),
	mailboxId: z.string().min(1).max(200),
	scheduledAt: z.string().datetime().optional(),
	/** Addresses on the sender's bounce and complaint list that the sender confirmed after a refusal named them. */
	confirmedSuppressed: z.array(z.string().max(320)).max(50).optional(),
	attachments: z
		.array(
			z.object({
				filename: z.string().min(1).max(255),
				type: z.string().min(1).max(255).default("application/octet-stream"),
				contentBase64: z
					.string()
					.min(1)
					.max(14 * 1024 * 1024),
			}),
		)
		.max(10)
		.optional(),
});

export const registerSchema = z.object({
	email: z.string().email(),
	password: z.string().min(8),
	name: z.string().min(1),
});

/**
 * Plus-addressing: mail to `name+tag@domain` is delivered to `name@domain` (delivery folds the tag, see
 * `normalizeRecipientLocalPart`), so a new mailbox, alias or account name may not hold a `+` of its own: it could
 * never be told apart from a tagged address. Names that already have one keep working.
 */
export const PLUS_TAG_MESSAGE = "An address cannot contain +: mail to name+anything@ already reaches name@.";
const hasNoPlusTag = (value: string) => !value.includes("+");

/** Whether a failed parse was refused for a `+` in a name, so the route can say why instead of a generic answer. */
export function refusedPlusTag(error: z.ZodError): boolean {
	return error.issues.some((issue) => issue.message === PLUS_TAG_MESSAGE);
}

/** The MX records a person agreed to replace; refused unless they are still exactly the ones there. */
const confirmedMxRecordsSchema = z
	.array(z.object({ content: z.string().max(1024), priority: z.number().int().min(0).max(65535) }))
	.max(200)
	.optional();

/** What the catch-all did when the person agreed to replace it; refused unless it still does exactly that. */
const confirmedCatchAllSchema = z
	.array(z.object({ type: z.string().max(40), value: z.array(z.string().max(1024)).max(100).default([]) }))
	.max(20)
	.optional();

export const firstRunRegisterSchema = z.object({
	domain: z.string().min(3),
	enableSending: z.boolean().optional(),
	confirmedMxRecords: confirmedMxRecordsSchema,
	confirmedCatchAll: confirmedCatchAllSchema,
	skipDns: z.boolean().optional(),
	/** The setup page's "Usage statistics" switch; without it the install stays undecided and gets the notice. */
	usageStatistics: z.boolean().optional(),
	username: z
		.string()
		.min(1)
		.max(64)
		.regex(/^[a-zA-Z0-9._%+-]+$/)
		.refine(hasNoPlusTag, PLUS_TAG_MESSAGE),
	password: z.string().min(8),
	resetEmail: z.string().email(),
});

export const primaryDomainRegisterSchema = z.object({
	username: z
		.string()
		.min(1)
		.max(64)
		.regex(/^[a-zA-Z0-9._%+-]+$/)
		.refine(hasNoPlusTag, PLUS_TAG_MESSAGE),
	password: z.string().min(8),
	resetEmail: z.string().email(),
});

export const setupDomainSchema = z.object({
	hostname: z.string().min(3),
});

export const addDomainSchema = z.object({
	hostname: z.string().min(3),
	enableRouting: z.boolean().optional(),
	enableSending: z.boolean().optional(),
	replaceMxRecords: z.boolean().optional(),
	/** The other service's MX records the person saw and agreed to delete; refused unless they are still the same. */
	confirmedMxRecords: confirmedMxRecordsSchema,
	confirmedCatchAll: confirmedCatchAllSchema,
	/** Record the domain without checking or changing DNS; a dashboard warning shows until it is marked done. */
	skipDns: z.boolean().optional(),
	/** Which service sends mail for the domain; derived from `enableSending` when omitted. */
	sendingProvider: z.enum(["none", "cloudflare", "resend", "ses"]).optional(),
	/** Which service receives mail for the domain; Cloudflare Email Routing when omitted. */
	receivingProvider: z.enum(["none", "cloudflare", "resend", "ses"]).optional(),
});

export const loginSchema = z.object({
	email: z.string().email(),
	password: z.string().min(1),
});

export const passwordResetRequestSchema = z.object({
	email: z.string().trim().email(),
});

export const passwordResetConfirmSchema = z.object({
	token: z.string().min(8).max(200),
	password: z.string().min(8).max(128),
});

export const mfaVerifySchema = z.object({
	challengeToken: z.string().min(8).max(200),
	code: z.string().trim().min(6).max(32),
});

export const mfaConfirmSchema = z.object({
	code: z.string().trim().min(6).max(12),
});

export const mfaDisableSchema = z.object({
	password: z.string().min(1),
	code: z.string().trim().min(6).max(32),
});

const base64Url = (max: number) =>
	z
		.string()
		.min(1)
		.max(max)
		.regex(/^[A-Za-z0-9_-]+$/);

/** Re-authentication before a passkey is added or removed: the password, or a code from the authenticator app. */
export const passkeyReauthSchema = z
	.object({
		password: z.string().min(1).max(128).optional(),
		code: z.string().trim().min(6).max(12).optional(),
	})
	.refine((value) => value.password !== undefined || value.code !== undefined);

export const passkeyRegistrationSchema = z.object({
	ceremonyId: z.string().min(8).max(200),
	name: z.string().max(200).nullish(),
	credential: z.object({
		id: base64Url(1400),
		rawId: base64Url(1400),
		type: z.literal("public-key"),
		response: z.object({
			clientDataJSON: base64Url(4096),
			attestationObject: base64Url(16_384),
			transports: z.array(z.string().max(32)).max(8).optional(),
		}),
	}),
});

export const passkeySignInSchema = z.object({
	credential: z.object({
		id: base64Url(1400),
		rawId: base64Url(1400),
		type: z.literal("public-key"),
		response: z.object({
			clientDataJSON: base64Url(4096),
			authenticatorData: base64Url(4096),
			signature: base64Url(1024),
			userHandle: base64Url(128).nullish(),
		}),
	}),
});

/** A step-up proof: the password, a code from the authenticator app, or a passkey answering a step-up challenge. */
export const stepUpProofSchema = z.union([
	z.object({ password: z.string().min(1).max(128) }).strict(),
	z.object({ code: z.string().trim().min(6).max(12) }).strict(),
	passkeySignInSchema.extend({ ceremonyId: z.string().min(8).max(200) }).strict(),
]);

export const domainSchema = z.object({
	hostname: z.string().min(3),
});

export const mailboxSchema = z.object({
	domainId: z.string().min(1),
	ownerUserId: z.string().min(1).optional(),
	localPart: z.string().min(1).max(64).refine(hasNoPlusTag, PLUS_TAG_MESSAGE),
	displayName: z.string().optional(),
	type: z.enum(["personal", "shared"]).optional(),
	/** Left out: the dashboard keeps the mailbox to its own domain, the admin API and MCP use all domains as before. */
	useAllDomains: z.boolean().optional(),
});

export const updateManagedAccountSchema = z.object({
	name: z.string().trim().min(1).max(100),
	role: z.enum(["admin", "user"]),
	disabled: z.boolean(),
	canManageMailboxes: z.boolean(),
	canManageDomains: z.boolean().optional(),
	canManageUsers: z.boolean().optional(),
	forwardingEmail: z.preprocess(
		(value) => (typeof value === "string" ? value.trim() : value),
		z
			.string()
			.email()
			.or(z.literal(""))
			.nullable()
			.optional()
			.transform((value) => (value === undefined ? undefined : value || null)),
	),
	/** Set a new password for the account; every session of that user is revoked. */
	password: z.preprocess(
		(value) => (typeof value === "string" ? value.trim() : value),
		z
			.string()
			.min(8)
			.max(128)
			.or(z.literal(""))
			.optional()
			.transform((value) => value || null),
	),
});

export const createAccountSchema = z.object({
	domainId: z.string().min(1),
	username: z
		.string()
		.min(1)
		.max(64)
		.regex(/^[a-zA-Z0-9._%+-]+$/)
		.refine(hasNoPlusTag, PLUS_TAG_MESSAGE),
	password: z.string().min(8),
	name: z.string().trim().min(1).max(100).optional(),
	resetEmail: z.preprocess(
		(value) => (typeof value === "string" ? value.trim() : value),
		z
			.string()
			.email()
			.or(z.literal(""))
			.optional()
			.transform((value) => value || null),
	),
});

export const createMailboxAliasSchema = z.object({
	domainId: z.string().min(1),
	localPart: z
		.string()
		.trim()
		.min(1)
		.max(64)
		.regex(/^[a-zA-Z0-9._%+-]+$/)
		.refine(hasNoPlusTag, PLUS_TAG_MESSAGE)
		.transform((value) => value.toLowerCase()),
});

export const createUserAccountSchema = z.object({
	username: z
		.string()
		.trim()
		.min(1)
		.max(64)
		.regex(/^[a-zA-Z0-9._%+-]+$/)
		.refine(hasNoPlusTag, PLUS_TAG_MESSAGE),
	domainId: z.string().min(1),
	password: z.string().min(8).max(128),
	role: z.enum(["admin", "user"]).default("user"),
	// Existing API/MCP clients retain the previous behavior when this is omitted.
	useAllDomains: z.boolean().default(true),
	aliases: z.array(createMailboxAliasSchema).default([]),
});

export const updateAccountSchema = z.object({
	email: z.string().email().optional(),
	name: z.string().trim().min(1).max(100),
	disabled: z.boolean().optional(),
	password: z.preprocess(
		(value) => (typeof value === "string" ? value.trim() : value),
		z
			.string()
			.min(8)
			.or(z.literal(""))
			.optional()
			.transform((value) => value || null),
	),
});

export const mailboxAccessSchema = z.object({
	userId: z.string().min(1),
	permission: z.enum(["read_only", "send_as", "send_on_behalf", "full_access"]),
});

export const accountMailboxAccessSchema = z.object({
	mailboxId: z.string().min(1),
	permission: z.enum(["read_only", "send_as", "send_on_behalf", "full_access"]),
});

export const accountMailboxSchema = z.object({
	domainId: z.string().min(1),
	localPart: z
		.string()
		.min(1)
		.max(64)
		.regex(/^[a-zA-Z0-9._%+-]+$/)
		.refine(hasNoPlusTag, PLUS_TAG_MESSAGE),
	displayName: z.string().trim().max(100).optional(),
});

export const updateMailboxSchema = z.object({
	displayName: z.string().max(100).nullable().optional(),
	signature: z.string().max(10_000).nullable().optional(),
	autoReplyEnabled: z.boolean().optional(),
	autoReplySubject: z.string().trim().max(200).optional(),
	autoReplyBody: z.string().max(10_000).optional(),
	useAllDomains: z.boolean().optional(),
});

export const folderSchema = z.object({
	mailboxId: z.string().min(1),
	name: z.string().trim().min(1).max(80),
	/** Sent only when a person picked a colour; leaving it out stores the default blue as "not picked". */
	color: z.enum(FOLDER_COLOR_VALUES).optional(),
});

export const folderUpdateSchema = z
	.object({
		name: z.string().trim().min(1).max(80).optional(),
		/** Choosing a colour marks it as picked (`color_is_custom`), the default blue included. */
		color: z.enum(FOLDER_COLOR_VALUES).optional(),
	})
	.refine((value) => value.name !== undefined || value.color !== undefined, { message: "Nothing to change" });

/** Where a deleted folder's mail goes; left out only when the folder holds none. */
export const folderDeleteSchema = z.object({
	moveTo: z.enum(["inbox", "archive"]).optional(),
});

export const updateProfileSchema = z.object({
	name: z.string().trim().min(1).max(100),
	resetEmail: z.preprocess(
		(value) => (typeof value === "string" ? value.trim() : value),
		z
			.string()
			.email()
			.or(z.literal(""))
			.transform((value) => value || null),
	),
	forwardingEmail: z.preprocess(
		(value) => (typeof value === "string" ? value.trim() : value),
		z
			.string()
			.email()
			.or(z.literal(""))
			.optional()
			.transform((value) => (value === undefined ? undefined : value || null)),
	),
});

export const updateForwardingEmailSchema = z.object({
	forwardingEmail: z.preprocess(
		(value) => (typeof value === "string" ? value.trim() : value),
		z
			.string()
			.email()
			.or(z.literal(""))
			.transform((value) => value || null),
	),
});

export const updateShortcutsSettingsSchema = z.object({
	enabled: z.boolean(),
});

export const updateSpamSettingsSchema = z.object({
	enabled: z.boolean(),
});

export const updateTrashRetentionSettingsSchema = z.object({
	days: z.number().int().min(1).max(365).nullable(),
});

export const updateRecipientAddressSettingsSchema = z.object({
	enabled: z.boolean(),
});

export const updateSendingSettingsSchema = z
	.object({
		previewEnabled: z.boolean().optional(),
		undoSeconds: z.number().int().refine(isUndoSendSeconds, "Unsupported undo window").optional(),
	})
	.refine((input) => input.previewEnabled !== undefined || input.undoSeconds !== undefined, "Nothing to update");

const personalInstruction = instructionText(TASK_INSTRUCTIONS_MAX_CHARS);

/** A personal settings update: the step limit, the user's own instructions, or both. */
export const updateAssistantSettingsSchema = z
	.object({
		maxSteps: z.number().int().min(AGENT_MAX_STEPS_MIN).max(AGENT_MAX_STEPS_MAX).optional(),
		instructions: z
			.object({
				general: personalInstruction,
				chat: personalInstruction,
				draft: personalInstruction,
				summary: personalInstruction,
			})
			.strict()
			.optional(),
		writingStyle: z.object({ enabled: z.boolean() }).strict().optional(),
		emailAssistant: z
			.object({
				enabled: z.boolean().optional(),
				mailboxId: z.string().min(1).optional(),
				dailyLimit: z
					.number()
					.int()
					.min(ASSISTANT_EMAIL_DAILY_LIMIT_MIN)
					.max(ASSISTANT_EMAIL_DAILY_LIMIT_MAX)
					.optional(),
			})
			.strict()
			.optional(),
	})
	.refine(
		(value) =>
			value.maxSteps !== undefined ||
			value.instructions !== undefined ||
			value.writingStyle !== undefined ||
			value.emailAssistant !== undefined,
	);

export const undoSendSchema = z.object({
	messageId: z.string().min(1).max(200),
});

export const changePasswordSchema = z.object({
	currentPassword: z.string().min(1),
	newPassword: z.string().min(8).max(128),
});

export const routingRuleSchema = z.object({
	domainId: z.string().optional(),
	pattern: z.string().trim().min(1).max(200).optional(),
	matchField: z.enum(["email", "content", "title"]).default("email"),
	matchOperator: z.enum(["contains", "exact"]).default("contains"),
	matchValue: z.string().trim().min(1).max(500),
	action: z.enum(["store", "forward", "reject", "spam", "trash"]).optional(),
	mailboxId: z.string().min(1),
	folderId: z.string().optional(),
	destination: z.string().min(1).optional(),
	forwardTo: z.string().email().optional(),
	priority: z.number().int().default(0),
});

/**
 * Rules run against every inbound message, including its whole body, so a pattern that can
 * backtrack catastrophically would stall mail intake. Nested quantifiers such as `(a+)+` and
 * backreferences are the usual causes, so both are refused along with long patterns. This
 * is a heuristic: ambiguous alternation such as `(a|aa)+` still passes.
 */
function regexPatternProblem(pattern: string): string | null {
	try {
		new RegExp(pattern);
	} catch {
		return "Enter a valid regular expression";
	}
	if (pattern.length > 200) return "Regular expressions are limited to 200 characters";
	if (/\\[1-9k]/.test(pattern)) return "Backreferences are not supported";
	if (/\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)[+*{]/.test(pattern))
		return "Nested repetition like (a+)+ is not supported";
	return null;
}

export const domainRoutingRuleSchema = z
	.object({
		domainId: z.string().min(1),
		name: z.string().trim().max(120).optional(),
		enabled: z.boolean().default(true),
		matchField: z.enum(["recipient", "sender", "title", "content"]).default("recipient"),
		matchOperator: z.enum(["contains", "exact", "starts_with", "ends_with", "regex"]).default("contains"),
		matchValue: z.string().trim().min(1).max(500),
		action: z.enum(["store", "forward", "reject"]),
		mailboxId: z.string().min(1).nullish(),
		// The rule dialog submits forwardTo for every action, so blank means "not forwarding".
		forwardTo: z.preprocess(
			(value) => (typeof value === "string" ? value.trim() || null : value),
			z.string().email().nullish(),
		),
		keepCopy: z.boolean().default(false),
		rejectReason: z.string().trim().max(200).nullish(),
		priority: z.number().int().min(0).max(1000).default(0),
	})
	.superRefine((value, ctx) => {
		if (value.action === "store" && !value.mailboxId) {
			ctx.addIssue({
				code: "custom",
				path: ["mailboxId"],
				message: "Choose the mailbox that should receive matching mail",
			});
		}
		if (value.action === "forward" && !value.forwardTo) {
			ctx.addIssue({
				code: "custom",
				path: ["forwardTo"],
				message: "A forwarding destination is required",
			});
		}
		if (value.action === "forward" && value.keepCopy && !value.mailboxId) {
			ctx.addIssue({
				code: "custom",
				path: ["mailboxId"],
				message: "Keeping a copy requires a destination mailbox",
			});
		}
		if (value.matchOperator === "regex") {
			const message = regexPatternProblem(value.matchValue);
			if (message) ctx.addIssue({ code: "custom", path: ["matchValue"], message });
		}
	});

const webhookUrlSchema = z
	.string()
	.url()
	.max(2048)
	.refine(isPublicHttpUrl, "Webhook URLs must be public http or https addresses");

const webhookEventSchema = z.enum(WEBHOOK_EVENT_VALUES);

export const webhookSchema = z.object({
	url: webhookUrlSchema,
	description: z.string().trim().max(200).optional(),
	events: z.array(webhookEventSchema).min(1).max(WEBHOOK_EVENT_VALUES.length),
	maxAttempts: z.number().int().min(1).max(10).default(5),
});

export const webhookUpdateSchema = z.object({
	url: webhookUrlSchema.optional(),
	description: z.string().trim().max(200).nullish(),
	events: z.array(webhookEventSchema).min(1).max(WEBHOOK_EVENT_VALUES.length).optional(),
	enabled: z.boolean().optional(),
	maxAttempts: z.number().int().min(1).max(10).optional(),
	rotateSecret: z.literal(true).optional(),
});

/** PATCH /api/domains/[id]: the "DNS skipped" flag or the on/off switch, one at a time; nothing else. */
export const domainUpdateSchema = z.union([
	z.object({ dnsSkipped: z.boolean() }).strict(),
	z.object({ enabled: z.boolean() }).strict(),
]);
