"use client";

import { Cloud, ExternalLink } from "lucide-react";
import { useT } from "@/lib/i18n/use-t";
import type { CloudAttachment } from "./cloud-attachment-types";

/** The files a message links to at a cloud provider, listed under its body. */
export function CloudFilesSection({ attachments }: { attachments: CloudAttachment[] }) {
	const t = useT();
	if (attachments.length === 0) return null;
	return (
		<section className="mt-6">
			<h2 className="mb-2 text-sm text-neutral-500">{t("Cloud files ({count})", { count: attachments.length })}</h2>
			<div className="grid gap-2 sm:grid-cols-2">
				{attachments.map((attachment) => (
					<a
						key={attachment.id}
						href={attachment.url}
						target="_blank"
						rel="noreferrer"
						className="flex items-center gap-3 rounded-lg border border-neutral-200 p-3 text-start hover:border-blue-200 hover:bg-blue-50/40"
					>
						<Cloud className="h-5 w-5 shrink-0 text-blue-600" />
						<span className="min-w-0 flex-1">
							<span className="block truncate text-sm font-medium text-neutral-900">{attachment.filename}</span>
							<span className="block text-xs text-neutral-500">
								{t("Open from {provider}", { provider: attachment.provider })}
							</span>
						</span>
						<ExternalLink className="h-4 w-4 shrink-0 text-neutral-400" aria-hidden="true" />
						<span className="sr-only"> {t("(opens in a new tab)")}</span>
					</a>
				))}
			</div>
		</section>
	);
}
