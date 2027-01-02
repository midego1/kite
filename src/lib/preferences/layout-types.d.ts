export type LayoutReadingPane = "none" | "right" | "below";
export type LayoutDensity = "default" | "comfortable" | "compact";
/** How the message list shows each row's mailbox and connected account: a small marker, the full chip, or nothing. */
export type LayoutListLabels = "compact" | "full" | "off";
/** The Font choice under Settings → Appearance (`FONT_PREFERENCE` in `src/components/appearance-preferences.ts`). */
export type LayoutFont = "auto" | "manrope" | "geist" | "inter" | "system" | "opendyslexic";
/** Whether a dyslexia-friendly font also replaces the fonts of HTML mail (`EMAIL_FONT_PREFERENCE`). */
export type LayoutEmailFont = "original" | "reader";
/** Where a dyslexia-friendly font applies: reading text only, or the whole interface (`FONT_SCOPE_PREFERENCE`). */
export type LayoutFontScope = "text" | "everywhere";
/** Which way the interface reads: `auto` follows the browser language (`interface-direction-utils.ts`). */
export type LayoutInterfaceDirection = "auto" | "ltr" | "rtl";
/** The interface language: `auto` follows the browser language (`src/lib/i18n/language-utils.ts`). */
export type LayoutInterfaceLanguage = "auto" | "en" | "nl" | "ar" | "ja";
/** The look of the mail views (`inbox-design-utils.ts`): `classic` unless the glass design was chosen. */
export type LayoutInboxDesign = "classic" | "glass";
/** In the glass design: one list of conversations, or the mailboxes side by side. */
export type LayoutInboxView = "list" | "lanes";

/** The colours a label dot or icon can be given (`LABEL_COLORS` in `src/components/messages/label-colors-utils.ts`). */
export type LayoutLabelColor = "blue" | "purple" | "pink" | "red" | "orange" | "amber" | "green" | "teal";
/**
 * The colours chosen for the marks in the message list, by mailbox id and by connected account id. A mailbox or account
 * that is absent has none chosen: the mailbox gets its automatic colour and the account's icon stays neutral.
 */
export interface LayoutLabelColors {
	mailboxes?: Record<string, LayoutLabelColor>;
	accounts?: Record<string, LayoutLabelColor>;
}

/** The layout choices that follow the account; a key that is absent was never chosen. */
export interface LayoutPreferences {
	readingPane?: LayoutReadingPane;
	density?: LayoutDensity;
	conversationView?: boolean;
	listLabels?: LayoutListLabels;
	labelColors?: LayoutLabelColors;
	/** The message list's width beside the reading pane, in pixels. */
	listWidth?: number;
	/** The message list's height above the reading pane, in pixels. */
	listHeight?: number;
	font?: LayoutFont;
	emailFont?: LayoutEmailFont;
	fontScope?: LayoutFontScope;
	interfaceDirection?: LayoutInterfaceDirection;
	interfaceLanguage?: LayoutInterfaceLanguage;
	inboxDesign?: LayoutInboxDesign;
	inboxView?: LayoutInboxView;
	/** The language the reader translates mail into, an ISO 639-1 code. */
	translateTo?: string;
	/** Languages the reader no longer offers to translate, as ISO 639-1 codes. */
	translateNever?: string[];
	/** The admin overview and onboarding's "Get started" checklist, dismissed by this owner (`isPrimaryAdmin`). */
	onboardingChecklistDismissed?: boolean;
	/** The mailbox tour for users who are not the owner, finished or skipped; replaying it does not clear this. */
	mailboxTourDismissed?: boolean;
}

/** What `GET` and `PATCH /api/settings/layout` answer. */
export interface LayoutPreferencesResponse {
	/** False until migration 0080: the layout then stays in this browser only. */
	ready: boolean;
	/** Null when the account has never saved a layout. */
	layout: LayoutPreferences | null;
}
