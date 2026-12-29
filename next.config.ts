import type { NextConfig } from "next";
import { PHASE_PRODUCTION_SERVER } from "next/constants";
import { getApiSecurityHeaders, getSecurityHeaders } from "./src/lib/security/headers";

type BuildVersionEnv = Record<
	"NEXT_PUBLIC_KITE_BUILD_VERSION" | "NEXT_PUBLIC_KITE_BUILD_COMMIT" | "NEXT_PUBLIC_KITE_BUILD_TIME",
	string
>;

/**
 * The release, source revision and build time that `next build` embeds in the bundles. Only the build reads
 * `VERSION` and git (scripts/build-version.mjs), so the script is imported only then: a started server (the Docker
 * runtime image, which holds neither the script nor VERSION) loads this file again and the values are already in
 * the bundles it serves.
 */
async function buildVersionEnv(phase: string): Promise<Partial<BuildVersionEnv>> {
	if (phase === PHASE_PRODUCTION_SERVER) return {};
	const { getBuildVersion } = await import("./scripts/build-version.mjs");
	const build = getBuildVersion();
	return {
		NEXT_PUBLIC_KITE_BUILD_VERSION: build.version,
		NEXT_PUBLIC_KITE_BUILD_COMMIT: build.commit,
		NEXT_PUBLIC_KITE_BUILD_TIME: build.builtAt,
	};
}

const nextConfig = (env: Partial<BuildVersionEnv>): NextConfig => ({
	env,
	distDir: process.env.KITE_RUNTIME === "node" ? ".next-node" : undefined,
	// Kite draws every picture with a plain <img> or CSS, so Next's image endpoint has nothing to serve.
	images: { unoptimized: true },
	turbopack: {
		root: import.meta.dirname,
		resolveAlias:
			process.env.KITE_RUNTIME === "node"
				? {
						"cloudflare:workers": "./server/runtime/cloudflare-workers.ts",
					}
				: {},
	},
	allowedDevOrigins: ["mail.dev"],
	experimental: {
		// On by default since Next 16.5: `next build` and `next dev` look up new versions online and can stop until they are
		// run again, and `next dev` writes instructions into AGENTS.md. Kite updates its dependencies by pull request.
		agentUpgrade: false,
		serverActions: {
			// Kite has no server actions, but `vite dev` treats every multipart POST without an action id as one
			// and caps it at this size before route handlers (uploads, restore) apply their own limits. Production
			// builds skip that gate when no "use server" code exists. 100 MB is the Workers request body limit.
			bodySizeLimit: "100mb",
		},
	},
	typescript: {
		ignoreBuildErrors: false,
	},
	// Native and server-only packages used by the self-hosted runtime; never bundle them.
	serverExternalPackages: ["better-sqlite3", "nodemailer", "smtp-server", "ws"],
	async headers() {
		return [
			{
				source: "/(.*)",
				headers: getSecurityHeaders(),
			},
			// The service worker is revalidated on every load so a new version is picked up without waiting a day.
			{
				source: "/kite-sw.js",
				headers: [{ key: "Cache-Control", value: "no-cache" }],
			},
			// Documents get a nonce-based policy per request from worker.ts / server/index.ts.
			...["/api/(.*)", "/jmap/(.*)", "/mcp", "/.well-known/(.*)"].map((source) => ({
				source,
				headers: getApiSecurityHeaders(),
			})),
		];
	},
});

export default async function config(phase: string): Promise<NextConfig> {
	return nextConfig(await buildVersionEnv(phase));
}
