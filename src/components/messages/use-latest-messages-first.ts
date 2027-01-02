import { useGlass } from "@/components/glass/use-glass-inbox";
import { useStoredSwitch } from "./use-stored-switch";

const STORAGE_KEY = "kite-latest-messages-first";
const CHANGE_EVENT = "kite:latest-messages-first-changed";

/**
 * Whether conversations display newest to oldest. Until someone chooses, the classic reader does and the glass reader
 * starts with the oldest message, with the open one below its folded predecessors. A stored choice holds in both.
 */
export function useLatestMessagesFirst(): [boolean, (next: boolean) => void] {
	return useStoredSwitch(STORAGE_KEY, CHANGE_EVENT, !useGlass());
}
