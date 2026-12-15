import { Info, Sparkles, UserRoundPlus } from "lucide-react";
import { GlassButton } from "@/components/glass/kit/glass-button";
import { GlassNotice } from "@/components/glass/kit/glass-notice";
import type { HomePerson, HomeSample } from "./home-mailbox-types";

/* The pieces of an example mail that the app adds around the message (the Example notice, the Screener bar and a suggestion), and the contact card's avatar. */

/** The brand icon for the product, an initial in the person's colour for everyone else. */
export function PersonAvatar({ person, icon }: { person: HomePerson; icon: string }) {
	return (
		<span
			aria-hidden="true"
			className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-sm font-medium ${
				person.brand ? "bg-glass-chip" : (person.avatarClassName ?? "bg-glass-chip text-glass-ink")
			}`}
		>
			{person.brand ? <img src={icon} alt="" width={22} height={22} /> : person.initial}
		</span>
	);
}

export function ExampleNotice() {
	return (
		<GlassNotice icon={Info} term="Example">
			An example mail: the people and addresses are invented, and nothing you do here leaves this page.
		</GlassNotice>
	);
}

type CardProps = {
	sample: HomeSample;
	onReview: () => void;
	onDismiss: () => void;
};

export function SuggestionCard({ sample, onReview, onDismiss }: CardProps) {
	if (!sample.suggestion) return null;
	return (
		<div className="home-suggestion">
			<p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-bold">
				<Sparkles className="h-4 w-4 shrink-0 text-glass-indigo" aria-hidden="true" />
				<span className="min-w-0">{sample.suggestion.title}</span>
				<span className="ms-auto text-xs font-normal text-glass-ink-2">Suggestion, nothing sent</span>
			</p>
			<p className="mt-2 text-sm leading-6">{sample.suggestion.text}</p>
			<p className="mt-3 flex flex-wrap gap-2">
				<GlassButton variant="primary" onClick={onReview}>
					{sample.suggestion.action}
				</GlassButton>
				<GlassButton onClick={onDismiss}>Dismiss</GlassButton>
			</p>
		</div>
	);
}

export function ScreenerBar({ sender, onDecide }: { sender: HomePerson; onDecide: (approve: boolean) => void }) {
	return (
		<GlassNotice
			tone="warn"
			icon={UserRoundPlus}
			term={sender.name}
			actions={
				<>
					<GlassButton variant="primary" onClick={() => onDecide(true)}>
						Approve
					</GlassButton>
					<GlassButton onClick={() => onDecide(false)}>Deny</GlassButton>
				</>
			}
		>
			is new. Decide once whether you want their mail.
		</GlassNotice>
	);
}
