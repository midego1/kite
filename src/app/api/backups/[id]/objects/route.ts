import { NextResponse } from "next/server";
import { requireSessionAdmin } from "@/lib/api/auth";
import { isPrimaryAdmin } from "@/lib/auth/admin";
import { startBackupObjectsRestore } from "@/lib/backups/objects";
import { listMissingFiles } from "@/lib/backups/objects-missing";
import { getEnv } from "@/lib/cloudflare";

/** Owner only: a few of the files this backup does not have, or its last restore did not bring back, by name. */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
	const env = getEnv();
	const auth = await requireSessionAdmin(env, request, isPrimaryAdmin);
	if (auth.error) return auth.error;
	const { id } = await params;
	const files = await listMissingFiles(env, id, auth.user);
	if (!files) return NextResponse.json({ error: "Backup not found" }, { status: 404 });
	return NextResponse.json(files, { headers: { "Cache-Control": "no-store" } });
}

/** Owner only: puts the mail files of a full backup back, on the queue; files that exist are left alone. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
	const env = getEnv();
	const auth = await requireSessionAdmin(env, request, isPrimaryAdmin);
	if (auth.error) return auth.error;
	try {
		const { id } = await params;
		const started = await startBackupObjectsRestore(env, id);
		if (started === "none")
			return NextResponse.json({ error: "This backup has no copied mail files" }, { status: 404 });
		if (started === "busy")
			return NextResponse.json(
				{ error: "The mail files of this backup are already being copied or restored" },
				{ status: 409 },
			);
		return NextResponse.json({ ok: true, status: "restoring" }, { status: 202 });
	} catch (error) {
		const message = error instanceof Error ? error.message : "Failed to restore the mail files";
		return NextResponse.json({ error: message }, { status: 400 });
	}
}
