"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { mobilePrimaryActionAboveNavClass } from "@/components/page-header-utils";
import clsx from "clsx";
import { CalendarDays, Check, Clock3, Copy, ExternalLink, MapPin, MoreHorizontal, Plus } from "lucide-react";
import toast from "react-hot-toast";
import { Button } from "@/components/ui/button";
import { RouteLoadingBarPortal } from "@/components/route-loading-bar-portal";
import { authFetch } from "@/lib/auth/client";
import { getUserTimeZone } from "@/lib/time/utils";
import { CalendarPanels } from "../../(calendar)/calendar-panels";
import { BookingEditor } from "./booking-editor";
import { BookingListSkeleton } from "./booking-list-skeleton";
import { useEditorPanel } from "./use-editor-panel";
import { useBookingEventFromUrl } from "./use-event-from-url";
import { visibleBookingEvents } from "./default-events";
import type { BookingEvent, BookingForm, BookingHost } from "./types";
import { availabilityLabel, durationLabel, emptyBookingForm, formFromEvent } from "./utils";
import { requestConfirmation } from "@/components/ui/confirm-dialog-utils";
import { EmptyState } from "@/components/ui/page";

export default function BookingsPage() {
	const [events, setEvents] = useState<BookingEvent[]>([]);
	const [username, setUsername] = useState("");
	const [hosts, setHosts] = useState<BookingHost[]>([]);
	const [canManageHosts, setCanManageHosts] = useState(false);
	const [currentUserId, setCurrentUserId] = useState("");
	const [loading, setLoading] = useState(true);
	const [editingId, setEditingId] = useState<string | null>(null);
	const [form, setForm] = useState<BookingForm | null>(null);
	const [saving, setSaving] = useState(false);
	const [menuId, setMenuId] = useState<string | null>(null);
	const [savingTemplateId, setSavingTemplateId] = useState<string | null>(null);
	const listEvents = visibleBookingEvents(events, currentUserId, getUserTimeZone());
	const discardForm = useCallback(() => {
		setForm(null);
		setEditingId(null);
	}, []);
	const panel = useEditorPanel(discardForm);
	// What the editor was last opened on. A request answers the opening it started from, never a later one.
	const shown = useRef<{ id: string | null }>({ id: null });
	const [opening, setOpening] = useState(0);

	useEffect(() => {
		let active = true;
		void authFetch("/api/booking")
			.then(async (response) => {
				if (!response.ok) throw new Error();
				return response.json() as Promise<{
					events: BookingEvent[];
					username: string | null;
					currentUser: BookingHost;
					canManageHosts: boolean;
				}>;
			})
			.then(async (data) => {
				if (active) {
					setEvents(data.events);
					setUsername(data.username ?? "");
					setHosts([data.currentUser]);
					setCurrentUserId(data.currentUser.id);
				}
				if (!data.canManageHosts) return;
				const response = await authFetch("/api/accounts");
				if (!response.ok) {
					if (active) toast.error("Could not load the user list.");
					return;
				}
				const accounts = (await response.json()) as { accounts: (BookingHost & { disabled: boolean })[] };
				if (active) {
					setHosts([
						data.currentUser,
						...accounts.accounts
							.filter((account) => !account.disabled && account.id !== data.currentUser.id)
							.map(({ id, name, email, hasAvatar }) => ({ id, name, email, hasAvatar })),
					]);
					setCanManageHosts(true);
				}
			})
			.catch(() => {
				if (active) toast.error("Could not load bookings.");
			})
			.finally(() => {
				if (active) setLoading(false);
			});
		return () => {
			active = false;
		};
	}, []);

	/** Every opening starts clean, whatever the editor was doing for the one before. */
	function show(id: string | null, next: BookingForm) {
		shown.current = { id };
		setOpening((count) => count + 1);
		setEditingId(id);
		setForm(next);
		setSaving(false);
		setMenuId(null);
	}
	function startCreate() {
		if (!currentUserId) return;
		show(null, emptyBookingForm(getUserTimeZone(), currentUserId));
		panel.reveal();
	}
	function startEdit(event: BookingEvent) {
		show(event.isTemplate ? null : event.id, {
			...formFromEvent(event),
			enabled: event.isTemplate ? true : event.enabled,
		});
		if (!panel.open) panel.reveal();
	}
	useBookingEventFromUrl(events, loading, startEdit);
	async function save() {
		if (!form) return;
		const mine = shown.current;
		setSaving(true);
		try {
			const response = await authFetch(editingId ? `/api/booking/${editingId}` : "/api/booking", {
				method: editingId ? "PATCH" : "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(form),
			});
			const data = (await response.json()) as { event?: BookingEvent; error?: string };
			if (!response.ok || !data.event) {
				toast.error(data.error ?? "Could not save booking event.");
				return;
			}
			setEvents((current) =>
				editingId ? current.map((item) => (item.id === editingId ? data.event! : item)) : [...current, data.event!],
			);
			if (shown.current === mine) panel.close();
			toast.success(editingId ? "Booking event saved." : "Booking event created.");
		} catch {
			toast.error("Could not save booking event.");
		} finally {
			if (shown.current === mine) setSaving(false);
		}
	}

	async function setEnabled(event: BookingEvent, enabled: boolean) {
		if (event.isTemplate && !enabled) return;
		if (event.isTemplate) setSavingTemplateId(event.id);
		try {
			const response = await authFetch(event.isTemplate ? "/api/booking" : `/api/booking/${event.id}`, {
				method: event.isTemplate ? "POST" : "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ ...formFromEvent(event), enabled }),
			});
			const data = (await response.json()) as { event?: BookingEvent; error?: string };
			if (!response.ok || !data.event) throw new Error(data.error);
			setEvents((current) =>
				event.isTemplate
					? [...current, data.event!]
					: current.map((item) => (item.id === event.id ? data.event! : item)),
			);
			if (shown.current.id === event.id) setForm((current) => current && { ...current, enabled });
			setMenuId(null);
		} catch {
			toast.error(event.isTemplate ? "Could not enable booking event." : "Could not update booking event.");
		} finally {
			if (event.isTemplate) setSavingTemplateId(null);
		}
	}

	async function remove(event: BookingEvent) {
		if (!(await requestConfirmation({ title: `Delete “${event.name}”?`, confirmLabel: "Delete" }))) return;
		try {
			const response = await authFetch(`/api/booking/${event.id}`, { method: "DELETE" });
			if (!response.ok) throw new Error();
			setEvents((current) => current.filter((item) => item.id !== event.id));
			if (shown.current.id === event.id) panel.close();
			setMenuId(null);
		} catch {
			toast.error("Could not delete booking event.");
		}
	}

	async function copyLink(event: BookingEvent) {
		if (!username) {
			toast.error("Booking username is unavailable.");
			return;
		}
		try {
			await navigator.clipboard.writeText(`${window.location.origin}/c/${username}/${event.slug}`);
			toast.success("Booking link copied.");
		} catch {
			toast.error("Could not copy booking link.");
		}
	}

	return (
		<CalendarPanels>
			{loading && <RouteLoadingBarPortal />}
			<section className="min-h-0 min-w-0 flex-1 overflow-hidden overscroll-contain">
				<div className="flex h-full min-h-0 min-w-0">
					<div className="min-w-0 flex-1 overflow-y-auto overscroll-contain scrollbar-gutter-stable">
						<div className="mx-auto max-w-6xl px-5 md:px-8">
							<section aria-label="Booking events" className="pt-6 pb-8 max-md:pt-4 max-md:pb-36">
								<div className="flex flex-wrap items-start justify-between gap-4 pb-6 max-md:flex-nowrap max-md:gap-2">
									<div className="min-w-0">
										<h1 className="ui-section-title text-xl font-semibold tracking-tight text-neutral-900">Bookings</h1>
										<p className="mt-1 text-sm text-neutral-500">Set the meetings people can book with you.</p>
									</div>
									<div className="flex shrink-0 items-center gap-2">
										<Button asChild variant="ghost" size="icon" className="max-md:-me-2">
											<Link
												href={`/c/${username}`}
												target="_blank"
												rel="noopener noreferrer"
												aria-label="Open your booking page"
												className="text-blue-700"
											>
												<ExternalLink size={18} aria-hidden="true" />
											</Link>
										</Button>

										<Button
											type="button"
											onClick={startCreate}
											disabled={!currentUserId}
											className={mobilePrimaryActionAboveNavClass}
										>
											<Plus size={18} />
											New event
										</Button>
									</div>
								</div>

								{loading ? (
									<BookingListSkeleton />
								) : listEvents.length === 0 ? (
									<EmptyState
										icon={CalendarDays}
										title="No booking events yet"
										description="Create an event to share your availability."
									/>
								) : (
									<div>
										{listEvents.map((event) => (
											<article
												key={event.id}
												className={clsx(
													// A turned-off event fades its content, not the list's border.
													!event.enabled && "[&>*]:opacity-65",
													`cal-booking-row relative flex flex-wrap items-center gap-4 border-x border-b border-neutral-200 bg-white px-5 py-4 first:rounded-t-xl first:border-t last:rounded-b-xl max-md:gap-3 max-md:rounded-none max-md:border-x-0 max-md:border-t-0 max-md:px-0 max-md:py-4 max-md:last:border-b-0`,
												)}
											>
												<div className="flex min-w-0 flex-1 items-start gap-4">
													<span
														data-on={event.enabled || undefined}
														className={`cal-check mt-1 flex h-5 w-5 shrink-0 items-center justify-center rounded-md border ${event.enabled ? "border-blue-600 bg-blue-600 text-white" : "border-neutral-300"}`}
													>
														{event.enabled && <Check className="h-3.5 w-3.5" />}
													</span>
													<div className="min-w-0">
														<button
															type="button"
															onClick={() => startEdit(event)}
															className="cal-name text-start text-base font-semibold text-neutral-900 hover:text-blue-700"
														>
															{event.name}
														</button>
														{event.description && (
															<p className="mt-1 line-clamp-2 whitespace-pre-wrap text-sm text-neutral-600">
																{event.description}
															</p>
														)}
														<p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-neutral-500">
															<span className="inline-flex items-center gap-1">
																<Clock3 className="h-3.5 w-3.5" />
																{durationLabel(event.durationMinutes)}
															</span>
															<span>·</span>
															<span className="inline-flex items-center gap-1">
																<MapPin className="h-3.5 w-3.5" />
																{event.location || "No location set"}
															</span>
														</p>
														<p className="mt-2 text-sm text-neutral-500">{availabilityLabel(event)}</p>
													</div>
												</div>
												<div className="ms-auto flex items-center gap-2 max-md:ms-9 max-md:w-full">
													{event.enabled ? (
														<>
															<Button
																type="button"
																variant="outline"
																onClick={() => void copyLink(event)}
																className="h-8 px-3"
															>
																<Copy className="h-4 w-4" />
																Copy link
															</Button>
															{username && (
																<Link
																	href={`/c/${username}/${event.slug}`}
																	target="_blank"
																	aria-label={`Open booking page for ${event.name}`}
																	className="cal-tool flex items-center justify-center rounded-lg p-2 text-neutral-500 hover:bg-neutral-100 hover:text-neutral-900 pointer-coarse:h-11 pointer-coarse:w-11"
																>
																	<ExternalLink className="h-4 w-4" />
																</Link>
															)}
														</>
													) : (
														<Button
															type="button"
															variant="outline"
															disabled={event.isTemplate && savingTemplateId !== null}
															onClick={() => void setEnabled(event, true)}
															className="h-8 px-3"
														>
															{savingTemplateId === event.id ? "Turning on…" : "Turn on"}
														</Button>
													)}
													{!event.isTemplate && (
														<div className="relative">
															<button
																type="button"
																aria-label={`More options for ${event.name}`}
																aria-expanded={menuId === event.id}
																onClick={() => setMenuId(menuId === event.id ? null : event.id)}
																className="cal-tool flex items-center justify-center rounded-lg p-2 text-neutral-500 hover:bg-neutral-100 hover:text-neutral-900 pointer-coarse:h-11 pointer-coarse:w-11"
															>
																<MoreHorizontal className="h-5 w-5" />
															</button>
															{menuId === event.id && (
																<div className="ui-menu absolute end-0 top-10 z-10 w-36 rounded-xl border border-neutral-200 bg-white p-1 shadow-lg">
																	<button
																		type="button"
																		onClick={() => startEdit(event)}
																		className="cal-menu-item block w-full rounded-lg px-3 py-2 text-start text-sm hover:bg-neutral-100"
																	>
																		Edit
																	</button>
																	<button
																		type="button"
																		onClick={() => void setEnabled(event, !event.enabled)}
																		className="cal-menu-item block w-full rounded-lg px-3 py-2 text-start text-sm hover:bg-neutral-100"
																	>
																		Turn {event.enabled ? "off" : "on"}
																	</button>
																	<button
																		type="button"
																		onClick={() => void remove(event)}
																		className="cal-menu-item cal-delete block w-full rounded-lg px-3 py-2 text-start text-sm text-red-600 hover:bg-red-50"
																	>
																		Delete
																	</button>
																</div>
															)}
														</div>
													)}
												</div>
											</article>
										))}
									</div>
								)}
							</section>
						</div>
					</div>
					{form && (
						<BookingEditor
							form={form}
							open={panel.open}
							opening={opening}
							editingId={editingId}
							username={username}
							hosts={hosts}
							canManageHosts={canManageHosts}
							currentUserId={currentUserId}
							saving={saving}
							onChange={setForm}
							onClose={panel.close}
							onSave={() => void save()}
							onDelete={() => {
								const event = events.find((item) => item.id === editingId);
								if (event) void remove(event);
							}}
							onToggleEnabled={() => {
								const event = events.find((item) => item.id === editingId);
								if (event) void setEnabled(event, !event.enabled);
							}}
							onClosed={panel.transitionEnded}
						/>
					)}
				</div>
			</section>
		</CalendarPanels>
	);
}
