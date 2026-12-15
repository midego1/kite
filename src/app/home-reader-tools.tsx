"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Archive, ArrowLeft, Clock, CornerUpLeft, Ellipsis, Link2, Star, Trash2 } from "lucide-react";
import { GlassButton, GlassIconButton } from "@/components/glass/kit/glass-button";
import type { HomeEmailMeta, HomeMailboxAction, HomePutAway } from "./home-mailbox-types";

type ToolsProps = {
	email: HomeEmailMeta | undefined;
	starred: boolean;
	dispatch: (action: HomeMailboxAction) => void;
	onReply: () => void;
	onCopyLink: (id: string) => void;
};

const PUT_AWAY = [
	{ how: "archive", label: "Archive", Icon: Archive },
	{ how: "delete", label: "Delete", Icon: Trash2 },
	{ how: "snooze", label: "Snooze", Icon: Clock },
] satisfies { how: HomePutAway; label: string; Icon: typeof Archive }[];

/** The ⋯ button: what is used less often, in a panel that closes on Escape, a click outside or when the focus leaves. */
function MoreActions({
	email,
	starred,
	dispatch,
	onCopyLink,
}: Omit<ToolsProps, "email" | "onReply"> & { email: HomeEmailMeta }) {
	// Held per email, so opening another email closes it.
	const [openFor, setOpenFor] = useState<string | null>(null);
	const open = openFor === email.id;
	const box = useRef<HTMLDivElement>(null);
	const button = useRef<HTMLButtonElement>(null);
	const panel = useId();

	useEffect(() => {
		if (!open) return;
		const outside = (event: PointerEvent) => {
			if (!box.current?.contains(event.target as Node)) setOpenFor(null);
		};
		document.addEventListener("pointerdown", outside);
		return () => document.removeEventListener("pointerdown", outside);
	}, [open]);

	const choose = (run: () => void) => () => {
		setOpenFor(null);
		button.current?.focus();
		run();
	};

	return (
		<div
			ref={box}
			className="relative"
			onKeyDown={(event) => {
				if (event.key !== "Escape" || !open) return;
				event.preventDefault();
				event.stopPropagation();
				setOpenFor(null);
				button.current?.focus();
			}}
			onBlur={(event) => {
				if (event.relatedTarget && !box.current?.contains(event.relatedTarget)) setOpenFor(null);
			}}
		>
			<GlassIconButton
				ref={button}
				label="More actions"
				aria-expanded={open}
				aria-controls={open ? panel : undefined}
				onClick={() => setOpenFor(open ? null : email.id)}
			>
				<Ellipsis className="h-4 w-4" aria-hidden="true" />
			</GlassIconButton>
			{open && (
				<div id={panel} className="home-float absolute end-0 top-full z-30 mt-1.5 min-w-44 p-1">
					<button
						type="button"
						className="home-menu-item"
						onClick={choose(() => dispatch({ type: "star", id: email.id }))}
					>
						<Star className="h-4 w-4" aria-hidden="true" />
						{starred ? "Unstar" : "Star"}
					</button>
					<button type="button" className="home-menu-item" onClick={choose(() => onCopyLink(email.id))}>
						<Link2 className="h-4 w-4" aria-hidden="true" />
						Copy link
					</button>
				</div>
			)}
		</div>
	);
}

/** The reader's toolbar, as short as the app's: Reply, Archive, Delete, Snooze and ⋯. */
export function HomeReaderTools({ email, starred, dispatch, onReply, onCopyLink }: ToolsProps) {
	return (
		<div data-home-toolbar className="home-reader-bar relative z-20 shrink-0">
			<div className="glass-toolbar" data-divided>
				<GlassIconButton label="Back to list" onClick={() => dispatch({ type: "back" })} className="split:hidden!">
					<ArrowLeft className="h-4 w-4 rtl:-scale-x-100" aria-hidden="true" />
				</GlassIconButton>
				{email && (
					<div className="ms-auto flex items-center gap-1.5">
						<GlassButton onClick={onReply}>
							<CornerUpLeft className="h-4 w-4 rtl:-scale-x-100" aria-hidden="true" />
							<span className="home-tool-label">Reply</span>
						</GlassButton>
						{PUT_AWAY.map(({ how, label, Icon }) => (
							<GlassButton
								key={how}
								variant="quiet"
								title={label}
								onClick={() => dispatch({ type: "putAway", id: email.id, how })}
							>
								<Icon className="h-4 w-4" aria-hidden="true" />
								<span className="home-tool-label">{label}</span>
							</GlassButton>
						))}
						<MoreActions email={email} starred={starred} dispatch={dispatch} onCopyLink={onCopyLink} />
					</div>
				)}
			</div>
		</div>
	);
}
