"use client";

import { usePathname } from "next/navigation";
import { requiresPrimaryAdmin } from "@/components/admin-route-utils";
import { SectionShell } from "@/app/(dashboard)/shell-frame";
import { SectionLayout } from "@/components/settings/section-layout";
import { TelemetryNotice } from "@/components/telemetry/telemetry-notice";
import "./glass-admin.css";

export default function AdminLayout({ children }: { children: React.ReactNode }) {
	const pathname = usePathname();

	return (
		<SectionShell requireMailbox requireRole="admin" requirePrimary={requiresPrimaryAdmin(pathname)}>
			<SectionLayout mode="admin">
				<TelemetryNotice />
				{children}
			</SectionLayout>
		</SectionShell>
	);
}
