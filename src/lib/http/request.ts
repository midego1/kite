import { RequestBodyTooLargeError } from "./errors";

/**
 * Reads a request body without ever buffering more than `maxBytes`. A declared Content-Length over the cap is
 * refused before anything is read, and a chunked or understated body is cut off as soon as it crosses the cap
 * (adapted from Mailflare 28ba9515, GHSA-fpmw-ppx3-4m3j).
 */
export async function readRawBody(request: Pick<Request, "headers" | "body">, maxBytes: number): Promise<ArrayBuffer> {
	assertRequestSize(request, maxBytes);
	const reader = request.body?.getReader();
	if (!reader) return new ArrayBuffer(0);
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel().catch(() => {});
			throw new RequestBodyTooLargeError("Request body is too large");
		}
		chunks.push(value);
	}
	const body = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return body.buffer;
}

/** The body as UTF-8 text, read with the same cap as `readRawBody`. */
export async function readTextBody(request: Pick<Request, "headers" | "body">, maxBytes: number): Promise<string> {
	return new TextDecoder().decode(await readRawBody(request, maxBytes));
}

export async function readJsonBody<T>(request: Request, maxBytes: number): Promise<T> {
	const body = await readRawBody(request, maxBytes);
	if (body.byteLength === 0) return {} as T;

	return JSON.parse(new TextDecoder().decode(body)) as T;
}

export function assertRequestSize(request: Pick<Request, "headers">, maxBytes: number): void {
	const contentLength = Number(request.headers.get("content-length") ?? 0);
	if (contentLength > maxBytes) throw new RequestBodyTooLargeError("Request body is too large");
}

export async function readFormDataBody(request: Request, maxBytes: number): Promise<FormData> {
	const body = await readRawBody(request, maxBytes);

	return new Request(request.url, {
		method: request.method,
		headers: request.headers,
		body,
	}).formData();
}
