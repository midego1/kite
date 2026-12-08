import type { Metadata } from "next";

/** The 1280x640 card `npm run social:preview` writes for link previews. */
export const HOME_SOCIAL_IMAGE = {
	path: "/social-preview.jpg",
	width: 1280,
	height: 640,
	alt: "Kite: self-hosted email for your own domains, on your Cloudflare account",
};

/** Where this install is reached: APP_URL when it is a usable address, else the host the request came in on. */
export function homeOrigin(
	appUrl: string | undefined,
	host: string | null,
	forwardedProto: string | null,
): string | null {
	const proto = forwardedProto?.split(",")[0].trim() === "http" ? "http" : "https";
	for (const candidate of [appUrl?.trim(), host ? `${proto}://${host}` : undefined]) {
		if (!candidate) continue;
		try {
			const url = new URL(candidate);
			if (url.protocol === "https:" || url.protocol === "http:") return url.origin;
		} catch {
			// An unusable address falls through to the next one.
		}
	}
	return null;
}

/**
 * The canonical address and link preview of `/`. The card is drawn with Kite's name and mark, so an install with
 * branding of its own shares its title and description without a picture.
 */
export function homeShareMetadata({
	origin,
	title,
	description,
	branded,
}: {
	origin: string | null;
	title: string;
	description: string;
	branded: boolean;
}): Pick<Metadata, "alternates" | "openGraph" | "twitter"> {
	if (!origin) return {};
	const url = `${origin}/`;
	const { path, ...size } = HOME_SOCIAL_IMAGE;
	const images = branded ? undefined : [{ url: `${origin}${path}`, ...size }];
	return {
		alternates: { canonical: url },
		openGraph: { type: "website", url, siteName: title, title, description, images },
		twitter: { card: branded ? "summary" : "summary_large_image", title, description, images },
	};
}
