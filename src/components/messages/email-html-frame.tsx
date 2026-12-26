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
	/** The `srcDoc` whose document has loaded; the iframe's own `onLoad` cannot come before it is listened for. */
	const loaded = useRef<string | null>(null);

	const measure = useCallback(() => {
		// Resizing the iframe inside the observer callback triggers "ResizeObserver loop" errors.
		cancelAnimationFrame(pendingFrame.current);
		pendingFrame.current = requestAnimationFrame(() => {
			const doc = frame.current?.contentDocument;
			const root = doc?.documentElement;
			if (!root) return;
			// Before the height, which a picture that is held adds to.
			holdPictureWidths(doc.images);
			const next = Math.ceil(root.scrollHeight);
			setHeight((current) => (current === next ? current : next));
		});
	}, []);

	useEffect(() => {
		const element = frame.current;
		if (!element) return;
		let observer: ResizeObserver | null = null;
		let observedDocument: Document | null = null;
		let watching = 0;
		const pending = pendingFrame;

		function attach() {
			const doc = element?.contentDocument;
			// A document that has just arrived may not have its body yet: the next look finds it.
			if (!doc?.body || doc === observedDocument) return;
			observer?.disconnect();
			observedDocument = doc;
			// An observer from the frame's own realm keeps resize-loop notices out of the parent window.
			const FrameResizeObserver =
				(doc.defaultView as (Window & typeof globalThis) | null)?.ResizeObserver ?? ResizeObserver;
			observer = new FrameResizeObserver(measure);
			observer.observe(doc.body);
			// Quote toggles and late images change the height without resizing the frame.
			doc.addEventListener("toggle", measure, true);
			doc.addEventListener("load", measure, true);
			measure();
		}

		// A document's load waits for every picture, and it can only be listened to once it is there: look each
		// frame until it has loaded, so one slow remote picture does not leave the others squeezed until then. The
		// old document is still in the frame at first, so its own state says nothing about the new one.
		function watch() {
			attach();
			if (loaded.current !== srcDoc) watching = requestAnimationFrame(watch);
		}

		// The message cannot be seen until the frame has its height. Once its document has loaded the height is
		// read and applied at once, not a frame later and whenever React next renders, as the observer's reports
		// must be.
		function onLoad() {
			attach();
			const doc = element?.contentDocument;
			const root = doc?.documentElement;
			if (!root) return;
			cancelAnimationFrame(watching);
			holdPictureWidths(doc.images);
			cancelAnimationFrame(pending.current);
			const next = Math.ceil(root.scrollHeight);
			flushSync(() => setHeight((current) => (current === next ? current : next)));
		}

		element.addEventListener("load", onLoad);
		watch();
		return () => {
			loaded.current = null;
			element.removeEventListener("load", onLoad);
			observer?.disconnect();
			cancelAnimationFrame(watching);
			cancelAnimationFrame(pending.current);
		};
	}, [measure, srcDoc]);

	return (
		<>
			<iframe
				ref={frame}
				title={title ?? t("Message body")}
				sandbox={EMAIL_FRAME_SANDBOX}
				referrerPolicy="no-referrer"
				srcDoc={srcDoc}
				onLoad={() => {
					loaded.current = srcDoc;
				}}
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
