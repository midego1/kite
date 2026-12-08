import type { ReactNode } from "react";
import type { Message } from "@/hooks/types";

export type ReaderMessageHeadProps = {
	glass: boolean;
	message: Message;
	/** Where synced or sent mail went through, as the message or its thread entry says it. */
	via: Message["via"];
	fromName: string;
	fromAddress: string;
	toEntries: string[];
	ownAddress: string;
	ownAddresses: string[];
	fullRecipientAddresses: boolean;
	/** The message's own star and ⋯ menu. */
	menu: ReactNode;
};
