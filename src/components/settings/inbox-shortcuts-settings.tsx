"use client";

import { useId, useState } from "react";
import { useShortcuts } from "@/components/shortcuts";
import { Switch } from "@/components/ui/switch";
import { FieldHint, FormError, SettingRow } from "@/components/ui/page";

export function InboxShortcutsSettings() {
	const { shortcutsEnabled, shortcutsKnown, shortcutsPreferenceError, setShortcutsEnabled } = useShortcuts();
	const [saving, setSaving] = useState(false);
	const [saveError, setSaveError] = useState<string | null>(null);
	const error = saveError || shortcutsPreferenceError;
	const explanationId = useId();

	return (
		<SettingRow
			label="Keyboard shortcuts"
			description="Use quick keys to navigate, compose, and manage messages on this account."
			control={
				<Switch
					checked={shortcutsEnabled}
					disabled={saving || !shortcutsKnown}
					onCheckedChange={(enabled) => {
						setSaving(true);
						setSaveError(null);
						void setShortcutsEnabled(enabled)
							.catch((error) =>
								setSaveError(error instanceof Error ? error.message : "Failed to update shortcut settings"),
							)
							.finally(() => setSaving(false));
					}}
					aria-label="Enable keyboard shortcuts"
					aria-describedby={error ? explanationId : undefined}
				/>
			}
		>
			{error && (
				<div id={explanationId} className="mt-2 px-4">
					<FormError>{error}</FormError>
					{!shortcutsKnown && (
						<FieldHint>
							The switch comes back by itself once Kite can check your sign-in. It tries again when you return to this
							tab or your connection returns.
						</FieldHint>
					)}
				</div>
			)}
		</SettingRow>
	);
}
