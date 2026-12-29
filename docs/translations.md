# Translations

Kite's interface is available in English and Dutch, with Arabic as an opt-in draft. Pick one under **Language** in **Settings → Appearance**, or with **Language** in the command palette. The choice is saved to your account like the reading layout, unless this device keeps its own layout.

**Automatic** takes Dutch from a browser set to Dutch and uses English otherwise. Arabic has not been reviewed by a native speaker yet, so Automatic never picks it: you get it only by choosing العربية. Once it has been reviewed it can follow the browser too (`automatic` in `INTERFACE_LANGUAGES`).

**Direction** on Automatic follows the interface language: right to left when Arabic is the chosen language, left to right otherwise. An explicit Left to right or Right to left always wins.

Translated so far: the sidebar, the account menu, the mailbox tour, the message list, the reader's toolbar and menus, the composer, the panel shown when no message is open, the command palette's commands for an email, a selection and the display settings, the skip link, the phone tab bar, and the Layout section of Settings → Appearance. Still English: the rest of Settings, Admin, the modules' own pages, the rest of the command palette, the keyboard shortcuts help, the assistant panel and error messages that come from the server.

Pages anyone can open without an account (the home page, sign-in and setup, `/book`, `/c` and public Drive links at `/d`) stay English and left to right whatever the language setting says, until they are translated. An explicit Direction on this browser still applies there.

This setting changes Kite's own text. The mail you read is not translated by it (**Translate** in the reader does that), and nor is what you write: text that goes into a message, such as `Re:` or the line above a quote, stays as it was. Dates, numbers and sizes use the interface language; in English they keep following the browser's locale, as they always did.

Corrections to the Arabic are welcome.

## Two kinds of language

A translation is kept complete by someone. Its entry in `INTERFACE_LANGUAGES` (`src/lib/i18n/language-utils.ts`) says who.

| | Languages we keep | Community languages |
| --- | --- | --- |
| Which | Dutch and Arabic | those marked `keptBy: "community"`; there are none yet |
| Kept by | the Kite project | people who speak the language |
| A new or changed text | translated in the same pull request | left for the community |
| A missing or unused text | fails the test | is listed by the test, and fails nothing |
| A wrong placeholder or plural form, or broken JSON | fails the test | fails the test |

In a community language you may meet English here and there: a text nobody has translated yet shows in English, with its values and English plural forms.

### Keep a community language up to date

1. Start from an up-to-date `main` and run `node --test tests/i18n.test.mjs`. Under the language's test it says how many texts are missing and how many are no longer used, and names each one.
2. Add the missing ones to `src/locales/<code>.json`, with the English text as the key, and remove the unused ones. An unused entry whose English only changed its wording shows what the translation was.
3. Run the test again and open a pull request. It need not be complete: every text you add is one that no longer shows in English.

Changing only the capitals, spacing, apostrophes, quotes or the `…` of an English text is the one thing that does reach community catalogs: the test fails until the key is renamed there too. Rename the key and leave the translation as it is; that needs no knowledge of the language.

### Move a language from one kind to the other

- **To a language we keep:** someone who can write it agrees to translate every new text in the pull request that adds it. Bring the catalog up to date until the test lists nothing, then remove `keptBy` from its entry.
- **To a community language:** nobody here can write it any more. Add `keptBy: "community"`.

Either way, update the table above and the `keptBy` check in `tests/i18n.test.mjs` if it names the language.

## How it works

The code lives in `src/lib/i18n/` and the catalogs in `src/locales/`, with the word choices in the [glossary](../src/locales/GLOSSARY.md).

- **Keys are the English text.** `t("Move to trash")` needs no key to invent and no English catalog, and a key a catalog lacks or leaves blank shows the English by itself, with English plural forms. A catalog is a flat JSON object from that text to its translation.
- **Two meanings of one word** get a prefix that never shows: `t("folder|Archive")`.
- **Values and plurals** use a small part of ICU MessageFormat: `t("{count} unread in {folder}", { count, folder })` and `t("{count, plural, one {# attachment} other {# attachments}}", { count })`, where `#` is the number. `=0 {…}` matches an exact number. A number passed as a value is formatted for the language; a plural form comes from `Intl.PluralRules`, so an Arabic plural lists `zero`, `one`, `two`, `few`, `many` and `other`.
- **In a component** call `const t = useT()`, so a language change draws it again. **Helpers** called while rendering import `t` from `@/lib/i18n/translator`, and an effect that must not run again on a language change imports it `as translate`. **A table** outside a function marks its strings with `msg("…")`, types the field `MessageKey`, and whoever draws the entry calls `t(entry.label)`.
- **Dates and numbers** go through `currentLocale()`: `formatUserDate` already does.
- **Each language is a chunk** of its own, fetched with `import()`, so someone reading English downloads nothing extra. The mailbox waits for the first catalog rather than flash English. The server renders English only, so the catalogs stay out of the Worker: each `import()` in `catalogs.ts` sits behind an inline `typeof window` check, which `tests/i18n-server-bundle.test.mjs` requires of a new language too.
- **The server always renders English** and hydration starts from it. The script in `<head>` sets `lang` and `dir` before the first paint and the catalog applies right after hydration, so the two cannot disagree. Translating a public page means taking it out of `UNTRANSLATED_PAGE` (`src/lib/i18n/language-utils.ts`), and one that shows text before sign-in needs the language on the server first.

Translate what people read, not what goes into mail or what the server stores: subjects, quoted headers and anything a person wrote stay as they are.

`tests/i18n.test.mjs` reads every `t()`, `translate()` and `msg()` call. For every language it fails on broken JSON, placeholders that differ from the source, a plural without all the language's forms, and a key that differs from the code's only in form; for a language we keep also on a key the catalog lacks and an entry nothing uses (`tests/support/catalog-check.mjs`). `t` accepts only a literal or a `MessageKey`, which is what `msg()` returns, so a table field holding a key is typed `MessageKey` and `t(someString)` does not compile. The test also refuses an expression as a key and a cast to `MessageKey`. A user's own text, such as a custom folder's name, is shown as it is and never goes through `t`.

## Add a string

1. Wrap it: `t("Save changes")`.
2. Add it to `src/locales/nl.json` and `src/locales/ar.json`, the languages we keep, and to the [glossary](../src/locales/GLOSSARY.md) if it is a new term. Leave a community catalog alone unless you can write the language.
3. `node --test tests/i18n.test.mjs`.

## Add a language

1. Copy `src/locales/nl.json` to `src/locales/<code>.json` and translate every value.
2. Add the code to `InterfaceLanguage` (`src/lib/i18n/i18n-types.d.ts`) and `LayoutInterfaceLanguage` (`src/lib/preferences/layout-types.d.ts`), the language with its own name to `INTERFACE_LANGUAGES` (`src/lib/i18n/language-utils.ts`), and a loader to `CATALOG_LOADERS` (`src/lib/i18n/catalogs.ts`).
3. In that entry, add `keptBy: "community"` unless the project agrees to keep the language complete ([two kinds](#two-kinds-of-language)). The test finds the catalog through the list. A right-to-left language is recognised by `isRtlLanguage` and mirrors on its own. Set `automatic: true` only once a native speaker has reviewed the translation.
4. Add its column to the glossary, and say in this page whether a native speaker has reviewed it.
5. A whole catalog grows the client by more than one pull request may: add an allowance in `bundle-growth.d/` ([bundle budgets](quality.md#coverage-and-performance-scope)).
6. Run `node --test tests/i18n.test.mjs`, then try it under **Settings → Appearance**.
