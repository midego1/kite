"use client";

import { useState } from "react";
import { holdStartupKeys } from "@/components/startup-keys-utils";

/** A removal the server has not answered after this long counts as failed. */
export const REMOVAL_LIMIT_MS = 10_000;

/** Takes a removed file's pictures out of a piece of HTML. */
export type StripPictures = (html: string) => string;

/** The removals of stored files the server has not answered yet, which a send waits for. */
export function usePendingRemovals() {
	const [pending] = useState(() => new Set<Promise<StripPictures | false>>());
	const [waiting, setWaiting] = useState(false);

	/** `removal` answers false when the file is still on the message. */
	function track(removal: Promise<StripPictures | false>) {
		pending.add(removal);
		void removal.finally(() => pending.delete(removal));
	}

	/**
	 * False when a removal failed, else what takes the pictures of the files removed during the wait out of HTML read
	 * before it.
	 */
	async function settle(): Promise<StripPictures | false> {
		if (!pending.size) return (html) => html;
		const focused = document.activeElement;
		// The lock drops the focus on the page, where keys still being typed would be mail shortcuts.
		const release = holdStartupKeys(window);
		setWaiting(true);
		const answers = await Promise.all(pending);
		setWaiting(false);
		// Once the composer takes input again it gets its focus back, unless something else has taken it since.
		requestAnimationFrame(() => {
			const free = document.activeElement === document.body;
			if (free && focused instanceof HTMLElement && focused.isConnected) focused.focus();
			release();
		});
		const strips = answers.filter((answer) => answer !== false);
		if (strips.length < answers.length) return false;
		return (html) => strips.reduce((value, strip) => strip(value), html);
	}

	/**
	 * True while a send waits: the composer takes no input, so nothing is typed that would not be in the mail, and no
	 * key reaches the mail behind it.
	 */
	return { waiting, track, settle };
}
