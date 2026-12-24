"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { primaryLanguage } from "@/lib/agent/summaries/summary-utils";
import type { SummaryScope, SummaryState } from "@/lib/agent/summaries/summary-types";
import { useKeyChanged } from "@/hooks/use-synced-state";
import { getAuthHeaders } from "@/lib/auth/client";
import { MAILBOXES_CHANGED_EVENT } from "@/components/mailbox-provider-utils";
import type { AiErrorBody } from "@/lib/agent/ai-error-utils";
import type { ThreadSummaryBusy, ThreadSummaryController } from "./thread-summary-types";
import { blockedResetMs, canSummarize, summaryAnnouncement, summaryError, summaryUrl } from "./thread-summary-utils";
import { t } from "@/lib/i18n/translator";

function browserLanguage(): string | null {
	return typeof navigator === "undefined" ? null : primaryLanguage(navigator.language);
}

/**
 * Reloads the summary state when the conversation may have changed: new or moved mail (`kite:messages-changed`,
 * which realtime events and local actions dispatch), the window regaining focus and a changed mailbox list.
 */
function useRefreshSignal(): [number, () => void] {
	const [signal, setSignal] = useState(0);
	const bump = useCallback(() => setSignal((value) => value + 1), []);
	useEffect(() => {
		window.addEventListener("kite:messages-changed", bump);
		window.addEventListener("focus", bump);
		// "No AI for this mailbox" changed: the state then says so and shows no summary.
		window.addEventListener(MAILBOXES_CHANGED_EVENT, bump);
		return () => {
			window.removeEventListener("kite:messages-changed", bump);
			window.removeEventListener("focus", bump);
			window.removeEventListener(MAILBOXES_CHANGED_EVENT, bump);
		};
	}, [bump]);
	return [signal, bump];
}

/**
 * The open message's summary: loads the cached one (no model call), makes one when asked, translates it into the
 * browser's language when asked. `defaultScope` is the conversation when it has more than one message. Answers
 * that arrive after the reader moved to another message or scope are dropped.
 */
export function useThreadSummary(messageId: string, defaultScope: SummaryScope): ThreadSummaryController {
	const [scope, setScope] = useState<SummaryScope>(defaultScope);
	const [state, setState] = useState<SummaryState | null>(null);
	const [busy, setBusy] = useState<ThreadSummaryBusy>(null);
	const [error, setError] = useState<string | null>(null);
	const [failure, setFailure] = useState<AiErrorBody | null>(null);
	const lastRequest = useRef<{
		kind: Exclude<ThreadSummaryBusy, null>;
		scope: SummaryScope;
		translateTo?: string;
	} | null>(null);
	const [blocked, setBlocked] = useState<string | null>(null);
	// When the block lifts by itself (the rate limit's), in milliseconds from now.
	const [blockResetMs, setBlockResetMs] = useState<number | null>(null);
	const [announcement, setAnnouncement] = useState("");
	const [hidden, setHidden] = useState(false);
	const [language] = useState(browserLanguage);
	const [refresh, refetch] = useRefreshSignal();
	// What the reader shows now; a request started for anything else is stale when it ends.
	const shownKey = useRef(`${messageId}:${scope}`);
	if (useKeyChanged(`${messageId}:${defaultScope}`)) {
		setScope(defaultScope);
		setState(null);
		setBusy(null);
		setError(null);
		setFailure(null);
		setBlocked(null);
		setBlockResetMs(null);
		setAnnouncement("");
		setHidden(false);
	}

	// A rate-limit refusal lifts after the limit's window; a spend cap stays until the reader moves on.
	useEffect(() => {
		if (!blocked || blockResetMs === null) return;
		const timer = setTimeout(() => setBlocked(null), blockResetMs);
		return () => clearTimeout(timer);
	}, [blocked, blockResetMs]);

	useEffect(() => {
		shownKey.current = `${messageId}:${scope}`;
		let live = true;
		void fetch(summaryUrl(messageId, scope, language), { cache: "no-store", headers: getAuthHeaders() })
			.then((response) => (response.ok ? (response.json() as Promise<SummaryState>) : null))
			.then((next) => {
				if (live && next) setState(next);
			})
			.catch(() => undefined);
		return () => {
			live = false;
		};
	}, [messageId, scope, language, refresh]);

	const post = useCallback(
		async (kind: Exclude<ThreadSummaryBusy, null>, body: { scope: SummaryScope; translateTo?: string }) => {
			const key = `${messageId}:${body.scope}`;
			const current = () => shownKey.current === key;
			setBusy(kind);
			setAnnouncement(summaryAnnouncement(kind, "started"));
			setError(null);
			setFailure(null);
			lastRequest.current = { kind, ...body };
			try {
				const response = await fetch(`/api/messages/${encodeURIComponent(messageId)}/summary`, {
					method: "POST",
					headers: getAuthHeaders({ "Content-Type": "application/json" }),
					body: JSON.stringify({ language, ...body }),
				});
				if (!current()) return;
				if (!response.ok) {
					const { message, failure: details } = await summaryError(response);
					if (!current()) return;
					setFailure(details);
					setAnnouncement("");
					if (response.status === 429) {
						setBlocked(message);
						setBlockResetMs(blockedResetMs(details?.code));
					}
					// The conversation changed under the request: show what is there now, with Summarize again.
					if (response.status === 409) refetch();
					setError(message);
					return;
				}
				const next = (await response.json()) as SummaryState;
				if (!current()) return;
				setState(next);
				setHidden(false);
				setAnnouncement(summaryAnnouncement(kind, "done"));
			} catch {
				if (current()) setError(t("Kite could not summarize this. Try again."));
			} finally {
				if (current()) setBusy(null);
			}
		},
		[messageId, language, refetch],
	);

	const summarize = (next: SummaryScope = scope) => {
		setHidden(false);
		if (next !== scope) {
			shownKey.current = `${messageId}:${next}`;
			setScope(next);
			setState(null);
		}
		const fresh = next === scope && state?.summary && !state.summary.stale;
		if (!fresh) void post("summarize", { scope: next });
	};

	return {
		scope,
		state,
		busy,
		error,
		failure,
		blocked,
		announcement,
		hidden,
		language,
		summarize,
		summarizeMessage: canSummarize(state) ? () => summarize("message") : undefined,
		translate: () => {
			if (language) void post("translate", { scope, translateTo: language });
		},
		retry:
			busy === null && !blocked
				? () => {
						const last = lastRequest.current;
						if (last?.scope === scope) void post(last.kind, { scope: last.scope, translateTo: last.translateTo });
					}
				: undefined,
		hide: () => {
			setHidden(true);
			// The Hide button is about to disappear; keyboard focus goes back to where the card came from.
			document.querySelector<HTMLElement>("[data-reader-more]")?.focus();
		},
	};
}
