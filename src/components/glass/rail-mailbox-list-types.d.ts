export type RailMailboxRowProps = {
	pressed: boolean;
	/** The swatch's CSS background. */
	swatch: string | undefined;
	name: string;
	/** Spoken after the name and shown as the row's tooltip. */
	address?: string;
	unread: number;
	shared?: boolean;
	onSelect(): void;
};
