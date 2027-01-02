/**
 * Why a message is shown by its text although it has HTML: `unavailable` while the mail storage does not hand it over,
 * `gone` when it is no longer stored or archived.
 */
export type HtmlBodyMissing = "unavailable" | "gone";
