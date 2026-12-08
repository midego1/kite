"use client";

import { useRef } from "react";
import { ForYouCard } from "@/components/command-center/for-you-card";
import { GlassCard } from "@/components/glass/kit/glass-card";
import { GlassKey } from "@/components/glass/kit/glass-key";
import { MigrationsNoticeCard } from "@/components/migrations-banner";
import { useShortcuts } from "@/components/shortcuts";
import { useMigrationsCardSlot } from "@/components/use-migrations-notice";
import { useT } from "@/lib/i18n/use-t";

/** The key names in a translated sentence, drawn as key caps. They are the same in every language. */
function withKeys(sentence: string) {
	return sentence
		.split(/\b(J|K|Enter)\b/)
		.map((part, index) => (index % 2 ? <GlassKey key={index}>{part}</GlassKey> : part));
}

/**
 * The glass reader with nothing open: clear glass, so the sky shows through, with one hint card at its foot. For you
 * and the database notice float on it as cards of their own; the counts are in the list's header here.
 */
export function GlassReaderEmpty() {
	const t = useT();
	const paneRef = useRef<HTMLDivElement>(null);
	// While this pane is on screen it carries the database notice, and the top banner steps aside.
	useMigrationsCardSlot(paneRef);
	const { shortcutsEnabled } = useShortcuts();
	return (
		<div ref={paneRef} className="glass-reader-empty" data-testid="reading-pane-empty">
			<div className="glass-reader-cards @container">
				<div className="glass-float-card">
					<MigrationsNoticeCard />
				</div>
				<div className="glass-float-card">
					<ForYouCard />
				</div>
			</div>
			<GlassCard className="glass-reader-hint">
				<h2>{t("No message open")}</h2>
				<p>
					{t("Choose a message from the list.")}
					{shortcutsEnabled && (
						<> {withKeys(t("With the keyboard, J and K move through the list and Enter opens a message."))}</>
					)}
				</p>
			</GlassCard>
		</div>
	);
}
