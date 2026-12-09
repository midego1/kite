"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import clsx from "clsx";
import toast from "react-hot-toast";
import { Trash2, X } from "lucide-react";
import { DialogFrame } from "@/components/dialog-frame";
import { Button } from "@/components/ui/button";
import { requestConfirmation } from "@/components/ui/confirm-dialog-utils";
import { useKeyChanged } from "@/hooks/use-synced-state";
import { authFetch } from "@/lib/auth/client";
import { EventDetailFields } from "./event-detail-fields";
import type { EventEditorProps, EventFieldsChange } from "./event-editor-types";
import { canSaveEventForm, editorSave } from "./event-form-utils";
import { EventScheduleFields } from "./event-schedule-fields";

const SAVE_ERROR = "Could not save the event. Please try again.";
const DELETE_ERROR = "Could not delete the event. Please try again.";

async function responseError(response: Response, fallback: string): Promise<string> {
	const result = (await response.json().catch(() => ({}))) as { error?: string };
	return result.error ?? fallback;
}

/**
 * The dialog that creates or edits one event. What is typed lives here, so typing redraws neither the grid nor the
 * upcoming list behind it.
 */
export function EventEditor({ session, sender, busy, onWriting, onChanged, onDismissed }: EventEditorProps) {
	const { editing } = session;
	const [form, setForm] = useState(session.form);
	const [closing, setClosing] = useState(false);
	const [pending, setPending] = useState<"save" | "delete" | null>(null);
	const change = useCallback<EventFieldsChange>((values) => setForm((current) => ({ ...current, ...values })), []);
	// Another event opened over this one: the same dialog takes it, so closing still returns the focus to where it was.
	if (useKeyChanged(session.key)) {
		setForm(session.form);
		setClosing(false);
		setPending(null);
	}
	// A save or delete answers the event it started on: it neither closes nor frees one opened meanwhile.
	const shown = useRef(session.key);
	const writes = useRef(0);
	useLayoutEffect(() => {
		shown.current = session.key;
	}, [session.key]);
	const work = (action: "save" | "delete" | null, key = session.key) => {
		if (shown.current === key) setPending(action);
		// A second save can start while the first is out, so the grid is held until the last one has ended.
		writes.current = Math.max(0, writes.current + (action === null ? -1 : 1));
		onWriting(writes.current > 0);
	};
	const finish = (key: number) => {
		onChanged();
		if (shown.current === key) setClosing(true);
	};

	async function save() {
		work("save");
		try {
			const result = editorSave(editing, form, sender);
			if ("error" in result) {
				toast.error(result.error);
				return;
			}
			const response = await authFetch(editing ? `/api/calendar/events/${editing.id}` : "/api/calendar/events", {
				method: editing ? "PATCH" : "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(result.body),
			});
			if (response.ok) {
				finish(session.key);
			} else {
				toast.error(await responseError(response, SAVE_ERROR));
			}
		} catch {
			toast.error(SAVE_ERROR);
		} finally {
			work(null);
		}
	}

	async function remove(id: string) {
		const recurring = editing && editing.repeat !== "none";
		if (
			!(await requestConfirmation({
				title: recurring ? "Delete future occurrences from now?" : "Delete this event?",
				confirmLabel: "Delete",
			}))
		)
			return;
		work("delete");
		try {
			const effectiveFrom = recurring ? new Date().toISOString() : undefined;
			const response = await authFetch(`/api/calendar/events/${id}`, {
				method: "DELETE",
				headers: effectiveFrom ? { "Content-Type": "application/json" } : undefined,
				body: effectiveFrom ? JSON.stringify({ effectiveFrom }) : undefined,
			});
			if (response.ok) {
				finish(session.key);
			} else {
				toast.error(await responseError(response, DELETE_ERROR));
			}
		} catch {
			toast.error(DELETE_ERROR);
		} finally {
			work(null);
		}
	}

	return (
		<div
			className={clsx(
				"dialog-overlay fixed inset-0 z-50 flex items-center justify-center bg-neutral-950/35 p-4",
				closing && "pointer-events-none",
			)}
			data-state={closing ? "closed" : "open"}
		>
			<DialogFrame
				label={editing ? "Edit event" : "Create event"}
				onClose={() => pending !== "save" && setClosing(true)}
				className="dialog-content cal-editor ui-dialog max-h-[calc(100dvh-2rem)] w-full max-w-xl overflow-y-auto rounded-xl border border-neutral-200 bg-white p-5 shadow-lg sm:p-6"
				data-state={closing ? "closed" : "open"}
				onAnimationEnd={(event) => {
					if (closing && event.target === event.currentTarget) onDismissed(session.key);
				}}
			>
				<div className="flex items-start gap-3">
					<input
						value={form.title}
						onChange={(event) => change({ title: event.target.value })}
						placeholder="Add title"
						aria-label="Event name"
						className="cal-title-field min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-2 py-1 text-2xl font-medium text-neutral-900 outline-none placeholder:text-neutral-500 hover:bg-white/60 focus:border-blue-600 focus:bg-white"
					/>
					<button
						type="button"
						aria-label="Close event editor"
						disabled={pending === "save"}
						onClick={() => setClosing(true)}
						className="cal-tool shrink-0 rounded-full p-1 text-neutral-600 hover:bg-neutral-200 disabled:opacity-50"
					>
						<X className="h-5 w-5" />
					</button>
				</div>
				<div className="mt-4 space-y-2">
					<EventScheduleFields
						startsAt={form.startsAt}
						endsAt={form.endsAt}
						repeat={form.repeat}
						repeatDays={form.repeatDays}
						onChange={change}
					/>
					<EventDetailFields
						guests={form.guests}
						location={form.location}
						description={form.description}
						color={form.color}
						onChange={change}
					/>
					<div className="grid grid-cols-[24px_minmax(0,1fr)] gap-3 pt-6">
						<div />
						<div className="flex justify-between gap-2">
							<div>
								{editing && (
									<Button
										variant="ghost"
										disabled={busy || pending !== null}
										onClick={() => void remove(editing.id)}
										className="cal-delete px-2 text-red-600 hover:bg-red-50"
									>
										<Trash2 className="h-4 w-4" />
										Delete
									</Button>
								)}
							</div>
							<Button onClick={() => void save()} disabled={!canSaveEventForm(form) || pending === "save"}>
								{pending === "save" ? "Saving..." : "Save"}
							</Button>
						</div>
					</div>
				</div>
			</DialogFrame>
		</div>
	);
}
