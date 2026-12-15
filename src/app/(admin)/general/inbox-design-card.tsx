"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { authFetch } from "@/lib/auth/client";
import type { DefaultInboxDesignSetting } from "@/lib/preferences/default-inbox-design";

const QUERY_KEY = ["admin", "inbox-default"];

async function readSetting(response: Response): Promise<DefaultInboxDesignSetting> {
	const data = (await response.json().catch(() => ({}))) as DefaultInboxDesignSetting & { error?: string };
	if (!response.ok) throw new Error(data.error ?? "Could not load the default inbox design");
	return data;
}

/** **Default inbox design for new accounts**: what accounts created from now on start with. */
export function InboxDesignCard() {
	const queryClient = useQueryClient();
	const [error, setError] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);
	const { data, isError, isFetching, refetch } = useQuery({
		queryKey: QUERY_KEY,
		queryFn: async () => readSetting(await authFetch("/api/admin/inbox-default", { cache: "no-store" })),
		refetchOnWindowFocus: false,
		// Read again on every visit: a database update applied meanwhile makes the setting changeable.
		refetchOnMount: "always",
	});

	async function change(design: string) {
		setSaving(true);
		setError(null);
		try {
			const response = await authFetch("/api/admin/inbox-default", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ design }),
			});
			queryClient.setQueryData(QUERY_KEY, await readSetting(response));
		} catch (changeError) {
			setError(changeError instanceof Error ? changeError.message : "Could not save");
		} finally {
			setSaving(false);
		}
	}

	return (
		<Card>
			<CardHeader>
				<CardTitle>Inbox design</CardTitle>
			</CardHeader>
			<CardContent className="space-y-3 pt-4 text-sm text-neutral-700">
				{isError && !data ? (
					<div className="flex flex-col items-start gap-2">
						<p role="alert" className="text-red-600">
							Could not load the default inbox design.
						</p>
						<Button type="button" variant="outline" size="sm" disabled={isFetching} onClick={() => void refetch()}>
							Try again
						</Button>
					</div>
				) : (
					<div className="flex flex-col items-start gap-2">
						<Label htmlFor="default-inbox-design">Default inbox design for new accounts</Label>
						<Select
							id="default-inbox-design"
							value={data?.design ?? "classic"}
							onChange={(event) => void change(event.target.value)}
							disabled={!data || saving || data.migrationPending}
							className="max-w-72"
						>
							<option value="classic">Classic inbox</option>
							<option value="glass">New inbox design (preview)</option>
						</Select>
					</div>
				)}
				{data?.migrationPending && <p>Apply the pending database update to change this setting.</p>}
				<p>
					Only accounts created from now on start with this. Existing accounts keep what they have, and everyone can
					change it for themselves under Settings → Appearance.
				</p>
				{error && (
					<p role="alert" className="text-red-600">
						{error}
					</p>
				)}
			</CardContent>
		</Card>
	);
}
