import { createLogger } from "../../src/lib/logger.mjs";

import { runScheduledDatabaseBackup } from "@/lib/backups/runner";
import { runRestoreMaintenance } from "@/lib/backups/restore-job";
import { failStaleBackups } from "@/lib/backups/service";
import { runAgentMaintenance } from "@/lib/agent/maintenance";
import { runTrashRetention } from "@/lib/email/trash-retention";
import { resumeLeftBehindRequests } from "@/lib/agent/email/process";
import { failOverdueSends } from "@/lib/email/outbound-queue";
import { sweepOrphanedRawMail } from "@/lib/email/raw-sweeper";
import { sweepHeldPlaces } from "@/lib/email/held-notices";
import {
	MAIL_CHANGES_FREQUENT_BUDGET_MS,
	pruneMailChanges,
	pruneMcpToolCallAudit,
	runDatabasePruning,
} from "@/lib/maintenance/pruning";
import { refreshPlannerStatistics } from "@/lib/maintenance/planner-statistics";
import { clearMcpOAuthSuccessors } from "@/lib/mcp/oauth/service";
import { runOperationalAlerts } from "@/lib/alerts/run";
import { runModuleCronTasks } from "@/lib/modules/background";
import { runStorageMigrationMaintenance } from "@/lib/storage/migration";
import { runColdStorageSweep, runStorageColdMaintenance } from "@/lib/storage/cold";
import { runAttachmentJobMaintenance } from "@/lib/email/attachment-storage-jobs";
import { runTelemetryHeartbeat } from "@/lib/telemetry/heartbeat";
import { resumeAuthRechecks } from "@/lib/external-accounts/auth-recheck";
import { eraseIdleExternalCredentials } from "@/lib/external-accounts/retention";
import { planExternalSync } from "@/lib/external-accounts/sync";
import { drainDeleteTombstones, runEmbeddingDrainBatches } from "@/lib/semantic/indexer";
import { runSemanticBackfillTick } from "@/lib/semantic/backfill";
import { clearHalfWrittenFiles, findHalfWrittenFiles } from "./half-written-files";
import { clearUnfinishedUploads } from "./unfinished-uploads";

const logger = createLogger("node-scheduler");

/** Fire the daily 02:00 UTC backup, pruning, usage heartbeat and raw mail sweep, the 5-minute operational alerts and the recurring maintenance jobs, matching the cron triggers in wrangler.jsonc. */
export function startScheduler(env: CloudflareEnv) {
	let lastRunDay = "";
	let lastAlertMinute = 0;
	const timer = setInterval(() => {
		runAgentMaintenance(env).catch((error) => logger.error("agent.maintenance_failed", { error }));
		runTrashRetention(env).catch((error) => logger.error("trash.retention_failed", { error }));
		// Search by meaning: 2 drain batches and one backfill page per minute, matching worker.ts's 5-minute cadence.
		// Tombstones drain directly too, so a deleted message's vectors are never left searchable only because
		// runEmbeddingDrainBatches's own gate (the kill switch, a revoked external-provider opt-in) is closed.
		drainDeleteTombstones(env).catch((error) => logger.error("search.embedding_tombstone_drain_failed", { error }));
		runEmbeddingDrainBatches(env, 2).catch((error) => logger.error("search.embedding_drain_failed", { error }));
		runSemanticBackfillTick(env).catch((error) => logger.error("search.embedding_backfill_failed", { error }));
		const now = new Date();
		if (now.getUTCMinutes() % 5 === 0 && lastAlertMinute !== now.getTime() - (now.getTime() % 60_000)) {
			lastAlertMinute = now.getTime() - (now.getTime() % 60_000);
			// Recover interrupted backups before evaluating alerts, matching worker.ts.
			failStaleBackups(env, now)
				.then((count) => {
					if (count) logger.warn("backup.stale_marked_failed", { count });
				})
				.catch((error) => logger.error("backup.stale_recover_failed", { error }))
				.then(() => runOperationalAlerts(env, now))
				.catch((error) => logger.error("alerts.evaluation_failed", { error }));
			// Mail that still waits a day after its time, matching worker.ts.
			failOverdueSends(env, now).catch((error) => logger.error("outbound.overdue_check_failed", { error }));
			resumeLeftBehindRequests(env, now).catch((error) => logger.error("assistant_email.resume_failed", { error }));
			runModuleCronTasks(env, "*/5 * * * *", now).catch((error) => logger.error("modules.cron_failed", { error }));
			runStorageMigrationMaintenance(env, now).catch((error) =>
				logger.error("storage.migration_maintenance_failed", { error }),
			);
			runStorageColdMaintenance(env, now).catch((error) => logger.error("storage.cold_maintenance_failed", { error }));
			runAttachmentJobMaintenance(env, now).catch((error) =>
				logger.error("attachment.storage_job_maintenance_failed", { error }),
			);
			// MCP tool call audit rows, matching worker.ts.
			pruneMcpToolCallAudit(env, now).catch((error) => logger.error("mcp.audit_pruning_failed", { error }));
			pruneMailChanges(env, now, undefined, MAIL_CHANGES_FREQUENT_BUDGET_MS).catch((error) =>
				logger.error("mail.changes_pruning_failed", { error }),
			);
			clearMcpOAuthSuccessors(env, now).catch((error) => logger.error("mcp.oauth_successor_clear_failed", { error }));
			// Connected accounts, matching worker.ts.
			planExternalSync(env, now).catch((error) => logger.error("external.sync_plan_failed", { error }));
			resumeAuthRechecks(env, now).catch((error) =>
				logger.error("external.auth_recheck_maintenance_failed", { error }),
			);
			runRestoreMaintenance(env, now).catch((error) => logger.error("backup.restore_maintenance_failed", { error }));
			// Only here: R2 clears its unfinished uploads itself.
			clearUnfinishedUploads(env, now).catch((error) => logger.error("storage.unfinished_uploads_failed", { error }));
			// Looks only at those the walk at night found.
			clearHalfWrittenFiles(env, now).catch((error) => logger.error("storage.half_written_failed", { error }));
		}
		const day = now.toISOString().slice(0, 10);
		if (now.getUTCHours() !== 2 || lastRunDay === day) return;
		lastRunDay = day;
		runScheduledDatabaseBackup(env, now)
			.catch((error) => logger.error("backup.scheduled_failed", { error }))
			.then(() => runDatabasePruning(env, now))
			.catch((error) => logger.error("database.pruning_failed", { error }))
			// Query planner statistics, matching worker.ts. Never throws.
			.then(() => refreshPlannerStatistics(env));
		runModuleCronTasks(env, "0 2 * * *", now).catch((error) => logger.error("modules.cron_failed", { error }));
		// Usage statistics, matching worker.ts; does nothing unless they are on for this install. Never throws.
		void runTelemetryHeartbeat(env, now);
		// Connected accounts, matching worker.ts.
		eraseIdleExternalCredentials(env, now).catch((error) =>
			logger.error("external.credentials_erase_failed", { error }),
		);
		// Orphaned raw MIME, matching worker.ts.
		sweepOrphanedRawMail(env, now).catch((error) => logger.error("email.raw_sweep_failed", { error }));
		// What notices held during a restore left behind, matching worker.ts.
		sweepHeldPlaces(env).catch((error) => logger.error("inbound.places_sweep_failed", { error }));
		// Cold storage, matching worker.ts.
		runColdStorageSweep(env, now).catch((error) => logger.error("storage.cold_sweep_failed", { error }));
		// Only here too. It goes through every folder of the storage, so once a day.
		findHalfWrittenFiles(env, now).catch((error) => logger.error("storage.half_written_failed", { error }));
	}, 60_000);
	return () => clearInterval(timer);
}
