import { forwardRef, type ReactNode } from "react";
import { ExampleNotice, ScreenerBar, SuggestionCard } from "./home-mailbox-cards";
import { HomeContactCard } from "./home-mailbox-contact";
import { FOCUS_RING } from "./home-mailbox-sidebar";
import { WELCOME_ID } from "./home-mailbox-state-utils";
import { HomeReaderTools } from "./home-reader-tools";
import type { HomeEmailMeta, HomeMailboxAction, HomeMailboxState, HomePerson } from "./home-mailbox-types";

/** A reply keeps an existing Re: prefix instead of doubling it. */
const replySubject = (subject: string) => (/^re:/i.test(subject) ? subject : `Re: ${subject}`);

type ReaderProps = {
	state: HomeMailboxState;
	emails: HomeEmailMeta[];
	bodies: Record<string, ReactNode>;
	people: { sender: HomePerson; me: HomePerson };
	icon: string;
	headline: string;
	dispatch: (action: HomeMailboxAction) => void;
	onCopyLink: (id: string) => void;
	onContact: (person: HomePerson, chip: HTMLElement) => void;
	/** The reader sits on a foldable's second screen, after the hinge. */
	secondScreen?: boolean;
};

/** The headline sets its second half in the quieter tone, as the old page did. */
function Subject({ email, headline }: { email: HomeEmailMeta; headline: string }) {
	if (email.id === WELCOME_ID) {
		const split = headline.indexOf(", ") + 2;
		return (
			<h1
				id={`${email.id}-subject`}
				className="text-balance [overflow-wrap:anywhere] text-[clamp(1.9rem,4vw,3.25rem)] font-bold leading-[1.05] tracking-[-0.02em] text-glass-ink"
			>
				{headline.slice(0, split)}
				<span className="text-glass-ink-2">{headline.slice(split)}</span>
			</h1>
		);
	}
	return (
		<h2 id={`${email.id}-subject`} className="home-subject">
			{email.subject}
		</h2>
	);
}

/** One email: subject, who it is from and to (each name opens a contact card) and the body. */
export const HomeReader = forwardRef<HTMLDivElement, ReaderProps>(function HomeReader(
	{ state, emails, bodies, people, icon, headline, dispatch, onCopyLink, onContact, secondScreen },
	ref,
) {
	const current = emails.find((email) => email.id === state.openId);
	const known = [people.sender, people.me, ...emails.flatMap((email) => (email.sample ? [email.sample.sender] : []))];
	const person = (address: string) => known.find((candidate) => candidate.address === address) ?? people.sender;
	const senderOf = (email: HomeEmailMeta) => email.sample?.sender ?? people.sender;
	return (
		<section
			aria-label="Reading pane"
			data-home-pane="reader"
			data-glass-sheet="near"
			style={secondScreen ? { gridColumn: 3 } : undefined}
			className={`${state.pane === "reader" ? "flex" : "hidden split:flex"} min-h-0 min-w-0 flex-col`}
		>
			<HomeReaderTools
				email={current}
				starred={!!current && state.starred.includes(current.id)}
				dispatch={dispatch}
				onReply={() =>
					current &&
					dispatch({ type: "compose", to: senderOf(current).address, subject: replySubject(current.subject) })
				}
				onCopyLink={onCopyLink}
			/>
			<div
				ref={ref}
				className="home-scroll home-reader-scroll @container min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5 sm:px-6"
			>
				{emails.map((email) => {
					const open = email.id === state.openId;
					const sender = senderOf(email);
					const sample = email.sample;
					return (
						<article
							key={email.id}
							id={email.id}
							data-open={open ? "true" : "false"}
							tabIndex={-1}
							aria-labelledby={`${email.id}-subject`}
							className={`mx-auto max-w-3xl scroll-mt-5 space-y-5 ${FOCUS_RING} ${open ? "" : "hidden"}`}
						>
							<header className="space-y-3">
								<Subject email={email} headline={headline} />
								<ul className="home-head relative" aria-label="People in this conversation">
									{[
										{ label: "From", chipPerson: sender },
										{ label: "To", chipPerson: people.me },
									].map(({ label, chipPerson }) => (
										<li key={label}>
											<span className="home-head-label">{label}</span>
											<span className="min-w-0 [overflow-wrap:anywhere]">
												<button
													type="button"
													aria-haspopup="dialog"
													aria-expanded={open && state.contactCard?.address === chipPerson.address}
													onClick={(event) => onContact(chipPerson, event.currentTarget)}
													className={`home-person cursor-pointer ${FOCUS_RING}`}
												>
													{chipPerson.name}
												</button>{" "}
												<span dir="ltr" className="text-glass-ink-2">
													{chipPerson.address}
												</span>
											</span>
										</li>
									))}
									{open && state.contactCard && (
										<HomeContactCard
											// Remount on a chip switch, so the Copy button's "Copied" resets.
											key={state.contactCard.address}
											person={person(state.contactCard.address)}
											icon={icon}
											left={state.contactCard.left}
											onNewEmail={() =>
												dispatch({ type: "compose", to: state.contactCard?.address ?? "", subject: "" })
											}
											onSearch={() => dispatch({ type: "search", text: person(state.contactCard?.address ?? "").name })}
											onNote={() => {
												dispatch({ type: "closeContact" });
												dispatch({ type: "toast", text: "Demo: nothing changes here" });
											}}
										/>
									)}
								</ul>
							</header>
							<div className="space-y-4">
								{sample && <ExampleNotice />}
								{sample?.screening && !state.decided.includes(email.id) && (
									<ScreenerBar
										sender={sender}
										onDecide={(approve) => dispatch({ type: "decideSender", id: email.id, approve })}
									/>
								)}
								{sample?.suggestion && !state.dismissed.includes(email.id) && (
									<SuggestionCard
										sample={sample}
										onReview={() =>
											dispatch({
												type: "compose",
												to: sender.address,
												subject: replySubject(email.subject),
												body: sample.suggestion?.text,
											})
										}
										onDismiss={() => dispatch({ type: "dismissSuggestion", id: email.id })}
									/>
								)}
								{bodies[email.id]}
							</div>
						</article>
					);
				})}
			</div>
		</section>
	);
});
