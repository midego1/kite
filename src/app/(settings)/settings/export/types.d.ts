export type ExportState = {
	error: string | null;
	/** What a finished export could not hold in full, or null. */
	notice: string | null;
	loading: boolean;
};
