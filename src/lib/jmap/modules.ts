import type { ApiAuthResult } from "@/lib/api/key-auth-types";
import { MODULE_CAPABILITIES } from "@/lib/modules/capability-registry";
import { buildCallContext } from "@/lib/modules/capability-utils";
import { invokeCapability } from "@/lib/modules/invoke";
import { MODULE_MANIFESTS } from "@/lib/modules/registry";
import { listEnabledModules } from "@/lib/modules/state";
import { normalizeTimeZone } from "@/lib/time/utils";
import { appModulesSurface, appScopesReachModules, jmapModuleSurface, NO_JMAP_MODULES } from "./module-utils";
import type { JmapModuleSurface } from "./types";

const declaresJmap = MODULE_CAPABILITIES.some((entry) =>
	entry.descriptors.some(
		(descriptor) => descriptor.surfaces.includes("jmap_capability") || descriptor.surfaces.includes("jmap_method"),
	),
);

/**
 * What the modules enabled for the key's user add to this request's session and method table. An app token gets core
 * JMAP and the `urn:kite:app` capability naming the modules it may reach (`appModulesSurface`). With no module
 * declaring JMAP (today's builtin modules) a key reads no module state at all.
 */
export async function loadJmapModules(env: CloudflareEnv, auth: ApiAuthResult): Promise<JmapModuleSurface> {
	const viewer = { userId: auth.user.id, role: auth.user.role, isPrimaryAdmin: auth.user.isPrimaryAdmin };
	// A module method has no app scope that could cover it, so an app token gets none, only the list of modules.
	if (auth.app) {
		const scopes = auth.app.scopes;
		return appModulesSurface(appScopesReachModules(scopes) ? await listEnabledModules(env, viewer) : [], scopes);
	}
	if (!declaresJmap) return NO_JMAP_MODULES;
	const enabled = await listEnabledModules(env, viewer);
	const context = buildCallContext({
		trigger: "api",
		viewer,
		timeZone: normalizeTimeZone(auth.user.timeZone),
		enabled,
		manifests: MODULE_MANIFESTS,
		...(auth.mailboxIds ? { mailboxIds: auth.mailboxIds } : {}),
	});
	return jmapModuleSurface(MODULE_CAPABILITIES, enabled, (moduleId, name, input) =>
		invokeCapability(moduleId, name, input, context),
	);
}
