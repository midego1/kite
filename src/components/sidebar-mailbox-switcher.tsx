"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check, ChevronsUpDown, Settings2, UsersRound } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useSelectedMailbox, type MailboxOption } from "@/components/mailbox-provider";
import { ProgressiveAvatarImage } from "@/components/progressive-avatar-image";
import { useCurrentUser } from "@/hooks/use-current-user";
import { useMessageCounts } from "@/hooks/use-message-counts";
import { getAvatarColorStyle } from "@/lib/avatar-colors";
import { cn } from "@/lib/utils";
import { getAccountInitial, getMailboxAddress, getMailboxName } from "./mailbox-selector-utils";
import { useSidebar } from "./sidebar-state";
import { AllMailboxesFilter, AllMailboxesOption } from "./all-mailboxes-option";
import { LabelDot } from "./messages/label-dot";
import { useMailboxLabelColor } from "./messages/use-label-colors";
import { ALL_MAILBOXES_LABEL } from "./messages/utils";
import { showOneMailboxAsList } from "@/components/glass/use-inbox-view";
import { documentDirection } from "@/components/interface-direction-utils";
import { useT } from "@/lib/i18n/use-t";

function MailboxAvatar({ mailbox, className }: { mailbox: MailboxOption; className?: string }) {
	const [failed, setFailed] = useState(false);
	const name = getMailboxName(mailbox);
	return (
		<span
			className={cn(
				"relative flex h-6 w-6 shrink-0 items-center justify-center overflow-hidden rounded-md text-[11px] font-semibold text-white",
				className,
			)}
			style={getAvatarColorStyle(getMailboxAddress(mailbox))}
			aria-hidden
		>
			{getAccountInitial(name)}
			{mailbox.hasAvatar && !failed && (
				<ProgressiveAvatarImage
					src={`/api/mailboxes/${mailbox.id}/avatar`}
					alt=""
					className="absolute inset-0 h-full w-full object-cover"
					onError={() => setFailed(true)}
				/>
			)}
		</span>
	);
}

type MenuAnchor = { top: number; insetInlineStart: number; width: number; container: HTMLElement };

/**
 * Where the menu opens: fixed under the button in <body>, or, inside the phone menu sheet (a modal
 * dialog that blocks clicks outside it), inside the sheet and positioned relative to it.
 */
function menuAnchor(button: HTMLElement): MenuAnchor {
	const rect = button.getBoundingClientRect();
	const rtl = documentDirection() === "rtl";
	const room = rtl ? rect.right : window.innerWidth - rect.left;
	const width = Math.min(Math.max(rect.width, 320), room - 12);
	const dialog = button.closest<HTMLElement>('[role="dialog"]');
	const origin = dialog?.getBoundingClientRect() ?? { top: 0, left: 0, right: window.innerWidth };
	return {
		top: rect.bottom + 6 - origin.top,
		insetInlineStart: rtl ? origin.right - rect.right : rect.left - origin.left,
		width,
		container: dialog ?? document.body,
	};
}

/** Switches the active mailbox from the top of the sidebar, without opening the account menu. */
export function SidebarMailboxSwitcher() {
	const t = useT();
	const { selectedMailbox, setSelectedMailbox, mailboxes, allMailboxes, setAllMailboxes, viewMailboxes } =
		useSelectedMailbox();
	const { minimal } = useSidebar();
	const user = useCurrentUser();
	const router = useRouter();
	const [open, setOpen] = useState(false);
	const ref = useRef<HTMLDivElement>(null);
	const menuRef = useRef<HTMLDivElement>(null);
	const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
	const { counts } = useMessageCounts(null, open);
	const colorOf = useMailboxLabelColor();

	useEffect(() => {
		if (!open) return;
		function onPointerDown(event: PointerEvent) {
			const target = event.target as Node;
			if (!ref.current?.contains(target) && !menuRef.current?.contains(target)) setOpen(false);
		}
		function onKeyDown(event: KeyboardEvent) {
			if (event.key === "Escape") setOpen(false);
		}
		function close() {
			setOpen(false);
		}
		document.addEventListener("pointerdown", onPointerDown);
		document.addEventListener("keydown", onKeyDown);
		window.addEventListener("resize", close);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown);
			document.removeEventListener("keydown", onKeyDown);
			window.removeEventListener("resize", close);
		};
	}, [open]);

	function toggleMenu() {
		if (ref.current) setAnchor(menuAnchor(ref.current));
		setOpen((value) => !value);
	}

	if (minimal || !selectedMailbox) return null;

	return (
		<div ref={ref} className="relative">
			<button
				type="button"
				onClick={toggleMenu}
				aria-haspopup="dialog"
				aria-expanded={open}
				aria-label={t("Switch mailbox, current: {value}", {
					value: allMailboxes ? t(ALL_MAILBOXES_LABEL) : getMailboxAddress(selectedMailbox),
				})}
				className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-start transition-colors hover:bg-neutral-200/60 max-md:min-h-11"
			>
				<span className="min-w-0 flex-1">
					<span className="flex items-center gap-1.5 text-[15px] font-medium text-neutral-900">
						{/* The colour of this mailbox's dot in the message list, so the dot is recognisable here. */}
						{!allMailboxes && <LabelDot color={colorOf(selectedMailbox.id).value} />}
						<span className="truncate">{allMailboxes ? t(ALL_MAILBOXES_LABEL) : getMailboxName(selectedMailbox)}</span>
					</span>
					<span className="block truncate text-sm text-neutral-500">
						{allMailboxes
							? t("{count, plural, one {# mailbox} other {# mailboxes}}", { count: viewMailboxes.length })
							: getMailboxAddress(selectedMailbox)}
					</span>
				</span>
				<ChevronsUpDown className="h-4 w-4 shrink-0 text-neutral-400" />
			</button>
			{open &&
				anchor &&
				createPortal(
					// Portalled out of the sidebar, which clips overflow and, on phones, is transformed, which would trap a fixed menu.
					<div
						ref={menuRef}
						style={{ top: anchor.top, insetInlineStart: anchor.insetInlineStart, width: anchor.width }}
						className={cn(
							anchor.container === document.body ? "fixed" : "absolute",
							"ui-menu z-[200] max-h-[70vh] overflow-y-auto rounded-xl border border-neutral-200 bg-white p-1.5 shadow-xl shadow-neutral-900/15",
						)}
						role="dialog"
						aria-label={t("Switch mailbox")}
					>
						<div role="listbox" aria-label={t("Mailboxes")}>
							<AllMailboxesOption
								counts={counts.mailboxes}
								onSelect={() => {
									setOpen(false);
									if (allMailboxes) return;
									setAllMailboxes(true);
									router.push("/inbox");
								}}
							/>
							{mailboxes.map((mailbox) => {
								const active = !allMailboxes && mailbox.id === selectedMailbox.id;
								const unread = counts.mailboxes.find((count) => count.mailboxId === mailbox.id)?.unread ?? 0;
								return (
									<button
										key={mailbox.id}
										type="button"
										role="option"
										aria-selected={active}
										onClick={() => {
											setOpen(false);
											showOneMailboxAsList();
											if (active) return;
											setSelectedMailbox(mailbox);
											setAllMailboxes(false);
											router.push("/inbox");
										}}
										className={cn(
											"flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-start hover:bg-neutral-100",
											active && "bg-blue-50",
										)}
									>
										<MailboxAvatar mailbox={mailbox} className="h-7 w-7" />
										<span className="min-w-0 flex-1">
											<span className="flex items-center gap-1.5 truncate text-sm font-medium text-neutral-900">
												<LabelDot color={colorOf(mailbox.id).value} />
												{getMailboxName(mailbox)}
												{mailbox.type === "shared" && (
													<UsersRound className="h-3.5 w-3.5 shrink-0 text-blue-600" aria-label={t("Shared inbox")} />
												)}
											</span>
											<span className="block truncate text-xs text-neutral-500">{getMailboxAddress(mailbox)}</span>
										</span>
										{unread > 0 && (
											<span className="rounded-full bg-blue-100 px-1.5 py-0.5 text-[11px] font-semibold text-blue-700">
												{unread > 99 ? "99+" : unread}
											</span>
										)}
										{active && <Check className="h-4 w-4 shrink-0 text-blue-600" />}
									</button>
								);
							})}
						</div>
						{/* Outside the listbox: checkboxes are not options. */}
						<AllMailboxesFilter />
						{user?.role === "admin" && (
							<Link
								href="/mailboxes"
								onClick={() => setOpen(false)}
								className="mt-1 flex items-center gap-2.5 border-t border-neutral-100 px-2 pb-1 pt-2.5 text-sm text-neutral-600 hover:text-neutral-900"
							>
								<Settings2 className="h-4 w-4" />
								{t("Manage mailboxes")}
							</Link>
						)}
					</div>,
					anchor.container,
				)}
		</div>
	);
}
