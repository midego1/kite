import { Menu, Star } from "lucide-react";
import { useInterfaceDirection } from "@/components/interface-direction-provider";
import { GlassIconButton } from "@/components/glass/kit/glass-button";
import { GlassSearchField } from "@/components/glass/kit/glass-search-field";
import { GlassToolbar } from "@/components/glass/kit/glass-toolbar";
import { GlassReadMark } from "@/components/messages/glass-read-mark";
import { listEmails, unreadCount, viewTitle } from "./home-mailbox-state-utils";
import type { HomeEmailMeta, HomeMailboxAction, HomeMailboxState } from "./home-mailbox-types";

type ListProps = {
	state: HomeMailboxState;
	emails: HomeEmailMeta[];
	appName: string;
	onOpen: (id: string) => void;
	dispatch: (action: HomeMailboxAction) => void;
	/** A foldable's first screen: the list sits in the first column and the menu button stays. */
	menuOnly?: boolean;
};

type RowProps = {
	email: HomeEmailMeta;
	selected: boolean;
	unread: boolean;
	starred: boolean;
	appName: string;
	showFolder: boolean;
	decided: boolean;
	onOpen: (id: string) => void;
	onStar: (id: string) => void;
};

/** One row, drawn as the glass inbox draws it: read mark, sender, time, subject and preview, then the star. */
function Row({ email, selected, unread, starred, appName, showFolder, decided, onOpen, onStar }: RowProps) {
	const labels = email.sample;
	return (
		<li
			className="home-row glass-row glass-list-row"
			data-row-density="default"
			data-unread={unread ? "" : undefined}
			data-open={selected ? "" : undefined}
		>
			<div className="glass-row-main">
				<button
					type="button"
					onClick={() => onOpen(email.id)}
					aria-current={selected ? "true" : undefined}
					className="glass-row-link"
				>
					<GlassReadMark unread={unread ? 1 : 0} total={1} />
					{unread && <span className="sr-only">Unread </span>}
					<span className="glass-row-from">
						<span dir="auto" className="glass-row-name">
							{email.sample?.sender.name ?? appName}
						</span>
					</span>
					<span className="glass-row-flags text-xs">{showFolder && viewTitle(email.folder)}</span>
					<span className="glass-row-when">{email.sample?.when}</span>
					{/* The line takes the direction of its words, so a mirrored page still cuts English at its end. */}
					<span className="glass-row-line">
						<span dir="auto" className="glass-row-text">
							<span className="glass-row-subject">{email.subject}</span>{" "}
							<span className="glass-row-preview">{email.preview}</span>
						</span>
						{labels && (
							<span className="glass-row-box">
								<span className="text-xs text-glass-ink-2">Example</span>
								{labels.screening && !decided && <span className="home-row-badge">New sender</span>}
							</span>
						)}
					</span>
				</button>
			</div>
			<button
				type="button"
				className="glass-row-star"
				onClick={() => onStar(email.id)}
				aria-label="Star"
				aria-pressed={starred}
			>
				<Star aria-hidden="true" data-starred={starred ? "" : undefined} />
			</button>
		</li>
	);
}

/** The message list of the open folder, or of the search across every folder. */
export function HomeList({ state, emails, appName, onOpen, dispatch, menuOnly }: ListProps) {
	const direction = useInterfaceDirection();
	const rows = listEmails(state, emails);
	const searching = state.search.trim().length > 0;
	const title = searching ? "Search results" : viewTitle(state.view);
	const unread = searching ? 0 : unreadCount(state, emails, state.view);
	return (
		<section
			aria-label={title}
			data-home-pane="list"
			data-glass-sheet="middle"
			style={menuOnly ? { gridColumn: 1 } : undefined}
			className={`${state.pane === "reader" ? "hidden split:flex" : "flex"} glass-list min-h-0 min-w-0 flex-col`}
		>
			<div className="glass-head shrink-0">
				<GlassToolbar>
					<GlassIconButton
						label="Open menu"
						onClick={() => dispatch({ type: "toggleMenu" })}
						className={menuOnly ? "" : "split:lg:hidden!"}
					>
						<Menu className="h-4 w-4" aria-hidden="true" />
					</GlassIconButton>
					<GlassSearchField
						// Empty, the field follows the page, so its placeholder stays clear of the magnifier when mirrored.
						dir={state.search ? "auto" : direction}
						data-search-field=""
						placeholder="Search mail"
						clearLabel="Clear search"
						value={state.search}
						onChange={(event) => dispatch({ type: "search", text: event.target.value })}
						onClear={() => dispatch({ type: "search", text: "" })}
						onKeyDown={(event) => {
							if (event.key !== "Escape" || !state.search) return;
							event.preventDefault();
							event.stopPropagation();
							dispatch({ type: "search", text: "" });
						}}
					/>
				</GlassToolbar>
				<div className="glass-head-titles">
					<div className="glass-head-name">
						<p className="glass-head-title">{title}</p>
					</div>
					<p className="glass-head-meta">
						{searching ? `${rows.length} found` : unread > 0 ? `${unread} unread` : "All read"}
					</p>
				</div>
			</div>
			<div className="home-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain pb-1">
				{rows.length === 0 ? (
					<p className="px-6 py-10 text-center text-sm text-glass-ink-2">
						{searching ? `No mail matches "${state.search}".` : "Nothing here."}
					</p>
				) : (
					<ul aria-label={`${title} messages`}>
						{rows.map((email) => (
							<Row
								key={email.id}
								email={email}
								selected={email.id === state.openId}
								unread={!state.read.includes(email.id)}
								starred={state.starred.includes(email.id)}
								appName={appName}
								showFolder={searching || state.view === "starred"}
								decided={state.decided.includes(email.id)}
								onOpen={onOpen}
								onStar={(id) => dispatch({ type: "star", id })}
							/>
						))}
					</ul>
				)}
			</div>
		</section>
	);
}
