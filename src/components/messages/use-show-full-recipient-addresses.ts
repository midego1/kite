"use client";

import { useCallback, useEffect, useState } from "react";
import {
	knownShowFullRecipientAddresses,
	loadShowFullRecipientAddresses,
	updateShowFullRecipientAddresses,
} from "./use-show-full-recipient-addresses-utils";
import { t as translate } from "@/lib/i18n/translator";
import { useT } from "@/lib/i18n/use-t";

/** The signed-in user's choice for To, Cc, and Bcc. Default is the mailbox only. */
export function useShowFullRecipientAddresses() {
	const t = useT();
	// Known already when an earlier reader of this tab asked: no second render, and no request.
	const [enabled, setEnabledState] = useState(() => knownShowFullRecipientAddresses() ?? false);
	const [isLoading, setIsLoading] = useState(() => knownShowFullRecipientAddresses() === undefined);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (knownShowFullRecipientAddresses() !== undefined) return;
		let cancelled = false;
		loadShowFullRecipientAddresses()
			.then((stored) => {
				if (!cancelled) setEnabledState(stored);
			})
			.catch((loadError) => {
				if (cancelled) return;
				setError(
					loadError instanceof Error ? loadError.message : translate("Failed to load recipient address settings"),
				);
			})
			.finally(() => {
				if (!cancelled) setIsLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, []);

	const setEnabled = useCallback(
		async (next: boolean) => {
			const previous = enabled;
			setEnabledState(next);
			setError(null);
			try {
				setEnabledState(await updateShowFullRecipientAddresses(next));
			} catch (updateError) {
				setEnabledState(previous);
				const message =
					updateError instanceof Error ? updateError.message : t("Failed to update recipient address settings");
				setError(message);
				throw new Error(message);
			}
		},
		[enabled, t],
	);

	return { enabled, error, isLoading, setEnabled };
}
