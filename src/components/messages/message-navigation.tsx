"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import type { MouseEvent } from "react";
import { primeMessageDetail } from "@/lib/messages/detail-cache";
import { useKeyChanged } from "@/hooks/use-synced-state";
import type { Message } from "@/hooks/types";
import type { MessageNavigationState } from "./message-navigation-types";
import { useOpenMessageHref } from "./client-message-open";

export function useMessageNavigation(href: string, message: Message): MessageNavigationState {
	const pathname = usePathname();
	const openHref = useOpenMessageHref();
	const [progress, setProgress] = useState<number | null>(null);

	if (useKeyChanged(pathname) && progress !== null) setProgress(100);

	useEffect(() => {
		if (progress !== 100) return;
		const timer = window.setTimeout(() => setProgress(null), 220);
		return () => window.clearTimeout(timer);
	}, [progress]);

	function onNavigate(event: MouseEvent<HTMLAnchorElement>, markRead = false) {
		if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
		event.preventDefault();
		primeMessageDetail({ ...message, read: markRead || message.read });
		setProgress(12);
		try {
			openHref(href);
		} catch {
			setProgress(null);
		}
	}

	return { progress, onNavigate };
}

export function MessageNavigationProgress({ progress }: { progress: number | null }) {
	if (progress === null) return null;
	return (
		<div className="fixed inset-x-0 top-0 z-[120] h-1 bg-blue-100">
			<div className="h-full bg-blue-600 transition-[width] duration-100 ease-out" style={{ width: `${progress}%` }} />
		</div>
	);
}
