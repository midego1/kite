"use client";

import { memo } from "react";
import clsx from "clsx";
import { AlignLeft, MapPin, Palette, UsersRound } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { FOLDER_COLOR_OPTIONS } from "@/lib/folders/colors";
import type { EventDetailsProps } from "./event-editor-types";
import { EVENT_FIELD_CLASS } from "./event-field-utils";

/** Who and where an event is, what it is about and its colour. */
export const EventDetailFields = memo(function EventDetailFields({
	guests,
	location,
	description,
	color,
	onChange,
}: EventDetailsProps) {
	return (
		<>
			<div className="grid grid-cols-[24px_minmax(0,1fr)] items-center gap-3">
				<UsersRound aria-hidden="true" className="h-5 w-5 text-neutral-600" />
				<Input
					value={guests}
					onChange={(event) => onChange({ guests: event.target.value })}
					placeholder="Add guests"
					aria-label="Guests (comma-separated emails)"
					className={EVENT_FIELD_CLASS}
				/>
			</div>
			<div className="grid grid-cols-[24px_minmax(0,1fr)] items-center gap-3">
				<MapPin aria-hidden="true" className="h-5 w-5 text-neutral-600" />
				<Input
					value={location}
					onChange={(event) => onChange({ location: event.target.value })}
					placeholder="Add location"
					aria-label="Location"
					className={EVENT_FIELD_CLASS}
				/>
			</div>
			<div className="grid grid-cols-[24px_minmax(0,1fr)] items-start gap-3">
				<AlignLeft aria-hidden="true" className="mt-2 h-5 w-5 text-neutral-600" />
				<Textarea
					value={description}
					onChange={(event) => onChange({ description: event.target.value })}
					placeholder="Add description"
					aria-label="Description"
					rows={Math.max(1, description.split("\n").length)}
					className={clsx(
						"cal-field min-h-9 border-transparent bg-transparent px-2 py-2 shadow-none hover:bg-white/60 focus:min-h-24 focus:resize-y focus:border-blue-600 focus:bg-white focus-visible:ring-0",
						description ? "min-h-24 resize-y" : "resize-none",
					)}
				/>
			</div>
			<div className="grid grid-cols-[24px_minmax(0,1fr)] items-center gap-3">
				<Palette aria-hidden="true" className="h-5 w-5 text-neutral-600" />
				<div
					role="radiogroup"
					aria-label="Event color"
					className="flex flex-wrap items-center gap-1.5 px-2 pointer-coarse:gap-3"
				>
					{FOLDER_COLOR_OPTIONS.map((option) => (
						<button
							key={option.value}
							type="button"
							role="radio"
							aria-label={option.label}
							title={option.label}
							aria-checked={color === option.value}
							onClick={() => onChange({ color: option.value })}
							className={`cal-color h-7 w-7 rounded-full border-2 transition-transform hover:scale-110 pointer-coarse:h-11 pointer-coarse:w-11 ${color === option.value ? "border-neutral-900 ring-2 ring-neutral-300 ring-offset-2" : "border-transparent"}`}
							style={{ backgroundColor: option.value }}
						/>
					))}
				</div>
			</div>
		</>
	);
});
