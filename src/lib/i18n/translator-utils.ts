import type { InterfaceLanguage, MessageCatalog, MessageValues, Translator } from "./i18n-types";
import { formatMessage, type MessageFormats } from "./message-format-utils";

/** A key may start with `context|` to keep two meanings of one English word apart: `folder|Archive`. */
function sourceText(key: string): string {
	return key.slice(key.indexOf("|") + 1);
}

/**
 * Keys are the English source strings, so English needs no catalog and a key a catalog does not have, or leaves blank,
 * falls back to English on its own. `locale` is for numbers; the plural rules come from the language of the text shown,
 * so English that stands in picks English forms (a language with only `other` would otherwise say "1 files").
 */
export function createTranslator(
	language: InterfaceLanguage,
	locale: string | undefined,
	catalog: MessageCatalog,
): Translator {
	const formats: MessageFormats = {
		plural: new Intl.PluralRules(language),
		number: new Intl.NumberFormat(locale),
	};
	const englishFormats: MessageFormats = { plural: new Intl.PluralRules("en"), number: formats.number };
	const t = (key: string, values: MessageValues = {}) => {
		const translation = catalog[key];
		return translation?.trim()
			? formatMessage(translation, values, formats)
			: formatMessage(sourceText(key), values, englishFormats);
	};
	return { language, locale, t };
}
