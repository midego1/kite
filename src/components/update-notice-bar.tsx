"use client";

import clsx from "clsx";
import { RotateCw, X } from "lucide-react";
import { useBranding } from "@/components/branding-provider";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { useT } from "@/lib/i18n/use-t";
import { chooseUpdateSurface, updatePreview, updateSubject } from "./update-available-utils";
import type { UpdateNoticeState } from "./update-available-types";
import { dismissUpdateNotice, openUpdateReader, useUpdateNotice, useUpdateReaderHost } from "./update-notice-store";
import { reloadToNewVersion } from "./update-reload";

export const UPDATE_SENDER = "Kite";

/** The Kite logo in the round avatar a sender gets. */
export function UpdateSenderAvatar({ className }: { className: string }) {
	const branding = useBranding();
	return (
		<span
			aria-hidden="true"
			className={clsx(
				"flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-neutral-100",
				className,
			)}
		>
			{/* eslint-disable-next-line @next/next/no-img-element */}
			<img src={branding.iconUrl} alt="" className="h-3/4 w-3/4" />
		</span>
	);
}

/**
 * The part of the bar that opens "What's new" in the reader. Lists without a reader (Drafts) leave it plain text.
 * Its name is set, so the preview's "Reload" never makes it a second Reload button.
 */
function Opener({
	notice,
	subject,
	className,
	children,
}: {
	notice: UpdateNoticeState;
	subject: string;
	className: string;
	children: React.ReactNode;
}) {
	const t = useT();
	const hosted = useUpdateReaderHost();
	const named = { subject, sender: UPDATE_SENDER };
	const label = notice.read
		? t("{subject}, from {sender}. Open what's new", named)
		: t("Unread, {subject}, from {sender}. Open what's new", named);
	if (!hosted) return <span className={className}>{children}</span>;
	return (
		<button
			type="button"
			data-update-opener=""
			onClick={openUpdateReader}
			aria-current={notice.open ? "true" : undefined}
			aria-label={label}
			className={clsx("text-start", className)}
		>
			{children}
		</button>
	);
}

/**
 * "Kite was updated" as a slim bar between a list's header and its rows, outside the scrolling list, so it never sits
 * over mail and selection, j/k, bulk actions and counts do not see it. A click opens "What's new" in the reader
 * (MessageSplitLayout), never a reload, so a click cannot lose an open draft; only Reload reloads.
 */
export function UpdateNoticeBar() {
	const t = useT();
	const notice = useUpdateNotice();
	if (chooseUpdateSurface(notice) !== "row") return null;
	const subject = updateSubject(notice.details);
	const preview = updatePreview(notice.details);
	return (
		<div
			data-update-notice=""
			className={clsx(
				"mx-2 mb-1 flex shrink-0 items-center gap-2 rounded-lg border border-neutral-200 py-0.5 pe-1 ps-2 text-xs",
				notice.open && "bg-neutral-100",
			)}
		>
			<UpdateSenderAvatar className="h-5 w-5" />
			<Opener
				notice={notice}
				subject={subject}
				className="block min-w-0 flex-1 truncate rounded-sm py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
			>
				<span className={clsx("text-neutral-900", !notice.read && "font-semibold")}>{subject}</span>
				<span className="text-neutral-500"> · {preview}</span>
			</Opener>
			<div data-update-actions="" className="flex shrink-0 items-center gap-0.5">
				<Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={reloadToNewVersion}>
					<RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
					{t("Reload")}
				</Button>
				<Tooltip label={t("Dismiss")}>
					<Button
						type="button"
						variant="ghost"
						size="sm"
						className="h-7 w-7 p-0"
						onClick={dismissUpdateNotice}
						aria-label={t("Dismiss")}
					>
						<X className="h-3.5 w-3.5" aria-hidden="true" />
					</Button>
				</Tooltip>
			</div>
		</div>
	);
}
