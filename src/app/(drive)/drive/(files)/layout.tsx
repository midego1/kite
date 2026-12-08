import type { ReactNode } from "react";
import { SectionShell } from "../../../(dashboard)/shell-frame";
import { DrivePanels } from "@/components/drive/drive-nav";

/** The listing pages in the app frame: the mail menu in the sidebar, the Drive views beside the list. */
export default function DriveFilesLayout({ children }: { children: ReactNode }) {
	return (
		<SectionShell>
			<DrivePanels>{children}</DrivePanels>
		</SectionShell>
	);
}
