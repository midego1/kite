import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import { Geist, Geist_Mono, Inter, Manrope, Ms_Madi } from "next/font/google";
import { Providers } from "@/components/providers";
import { legacyStorageMigrationScript } from "@/components/legacy-storage-utils";
import { sidebarBootstrapScript } from "@/components/sidebar-state-utils";
import { themeBootstrapScript } from "@/components/theme-utils";
import { appearanceBootstrapScript } from "@/components/appearance-preferences";
import { foldPostureBootstrapScript } from "@/components/fold-posture-utils";
import { inboxDesignBootstrapScript } from "@/components/inbox-design-utils";
import { interfaceDirectionBootstrapScript } from "@/components/interface-direction-utils";
import { assetRecoveryScript } from "@/components/asset-recovery-utils";
import { bootTraceScript } from "@/components/boot-trace-utils";
import { reloadReturnBootstrapScript } from "@/components/reload-return-utils";
import { startRequestScript } from "@/lib/start/start-request-utils";
import { LOCAL_COPY_BUILD } from "@/lib/local-copy/local-copy";
import { localCopyScript } from "@/lib/local-copy/local-copy-utils";
import { getHomeBranding } from "./home-server-utils";
import "./globals.css";

// A preload from here goes out with every page, the public home page too, which draws its text in Fira Sans. So only
// the mono font, which that page does use, is preloaded; the others are fetched when a page first draws text in them
// (next/font's size-matched fallback holds their place), and every Font choice in Appearance still works.
const geistSans = Geist({
	variable: "--font-geist-sans",
	subsets: ["latin"],
	preload: false,
});

const geistMono = Geist_Mono({
	variable: "--font-geist-mono",
	subsets: ["latin"],
});

const manrope = Manrope({
	variable: "--font-manrope",
	subsets: ["latin"],
	preload: false,
});

const inter = Inter({
	variable: "--font-inter",
	subsets: ["latin"],
	preload: false,
});

const kiteScript = Ms_Madi({
	variable: "--font-kite-script",
	subsets: ["latin"],
	weight: "400",
	preload: false,
});

const baseMetadata: Metadata = {
	description: "Multi-tenant email on Cloudflare",
	icons: { icon: "/api/branding/icon" },
	robots: {
		index: false,
		follow: false,
		noarchive: true,
		nosnippet: true,
		noimageindex: true,
		googleBot: {
			index: false,
			follow: false,
			noarchive: true,
			nosnippet: true,
			noimageindex: true,
		},
	},
};

/** The configured app name is the title of the first response, so it is not swapped in after the page loads. */
export async function generateMetadata(): Promise<Metadata> {
	const { appName } = await getHomeBranding();
	return {
		...baseMetadata,
		title: appName,
		// Lets iOS "Add to Home Screen" run without browser chrome today, ahead of a full installable PWA
		// (manifest and a service worker are unplanned, see ROADMAP.md): `statusBarStyle: "default"` keeps an
		// opaque status bar rather than drawing under it, since that would need every screen's own top inset.
		appleWebApp: { capable: true, title: appName, statusBarStyle: "default" },
	};
}

/**
 * `viewportFit: "cover"` is what makes `env(safe-area-inset-*)` resolve to a real value instead of `0px`: without
 * it, a page added to the home screen on a notched phone (no manifest needed for that, just this and the Apple
 * meta tags below) draws under the notch and the home indicator with no inset to avoid them. The mobile tab bar,
 * its floating compose button and the Drive upload panel already assume this.
 */
export const viewport: Viewport = {
	width: "device-width",
	initialScale: 1,
	viewportFit: "cover",
};

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
	const nonce = (await headers()).get("x-nonce") ?? undefined;
	const branding = await getHomeBranding();
	return (
		<html
			lang="en"
			data-style="kite"
			className={`${geistSans.variable} ${geistMono.variable} ${manrope.variable} ${inter.variable} ${kiteScript.variable}`}
			suppressHydrationWarning
		>
			<head>
				{/* First, so the boot trace and the watchdog are listening before the app's entry script is parsed. */}
				<script nonce={nonce} dangerouslySetInnerHTML={{ __html: bootTraceScript }} />
				<script
					nonce={nonce}
					dangerouslySetInnerHTML={{
						__html: assetRecoveryScript({ dev: process.env.NODE_ENV !== "production" }),
					}}
				/>
				<script nonce={nonce} dangerouslySetInnerHTML={{ __html: legacyStorageMigrationScript }} />
				{/* Early, so a mail view's session, mailboxes and first list are on their way while the scripts load. */}
				<script nonce={nonce} dangerouslySetInnerHTML={{ __html: startRequestScript }} />
				{/* Does nothing unless this browser's user chose to keep mail here: then the copy is read while the scripts load. */}
				<script nonce={nonce} dangerouslySetInnerHTML={{ __html: localCopyScript(LOCAL_COPY_BUILD) }} />
				<script nonce={nonce} dangerouslySetInnerHTML={{ __html: sidebarBootstrapScript }} />
				<script nonce={nonce} dangerouslySetInnerHTML={{ __html: interfaceDirectionBootstrapScript }} />
				<script nonce={nonce} dangerouslySetInnerHTML={{ __html: themeBootstrapScript }} />
				{/* After the theme, so the kite's return (reload-return-utils.ts) paints in the right colours from the first frame. */}
				<script nonce={nonce} dangerouslySetInnerHTML={{ __html: reloadReturnBootstrapScript }} />
				<script nonce={nonce} dangerouslySetInnerHTML={{ __html: appearanceBootstrapScript }} />
				{/* After the appearance script: a chosen Font decides whether the glass design's own font is preloaded. */}
				<script nonce={nonce} dangerouslySetInnerHTML={{ __html: inboxDesignBootstrapScript }} />
				<script nonce={nonce} dangerouslySetInnerHTML={{ __html: foldPostureBootstrapScript }} />
				<link rel="icon" href="/api/branding/icon"></link>
			</head>
			<body className="antialiased">
				<Providers initialBranding={branding}>{children}</Providers>
			</body>
		</html>
	);
}
