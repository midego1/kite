export type RecipientInputProps = {
	id: string;
	label: string;
	value: string[];
	onChange: (next: string[]) => void;
	placeholder?: string;
	disabled?: boolean;
	required?: boolean;
	/** Focus the field when it first appears, e.g. after the Cc/Bcc toggle reveals it. */
	autoFocus?: boolean;
	/** The id of the error said about this row, if there is one. */
	errorId?: string;
	/** Rendered at the right edge of the row, e.g. the Cc/Bcc toggles. */
	trailing?: React.ReactNode;
	/** The warning for an entry, such as an address that bounced before, or null when there is none. */
	warningFor?: (entry: string) => string | null;
};
