import type { ServerResponse } from "node:http";
import { parse } from "node:url";

/** The address of a request, or the error when it cannot be read. */
export function readAddress(address: string | undefined) {
	try {
		return { url: parse(address ?? "/", true) };
	} catch (error) {
		return { error };
	}
}

/** The trace id Kite gave the answer (`/api/` only), for its log line. */
export function traceOf(response: ServerResponse): { traceId?: string } {
	const trace = response.getHeader("traceparent");
	return typeof trace === "string" ? { traceId: trace.split("-")[1] } : {};
}

/** One line of text, for a request no page answers. An answer that had already begun is broken off instead. */
export function answerPlainly(response: ServerResponse, status: number, text: string): void {
	if (response.writableEnded) return;
	if (response.headersSent) {
		response.destroy();
		return;
	}
	// What was set for the answer that is not coming, such as its length or its cookies. The trace stays.
	for (const name of response.getHeaderNames()) if (name !== "traceparent") response.removeHeader(name);
	const line = `${text}\n`;
	response.writeHead(status, {
		"Content-Length": Buffer.byteLength(line),
		"Content-Type": "text/plain; charset=utf-8",
		"Cache-Control": "no-store",
		"X-Content-Type-Options": "nosniff",
	});
	response.end(line);
}
