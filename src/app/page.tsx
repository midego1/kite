import type { Metadata } from "next";
import { headers } from "next/headers";
import { DEFAULT_BRANDING } from "@/components/branding-provider-utils";
import { getEnv } from "@/lib/cloudflare";
import "./home.css";
import { getHomeBranding } from "./home-server-utils";
import { HomeAuthProvider } from "./home-auth";
import { HomeChrome } from "./home-chrome";
import { HEADLINE } from "./home-content";
import { buildHomeEmails } from "./home-emails";
import { homeOrigin, homeShareMetadata } from "./home-metadata-utils";
import { HomeMailbox } from "./home-mailbox";
import { SidebarFooter } from "./home-sidebar-footer";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
	const branding = await getHomeBranding();
	const request = await headers();
	const description = `${branding.appName} is a self-hosted webmail app on Cloudflare Workers. It receives through Email Routing and sends through Cloudflare, Resend or Amazon SES. Your mail stays in your D1 database and R2 bucket (SQLite and local files with Docker). Every feature is free. Early beta.`;
	return {
		...homeShareMetadata({
			origin: homeOrigin(getEnv().APP_URL, request.get("host"), request.get("x-forwarded-proto")),
			title: branding.appName,
			description,
			branded: branding.appName !== DEFAULT_BRANDING.appName || branding.hasCustomIcon,
		}),
		title: branding.appName,
		description,
		keywords: [
			"cloudflare",
			"cloudflare-workers",
			"d1",
			"email",
			"email-client",
			"jmap",
			"nextjs",
			"r2",
			"self-hosted",
			"webmail",
		],
		icons: { icon: branding.hasCustomIcon ? "/api/branding/icon" : "/icon-96.png" },
	};
}

/*
 * The home page is the product: a full-viewport mailbox whose folders are the site's navigation and whose emails
 * are its content (home-emails.tsx). The server renders every email into the page, so the Welcome email reads
 * without JavaScript and each email's headings are in the HTML; the client shell (home-mailbox.tsx) shows one at
 * a time. The page never scrolls. It follows the app's own theme and look, and nothing it sets reaches the app.
 */
/** Fira's latin regular and bold, asked for with the HTML so the text is drawn in them from the start (home.css). */
const FONT_PRELOADS = ["/fonts/fira-sans/fira-sans-400-latin.woff2", "/fonts/fira-sans/fira-sans-700-latin.woff2"];

export default async function HomePage() {
	const branding = await getHomeBranding();
	const icon = branding.hasCustomIcon ? "/api/branding/icon" : "/kite-pixel.svg";
	const { metas, bodies } = buildHomeEmails(branding.appName);

	return (
		<HomeAuthProvider>
			{FONT_PRELOADS.map((href) => (
				<link key={href} rel="preload" as="font" type="font/woff2" href={href} crossOrigin="anonymous" />
			))}
			<HomeMailbox
				appName={branding.appName}
				icon={icon}
				emails={metas}
				bodies={bodies}
				headline={HEADLINE}
				chrome={<HomeChrome appName={branding.appName} icon={icon} />}
				footer={<SidebarFooter appName={branding.appName} />}
			/>
		</HomeAuthProvider>
	);
}
