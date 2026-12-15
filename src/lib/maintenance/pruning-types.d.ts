export type PruningPolicy = {
	outboundJobsDays: number;
	webhookDeliveriesDays: number;
	autoReplyDeliveriesDays: number;
	expiredSessionsDays: number;
	expiredLoginChallengesDays: number;
	expiredPasswordResetTokensDays: number;
	agentActionsDays: number;
	staleSummariesDays: number;
	mcpToolCallAuditDays: number;
	unsubscribeAuditDays: number;
	/** Assistant by email request rows (docs/specs/assistant-by-email.md §12): 30 days, like a chat conversation. */
	assistantEmailRequestsDays: number;
	/** A `queued`/`running` request whose job never finished: its raw object is swept after this many days. */
	assistantEmailStaleRawDays: number;
	/** The calendar change log (B9 of the macOS plan); a state older than what is left answers `cannotCalculateChanges`. */
	calendarChangesDays: number;
	/** The mail change log (B2 of the macOS plan); a JMAP state that needs a pruned row answers `cannotCalculateChanges`. */
	mailChangesDays: number;
};

export type PruningResult = Record<string, number>;
