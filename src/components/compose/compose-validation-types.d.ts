/** Why a message cannot go out. `field` names the address row at fault, so the glass sheet can say it there. */
export type ComposeProblem = {
	field: "to" | "cc" | "bcc" | null;
	message: string;
	/** The send preview closes, because the answer is outside it. */
	closePreview?: boolean;
};
