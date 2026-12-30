"use client";

import { useSyncExternalStore } from "react";
import { requestConfirmation } from "@/components/ui/confirm-dialog-utils";
import { useT } from "@/lib/i18n/use-t";
import { closedMessages, dropClosedMessage, noClosedMessages, subscribeToClosedMessages } from "./closed-message-store";
import type { ClosedMessage } from "./closed-message-types";
import { useCompose } from "./compose-context";
import { ToastCard } from "./compose-toast";
import { InSendStack } from "./send-stack";

/** Says which closed messages are not saved, until each is opened again or given up (rendered by FloatingComposer). */
export function ClosedMessageHost() {
	const t = useT();
	const { openClosedMessage } = useCompose();
	const closed = useSyncExternalStore(subscribeToClosedMessages, closedMessages, noClosedMessages);

	async function discard({ key }: ClosedMessage) {
		const confirmed = await requestConfirmation({
			title: t("Discard these changes?"),
			description: t("What was not saved is gone for good."),
			confirmLabel: t("Discard"),
		});
		if (confirmed) dropClosedMessage(key);
	}

	return closed.map((message) => {
		const subject = message.draft.subject?.trim();
		return (
			<InSendStack key={message.key}>
				<ToastCard
					toast={{
						type: "error",
						message: subject
							? t("“{subject}” is not saved. It is kept on this page only.", { subject })
							: t("The message you closed is not saved. It is kept on this page only."),
					}}
					actions={[
						{ label: t("Open again"), run: () => openClosedMessage(message) },
						{ label: t("Discard"), run: () => void discard(message) },
					]}
					className="pointer-events-auto max-w-full flex-wrap justify-end [&>span]:basis-56"
				/>
			</InSendStack>
		);
	});
}
