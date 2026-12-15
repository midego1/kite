import { NextResponse } from "next/server";
import { answerDrive, driveTablesReady } from "./errors";
import { EMPTY_LISTING, listDriveItems, type ListQuery } from "./listing";
import { getDriveUsage } from "./quota";
import { driveListingTagSource, ifNoneMatchHits, weakEtag, type DriveListingTagInput } from "./revision-utils";
import { readDriveRevisionState } from "./revisions";
import type { DriveAnswer, DriveUser } from "./types";

/** Every answer may be kept, but only by the caller, and only after asking again (`If-None-Match`). */
const CACHE_CONTROL = "private, no-cache";

async function etagOf(input: DriveListingTagInput): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(driveListingTagSource(input)));
	const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
	return weakEtag(hex.slice(0, 32));
}

function notModified(etag: string): Response {
	return new Response(null, { status: 304, headers: { ETag: etag, "Cache-Control": CACHE_CONTROL } });
}

function tagged(answer: DriveAnswer, etag: string): Response {
	return NextResponse.json(answer.body, {
		status: answer.status,
		headers: { ETag: etag, "Cache-Control": CACHE_CONTROL },
	});
}

/**
 * `GET /api/drive/items` for apps that revalidate (B10 of the macOS plan): a weak ETag on every page, and 304 to an
 * `If-None-Match` that names it. The tag digests the request's query, the user's Drive revision (raised by
 * `bumpDriveRevisions` after every write that can change their lists), the install's revision epoch, the next live
 * link expiry and the usage the listing reports, all read before the page, so a 304 costs no listing at all and a
 * write that lands meanwhile only makes the next request fetch again. Before migration 0119 the tag digests the
 * answer itself instead. Refusals and the pending answer of migration 0064 carry no tag.
 */
export async function driveListingResponse(
	env: CloudflareEnv,
	user: DriveUser,
	query: ListQuery,
	request: Request,
): Promise<Response> {
	const base = { query: new URL(request.url).search, user: user.id };
	const ifNoneMatch = request.headers.get("if-none-match");
	const state = (await driveTablesReady(env)) ? await readDriveRevisionState(env, user.id) : null;
	if (state) {
		const usage = await getDriveUsage(env, user.id);
		const etag = await etagOf({ ...base, usage, ...state });
		if (ifNoneMatchHits(ifNoneMatch, etag)) return notModified(etag);
		const answer = await answerDrive(env, () => listDriveItems(env, user, query, usage), EMPTY_LISTING);
		return answer.status === 200 ? tagged(answer, etag) : NextResponse.json(answer.body, { status: answer.status });
	}
	const answer = await answerDrive(env, () => listDriveItems(env, user, query), EMPTY_LISTING);
	if (answer.status !== 200 || answer.body.migrationPending)
		return NextResponse.json(answer.body, { status: answer.status });
	const usage = answer.body.usage as DriveListingTagInput["usage"];
	const etag = await etagOf({ ...base, usage, body: JSON.stringify(answer.body) });
	return ifNoneMatchHits(ifNoneMatch, etag) ? notModified(etag) : tagged(answer, etag);
}
