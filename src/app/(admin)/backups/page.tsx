"use client";

import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
	AlertTriangle,
	DatabaseBackup,
	Download,
	MoreVertical,
	Play,
	RefreshCw,
	Save,
	Settings,
	Trash2,
	Upload,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { SkeletonRows } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { BACKUP_TABLE_GROUPS } from "@/lib/backups/table-groups";
import type { BackupItem, BackupSettings } from "./types";
import {
	WEEKDAYS,
	downloadBackup,
	fetchBackups,
	formatBackupDate,
	formatBackupSize,
	getBackupTriggerLabel,
	isBackupBusy,
	removeBackup,
	saveBackupSettings,
	startBackup,
} from "./utils";
import { requestConfirmation } from "@/components/ui/confirm-dialog-utils";
import {
	BackupObjectsSetting,
	BackupObjectsSummary,
	RestoreObjectsButton,
	RetryObjectsButton,
	useBackupObjectsActions,
} from "./backup-objects";
import { backupBadge } from "./objects-text-utils";
import { RestoreStoredBackupButton } from "./restore-stored-button";
import { RestoreRunningNotice, StorageUnreachableNotice } from "./restore-running-notice";
import { BACKUP_HEALTH_QUERY } from "@/components/admin-backup-health-query";
import { PageHeader } from "@/components/ui/page";
import { useRestoreJob } from "./use-restore-job";

export default function BackupsPage() {
	const queryClient = useQueryClient();
	const restoreInput = useRef<HTMLInputElement | null>(null);
	const savedSettings = useRef<BackupSettings | null>(null);
	// Local edits; until the first one the form shows the server's settings.
	const [editedSettings, setSettings] = useState<BackupSettings | null>(null);
	const [settingsOpen, setSettingsOpen] = useState(false);
	const backups = useQuery({
		queryKey: ["backups"],
		queryFn: fetchBackups,
		refetchInterval: (query) => (query.state.data?.backups.some(isBackupBusy) ? 5000 : false),
	});

	const settings = editedSettings ?? backups.data?.settings ?? null;
	const lastSavedSettings = () => savedSettings.current ?? backups.data?.settings ?? null;

	const saveSettings = useMutation({
		mutationFn: saveBackupSettings,
		onSuccess: (_data, nextSettings) => {
			savedSettings.current = nextSettings;
			setSettingsOpen(false);
			return queryClient.invalidateQueries({ queryKey: ["backups"] });
		},
	});

	const autoSaveSettings = useMutation({
		mutationFn: saveBackupSettings,
		onMutate: (nextSettings) => setSettings(nextSettings),
		onSuccess: (_data, nextSettings) => {
			savedSettings.current = nextSettings;
		},
		onError: () => {
			const saved = lastSavedSettings();
			if (saved) setSettings(saved);
		},
	});

	// The overview's backup line reads the health query, so a run or a deletion refreshes it too.
	const refreshBackups = () =>
		Promise.all([
			queryClient.invalidateQueries({ queryKey: ["backups"] }),
			queryClient.invalidateQueries({ queryKey: BACKUP_HEALTH_QUERY }),
		]);
	const runBackup = useMutation({ mutationFn: startBackup, onSuccess: refreshBackups });

	const deleteBackup = useMutation({ mutationFn: removeBackup, onSuccess: refreshBackups });

	const download = useMutation({ mutationFn: downloadBackup });
	const { restoreObjects, retryObjects } = useBackupObjectsActions();
	const restore = useRestoreJob();
	const error = [
		backups.error,
		saveSettings.error,
		autoSaveSettings.error,
		runBackup.error,
		deleteBackup.error,
		download.error,
		restore.error,
		restoreObjects.error,
		retryObjects.error,
	].find(Boolean);
	const configuration = backups.data?.configuration;
	const backupConfigured = configuration?.configured === true;

	return (
		<div className="space-y-6">
			<PageHeader
				title="Backups"
				description="Export database records and store them in the configured R2 bucket."
				actions={
					<>
						<Input
							ref={restoreInput}
							type="file"
							accept="application/json,.json"
							className="hidden"
							onChange={(event) => {
								const file = event.target.files?.[0];
								event.target.value = "";
								if (!file) return;
								void requestConfirmation({
									title: "Restore this backup?",
									description:
										"This replaces all current database records and may sign you out. A backup of the current data is saved first, and the restore is rolled back if it fails. A backup file holds only the database: mail files come back only if they are still in storage.",
									confirmLabel: "Restore",
								}).then((confirmed) => {
									if (confirmed) restore.restoreUpload(file);
								});
							}}
						/>
						<Button onClick={() => runBackup.mutate()} disabled={runBackup.isPending || !backupConfigured}>
							<Play size={18} />
							{runBackup.isPending ? "Starting..." : "Back up"}
						</Button>
						<DropdownMenu.Root>
							<DropdownMenu.Trigger asChild>
								<Button type="button" variant="outline" className="h-10 w-10 px-0" aria-label="Backup actions">
									<MoreVertical className="h-4 w-4" />
								</Button>
							</DropdownMenu.Trigger>
							<DropdownMenu.Portal>
								<DropdownMenu.Content
									align="end"
									sideOffset={6}
									className="z-50 min-w-48 rounded-lg border border-neutral-200 bg-white p-1 text-sm shadow-lg"
								>
									<DropdownMenu.Item
										disabled={restore.running}
										onSelect={() => restoreInput.current?.click()}
										className="flex cursor-pointer items-center gap-2 rounded-md px-3 py-2 text-neutral-900 outline-none hover:bg-neutral-100 focus:bg-neutral-100 data-[disabled]:pointer-events-none data-[disabled]:opacity-50"
									>
										<Upload className="h-4 w-4" />
										{restore.running ? "Restoring..." : "Restore from backup"}
									</DropdownMenu.Item>
									<DropdownMenu.Item
										disabled={!settings || autoSaveSettings.isPending}
										onSelect={() => setSettingsOpen(true)}
										className="flex cursor-pointer items-center gap-2 rounded-md px-3 py-2 text-neutral-900 outline-none hover:bg-neutral-100 focus:bg-neutral-100 data-[disabled]:pointer-events-none data-[disabled]:opacity-50"
									>
										<Settings className="h-4 w-4" />
										Settings
									</DropdownMenu.Item>
								</DropdownMenu.Content>
							</DropdownMenu.Portal>
						</DropdownMenu.Root>
					</>
				}
			/>

			<Dialog open={settingsOpen} onOpenChange={setSettingsOpen}>
				<DialogContent data-area="admin" className="max-h-[calc(100vh-4rem)] overflow-y-auto">
					<DialogHeader>
						<DialogTitle>Tables to back up</DialogTitle>
						<DialogDescription>
							Choose related groups of tables for manual and automatic backups. All groups are enabled by default.
							Restore requires a backup containing every group.
						</DialogDescription>
					</DialogHeader>
					{settings && (
						<div className="space-y-5">
							<div className="divide-y divide-neutral-200">
								{BACKUP_TABLE_GROUPS.map((group) => {
									const enabled = !settings.excludedTableGroups.includes(group.id);
									const lastEnabled = enabled && settings.excludedTableGroups.length === BACKUP_TABLE_GROUPS.length - 1;
									return (
										<div key={group.id} className="flex items-start justify-between gap-4 py-4 first:pt-0 last:pb-0">
											<div className="min-w-0">
												<p className="text-sm font-medium text-neutral-900">{group.label}</p>
												<p className="mt-1 break-words text-xs text-neutral-500">Tables: {group.tables.join(", ")}</p>
											</div>
											<Switch
												checked={enabled}
												disabled={lastEnabled}
												onCheckedChange={(checked) =>
													setSettings({
														...settings,
														excludedTableGroups: checked
															? settings.excludedTableGroups.filter((id) => id !== group.id)
															: [...settings.excludedTableGroups, group.id],
													})
												}
												aria-label={`Back up ${group.label}`}
											/>
										</div>
									);
								})}
							</div>
							{saveSettings.error && (
								<p role="alert" className="text-sm text-red-700">
									{saveSettings.error instanceof Error ? saveSettings.error.message : "Failed to save backup settings"}
								</p>
							)}
							<Button onClick={() => saveSettings.mutate(settings)} disabled={saveSettings.isPending}>
								<Save className="h-4 w-4" />
								{saveSettings.isPending ? "Saving..." : "Save settings"}
							</Button>
						</div>
					)}
				</DialogContent>
			</Dialog>

			<RestoreRunningNotice running={restore.running} />

			{error && (
				<p
					role="alert"
					className="ui-notice ui-notice-error rounded-lg border border-[#ef4444]/25 bg-[#ef4444]/10 text-[#b91c1c] dark:text-[#f19999] px-4 py-3 text-sm"
				>
					{error instanceof Error ? error.message : "Backup operation failed"}
				</p>
			)}

			<StorageUnreachableNotice unreachable={backups.data?.storageUnreachable} />

			{configuration && !configuration.configured && (
				<Card className="ui-notice ui-notice-warning border border-[#f59e0b]/25 bg-[#f59e0b]/10 text-[#8a4b0a] dark:text-[#d4a35a]">
					<CardHeader>
						<div className="flex items-start gap-3">
							<AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" />
							<div>
								<CardTitle>Complete backup setup</CardTitle>
								<CardDescription className="mt-1 text-current">
									Add the missing values under the deployed Worker&apos;s Variables and Secrets settings. This check
									disappears after backup configuration is complete.
								</CardDescription>
							</div>
						</div>
					</CardHeader>
					<CardContent className="pt-4">
						<div className="flex flex-wrap items-center gap-2">
							{configuration.missing.map((item) => (
								<Badge key={item} variant="outline" className="border-current/30 bg-transparent text-current">
									{item}
								</Badge>
							))}
							<Button
								type="button"
								size="sm"
								variant="outline"
								className="ms-auto border-amber-300 bg-white/70"
								disabled={backups.isFetching}
								onClick={() => void backups.refetch()}
							>
								<RefreshCw className={`h-4 w-4 ${backups.isFetching ? "animate-spin" : ""}`} />
								Check again
							</Button>
						</div>
					</CardContent>
				</Card>
			)}

			<Card>
				<CardHeader>
					<CardTitle>Automatic backup</CardTitle>
					<CardDescription>The schedule runs at 02:00 UTC. Monthly schedules are limited to days 1-28.</CardDescription>
				</CardHeader>
				<CardContent className="space-y-5 pt-4">
					{settings && (
						<>
							<div className="flex items-center justify-between gap-4 border-t border-neutral-200 pt-5">
								<Label htmlFor="automatic-backup-switch">Enable Automatic backup</Label>
								<Switch
									id="automatic-backup-switch"
									checked={settings.enabled}
									disabled={autoSaveSettings.isPending}
									onCheckedChange={(enabled) => autoSaveSettings.mutate({ ...settings, enabled })}
								/>
							</div>
							{settings.enabled && (
								<>
									<div className="grid gap-4">
										<div className="flex items-center justify-between gap-4">
											<Label htmlFor="schedule-type" className="flex-1">
												Frequency
											</Label>
											<Select
												id="schedule-type"
												value={settings.scheduleType}
												containerClassName="w-1/2 max-w-52 shrink-0 text-sm"
												disabled={autoSaveSettings.isPending}
												onChange={(event) => {
													const scheduleType = event.target.value as BackupSettings["scheduleType"];
													autoSaveSettings.mutate({
														...settings,
														scheduleType,
														scheduleValue: scheduleType === "weekly" ? 1 : scheduleType === "monthly" ? 1 : null,
													});
												}}
												className="px-3 py-2"
											>
												<option value="daily">Daily</option>
												<option value="weekly">Selected day of week</option>
												<option value="monthly">Selected day of month</option>
											</Select>
										</div>

										{settings.scheduleType === "weekly" && (
											<div className="flex items-center justify-between gap-4">
												<Label htmlFor="weekday">Day of week</Label>
												<Select
													id="weekday"
													value={settings.scheduleValue ?? 1}
													containerClassName="w-1/2 max-w-52 shrink-0"
													disabled={autoSaveSettings.isPending}
													onChange={(event) =>
														autoSaveSettings.mutate({
															...settings,
															scheduleValue: Number(event.target.value),
														})
													}

													className="px-3 py-2 text-sm"
												>
													{WEEKDAYS.map((day) => (
														<option key={day.value} value={day.value}>
															{day.label}
														</option>
													))}
												</Select>
											</div>
										)}

										{settings.scheduleType === "monthly" && (
											<div className="flex items-center justify-between gap-4">
												<Label htmlFor="month-day">Day of month</Label>
												<Input
													id="month-day"
													className="w-1/2 max-w-52 shrink-0"
													type="number"
													min={1}
													max={28}
													value={settings.scheduleValue ?? 1}
													disabled={autoSaveSettings.isPending}
													onChange={(event) =>
														setSettings({
															...settings,
															scheduleValue: Number(event.target.value),
														})
													}
													onBlur={(event) => {
														if (event.currentTarget.checkValidity()) autoSaveSettings.mutate(settings);
														else setSettings({ ...settings, scheduleValue: lastSavedSettings()?.scheduleValue ?? 1 });
													}}
												/>
											</div>
										)}
									</div>
								</>
							)}
							<div className="grid gap-4 border-t border-neutral-200 pt-5">
								<div className="flex items-center justify-between gap-4">
									<Label htmlFor="retention-switch">Delete old backups automatically</Label>
									<Switch
										id="retention-switch"
										checked={settings.retentionEnabled}
										disabled={autoSaveSettings.isPending}
										onCheckedChange={(retentionEnabled) =>
											autoSaveSettings.mutate({
												...settings,
												retentionEnabled,
											})
										}
									/>
								</div>

								<div className="flex items-center justify-between gap-4">
									<Label htmlFor="retention-days">Delete backups older than</Label>
									<div className="flex w-1/2 max-w-52 shrink-0 items-center gap-2 relative">
										<Input
											id="retention-days"
											className="min-w-0"
											type="number"
											min={1}
											max={3650}
											value={settings.retentionDays}
											disabled={!settings.retentionEnabled || autoSaveSettings.isPending}
											onChange={(event) =>
												setSettings({
													...settings,
													retentionDays: Number(event.target.value),
												})
											}
											onBlur={(event) => {
												if (event.currentTarget.checkValidity()) autoSaveSettings.mutate(settings);
												else setSettings({ ...settings, retentionDays: lastSavedSettings()?.retentionDays ?? 30 });
											}}
										/>
										<span className="text-sm text-neutral-500 absolute z-10 end-6">days</span>
									</div>
								</div>
							</div>
							<BackupObjectsSetting
								settings={settings}
								disabled={autoSaveSettings.isPending}
								onCheckedChange={(includeObjects) => autoSaveSettings.mutate({ ...settings, includeObjects })}
							/>
						</>
					)}
				</CardContent>
			</Card>

			<section className="ui-card overflow-hidden rounded-xl border border-neutral-200 bg-white">
				<div className="flex items-center gap-3 border-b border-neutral-200 px-4 py-4">
					<DatabaseBackup className="h-5 w-5 text-neutral-500" />
					<h2 className="font-semibold text-neutral-900">Backup history</h2>
				</div>
				{backups.isLoading && <SkeletonRows count={5} />}
				{!backups.isLoading && (backups.data?.backups ?? []).length === 0 && (
					<p className="px-4 py-6 text-sm text-neutral-500">No backups yet.</p>
				)}
				{(backups.data?.backups ?? []).map((backup: BackupItem) => (
					<div
						key={backup.id}
						className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-neutral-200 px-4 py-3 last:border-b-0"
					>
						<div className="min-w-0 basis-full">
							<p className="truncate text-sm font-medium text-neutral-900">{backup.filename ?? backup.id}</p>
							<p className="truncate text-xs text-neutral-500">{getBackupTriggerLabel(backup.trigger)}</p>
						</div>
						<div className="min-w-0 basis-full empty:hidden">
							<BackupObjectsSummary backup={backup} />
							{/* A failed copy of the mail files shows its reason in the summary below. */}
							{backup.error && backup.objectsStatus !== "failed" && (
								<p className="break-words text-xs text-red-700">{backup.error}</p>
							)}
						</div>
						<Badge variant="outline" className={backupBadge(backup).className}>
							{backupBadge(backup).label}
						</Badge>
						<span className="text-sm text-neutral-600">{formatBackupSize(backup.size)}</span>
						<span className="text-sm text-neutral-600">{formatBackupDate(backup.createdAt)}</span>
						<div className="flex gap-1">
							<Button
								size="sm"
								variant="ghost"
								title="Download backup"
								disabled={backup.status !== "completed" || download.isPending}
								onClick={() => download.mutate(backup)}
							>
								<Download className="h-4 w-4" />
							</Button>
							<RestoreObjectsButton
								backup={backup}
								disabled={restoreObjects.isPending}
								onRestore={(id) => restoreObjects.mutate(id)}
							/>
							<RetryObjectsButton
								backup={backup}
								disabled={retryObjects.isPending}
								onRetry={(id) => retryObjects.mutate(id)}
							/>
							<RestoreStoredBackupButton
								backup={backup}
								disabled={restore.running || !restore.known}
								half={restore.half}
								onRestore={restore.restoreStored}
							/>
							<Button
								size="sm"
								variant="ghost"
								title="Delete backup"
								disabled={deleteBackup.isPending || backup.status === "queued" || backup.status === "running"}
								onClick={async () => {
									if (
										!(await requestConfirmation({
											title: "Delete this backup?",
											description: `${backup.kept === "complete" ? "This is the last complete backup. " : ""}It cannot be restored afterwards.`,
											confirmLabel: "Delete backup",
										}))
									)
										return;
									deleteBackup.mutate(backup.id);
								}}
							>
								<Trash2 className="h-4 w-4 text-red-600" />
							</Button>
						</div>
					</div>
				))}
			</section>
		</div>
	);
}
