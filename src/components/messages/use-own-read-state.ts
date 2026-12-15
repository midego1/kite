"use client";

import { useLayoutEffect, useRef, useState } from "react";

type ReadState = { read: boolean; threadUnread?: number };

/**
 * A list row's own read state, shown over the list's: a row marks itself read or unread before the list knows, and
 * opening a row never tells the list at all.
 *
 * While the row's request is out its value holds against any new row object, because a refresh may have been
 * answered before the change landed. Once the request has answered, the value lasts as long as the row object it
 * settled on, so a bulk change or a later refresh replaces it. Comparing values instead is not enough: a row opened
 * here is read while the list still says unread, so "marked unread" would change nothing it could see.
 */
export function useOwnReadState<Row extends ReadState>(row: Row) {
	const [own, setOwn] = useState<ReadState & { row: Row; request: object | null }>();
	const latestRow = useRef(row);
	const latestRequest = useRef<object | null>(null);
	useLayoutEffect(() => {
		latestRow.current = row;
	});
	const shown: ReadState = own && (own.request || own.row === row) ? own : row;
	const { read, threadUnread } = shown;

	/**
	 * Shows `next` at once. Call what it returns when the request has answered: `false` puts the earlier value back.
	 * A request that answers after a later change of this row's changes nothing, and is told so with `false`.
	 */
	function change(next: ReadState) {
		const request = {};
		latestRequest.current = request;
		const previous = { read, threadUnread };
		setOwn({ read: next.read, threadUnread: next.threadUnread, row, request });
		return (landed: boolean) => {
			const settledOn = latestRow.current;
			setOwn((current) =>
				current?.request === request ? { ...(landed ? current : previous), row: settledOn, request: null } : current,
			);
			return latestRequest.current === request;
		};
	}

	return { read, threadUnread, change };
}
