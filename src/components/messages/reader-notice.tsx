"use client";

import { useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import { GlassNotice } from "@/components/glass/kit/glass-notice";
import { ERROR_FILL_CLASS, ERROR_TEXT_CLASS, WARNING_FILL_CLASS, WARNING_TEXT_CLASS } from "@/components/notice-styles";
import { useT } from "@/lib/i18n/use-t";
import { currentLocale } from "@/lib/i18n/translator";
import { cn } from "@/lib/utils";
import type { ReaderNoticeItem, ReaderNoticeTone } from "./reader-notice-types";
import { useKeptNoticeFocus } from "./use-kept-notice-focus";

const CLASSIC_TONE: Record<ReaderNoticeTone, { box: string; accent: string }> = {
	danger: { box: `border-[#ef4444]/40 ${ERROR_FILL_CLASS}`, accent: ERROR_TEXT_CLASS },
	caution: { box: `border-[#f59e0b]/40 ${WARNING_FILL_CLASS}`, accent: WARNING_TEXT_CLASS },
	neutral: { box: "border-neutral-200 bg-neutral-50", accent: "text-neutral-900" },
};

const GLASS_TONE = { danger: "warn", caution: "caution", neutral: "neutral" } as const;

/** The reasons as a list. Folded ones stay in the accessibility tree, so a screen reader always hears all of them. */
function Reasons({ item, open }: { item: ReaderNoticeItem; open: boolean }) {
	if (!item.reasons?.length) return null;
	const marker = item.reasonsAttribute ? { [item.reasonsAttribute]: true } : {};
	return (
		<ul className="reader-notice-reasons" {...marker}>
			{item.reasons.map((reason, index) => (
				<li key={reason} className={index > 0 && !open ? "sr-only" : undefined}>
					{reason}
				</li>
			))}
		</ul>
	);
}

/**
 * An item under a more serious one. Closed, its words stay for a screen reader and its controls are not rendered, so
 * nothing invisible takes the focus.
 */
function Folded({ item, open }: { item: ReaderNoticeItem; open: boolean }) {
	const { role, ...attributes } = item.attributes;
	return (
		<div
			{...attributes}
			role={role === "region" ? "region" : "group"}
			aria-label={attributes["aria-label"] ?? item.term}
			className="reader-notice-item"
			data-notice-item={item.kind}
		>
			<div className="min-w-0">
				<strong>{item.term}</strong> {item.text}
				<Reasons item={item} open />
				{item.note}
			</div>
			{open && (item.actions || item.menu) && (
				<div className="reader-notice-actions">
					{item.actions}
					{item.menu}
				</div>
			)}
		</div>
	);
}

/**
 * Everything the reader has to say about a message, as one notice: the most serious item with its actions, and the
 * rest under "Why?".
 */
export function ReaderNotice({ glass, items }: { glass: boolean; items: readonly ReaderNoticeItem[] }) {
	const t = useT();
	const foldId = useId();
	const [open, setOpen] = useState(false);
	const [top, ...rest] = items;
	const focus = useKeptNoticeFocus(top?.kind);
	if (!top) return null;
	const foldable = rest.length > 0 || !!top.note || (top.reasons?.length ?? 0) > 1;
	const also = rest.length
		? new Intl.ListFormat(currentLocale() ?? "en", { style: "narrow", type: "conjunction" }).format(
				rest.map((item) => item.name),
			)
		: null;
	const body = (
		<>
			{top.text}
			<Reasons item={top} open={open} />
			{foldable && (
				<button
					type="button"
					className="reader-notice-why"
					aria-expanded={open}
					aria-controls={foldId}
					onClick={() => setOpen((value) => !value)}
				>
					<span>{t("Why?")}</span>
					{also && <span className="reader-notice-also">{t("Also: {items}", { items: also })}</span>}
					<ChevronDown aria-hidden="true" className={cn("h-3.5 w-3.5 shrink-0", open && "rotate-180")} />
				</button>
			)}
		</>
	);
	const actions =
		top.actions || top.menu ? (
			<>
				{top.actions}
				{top.menu}
			</>
		) : null;
	const fold = foldable ? (
		<div id={foldId} className={open ? "reader-notice-fold" : "sr-only"}>
			{top.note}
			{rest.map((item) => (
				<Folded key={item.kind} item={item} open={open} />
			))}
		</div>
	) : null;
	// Both boxes are keyed by the leading item: one that arrives later is a new element, so an alert is announced.
	const marks = { ...top.attributes, ...focus, "data-reader-notice": top.kind, "data-notice-tone": top.tone };

	if (glass)
		return (
			<GlassNotice
				key={top.kind}
				{...marks}
				tone={GLASS_TONE[top.tone]}
				icon={top.icon}
				term={top.term}
				actions={actions}
				fold={fold}
			>
				{body}
			</GlassNotice>
		);

	const Icon = top.icon;
	const tone = CLASSIC_TONE[top.tone];
	return (
		<div
			key={top.kind}
			{...marks}
			className={cn("reader-notice mb-4 rounded-xl border px-3 py-2.5 text-sm text-neutral-800", tone.box)}
		>
			<Icon className={cn("mt-0.5 h-4 w-4 shrink-0", tone.accent)} aria-hidden="true" />
			<div className="reader-notice-main">
				<div className="reader-notice-text">
					<strong className={cn("font-semibold", tone.accent)}>{top.term}</strong> {body}
				</div>
				{actions && <div className="reader-notice-actions">{actions}</div>}
				{fold}
			</div>
		</div>
	);
}
