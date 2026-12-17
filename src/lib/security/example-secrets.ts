/**
 * Values that were ever offered as the default or as a placeholder for a secret: the Deploy to Cloudflare button's
 * value from .dev.vars.example and the placeholders .env.docker.example held while it was being written. Anyone can
 * read them in the repository, so a secret that keeps one is not a secret and is refused where it matters (the
 * setup token, the encryption key and the relay's webhook secret). Never remove a value from this list.
 */
const EXAMPLE_PLACEHOLDERS = [
	"a-long-random-string",
	"replace-with-a-long-random-string",
	"replace-with-openssl-rand-hex-32-output",
] as const;

const EXAMPLE_SECRET_VALUES: ReadonlySet<string> = new Set(EXAMPLE_PLACEHOLDERS);

/** Whether `value` (trimmed) is one of the published example values. */
export function isExampleSecret(value: string | null | undefined): boolean {
	return EXAMPLE_SECRET_VALUES.has(value?.trim() ?? "");
}
