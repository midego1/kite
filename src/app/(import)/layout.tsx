import type { ReactNode } from "react";
import { SectionShell } from "@/app/(dashboard)/shell-frame";
import { SectionLayout } from "@/components/settings/section-layout";
import { requireModulePage } from "@/lib/modules/route-guard";
import "@/components/settings/glass-settings.css";

export const dynamic = "force-dynamic";

/**
 * Import has its own route group so this guard runs above the settings shell: `AuthGuard` renders nothing on the
 * server, so a not-found thrown by a layout inside it reaches next build only after streaming starts, with status 200.
 */
export default async function ImportLayout({ children }: { children: ReactNode }) {
	await requireModulePage("import");
	return (
		<SectionShell>
			<SectionLayout mode="settings">{children}</SectionLayout>
		</SectionShell>
	);
}
