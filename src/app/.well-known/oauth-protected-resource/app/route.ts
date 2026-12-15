import { getEnv } from "@/lib/cloudflare";
import { metadataJson, metadataPreflight } from "@/lib/mcp/oauth/http";
import { APP_OAUTH_SCOPES, oauthIssuer, protectedResourceMetadata } from "@/lib/mcp/oauth/utils";

/**
 * RFC 9728 §3.1: the Protected Resource Metadata of the app resource (`/app`), which JMAP and the routes that take an
 * app token point to in their `401`. A native app reads it to find the authorization server and the app scopes.
 */
export function GET(request: Request) {
	return metadataJson(protectedResourceMetadata(oauthIssuer(getEnv().APP_URL, request.url), APP_OAUTH_SCOPES, "app"));
}

export const OPTIONS = metadataPreflight;

export const dynamic = "force-dynamic";
