"use client";

import { useEffect, useState } from "react";
import { useAssistantAvailability } from "@/app/(dashboard)/use-assistant-availability";
import { ChangelogDialog } from "@/components/changelog-dialog";
import { MailboxTourDialog } from "@/components/mailbox-tour-dialog";
import { requestMailboxTourReplay } from "@/components/mailbox-tour-query";
import { useShortcuts } from "@/components/shortcuts";
import { Button } from "@/components/ui/button";
import { SettingRow, SettingRows, SettingsCard, SettingsCardSection } from "@/components/ui/page";
import { useCurrentUser } from "@/hooks/use-current-user";
import { BUILD_TIME, BUILD_VERSION_LABEL } from "@/lib/build-version";
import { formatBuildTime } from "@/lib/build-version-utils";
import { SOURCE_CODE_URL } from "@/lib/source-code";

// Underlined at rest: in the neutral styles the link colour is the text colour, and the source link must read as one.
const LINK_CLASS = "text-sm font-medium text-blue-700 underline underline-offset-2";

function ExternalLink({ href, children }: { href: string; children: string }) {
	return (
		<a href={href} target="_blank" rel="noreferrer" className={LINK_CLASS}>
			{children}
		</a>
	);
}

/** The first-login tour again. The dialog is mounted on the first press, which is also what opens it. */
function MailboxTourRow() {
	const assistantAvailable = useAssistantAvailability();
	const [mounted, setMounted] = useState(false);

	useEffect(() => {
		if (mounted) requestMailboxTourReplay();
	}, [mounted]);

	return (
		<>
			<SettingRow
				label="Mailbox tour"
				ownName
				description="The short walk through the mailbox you saw when you first signed in."
				control={
					<Button
						type="button"
						variant="outline"
						size="sm"
						onClick={() => (mounted ? requestMailboxTourReplay() : setMounted(true))}
					>
						Start tour
					</Button>
				}
			/>
			{mounted && <MailboxTourDialog assistantAvailable={assistantAvailable} />}
		</>
	);
}

/**
 * What the sidebar's footer used to carry: support, the shortcuts, the release notes and the source code. The source
 * link is also what the AGPL asks to offer to everyone who uses Kite over a network, so every signed-in user has it.
 */
export function HelpAboutSettings() {
	const user = useCurrentUser();
	const { openHelpModal, shortcutsEnabled, shortcutsPreferenceLoading } = useShortcuts();
	const [changelogOpen, setChangelogOpen] = useState(false);
	const [updatedLabel, setUpdatedLabel] = useState<string | null>(null);

	useEffect(() => {
		// The label follows the browser's locale and time zone, so it cannot be part of the server render.
		// eslint-disable-next-line react-hooks/set-state-in-effect
		setUpdatedLabel(formatBuildTime(BUILD_TIME));
	}, []);

	return (
		<SettingsCard>
			<SettingsCardSection title="Help">
				<SettingRows>
					<SettingRow
						label="Support"
						ownName
						description="Report a problem or ask a question in Kite's issue tracker."
						control={<ExternalLink href={`${SOURCE_CODE_URL}/issues`}>Support</ExternalLink>}
					/>
					{shortcutsEnabled && !shortcutsPreferenceLoading && (
						<SettingRow
							label="Keyboard shortcuts"
							ownName
							description="Press ? on any page to see them."
							control={
								<Button type="button" variant="outline" size="sm" onClick={openHelpModal}>
									Show shortcuts
								</Button>
							}
						/>
					)}
					{user && !user.isPrimaryAdmin && <MailboxTourRow />}
				</SettingRows>
			</SettingsCardSection>
			<SettingsCardSection title="About">
				<SettingRows>
					<SettingRow
						label="What's new"
						ownName
						description={`Kite v${BUILD_VERSION_LABEL}`}
						control={
							<Button
								type="button"
								variant="outline"
								size="sm"
								title="What's new in Kite"
								onClick={() => setChangelogOpen(true)}
							>
								Updated {updatedLabel ?? "…"}
							</Button>
						}
					/>
					<SettingRow
						label="Source code"
						ownName
						description="Kite is free software under the GNU Affero General Public License, version 3. You can get the source of what you are using."
						control={<ExternalLink href={SOURCE_CODE_URL}>Source code</ExternalLink>}
					/>
				</SettingRows>
			</SettingsCardSection>
			<ChangelogDialog open={changelogOpen} onOpenChange={setChangelogOpen} updatedLabel={updatedLabel} />
		</SettingsCard>
	);
}
