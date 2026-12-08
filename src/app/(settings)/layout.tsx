import { SectionShell } from "../(dashboard)/shell-frame";

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
	return <SectionShell>{children}</SectionShell>;
}
