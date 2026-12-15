import { CAPABILITY_CORE, CAPABILITY_MAIL, CAPABILITY_SUBMISSION, LIMITS } from "./constants";
import type { JmapContext } from "./types";

/** The Session object (RFC 8620 §2). One account per API key: the key's user. */
export function buildSession(ctx: JmapContext, sessionState: string) {
	const base = `${ctx.origin}/jmap`;
	const moduleCapabilities = ctx.modules?.capabilities ?? {};
	return {
		capabilities: {
			...moduleCapabilities,
			[CAPABILITY_CORE]: {
				maxSizeUpload: LIMITS.maxSizeUpload,
				maxConcurrentUpload: 4,
				maxSizeRequest: LIMITS.maxSizeRequest,
				maxConcurrentRequests: 4,
				maxCallsInRequest: LIMITS.maxCallsInRequest,
				maxObjectsInGet: LIMITS.maxObjectsInGet,
				maxObjectsInSet: LIMITS.maxObjectsInSet,
				collationAlgorithms: ["i;ascii-casemap", "i;unicode-casemap"],
			},
			[CAPABILITY_MAIL]: {},
			[CAPABILITY_SUBMISSION]: {},
		},
		accounts: {
			[ctx.accountId]: {
				name: ctx.auth.email,
				isPersonal: true,
				// An app token that may only read mail says so (RFC 8620 §2), whatever it may do in Calendar or Drive;
				// keys and app passwords may write.
				isReadOnly:
					!!ctx.auth.app && !ctx.auth.app.scopes.some((scope) => scope === "mail:organize" || scope === "mail:send"),
				accountCapabilities: {
					...moduleCapabilities,
					[CAPABILITY_MAIL]: {
						maxMailboxesPerEmail: 1,
						maxMailboxDepth: 2,
						maxSizeMailboxName: 80,
						maxSizeAttachmentsPerEmail: LIMITS.maxSizeAttachmentsPerEmail,
						emailQuerySortOptions: ["receivedAt", "sentAt", "subject", "from", "size", "hasKeyword"],
						mayCreateTopLevelMailbox: false,
					},
					[CAPABILITY_SUBMISSION]: {
						maxDelayedSend: 0,
						submissionExtensions: {},
					},
				},
			},
		},
		primaryAccounts: {
			[CAPABILITY_MAIL]: ctx.accountId,
			[CAPABILITY_SUBMISSION]: ctx.accountId,
		},
		username: ctx.auth.email,
		apiUrl: `${base}/api`,
		downloadUrl: `${base}/download/{accountId}/{blobId}/{name}?type={type}`,
		uploadUrl: `${base}/upload/{accountId}`,
		eventSourceUrl: `${base}/eventsource?types={types}&closeafter={closeafter}&ping={ping}`,
		state: sessionState,
	};
}
