import { HelpAboutSettings } from "@/components/settings/help-about-settings";
import { PageHeader } from "@/components/ui/page";

export default function SettingsAboutPage() {
	return (
		<div className="space-y-6">
			<PageHeader title="Help & about" description="Support, what's new and the source code of this Kite." />
			<HelpAboutSettings />
		</div>
	);
}
