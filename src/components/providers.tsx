"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Fragment, useEffect, useState, useSyncExternalStore } from "react";
import toast, { Toaster } from "react-hot-toast";
import { clearMailboxClientState } from "@/components/mailbox-provider-utils";
import { BrandingProvider } from "@/components/branding-provider";
import type { Branding } from "@/lib/branding/types";
import { AccountChangedNotice } from "@/components/account-changed-notice";
import { CopyCodeHost } from "@/components/copy-code-host";
import { ModuleNoticeHost } from "@/components/module-notice-host";
import { NewMessagePopup } from "@/components/new-message-popup";
import { ThemeSync } from "@/components/theme-sync";
import { UpdateAvailableHost } from "@/components/update-available-host";
import { LayoutPreferencesSync } from "@/components/layout-preferences-sync";
import { FoldPostureSync } from "@/components/fold-posture-sync";
import { InterfaceDirectionProvider } from "@/components/interface-direction-provider";
import { InterfaceLanguageSync } from "@/components/interface-language-sync";
import { ConfirmDialogHost } from "@/components/ui/confirm-dialog";
import { cancelConfirmations } from "@/components/ui/confirm-dialog-utils";
import { StepUpDialogHost } from "@/components/step-up/step-up-dialog-host";
import { resetStartupStats } from "@/components/startup-stats";
import { toasterProps } from "@/components/ui/toast-styles";
import { useToastsAtTop } from "@/components/ui/toast-zone";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useMessagePolling } from "@/hooks/use-message-polling";
import { clearMessageClientState } from "@/hooks/utils";
import { clearStartPlan, forgetStartRequest } from "@/lib/start/start-request";
import { clearMessageDetailCache } from "@/lib/messages/detail-cache";
import { wipeLocalCopy } from "@/lib/local-copy/local-copy";
import { AUTH_ME_STALE_EVENT, AUTH_SESSION_CHANGED_EVENT } from "@/lib/auth/client";
import { subscribeToTabAccount, tabAccountState } from "@/lib/auth/tab-account";
import { AUTH_ME_QUERY_KEY } from "@/lib/auth/me-client";
import { cancelStepUp } from "@/lib/auth/step-up-client";
import type { AuthSessionChangedDetail } from "@/lib/auth/client-types";
import { clearAppBadge } from "@/lib/app-badge-utils";

/** What one view leaves in this tab for the next to pick up: a search, a question or conversation for the assistant. */
const HAND_OFF_KEYS = [
	"kite:mail-search-handoff",
	"kite:assistant-prompt",
	"kite:assistant-conversation",
	"kite-navigation-opened-unread",
];

function clearHandOffs() {
	try {
		for (const key of HAND_OFF_KEYS) sessionStorage.removeItem(key);
	} catch {
		// Without storage nothing was left.
	}
}

export function Providers({ children, initialBranding }: { children: React.ReactNode; initialBranding?: Branding }) {
	const realtime = useMessagePolling();
	const toastsAtTop = useToastsAtTop();
	// The realtime connection follows the session cookie: another account's new mail is not announced in this tab.
	const ownAccount = useSyncExternalStore(subscribeToTabAccount, tabAccountState, () => "same") === "same";

	const [client] = useState(
		() =>
			new QueryClient({
				defaultOptions: {
					queries: {
						refetchOnMount: false,
						refetchOnReconnect: false,
						refetchOnWindowFocus: false,
						staleTime: 60_000,
					},
				},
			}),
	);

	// Raised when the page has to start over as another user (setClientSessionKey, confirmSessionUser): everything in it
	// mounts again.
	const [start, setStart] = useState(0);

	useEffect(() => {
		function resetUserScopedState(event: Event) {
			const detail = (event as CustomEvent<AuthSessionChangedDetail>).detail;
			client.clear();
			clearMailboxClientState();
			clearMessageClientState();
			clearMessageDetailCache();
			// The start-up answer and the remembered start-up addresses belong to the account that was signed in.
			forgetStartRequest();
			clearStartPlan();
			// So does mail kept in this browser (the setting is off by default): it is removed whole.
			void wipeLocalCopy();
			// Notices, open questions and the startup screen's facts live outside the page, so they do not go with it.
			toast.remove();
			cancelConfirmations();
			cancelStepUp();
			resetStartupStats();
			clearHandOffs();
			// The dashboard layout outlives an account switch, so its all-mailbox counts (the app badge) would keep the old account's number.
			if (detail?.authenticated) {
				void clearAppBadge(navigator);
				// Starting over, the counts mount again too: these would ask for the other account's mailbox.
				if (detail.startOver) setStart((count) => count + 1);
				else window.dispatchEvent(new Event("kite:message-counts-changed"));
			}
		}

		function refreshCurrentAccount() {
			void client.invalidateQueries({ queryKey: AUTH_ME_QUERY_KEY });
		}

		window.addEventListener(AUTH_SESSION_CHANGED_EVENT, resetUserScopedState);
		window.addEventListener(AUTH_ME_STALE_EVENT, refreshCurrentAccount);
		return () => {
			window.removeEventListener(AUTH_SESSION_CHANGED_EVENT, resetUserScopedState);
			window.removeEventListener(AUTH_ME_STALE_EVENT, refreshCurrentAccount);
		};
	}, [client]);

	return (
		<InterfaceDirectionProvider>
			<InterfaceLanguageSync />
			<QueryClientProvider client={client}>
				<BrandingProvider initialBranding={initialBranding}>
					{/* One provider for every Tooltip: they open at once and share the skip-delay between neighbours. */}
					<TooltipProvider delayDuration={0} skipDelayDuration={300}>
						<Fragment key={start}>{children}</Fragment>
					</TooltipProvider>
					<ThemeSync />
					<FoldPostureSync />
					<AccountChangedNotice />
					<ConfirmDialogHost />
					<StepUpDialogHost />
					<CopyCodeHost key={`codes-${start}`} />
					<Toaster {...toasterProps(toastsAtTop)} />
					<ModuleNoticeHost />
					<UpdateAvailableHost />
					<LayoutPreferencesSync />
					{/* A live region without role="status": specs and pages look up the single status line by role. */}
					<div aria-live="polite" aria-atomic="true">
						{realtime.notification && ownAccount && (
							<NewMessagePopup notification={realtime.notification} onDismiss={realtime.dismissNotification} />
						)}
					</div>
				</BrandingProvider>
			</QueryClientProvider>
		</InterfaceDirectionProvider>
	);
}
