"use client";

import clsx from "clsx";
import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useSidebar } from "@/components/sidebar-state";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { wantCountsBreakdown } from "@/hooks/utils";
import { useAssistantOpen } from "@/components/agent/assistant-open-state";
import { GlassSheet } from "@/components/glass/glass-sheet";
import { useGlassInbox } from "@/components/glass/use-glass-inbox";
import {
	isColumnWidthChosen,
	readColumnWidth,
	readInitialColumnWidth,
	saveColumnWidth,
	setColumnWidthChosen,
} from "@/components/column-width-preferences";
import { useIsCompactWidth } from "@/components/sidebar-mobile-utils";
import { queueLayoutSave } from "@/components/layout-preferences-client";
import { LAYOUT_PREFERENCES_APPLIED_EVENT } from "@/components/layout-preferences-utils";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup, usePanelRef } from "@/components/ui/resizable";
import { layoutPixels, pixelsPerPercent } from "@/components/ui/resizable-utils";
import { useSyncedPanel } from "@/components/ui/use-synced-panel";
import { UpdateReaderHostContext } from "@/components/update-notice-store";
import { useRowLookupHolder } from "./open-row-context";
import { MessageFolderPage } from "./message-folder-page";
import { setListBesideReader } from "./list-beside-reader";
import { MessageFolderTitle } from "./message-folder-title";
import { useLeaveOpenMessage } from "./use-leave-open-message";
import {
	MESSAGE_LIST_VISIBILITY_EVENT,
	readInitialMessageListVisible,
	readMessageListWithAssistant,
	saveMessageListVisible,
	saveMessageListWithAssistant,
} from "./message-list-visibility-utils";
import { LIST_HEIGHT, LIST_WIDTH, foldHingeStyle, foldListBounds, useFoldSplit } from "./use-fold-split";
import { shownListWidth } from "./glass-list-width-utils";
import { folderTitle } from "./utils";
import type { MessageListVisibility, MessageSplitLayoutProps, SelectedMessage } from "./types";
import { PANEL_CLASS, ReaderPane, useCloseUpdateReaderOnLeave, useUpdateReader } from "./reader-pane";
import { useSideBySideActive } from "./use-side-by-side";
import { openIdFromPath } from "./message-range-selection-utils";
import { useSurvivingSelection } from "./use-surviving-selection";
import { BootStep } from "@/components/boot-step";
import { useT } from "@/lib/i18n/use-t";
// The reader is drawn by `ReaderPane`, but imported here as well, as it was before that file existed: under the dev
// server each module arrives separately, and found one import deeper the reader's large graph arrived late enough
// that the start evaluated it in one task long enough for the boot watchdog to count a freeze (CI's
// boot.auto_reloaded_after_freeze; reproduced at 6x CPU throttling, gone with this import).
import "@/app/(dashboard)/inbox/[messageId]/message-reader";
import { ListLayoutContext } from "./client-message-open";

/**
 * Side by side, with the lanes and their stylesheet, is a chunk of its own, loaded the first time the view is on, so the
 * list view never downloads it. Its frame (`.glass-lanes-layout`, in glass-list.css) holds the place meanwhile. The
 * inline `typeof window` check is what lets the server build drop the chunk; a helper around `import()` would not.
 */
const SideBySideLayout = dynamic(
	() =>
		typeof window === "undefined"
			? new Promise<never>(() => {})
			: import("./side-by-side-layout").then((module) => module.SideBySideLayout),
	{ ssr: false, loading: () => <div className="glass-lanes-layout" aria-busy="true" /> },
);

// Panel ids are DOM ids too, so they carry a prefix.
const LIST_PANEL_ID = "kite-message-list-panel";

function readSavedListSize(
	userId: string,
	column: "message-list" | "message-list-height",
	limits: { fallback: number; min: number; max: number },
) {
	return readColumnWidth(userId, column, limits.fallback, limits.min, limits.max);
}

/**
 * In the glass design the list pane is a named region, not an unnamed "complementary" inside the main content.
 * Attributes only: changing the element itself would remount the list.
 */
function listLandmark(glass: boolean, label: string) {
	return glass ? { role: "region", "aria-label": label } : {};
}

/** Beside a hinge the list takes the first screen, whatever width was saved; the saved width stays for other devices. */
function pickListSize(sizes: {
	hingeListWidth: number | null;
	below: boolean;
	listHeight: number;
	besideWidth: number;
	listMaxSize: number;
}) {
	if (sizes.hingeListWidth !== null) return sizes.listMaxSize;
	return sizes.below ? sizes.listHeight : sizes.besideWidth;
}

/**
 * The list view, or the mailboxes side by side (`SideBySideLayout`) when that view is on: the glass design only, and
 * never for a user folder, which belongs to one mailbox.
 */
export function MessageSplitLayout({ config }: MessageSplitLayoutProps) {
	const { active } = useSideBySideActive(config);
	useCloseUpdateReaderOnLeave(config.hrefPrefix);
	if (!active) return <ListSplitLayout config={config} />;
	return (
		<>
			<LanesCountsBreakdown folder={config.folder} />
			<SideBySideLayout config={config} />
		</>
	);
}

/**
 * The lane heads' numbers ride on the first counts request of the page, before the lanes' chunk has arrived. Its own
 * component, so only Side by side reads the mailbox context here and the list view never re-renders for it.
 */
function LanesCountsBreakdown({ folder }: { folder: MessageSplitLayoutProps["config"]["folder"] }) {
	const { mailboxScope } = useSelectedMailbox();
	useLayoutEffect(() => wantCountsBreakdown(mailboxScope, folder), [mailboxScope, folder]);
	return null;
}

/**
 * Arranges the message list and reading pane using the user's layout and sizing preferences: resizable
 * panels side by side or stacked, or one column. Manages checkbox selection and clears it when a new
 * message is opened.
 *
 * The list and the open message are drawn from the address, not from the route's page: opening a message, moving
 * to the next one and leaving it only change the address (`useOpenMessageHref`), and a deep link or a reload of
 * `/inbox/<id>` draws the same thing. The routes under the folder exist so those addresses load.
 */
function ListSplitLayout({ config }: MessageSplitLayoutProps) {
	const t = useT();
	const glass = useGlassInbox();
	const pathname = usePathname();
	const [selectedMessages, setSelectedMessages] = useState<SelectedMessage[]>([]);
	const selectionListIdentity = useRef<string | null>(null);
	useSurvivingSelection(selectedMessages, setSelectedMessages, selectionListIdentity);
	const claimSelectionList = useCallback((identity: string) => {
		if (selectionListIdentity.current === identity) return false;
		selectionListIdentity.current = identity;
		return true;
	}, []);
	const [listWidth, setListWidth] = useState(LIST_WIDTH.fallback);
	// Whether that width was set by hand; until then the glass design uses its own.
	const [widthChosen, setWidthChosen] = useState(false);
	const [listHeight, setListHeight] = useState(LIST_HEIGHT.fallback);
	const [manualListVisible, setManualListVisible] = useState(true);
	const { mode, groupKey, split, below, hinge, groupEdges, rtl, setMeasured, roomWidth, hingeListWidth } =
		useFoldSplit();
	const compactWindow = useIsCompactWidth();
	const listPanelRef = usePanelRef();
	const { userId } = useSidebar();
	const assistantOpen = useAssistantOpen();
	const selectedMessageId = openIdFromPath(pathname, config.hrefPrefix);
	const { visibleMessageId, leaveOpenMessage } = useLeaveOpenMessage(selectedMessageId, config);
	// The list's lookup of the ids each row stands for, read by the reader when it moves the open message.
	const rowLookup = useRowLookupHolder();
	const updateReaderOpen = useUpdateReader(selectedMessageId, visibleMessageId, {
		leaveOpenMessage,
		clearSelection: () => {
			if (selectedMessages.length > 0) setSelectedMessages([]);
		},
	});
	// With the assistant open the list hides to make room unless the user chose to keep it there.
	const [assistantListShown, setAssistantListShown] = useState(false);
	// The hide-list toggle lives in the open message's header, so with nothing open the list always shows.
	const listVisible = split && (!selectedMessageId || (manualListVisible && (!assistantOpen || assistantListShown)));
	useLayoutEffect(() => {
		setListBesideReader(listVisible);
		return () => setListBesideReader(false);
	}, [listVisible]);
	const listLimits = below ? LIST_HEIGHT : LIST_WIDTH;
	const { min: listMinSize, max: listMaxSize } = foldListBounds(listLimits, hingeListWidth);
	const besideWidth = shownListWidth({
		glass,
		below,
		hinged: hingeListWidth !== null,
		chosen: widthChosen,
		saved: listWidth,
		compact: compactWindow,
		roomWidth,
	});
	const listSize = pickListSize({ hingeListWidth, below, listHeight, besideWidth, listMaxSize });
	const changedByPanel = useSyncedPanel(listPanelRef, !listVisible, listSize);
	// Pixels per percent of the group, as the list last reported, to read pixel sizes from a layout.
	const groupScale = useRef(1);

	useLayoutEffect(() => {
		// Persisted preferences are only readable in the browser and must apply before paint.
		// eslint-disable-next-line react-hooks/set-state-in-effect
		setListWidth(readInitialColumnWidth("message-list", LIST_WIDTH.fallback, LIST_WIDTH.min, LIST_WIDTH.max));
		setWidthChosen(isColumnWidthChosen(null, "message-list", LIST_WIDTH.fallback));
		setListHeight(
			readInitialColumnWidth("message-list-height", LIST_HEIGHT.fallback, LIST_HEIGHT.min, LIST_HEIGHT.max),
		);
		const syncVisible = () => {
			setManualListVisible(readInitialMessageListVisible());
			setAssistantListShown(readMessageListWithAssistant());
		};
		syncVisible();
		window.addEventListener(MESSAGE_LIST_VISIBILITY_EVENT, syncVisible);
		return () => window.removeEventListener(MESSAGE_LIST_VISIBILITY_EVENT, syncVisible);
	}, []);

	useEffect(() => {
		if (!userId) return;
		const readSaved = () => {
			// The account's sizes arrive in localStorage once the session is known, or later from another device.
			setListWidth(readSavedListSize(userId, "message-list", LIST_WIDTH));
			setWidthChosen(isColumnWidthChosen(userId, "message-list", LIST_WIDTH.fallback));
			setListHeight(readSavedListSize(userId, "message-list-height", LIST_HEIGHT));
		};
		window.addEventListener(LAYOUT_PREFERENCES_APPLIED_EVENT, readSaved);
		return () => window.removeEventListener(LAYOUT_PREFERENCES_APPLIED_EVENT, readSaved);
	}, [userId]);

	useEffect(() => {
		if (!userId) return;
		const savedWidth = readColumnWidth(
			userId,
			"message-list",
			readInitialColumnWidth("message-list", LIST_WIDTH.fallback, LIST_WIDTH.min, LIST_WIDTH.max),
			LIST_WIDTH.min,
			LIST_WIDTH.max,
		);
		const savedHeight = readColumnWidth(
			userId,
			"message-list-height",
			readInitialColumnWidth("message-list-height", LIST_HEIGHT.fallback, LIST_HEIGHT.min, LIST_HEIGHT.max),
			LIST_HEIGHT.min,
			LIST_HEIGHT.max,
		);
		// Read before the sizes are written under the account, while it may still have none of its own.
		const chosen = isColumnWidthChosen(userId, "message-list", LIST_WIDTH.fallback);
		// The per-account sizes live in localStorage and are known only once the session loads.
		// eslint-disable-next-line react-hooks/set-state-in-effect
		setListWidth(savedWidth);
		setWidthChosen(chosen);
		setListHeight(savedHeight);
		saveColumnWidth(userId, "message-list", savedWidth);
		setColumnWidthChosen(userId, "message-list", chosen);
		saveColumnWidth(userId, "message-list-height", savedHeight);
	}, [userId]);

	// A zero-height stand-in for the panes' width, which decides whether two panes fit; it stays put when they change.
	const measure = <div ref={setMeasured} aria-hidden className="pointer-events-none h-0 w-full shrink-0" />;

	if (!split && !selectedMessageId && !updateReaderOpen)
		return (
			<ListLayoutContext.Provider value={config.hrefPrefix}>
				<UpdateReaderHostContext.Provider value>
					{measure}
					<MessageFolderPage config={config} />
				</UpdateReaderHostContext.Provider>
			</ListLayoutContext.Provider>
		);

	function setListVisible(visible: boolean) {
		if (assistantOpen) {
			setAssistantListShown(visible);
			saveMessageListWithAssistant(visible);
		}
		if (!assistantOpen || visible) {
			setManualListVisible(visible);
			saveMessageListVisible(visible);
		}
	}

	function storeListSize(next: number) {
		if (next === 0) {
			// Dragging the list shut hides it like the header button; with nothing open it springs back.
			if (selectedMessageId && listVisible) {
				changedByPanel();
				setListVisible(false);
			} else if (!selectedMessageId) listPanelRef.current?.expand();
			return;
		}
		if (!listVisible) {
			changedByPanel();
			setListVisible(true);
		}
		// A handle that moved nothing is no choice: the size on screen may be the design's own, which is never saved.
		if (next === listSize) return;
		saveColumnWidth(userId, below ? "message-list-height" : "message-list", next);
		queueLayoutSave(below ? { listHeight: next } : { listWidth: next });
		changedByPanel();
		if (below) return setListHeight(next);
		setColumnWidthChosen(userId, "message-list", true);
		setWidthChosen(true);
		setListWidth(next);
	}

	// A hidden list has no handle, and neither does a list that fills the first screen beside a hinge.
	const handleOff = !listVisible || hinge !== null;

	const visibility: MessageListVisibility = {
		visible: listVisible,
		toggle: () => setListVisible(!listVisible),
		singleColumn: !split,
		stacked: below,
		backHref: config.hrefPrefix,
		backLabel: folderTitle(config),
	};

	const detail = (
		<ReaderPane
			config={config}
			visibility={visibility}
			selectedCount={selectedMessages.length}
			visibleMessageId={visibleMessageId}
			updateReaderOpen={updateReaderOpen}
			rowLookup={rowLookup.lookup}
			split={split}
		/>
	);

	if (!split)
		return (
			<ListLayoutContext.Provider value={config.hrefPrefix}>
				{measure}
				<div className="h-full min-h-0 overflow-hidden">
					<MessageFolderTitle config={config} />
					{detail}
				</div>
			</ListLayoutContext.Provider>
		);

	return (
		<ListLayoutContext.Provider value={config.hrefPrefix}>
			<UpdateReaderHostContext.Provider value>
				{measure}
				<ResizablePanelGroup
					key={groupKey}
					id={`kite-message-layout-${mode}`}
					orientation={below ? "vertical" : "horizontal"}
					data-reading-pane={mode}
					data-fold-hinge={hinge ? hinge.orientation : undefined}
					// The page panel is a flex column while the split view shows (dashboard layout), so the group fills it by
					// stretching as well as by its height, and the list can never grow the page.
					className={clsx("min-h-0 flex-1 overflow-hidden", hinge && "fold-hinge")}
					style={foldHingeStyle(hinge, groupEdges, listVisible, rtl)}
					onLayoutChanged={(layout, meta) => {
						if (meta.isUserInteraction) storeListSize(layoutPixels(layout[LIST_PANEL_ID], groupScale.current));
					}}
				>
					<ResizablePanel
						id={LIST_PANEL_ID}
						panelRef={listPanelRef}
						collapsible
						collapsedSize={0}
						collapsedThreshold={listLimits.min}
						minSize={listMinSize}
						maxSize={listMaxSize}
						defaultSize={listVisible ? listSize : 0}
						groupResizeBehavior="preserve-pixel-size"
						onResize={(size) => {
							groupScale.current = pixelsPerPercent(size) ?? groupScale.current;
						}}
					>
						<GlassSheet
							as="aside"
							depth="middle"
							className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
							classicClassName={clsx("bg-white", PANEL_CLASS)}
							aria-hidden={!listVisible}
							inert={!listVisible}
							{...listLandmark(glass, t("Message list"))}
						>
							<BootStep name="message-list" />
							<MessageFolderPage
								config={config}
								compact={!below}
								listVisible={listVisible}
								selectedMessageId={selectedMessageId}
								selection={{
									selectedMessages,
									setSelectedMessages,
									claimList: claimSelectionList,
									leaveOpenMessage,
									registerRowLookup: rowLookup.register,
								}}
							/>
						</GlassSheet>
					</ResizablePanel>
					<ResizableHandle
						aria-label={below ? t("Resize message list height") : t("Resize message list")}
						// A hidden list has no handle: it is not a tab stop, and arrow keys cannot drag the list back open.
						disabled={handleOff}
						aria-hidden={handleOff ? true : undefined}
						className={clsx(
							// The handle sits in the gap between the two panels.
							"bg-transparent",
							glass
								? "aria-[orientation=horizontal]:my-[calc((var(--gap)-1px)/2)] aria-[orientation=vertical]:mx-[calc((var(--gap)-1px)/2)]"
								: "aria-[orientation=horizontal]:my-1 aria-[orientation=vertical]:mx-1",
							handleOff && "pointer-events-none opacity-0",
						)}
					/>
					<ResizablePanel id="kite-reader-panel" minSize={listLimits.reserved}>
						<BootStep name="reading-pane" />
						{detail}
					</ResizablePanel>
				</ResizablePanelGroup>
			</UpdateReaderHostContext.Provider>
		</ListLayoutContext.Provider>
	);
}
