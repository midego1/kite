import { saveAttachmentToDrive } from "@/lib/drive/attachments";
import { NextResponse } from "next/server";
import { driveJson, readJson, requireDriveUser } from "@/lib/drive/auth";
import { saveAttachmentToMount } from "@/lib/drive/mount-files";
import { withModule } from "@/lib/modules/route-guard";
import type { DriveIdContext } from "../../../types";

export const POST = withModule<DriveIdContext>("drive", async (request, { params, checkAuth }) => {
	const { env, user, app, error } = await checkAuth(requireDriveUser(request, { scope: "drive:write" }));
	if (error) return error;
	const { id } = await params;
	const body = await readJson(request);
	// With `mountId` the copy goes to a linked WebDAV folder instead of Drive's own storage.
	const toMount = !!body && typeof body === "object" && "mountId" in body;
	// Linked folders stay in the browser (macOS plan 7.5), so an app's token saves to Drive only.
	if (toMount && app)
		return NextResponse.json({ error: "Linked folders can only be used from the browser" }, { status: 403 });
	return driveJson(env, () =>
		toMount ? saveAttachmentToMount(env, user, id, body) : saveAttachmentToDrive(env, user, id, body),
	);
});
