import type { InterfaceLanguage, MessageCatalog } from "./i18n-types";

type TranslatedLanguage = Exclude<InterfaceLanguage, "en">;

/**
 * One chunk per language, loaded only by someone reading it: English downloads no catalog at all.
 *
 * Only a browser asks for one, since the server renders English. The inline `typeof window` check at each `import()` is
 * what keeps the catalogs out of the Worker, where each would add about 25 KB gzipped; a helper around `import()` would
 * not.
 */
const CATALOG_LOADERS: Record<TranslatedLanguage, () => Promise<{ default: MessageCatalog }>> = {
	nl: () => (typeof window === "undefined" ? new Promise<never>(() => {}) : import("@/locales/nl.json")),
	ar: () => (typeof window === "undefined" ? new Promise<never>(() => {}) : import("@/locales/ar.json")),
	ja: () => (typeof window === "undefined" ? new Promise<never>(() => {}) : import("@/locales/ja.json")),
};

export async function loadCatalog(language: TranslatedLanguage): Promise<MessageCatalog> {
	return (await CATALOG_LOADERS[language]()).default;
}
