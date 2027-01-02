import { missingColumnFromError } from "@/lib/auth/user-lookup-utils";
import { isCloudflareApiErrorCode } from "@/lib/cloudflare-api-error";
import { CatchAllConflictError } from "@/lib/domains/catch-all-conflict";
import { MxConflictError } from "@/lib/domains/mx-conflict";
import type { DomainProvisioningError } from "@/lib/domains/types";

/** Shown when a write needs a column whose migration has not been applied yet. */
const DOMAIN_MIGRATION_PENDING_ERROR =
	"Kite's database needs an update first. Apply the pending updates from the admin overview, then try again.";

export function getDomainProvisioningError(
	error: unknown,
	fallback: string,
	fallbackStatus = 400,
): DomainProvisioningError {
	if (isCloudflareApiErrorCode(error, 2008)) {
		return {
			code: "MX_RECORDS_CONFLICT",
			message:
				"Cloudflare did not turn on Email Routing because existing MX records deliver mail to another provider. Look at the domain's DNS records in Cloudflare, then try again.",
			status: 409,
		};
	}

	if (error instanceof MxConflictError) {
		return { code: "MX_RECORDS_CONFLICT", message: error.message, status: 409, records: error.records };
	}

	if (error instanceof CatchAllConflictError) {
		return { code: error.code, message: error.message, status: 409, conflict: error.conflict };
	}

	if (missingColumnFromError(error)) {
		return { code: "MIGRATION_PENDING", message: DOMAIN_MIGRATION_PENDING_ERROR, status: 409 };
	}

	return {
		message: error instanceof Error ? error.message : fallback,
		status: fallbackStatus,
	};
}

/** The same conflict for an add that will not receive mail here: it names the records and offers no replacing. */
export function withoutMxReplacement(error: unknown): unknown {
	if (!(error instanceof MxConflictError)) return error;
	const records = error.records.map((record) => `${record.priority} ${record.content}`).join(", ");
	return new MxConflictError(
		error.records,
		`Cloudflare Email Sending cannot be enabled while this domain has MX records for another mail service: ${records}. Choose another sending service, or "Not selected", and change it on the domain's page once its mail has moved.`,
		false,
	);
}
