"use client";

import { useGlassInbox } from "@/components/glass/use-glass-inbox";
import { useT } from "@/lib/i18n/use-t";
import type { ReaderPositionProps } from "./reader-position-types";
import { useNavigationPosition } from "./use-navigation-position";

/** The position counter beside Newer and Older. The classic design shows none and asks for none. */
export function ReaderPosition(props: ReaderPositionProps) {
	return useGlassInbox() ? <GlassReaderPosition {...props} /> : null;
}

/**
 * "3 of 20". Its box is there before the number is, at a fixed width, so nothing in the toolbar moves when the number
 * arrives (`glass-reader.css`).
 */
function GlassReaderPosition(props: ReaderPositionProps) {
	const t = useT();
	const place = useNavigationPosition(props);
	return (
		<span className="glass-reader-position" data-testid="reader-position">
			{place?.position != null && place.total != null && (
				<>
					<span aria-hidden="true">{t("{position} of {total}", { position: place.position, total: place.total })}</span>
					<span className="sr-only">
						{t("Email {position} of {total}", { position: place.position, total: place.total })}
					</span>
				</>
			)}
		</span>
	);
}
