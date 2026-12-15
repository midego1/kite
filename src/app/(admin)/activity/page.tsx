"use client";

import { useQuery } from "@tanstack/react-query";
import { BellOff, Blocks, LogIn, LogOut } from "lucide-react";
import { UNSUBSCRIBE_ONE_CLICK_ACTION } from "@/lib/email/one-click-attempts-utils";
import { APP_SIGNED_OUT_ACTION } from "@/lib/mcp/oauth/audit-actions";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
	describeAgentProviderActivity,
	describeAppActivity,
	describeModuleActivity,
	fetchActivity,
	formatActivityDate,
	getActivityLabel,
	getActivityMetadata,
	describeUnsubscribeActivity,
	isDevicelessActivity,
	isModuleActivity,
} from "./utils";
import { TABLE_HEAD_CLASS } from "@/components/ui/page-utils";
import { PageHeader } from "@/components/ui/page";

function activityIcon(action: string) {
	if (isModuleActivity(action)) return Blocks;
	if (action === UNSUBSCRIBE_ONE_CLICK_ACTION) return BellOff;
	return action === "auth.logout" || action === APP_SIGNED_OUT_ACTION ? LogOut : LogIn;
}

export default function ActivityPage() {
	const activity = useQuery({
		queryKey: ["activity"],
		queryFn: fetchActivity,
	});

	return (
		<div className="space-y-6">
			<PageHeader title="Activity" description="Sign-ins, sign-outs and module changes across user accounts." />

			<section
				role="region"
				tabIndex={0}
				aria-label="Activity"
				className="ui-card overflow-x-auto rounded-xl border border-neutral-200 bg-white"
			>
				<table className="w-full min-w-[760px] table-fixed text-start text-sm">
					<thead className={TABLE_HEAD_CLASS}>
						<tr>
							<th scope="col" className="w-40 px-5 py-3">
								Activity
							</th>
							<th scope="col" className="px-5 py-3">
								User
							</th>
							<th scope="col" className="w-64 px-5 py-3">
								Device
							</th>
							<th scope="col" className="w-48 px-5 py-3">
								Time
							</th>
						</tr>
					</thead>
					<tbody className="divide-y divide-neutral-200">
						{activity.isLoading &&
							Array.from({ length: 7 }, (_, index) => (
								<tr key={index}>
									<td className="px-5 py-4">
										<Skeleton className="h-6 w-20" />
									</td>
									<td className="px-5 py-4">
										<Skeleton className="h-9 w-48" />
									</td>
									<td className="px-5 py-4">
										<Skeleton className="h-9 w-40" />
									</td>
									<td className="px-5 py-4">
										<Skeleton className="h-4 w-32" />
									</td>
								</tr>
							))}
						{!activity.isLoading && (activity.data ?? []).length === 0 && (
							<tr>
								<td colSpan={4} className="px-5 py-4 text-sm text-neutral-500">
									No activity yet
								</td>
							</tr>
						)}
						{(activity.data ?? []).map((log) => {
							const metadata = getActivityMetadata(log);
							const deviceless = isDevicelessActivity(log.action);
							const summary =
								describeModuleActivity(log, metadata) ??
								describeAgentProviderActivity(log, metadata) ??
								describeAppActivity(log, metadata) ??
								describeUnsubscribeActivity(log, metadata);
							const Icon = activityIcon(log.action);
							return (
								<tr key={log.id} className="align-top hover:bg-neutral-50/70">
									<td className="px-5 py-4">
										<Badge variant="outline" className="gap-1">
											<Icon className="h-3 w-3" />
											{getActivityLabel(log.action)}
										</Badge>
									</td>
									<td className="px-5 py-4">
										<p className="flex flex-col truncate no-font-mono">
											<span>{log.actorEmail ?? "(unknown email)"}</span>
										</p>
										{summary ? (
											<small className="text-neutral-500">{summary}</small>
										) : (
											<small className="text-neutral-500">
												{metadata.city || "(unknown city)"} • {metadata.country || "(unknown country)"}
											</small>
										)}
									</td>
									<td className="px-5 py-4">
										{deviceless ? (
											<p className="text-sm text-neutral-500">—</p>
										) : (
											<>
												<p className="flex flex-col truncate no-font-mono">{metadata.device ?? "(unknown device)"}</p>

												<small className="text-neutral-500">
													{metadata.platform || "(unknown platform)"} • {metadata.ipAddress ?? "(unknown IP)"}
												</small>
											</>
										)}
									</td>
									<td className="px-5 py-4 text-sm text-neutral-500">{formatActivityDate(log.createdAt)}</td>
								</tr>
							);
						})}
					</tbody>
				</table>
			</section>
		</div>
	);
}
