export type RailMailboxRowProps = {
	pressed: boolean;
	/** The swatch's CSS background. */
	swatch: string | undefined;
	name: string;
	/** Spoken after the name and shown as the row's tooltip. */
	address?: string;
	/** Inbox unread: the mailbox's own, or the listed mailboxes' added up. */
	unread: number;
	shared?: boolean;
	onSelect(): void;
};
