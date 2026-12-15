import { NextResponse } from "next/server";
import { requireDriveUser } from "@/lib/drive/auth";
import { parseDriveCategories } from "@/lib/drive/category-names-utils";
import { decodeDriveCursor, DRIVE_PAGE_SIZE, parseDriveView } from "@/lib/drive/list-utils";
import { driveListingResponse } from "@/lib/drive/listing-response";
import { DRIVE_MAX_PAGE_SIZE, parseDriveLimit } from "@/lib/drive/revision-utils";
import { withModule } from "@/lib/modules/route-guard";

const MAX_QUERY_LENGTH = 200;

/**
 * One page of a Drive view. For an app token every page carries a weak ETag, and an `If-None-Match` that still names
 * it answers 304 (`driveListingResponse`); an app's `limit` asks for 1 to 500 rows instead of 100.
 */
export const GET = withModule("drive", async (request, { checkAuth }) => {
	const { env, user, app, error } = await checkAuth(requireDriveUser(request, { scope: "drive:read" }));
	if (error) return error;
	const search = new URL(request.url).searchParams;
	const view = parseDriveView(search.get("view"));
	if (!view) return NextResponse.json({ error: "Unknown view" }, { status: 400 });
	// Only an app asks for a page size; a browser session lists 100 rows as it always did.
	const limit = app ? parseDriveLimit(search.get("limit"), DRIVE_PAGE_SIZE) : DRIVE_PAGE_SIZE;
	if (limit === null)
		return NextResponse.json({ error: `limit must be from 1 to ${DRIVE_MAX_PAGE_SIZE}` }, { status: 400 });
	const query = {
		view,
		parentId: search.get("parent") || null,
		query: (search.get("q") ?? "").trim().slice(0, MAX_QUERY_LENGTH),
		types: parseDriveCategories(search.get("types")),
		foldersOnly: search.get("kind") === "folder",
		cursor: decodeDriveCursor(search.get("cursor")),
		limit,
	};
	return driveListingResponse(env, user, query, request, app);
});
