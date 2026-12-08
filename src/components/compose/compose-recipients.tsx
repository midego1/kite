"use client";

import { Fragment } from "react";
import { useT } from "@/lib/i18n/use-t";
import { getEmailAddress } from "@/lib/email/address";
import { RecipientInput } from "./recipient-input";
import { recipientWarning } from "./suppressed-recipients-utils";
import { useSuppressedRecipients } from "./use-suppressed-recipients";
import type { ComposeProblem } from "./compose-validation-types";

type Field = {
	value: string[];
	onChange: (next: string[]) => void;
};

type Props = {
	/** The composer's mode, which keeps the field ids of two composers apart. */
	mode: string;
	to: Field;
	cc: Field & { shown: boolean; show: () => void };
	bcc: Field & { shown: boolean; show: () => void };
	disabled: boolean;
	autoFocusTo: boolean;
	/** The glass sheet's address error, said under the row at fault. */
	problem: ComposeProblem | null;
	onEdited: () => void;
};

/** To, and Cc and Bcc once asked for. */
export function ComposeRecipients({ mode, to, cc, bcc, disabled, autoFocusTo, problem, onEdited }: Props) {
	const t = useT();
	// Addresses that bounced or complained before are marked on their chips; the server asks before sending to them.
	const listed = useSuppressedRecipients(to.value.length + cc.value.length + bcc.value.length > 0);
	const warningFor = (entry: string) => recipientWarning(listed.get(getEmailAddress(entry).trim().toLowerCase()));
	const edit = (field: Field) => (next: string[]) => {
		onEdited();
		field.onChange(next);
	};
	const errorId = (name: "to" | "cc" | "bcc") => (problem?.field === name ? `${mode}-${name}-error` : undefined);
	const error = (name: "to" | "cc" | "bcc") =>
		problem?.field === name && (
			<div id={errorId(name)} role="alert" className="glass-compose-error">
				<span>{problem.message}</span>
				<span>{t("A complete address looks like name@example.com.")}</span>
			</div>
		);
	const toggles = (
		<>
			{!cc.shown && (
				<button type="button" className="rounded px-1 hover:text-neutral-800" onClick={cc.show}>
					{t("Cc")}
				</button>
			)}
			{!bcc.shown && (
				<button type="button" className="rounded px-1 hover:text-neutral-800" onClick={bcc.show}>
					{t("Bcc")}
				</button>
			)}
		</>
	);
	const extra = [
		{ name: "cc" as const, field: cc, label: t("Cc"), placeholder: t("Carbon copy") },
		{
			name: "bcc" as const,
			field: bcc,
			label: t("Bcc"),
			placeholder: t("Blind carbon copy, hidden from other recipients"),
		},
	];

	return (
		<>
			<RecipientInput
				id={`${mode}-to`}
				label={t("To")}
				value={to.value}
				onChange={edit(to)}
				placeholder={t('Recipients, or "Maya Chen" <maya@example.com>')}
				required
				autoFocus={autoFocusTo}
				disabled={disabled}
				errorId={errorId("to")}
				trailing={toggles}
				warningFor={warningFor}
			/>
			{error("to")}
			{extra.map(
				({ name, field, label, placeholder }) =>
					field.shown && (
						<Fragment key={name}>
							<RecipientInput
								id={`${mode}-${name}`}
								label={label}
								value={field.value}
								onChange={edit(field)}
								placeholder={placeholder}
								disabled={disabled}
								autoFocus={!disabled && field.value.length === 0}
								errorId={errorId(name)}
								warningFor={warningFor}
							/>
							{error(name)}
						</Fragment>
					),
			)}
		</>
	);
}
