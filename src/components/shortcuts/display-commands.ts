"use client";

import {
	AlignJustify,
	Code2,
	Columns2,
	Compass,
	Languages,
	LifeBuoy,
	Megaphone,
	Palette,
	PilcrowLeft,
	Sparkles,
	type LucideIcon,
} from "lucide-react";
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
import { STYLE_OPTIONS } from "@/components/theme-utils";
import { useInboxDesign } from "@/components/use-inbox-design";
import { useStylePreference } from "@/components/use-style-preference";
import { INTERFACE_LANGUAGES } from "@/lib/i18n/language-utils";
import type { MessageKey } from "@/lib/i18n/i18n-types";
import { msg } from "@/lib/i18n/translator";
import { useT } from "@/lib/i18n/use-t";
import { SOURCE_CODE_URL } from "@/lib/source-code";
import type { TourPaletteSource } from "./palette-context-types";
import type { PaletteItem } from "./palette-types";

type Choice<T extends string> = { value: T; label: string; keywords?: string[] };

function setting(id: string, title: MessageKey, t: ReturnType<typeof useT>, extra: Partial<PaletteItem>): PaletteItem {
	return {
		id: `display:${id}`,
		category: "settings",
		type: "SETTING",
		title: t(title),
		keywords: [title],
		perform: () => {},
		...extra,
	};
}

/** A setting with a page of choices; the current one is named on the row and marked on the page. */
function choiceSetting<T extends string>(
	id: string,
	title: MessageKey,
	icon: LucideIcon,
	t: ReturnType<typeof useT>,
	current: T,
	choices: Choice<T>[],
	choose: (value: T) => void,
): PaletteItem {
	return setting(id, title, t, {
		icon,
		subtitle: choices.find((choice) => choice.value === current)?.label,
		// Typing a choice finds its setting.
		keywords: [title, ...choices.flatMap((choice) => [choice.label, ...(choice.keywords ?? [])])],
		children: choices.map((choice) =>
			setting(`${id}:${choice.value}`, title, t, {
				title: choice.label,
				keywords: choice.keywords,
				subtitle: choice.value === current ? t("Current") : undefined,
				icon,
				perform: () => choose(choice.value),
			}),
		),
	});
}

function useLayoutCommands(): PaletteItem[] {
	const t = useT();
	const rtl = useInterfaceDirection() === "rtl";
	const [design, setDesign] = useInboxDesign();
	const [readingPane, setReadingPane] = useReadingPaneMode();
	const [density, setDensity] = useMessageListDensity();
	const densityChoices = densitySetting(useGlass());
	const [direction, setDirection] = useInterfaceDirectionPreference();
	const [language, setLanguage] = useInterfaceLanguagePreference();
	const [style, setStyle] = useStylePreference();
	const labelled = <T extends string>(options: { value: T; label: MessageKey }[]): Choice<T>[] =>
		options.map((option) => ({ value: option.value, label: t(option.label), keywords: [option.label] }));

	return [
		setting("inbox-design", msg("New inbox design (preview)"), t, {
			icon: Sparkles,
			subtitle: design === "glass" ? t("On") : t("Off"),
			perform: () => setDesign(design === "glass" ? "classic" : "glass"),
		}),
		choiceSetting(
			"reading-pane",
			msg("Reading pane"),
			Columns2,
			t,
			readingPane,
			labelled(readingPaneOptions(rtl)),
			(next) => {
				if (next !== "none") saveMessageListVisible(true);
				setReadingPane(next);
			},
		),
		choiceSetting(
			"density",
			densityChoices.label,
			AlignJustify,
			t,
			density,
			labelled(densityChoices.options),
			setDensity,
		),
		choiceSetting(
			"direction",
			msg("Direction"),
			PilcrowLeft,
			t,
			direction,
			labelled(INTERFACE_DIRECTION_OPTIONS),
			setDirection,
		),
		choiceSetting(
			"language",
			msg("Language"),
			Languages,
			t,
			language,
			[{ value: "auto" as const, label: t("language|Automatic") }, ...INTERFACE_LANGUAGES],
			setLanguage,
		),
		choiceSetting("style", msg("Style"), Palette, t, style, STYLE_OPTIONS, setStyle),
	];
}

const openExternal = (url: string) => {
	window.open(url, "_blank", "noopener,noreferrer");
};

/**
 * The display choices of the account menu and the sidebar's footer, and the footer's links and dialogs, as
 * palette rows. Used only inside the palette, so none of it loads before the palette opens.
 */
export function useDisplayCommands(
	showChangelog: (() => void) | undefined,
	tour: TourPaletteSource | undefined,
): PaletteItem[] {
	const t = useT();
	const layout = useLayoutCommands();
	const help = [
		setting("support", msg("Support"), t, {
			icon: LifeBuoy,
			type: "PAGE",
			perform: () => openExternal(`${SOURCE_CODE_URL}/issues`),
		}),
		setting("source", msg("Source code"), t, {
			icon: Code2,
			type: "PAGE",
			perform: () => openExternal(SOURCE_CODE_URL),
		}),
		...(showChangelog
			? [
					setting("changelog", msg("What's new in Kite"), t, {
						icon: Megaphone,
						type: "ACTION",
						afterClose: true,
						perform: showChangelog,
					}),
				]
			: []),
		...(tour
			? [
					setting("tour", msg("Mailbox tour"), t, {
						icon: Compass,
						type: "ACTION",
						afterClose: true,
						perform: tour.replay,
					}),
				]
			: []),
	];
	return [...layout, ...help];
}
