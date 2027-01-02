"use client";

import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { logoutClientSession } from "@/lib/auth/logout";
import { reportSignOut } from "./sign-out-notice";

export function LogoutButton() {
	const router = useRouter();
	return (
		<Button
			variant="outline"
			className="w-full"
			onClick={async () => {
				const result = await logoutClientSession();
				reportSignOut(result);
				if (result === "signed-in") return;
				router.replace(result === "switched" ? "/inbox" : "/login");
				router.refresh();
			}}
		>
			Log out
		</Button>
	);
}
