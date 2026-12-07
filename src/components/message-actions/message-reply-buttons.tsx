"use client";

import { Forward, Reply } from "lucide-react";
import { useGlassInbox } from "@/components/glass/use-glass-inbox";
import { useShortcuts } from "@/components/shortcuts";
import { Button } from "@/components/ui/button";
import { useIsMobile } from "@/components/sidebar-mobile-utils";
import { useMessageReply, type MessageReplyInput } from "./use-message-reply";
import { useT } from "@/lib/i18n/use-t";

/**
 * Zero's "Reply" and "Forward" under the open message. They replace the toolbar's icons on wider screens; phones
 * keep Reply in the toolbar, so these stay hidden there. The glass reader keeps them at every width, as its reply
 * row, in place of the quick reply box; a draft is continued from its notice instead.
 */
export function MessageReplyButtons({
	senderName,
	draft,
	...props
}: MessageReplyInput & {
	/** The sender as the message's header names them. */
	senderName: string;
	draft: boolean;
}) {
	const t = useT();
	const glass = useGlassInbox();
	const isMobile = useIsMobile();
	const { shortcutsEnabled } = useShortcuts();
	const { reply, forward, canForward, cannotAnswer, pending, error } = useMessageReply(props);
	// Read-only mail: the quick reply box below says why there is nothing to answer with.
	if (cannotAnswer) return null;
	if (glass) {
		if (draft) return null;
		return (
			<GlassReplyRow
				to={props.direction === "inbound" ? senderName : null}
				title={shortcutsEnabled ? t("Reply (r)") : undefined}
				pending={pending !== null}
				error={error}
				onReply={() => void reply("reply")}
				onForward={canForward ? () => void forward() : null}
			/>
		);
	}
	if (isMobile) return null;
	const buttonClass =
		"h-8 gap-1.5 rounded-lg bg-neutral-100 px-3 text-sm font-medium text-neutral-900 hover:bg-neutral-200";
	return (
		<div className="mt-6 flex items-center gap-2">
			<Button
				type="button"
				variant="ghost"
				size="sm"
				aria-label={shortcutsEnabled ? t("Reply (r)") : t("Reply")}
				className={buttonClass}
				onClick={() => void reply("reply")}
			>
				<Reply className="h-4 w-4 rtl:-scale-x-100" />
				{t("Reply")}
			</Button>
			{canForward && (
				<Button
					type="button"
					variant="ghost"
					size="sm"
					className={buttonClass}
					aria-label={t("Forward")}
					onClick={() => void forward()}
				>
					<Forward className="h-4 w-4 rtl:-scale-x-100" />
					{t("Forward")}
				</Button>
			)}
		</div>
	);
}

function GlassReplyRow({
	to,
	title,
	pending,
	error,
	onReply,
	onForward,
}: {
	/** Who a reply goes to by name; mail you sent says a plain "Reply". */
	to: string | null;
	title: string | undefined;
	pending: boolean;
	error: string | null;
	onReply: () => void;
	onForward: (() => void) | null;
}) {
	const t = useT();
	return (
		<div className="glass-reply-row">
			{/* `data-reply-box`: where the focus returns when a docked reply closes (compose-context.tsx). */}
			<button type="button" data-reply-box="" className="glass-btn" title={title} disabled={pending} onClick={onReply}>
				<Reply className="h-4 w-4 shrink-0 rtl:-scale-x-100" aria-hidden="true" />
				{to ? (
					<span className="min-w-0 truncate">
						{t("Reply to")} <bdi>{to}</bdi>
					</span>
				) : (
					t("Reply")
				)}
			</button>
			{onForward && (
				<button type="button" className="glass-btn" disabled={pending} onClick={onForward}>
					<Forward className="h-4 w-4 shrink-0 rtl:-scale-x-100" aria-hidden="true" />
					{t("Forward")}
				</button>
			)}
			{error && (
				<p role="alert" className="w-full text-xs text-red-600">
					{error}
				</p>
			)}
		</div>
	);
}
