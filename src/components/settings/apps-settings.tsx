"use client";

import { useEffect, useState } from "react";
import { LogOut, MonitorSmartphone } from "lucide-react";
import { SectionRowSkeleton } from "@/components/page-skeletons";
import { appScopeOption } from "@/components/oauth/app-scope-utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { requestConfirmation } from "@/components/ui/confirm-dialog-utils";
import { List, ListRow } from "@/components/ui/list";
import { EmptyState, FormError, PageHeader } from "@/components/ui/page";
import { formatUserDate } from "@/lib/time/utils";
import type { ConnectedMcpApp } from "./mcp-apps-settings-types";
import { disconnectMcpApp, loadConnectedMcpApps } from "./mcp-apps-settings-utils";

/**
 * Settings → Apps and devices: the native apps signed in to Kite with OAuth (Kite for macOS and other mail apps that
 * use JMAP), when each was last used, and **Revoke**, which signs the app out at once.
 */
export function AppsSettings() {
	const [apps, setApps] = useState<ConnectedMcpApp[]>([]);
	const [loading, setLoading] = useState(true);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [revokingId, setRevokingId] = useState<string | null>(null);

	useEffect(() => {
		let cancelled = false;
		void loadConnectedMcpApps("app")
			.then((loaded) => {
				if (cancelled) return;
				setApps(loaded.apps);
				setPending(loaded.migrationPending);
			})
			.catch((cause) => {
				if (!cancelled) setError(cause instanceof Error ? cause.message : "Could not load your apps");
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, []);

	async function revoke(app: ConnectedMcpApp) {
		if (
			!(await requestConfirmation({
				title: `Sign out “${app.clientName}”?`,
				description:
					"The app loses access to your mail at once. To use it again, sign in to Kite from the app once more.",
				confirmLabel: "Revoke access",
			}))
		)
			return;
		setRevokingId(app.id);
		setError(null);
		try {
			await disconnectMcpApp(app.id);
			setApps((current) => current.filter((item) => item.id !== app.id));
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : "Could not revoke the app");
		} finally {
			setRevokingId(null);
		}
	}

	return (
		<div className="space-y-6">
			<PageHeader
				title="Apps and devices"
				description="Mail apps you signed in to Kite, such as Kite for Mac. They reach all the mail you can open here, with the permissions you approved, until you revoke them or change your password."
			/>
			{error && <FormError>{error}</FormError>}
			{pending && (
				<p className="text-sm text-neutral-600">
					Signing in to apps needs a database update first; an admin can apply it from the Admin overview.
				</p>
			)}
			<section className="space-y-3">
				{loading && <SectionRowSkeleton />}
				{!loading && apps.length === 0 && (
					<EmptyState
						icon={MonitorSmartphone}
						title="No apps signed in"
						description="When you sign in to Kite from a mail app, it appears here, and you can sign it out."
					/>
				)}
				{apps.length > 0 && (
					<List>
						{apps.map((app) => (
							<ListRow key={app.id} className="px-4 py-3" data-signed-in-app={app.id}>
								<span className="settings-tile flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-blue-100 text-blue-700">
									<MonitorSmartphone className="h-4 w-4" />
								</span>
								<span className="min-w-0 flex-1 space-y-1">
									<strong className="block truncate text-sm font-semibold text-neutral-900">{app.clientName}</strong>
									<span className="block truncate text-sm text-neutral-500">
										Returns to {app.redirectHost} · Signed in {formatUserDate(app.createdAt, { dateStyle: "short" })}
										{app.lastUsedAt
											? ` · Last used ${formatUserDate(app.lastUsedAt, { dateStyle: "short", timeStyle: "short" })}`
											: " · Not used yet"}
									</span>
									<span className="flex flex-wrap gap-1">
										{app.scopes.map((scope) => (
											<Badge key={scope} variant="outline">
												{appScopeOption(scope).label}
											</Badge>
										))}
									</span>
								</span>
								<Button
									type="button"
									size="sm"
									variant="outline"
									disabled={revokingId === app.id}
									onClick={() => void revoke(app)}
								>
									<LogOut className="h-4 w-4 rtl:-scale-x-100" />
									{revokingId === app.id ? "Revoking…" : "Revoke"}
								</Button>
							</ListRow>
						))}
					</List>
				)}
			</section>
		</div>
	);
}
