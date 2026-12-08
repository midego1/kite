"use client";

import { lazy, Suspense } from "react";
import { usePaletteSource } from "@/components/shortcuts/palette-registry";
import type { ConversationNotesController, NoteEmail } from "./conversation-notes-types";

/** The band's list, editor and actions load only once a conversation has notes or someone writes one. */
const ConversationNotesBand = lazy(() => import("./conversation-notes-band"));

/** Opens the band: straight into the composer when there is nothing to read yet and the viewer may write. */
function openNotes(controller: ConversationNotesController) {
	if (controller.notes.length === 0 && controller.canWrite) controller.compose();
	else if (!controller.open) controller.toggle();
}

/** The notes band above the conversation, when it is open. */
export function ConversationNotes({
	controller,
	emails,
}: {
	controller: ConversationNotesController;
	emails: readonly NoteEmail[];
}) {
	// The command palette's "Add a note" or "Notes". A conversation with notes shows its band by itself; there is
	// nothing to offer before the database update, or for read-only access to a conversation without notes.
	const { loaded, unavailable, canWrite } = controller;
	const count = controller.notes.length;
	const offered = loaded && !unavailable && (canWrite || count > 0);
	usePaletteSource("notes", offered ? { count, open: () => openNotes(controller) } : null, `${offered}|${count}`);
	if (!controller.open || controller.unavailable) return null;
	return (
		<Suspense fallback={null}>
			<ConversationNotesBand controller={controller} emails={emails} />
		</Suspense>
	);
}
