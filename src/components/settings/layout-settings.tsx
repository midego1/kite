"use client";

import { useGlass } from "@/components/glass/use-glass-inbox";
import { useInterfaceDirection } from "@/components/interface-direction-provider";
import { INTERFACE_DIRECTION_OPTIONS } from "@/components/interface-direction-utils";
import { saveMessageListVisible } from "@/components/messages/message-list-visibility-utils";
import { densitySetting, readingPaneOptions } from "@/components/messages/reading-layout-utils";
import {
	useInterfaceDirectionPreference,
	useInterfaceLanguagePreference,
	useMessageListDensity,
	useReadingPaneMode,
} from "@/components/messages/use-reading-layout";
import { SettingRow, SettingRows, SettingsCardSection } from "@/components/ui/page";
import { Select } from "@/components/ui/select";
import { INTERFACE_LANGUAGES } from "@/lib/i18n/language-utils";
import { useT } from "@/lib/i18n/use-t";

type Choice<T extends string> = { value: T; label: string; description?: string };

function ChoiceRow<T extends string>({
	label,
	value,
	choices,
	onChange,
}: {
	label: string;
	value: T;
	choices: Choice<T>[];
	onChange: (next: T) => void;
}) {
	return (
		<SettingRow
			label={label}
			description={choices.find((choice) => choice.value === value)?.description}
			control={
				<Select
					value={value}
					aria-label={label}
					className="py-1.5 text-sm text-neutral-900"
					onChange={(event) => {
						const next = choices.find((choice) => choice.value === event.target.value);
						if (next) onChange(next.value);
					}}
				>
					{choices.map((choice) => (
						<option key={choice.value} value={choice.value}>
							{choice.label}
						</option>
					))}
				</Select>
			}
		/>
	);
}

/** Reading pane, density, direction and language: the account menu's display choices, on the Appearance page too. */
export function LayoutSettings() {
	const t = useT();
	const rtl = useInterfaceDirection() === "rtl";
	const [readingPane, setReadingPane] = useReadingPaneMode();
	const [density, setDensity] = useMessageListDensity();
	const { label: densityLabel, options: densityOptions } = densitySetting(useGlass());
	const [direction, setDirection] = useInterfaceDirectionPreference();
	const [language, setLanguage] = useInterfaceLanguagePreference();
	return (
		<SettingsCardSection title={t("Layout")}>
			<SettingRows>
				<ChoiceRow
					label={t("Reading pane")}
					value={readingPane}
					choices={readingPaneOptions(rtl).map((option) => ({
						value: option.value,
						label: t(option.label),
						description: t(option.description),
					}))}
					onChange={(next) => {
						if (next !== "none") saveMessageListVisible(true);
						setReadingPane(next);
					}}
				/>
				<ChoiceRow
					label={t(densityLabel)}
					value={density}
					choices={densityOptions.map((option) => ({
						value: option.value,
						label: t(option.label),
						description: t(option.description),
					}))}
					onChange={setDensity}
				/>
				<ChoiceRow
					label={t("Direction")}
					value={direction}
					choices={INTERFACE_DIRECTION_OPTIONS.map((option) => ({
						value: option.value,
						label: t(option.label),
						description: t(option.description),
					}))}
					onChange={setDirection}
				/>
				<ChoiceRow
					label={t("Language")}
					value={language}
					choices={[
						{
							value: "auto" as const,
							label: t("language|Automatic"),
							description: t("Follows your browser's language where a translation is finished."),
						},
						...INTERFACE_LANGUAGES.map(({ value, label }) => ({ value, label })),
					]}
					onChange={setLanguage}
				/>
			</SettingRows>
		</SettingsCardSection>
	);
}
