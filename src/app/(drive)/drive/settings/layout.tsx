import type { ReactNode } from "react";
import { notFound } from "next/navigation";
import "@/app/(admin)/glass-admin.css";
import { SectionShell } from "@/app/(dashboard)/shell-frame";
import { SectionLayout } from "@/components/settings/section-layout";
import { isAdmin } from "@/lib/auth/admin";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";

// Drawn as an Admin page, so it brings the Admin stylesheet: a hard load looks like a visit from Admin.
// Members get the not-found page, as for a page that does not exist; signed-out visitors go to the login.
export default async function DriveSettingsLayout({ children }: { children: ReactNode }) {
	const user = await getCurrentUser(getEnv());
	if (user && !isAdmin(user)) notFound();
	return (
		<SectionShell requireMailbox requireRole="admin">
			<SectionLayout mode="admin">{children}</SectionLayout>
		</SectionShell>
	);
}
