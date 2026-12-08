/** Replaced at build time by both Vite and Next, not read from runtime bindings. */
export const BUILD_VERSION = process.env.NEXT_PUBLIC_KITE_BUILD_VERSION ?? "development";
export const BUILD_COMMIT = process.env.NEXT_PUBLIC_KITE_BUILD_COMMIT ?? "unknown";

export const BUILD_VERSION_LABEL = `${BUILD_VERSION} (${BUILD_COMMIT})`;

/** ISO timestamp of the build, shown as "Updated …" on Settings → Help & about. Empty when unrecorded. */
export const BUILD_TIME = process.env.NEXT_PUBLIC_KITE_BUILD_TIME ?? "";
