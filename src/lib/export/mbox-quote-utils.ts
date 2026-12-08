/**
 * mboxrd quoting (ported from upstream Mailflare #324 and #346): every body line that starts with `From `
 * after any number of `>` gets one more `>`, so a reader drops exactly one back off (`splitMboxMessages`).
 * The first line counts too: it follows the blank line after the headers and would start a new message.
 */
export function quoteMboxBody(value: string): string {
	return value.replace(/(^|\n)(>*From )/g, "$1>$2");
}
