import type { MessageNavigationPositionResponse, MessageNavigationResponse } from "@/app/api/messages/navigation/types";

export type ReaderPositionProps = {
	/** The request that asks for the shown message's place; null while its neighbours are not known. */
	path: string | null;
	/** The message's Newer and Older: the count is asked again with each new answer, even for the same request. */
	neighbours: MessageNavigationResponse | null;
};

export type PositionAnswer = {
	response: MessageNavigationPositionResponse | null;
};
