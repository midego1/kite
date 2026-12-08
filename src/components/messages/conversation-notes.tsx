"use client";

import { lazy, Suspense } from "react";
import type { ReaderNotesAction } from "@/components/message-actions/types";
import { useT } from "@/lib/i18n/use-t";
import type { ConversationNotesController, NoteEmail } from "./conversation-notes-types";

/** The band's list, editor and actions load only once a conversation has notes or someone writes one. */
const ConversationNotesBand = lazy(() => import("./conversation-notes-band"));

/** Opens the band: straight into the composer when there is nothing to read yet and the viewer may write. */
function openNotes(controller: ConversationNotesController) {
	if (controller.notes.length === 0 && controller.canWrite) controller.compose();
	else if (!controller.open) controller.toggle();
}

/**
 * The reader menu's Notes entry, which shows the band above the conversation. None before the database update, or for
 * read-only access to a conversation without notes, where there is nothing to show and nothing to do. A conversation
 * with notes shows its band by itself.
 */
export function useReaderNotesAction(controller: ConversationNotesController): ReaderNotesAction | undefined {
	const t = useT();
	const { notes, loaded, unavailable, canWrite } = controller;
	if (!loaded || unavailable || (!canWrite && notes.length === 0)) return undefined;
	const label = notes.length
		? t("{count, plural, one {# note} other {# notes}}", { count: notes.length })
		: t("Add a note");
	return { label, onOpen: () => openNotes(controller) };
}

/** The notes band above the conversation, when it is open. */
export function ConversationNotes({
	controller,
	emails,
}: {
	controller: ConversationNotesController;
	emails: readonly NoteEmail[];
}) {
	if (!controller.open || controller.unavailable) return null;
	return (
		<Suspense fallback={null}>
			<ConversationNotesBand controller={controller} emails={emails} />
		</Suspense>
	);
}
