import { usePathname } from "next/navigation";
import { isLeftAddress } from "@/lib/auth/tab-account";
import { openIdFromPath } from "./message-range-selection-utils";

/** The message the address names under `hrefPrefix`; none while the router still tells an address the tab has left. */
export function useOpenMessageId(hrefPrefix: string): string | undefined {
	const pathname = usePathname();
	return isLeftAddress(pathname) ? undefined : openIdFromPath(pathname, hrefPrefix);
}
