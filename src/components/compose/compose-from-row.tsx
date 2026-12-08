"use client";

import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n/use-t";
import { senderOptionLabel, type SenderOption } from "./sender-options-utils";

type Props = {
	id: string;
	hidden: boolean;
	value: string;
	disabled: boolean;
	options: SenderOption<{ id: string; localPart: string; hostname: string }>[];
	isOtherMailbox: (option: { mailbox: { id: string } }) => boolean;
	onSelect: (value: string) => void;
};

/** The From menu: every address the person may send from, by mailbox. */
export function ComposeFromRow({ id, hidden, value, disabled, options, isOtherMailbox, onSelect }: Props) {
	const t = useT();
	return (
		<div
			data-compose-field=""
			className={cn("border-b border-neutral-100 px-4 py-1 flex flex-row items-center", hidden && "hidden")}
		>
			<Label htmlFor={id} data-compose-label="" className="text-sm text-neutral-500">
				{t("From")}
			</Label>
			<Select
				id={id}
				value={value}
				onChange={(event) => onSelect(event.target.value)}
				required
				disabled={disabled || options.length === 0}
				className="h-8 px-0 py-1 text-sm shadow-none focus-visible:ring-0"
				containerClassName="border-0 flex-1"
			>
				{options.length === 0 && <option value="">{t("Select a mailbox first")}</option>}
				{options.map((option) => (
					<option
						key={`${option.mailbox.id}|${option.address}`}
						value={`${option.mailbox.id}|${option.address}`}
						disabled={option.disabled || isOtherMailbox(option)}
						title={option.identity?.hint ?? undefined}
					>
						{senderOptionLabel(option)}
					</option>
				))}
			</Select>
		</div>
	);
}
