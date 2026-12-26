import { NextResponse } from "next/server";
import { requireSessionAdmin } from "@/lib/api/auth";
import { isPrimaryAdmin } from "@/lib/auth/admin";
import { BackupBusyError, deleteBackup } from "@/lib/backups/service";
import { getEnv } from "@/lib/cloudflare";
import { StorageOutOfReachError } from "@/lib/storage/out-of-reach";

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
	const env = getEnv();
	const auth = await requireSessionAdmin(env, request, isPrimaryAdmin);
	if (auth.error) return auth.error;
	try {
		const { id } = await params;
		const deleted = await deleteBackup(env, id);
		if (!deleted) return NextResponse.json({ error: "Backup not found" }, { status: 404 });
		return NextResponse.json({ ok: true });
	} catch (error) {
		if (error instanceof StorageOutOfReachError) return NextResponse.json({ error: error.message }, { status: 503 });
		if (error instanceof BackupBusyError) return NextResponse.json({ error: error.message }, { status: 409 });
		return NextResponse.json({ error: "Failed to delete backup" }, { status: 500 });
	}
}
