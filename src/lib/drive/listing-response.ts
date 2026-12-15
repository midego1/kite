import { NextResponse } from "next/server";
import { driveJson } from "./auth";
import { answerDrive, driveTablesReady } from "./errors";
import { EMPTY_LISTING, listDriveItems, type ListQuery } from "./listing";
import { getDriveUsage } from "./quota";
import {
	DRIVE_TAG_HOUR_MS,
	driveListingTagSource,
	ifNoneMatchHits,
	parseIfNoneMatch,
	weakEtag,
	type DriveListingTagInput,
} from "./revision-utils";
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
 * `If-None-Match` that names it. The tag digests the request's query, the user's Drive revision (raised with every
 * write that can change their lists, in the write's own batch: `writeDriveChange`), the install's revision epoch, the
 * next live link expiry the user can see, the usage the listing reports and the hour, all read before the page, so a
 * 304 costs no listing at all and a write that lands meanwhile only makes the next request fetch again. Before
 * migration 0119 the tag digests the answer itself instead. Refusals and the pending answer of migration 0064 carry no
 * tag. Only an app token gets any of this: a browser session gets exactly the answer it always had, so the web never
 * keeps a list in its HTTP cache.
 */
export async function driveListingResponse(
	env: CloudflareEnv,
	user: DriveUser,
	query: ListQuery,
	request: Request,
	app: unknown,
): Promise<Response> {
	if (!app) return driveJson(env, () => listDriveItems(env, user, query), EMPTY_LISTING);
	const base = { query: new URL(request.url).search, user: user.id };
	const ifNoneMatch = request.headers.get("if-none-match");
	const state = (await driveTablesReady(env)) ? await readDriveRevisionState(env, user.id) : null;
	if (state) {
		const usage = await getDriveUsage(env, user.id);
		const etag = await etagOf({ ...base, usage, ...state, hour: Math.floor(Date.now() / DRIVE_TAG_HOUR_MS) });
		// A listed tag only ever came from a 200 for this query, and anything that could turn it into a
		// refusal (a delete, a lost share) raises the revision, so it may answer without listing. A
		// wildcard names no answer, so it answers 304 only once the listing itself succeeded.
		if (ifNoneMatchHits(ifNoneMatch, etag)) return notModified(etag);
		const answer = await answerDrive(env, () => listDriveItems(env, user, query, usage), EMPTY_LISTING);
		if (answer.status !== 200) return NextResponse.json(answer.body, { status: answer.status });
		return parseIfNoneMatch(ifNoneMatch).any ? notModified(etag) : tagged(answer, etag);
	}
	const answer = await answerDrive(env, () => listDriveItems(env, user, query), EMPTY_LISTING);
	if (answer.status !== 200 || answer.body.migrationPending)
		return NextResponse.json(answer.body, { status: answer.status });
	const usage = answer.body.usage as DriveListingTagInput["usage"];
	const etag = await etagOf({ ...base, usage, body: JSON.stringify(answer.body) });
	return ifNoneMatchHits(ifNoneMatch, etag) || parseIfNoneMatch(ifNoneMatch).any
		? notModified(etag)
		: tagged(answer, etag);
}
