"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ImageOff } from "lucide-react";
import { cn } from "@/lib/utils";
import { useGlassReadingType, useReaderFont } from "@/components/messages/use-reader-font";
import { useT } from "@/lib/i18n/use-t";
import { useDarkTheme } from "./use-dark-theme";
import { buildEmailFrameDocument, EMAIL_FRAME_SANDBOX, emailFrameColorScheme } from "./email-html-frame-utils";
import { holdPictureWidths } from "./picture-width-utils";
import type { EmailHtmlFrameProps, RemoteImagesNoticeProps } from "./email-html-frame-types";

export function EmailHtmlFrame({ html, colours, title, muted, original = false, className }: EmailHtmlFrameProps) {
	const t = useT();
	const frame = useRef<HTMLIFrameElement | null>(null);
	const [height, setHeight] = useState(0);
	const dark = useDarkTheme();
	// The facts as primitives, so a new object with the same findings does not rebuild the document.
	const background = colours?.background ?? false;
	const unreadable = colours?.unreadable ?? false;
	const neutral = colours?.neutral ?? false;
	const scheme = emailFrameColorScheme({ dark, original, colours: { background, unreadable, neutral } });
	const font = useReaderFont();
	const glass = useGlassReadingType();
	const srcDoc = useMemo(
		() =>
			buildEmailFrameDocument(html, {
				dark,
				muted,
				original,
				font,
				glass,
				colours: { background, unreadable, neutral },
			}),
		[html, dark, muted, original, font, glass, background, unreadable, neutral],
	);

	const pendingFrame = useRef(0);

	const measure = useCallback(() => {
		// Resizing the iframe inside the observer callback triggers "ResizeObserver loop" errors.
		cancelAnimationFrame(pendingFrame.current);
		pendingFrame.current = requestAnimationFrame(() => {
			const root = frame.current?.contentDocument?.documentElement;
			if (!root) return;
			const next = Math.ceil(root.scrollHeight);
			setHeight((current) => (current === next ? current : next));
		});
	}, []);

	useEffect(() => {
		const element = frame.current;
		if (!element) return;
		let observer: ResizeObserver | null = null;
		let observedDocument: Document | null = null;
		const pending = pendingFrame;

		function attach() {
			const doc = element?.contentDocument;
			if (!doc || doc === observedDocument) return;
			observer?.disconnect();
			observedDocument = doc;
			// An observer from the frame's own realm keeps resize-loop notices out of the parent window.
			const FrameResizeObserver =
				(doc.defaultView as (Window & typeof globalThis) | null)?.ResizeObserver ?? ResizeObserver;
			observer = new FrameResizeObserver(measure);
			observer.observe(doc.body ?? doc.documentElement);
			// Quote toggles and late images change the height without resizing the frame.
			doc.addEventListener("toggle", measure, true);
			doc.addEventListener("load", onPictureLoad, true);
			holdPictureWidths(doc.images);
			measure();
		}

		// A picture without a width of its own has one only once it has loaded.
		function onPictureLoad(event: Event) {
			const target = event.target as HTMLElement;
			if (target.tagName === "IMG") holdPictureWidths([target as HTMLImageElement]);
			measure();
		}

		// The message cannot be seen until the frame has its height. Once its document has loaded the height is
		// read and applied at once, not a frame later and whenever React next renders, as the observer's reports
		// must be.
		function onLoad() {
			attach();
			const root = element?.contentDocument?.documentElement;
			if (!root) return;
			// Every picture is in by now, so the height read below is that of the pictures at their own size.
			holdPictureWidths(element?.contentDocument?.images ?? []);
			cancelAnimationFrame(pending.current);
			const next = Math.ceil(root.scrollHeight);
			flushSync(() => setHeight((current) => (current === next ? current : next)));
		}

		element.addEventListener("load", onLoad);
		attach();
		return () => {
			element.removeEventListener("load", onLoad);
			observer?.disconnect();
			cancelAnimationFrame(pending.current);
		};
	}, [measure]);

	return (
		<>
			<iframe
				ref={frame}
				title={title ?? t("Message body")}
				sandbox={EMAIL_FRAME_SANDBOX}
				referrerPolicy="no-referrer"
				srcDoc={srcDoc}
				style={{ height, colorScheme: scheme }}
				className={cn("block w-full border-0 bg-transparent", dark && scheme === "light" && "rounded-lg", className)}
			/>
		</>
	);
}

/** One quiet line above the body, not a banner: what is hidden and the way to show it. */
export function RemoteImagesNotice({ onShow }: RemoteImagesNoticeProps) {
	const t = useT();
	return (
		<div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-neutral-500" data-remote-images>
			<ImageOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
			<span>{t("Remote images are hidden to protect your privacy.")}</span>
			<button type="button" className="font-medium text-blue-700 hover:underline" onClick={onShow}>
				{t("Show images")}
			</button>
		</div>
	);
}
