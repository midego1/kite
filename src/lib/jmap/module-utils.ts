import { selectCapabilities } from "@/lib/modules/capability-utils";
import type { CapabilityResult, JsonValue, ModuleCapabilities, ModuleId } from "@/lib/modules/module-types";
import { kiteMailSurface } from "./kite-utils";
import type { JmapMethodError, JmapModuleSurface } from "./types";

/** The module part of a request when no module declares anything: the session and dispatch stay core-only. */
export const NO_JMAP_MODULES: JmapModuleSurface = {
	capabilities: {},
	methods: {},
	call: async () => ({ ok: false, error: { code: "unknown_capability", message: "Unknown capability" } }),
};

/**
 * @public Exercised by the unit tests. Kite's own JMAP capability for its native app (macOS plan B8): the one place
 * app-only session facts go.
 */
export const KITE_APP_CAPABILITY = "urn:kite:app";

/** The modules an app token can reach, each with the scope that lets it read the module's routes. */
const APP_MODULE_READ_SCOPES = [
	["calendar", "calendar:read"],
	["drive", "drive:read"],
] as const satisfies readonly (readonly [ModuleId, string])[];

/**
 * An app token's session: core JMAP plus `urn:kite:app`, whose `modules` names the modules that are on for its user
 * and that the grant has a scope for (write implies read, so the read scope is the test), and whose `mail` lists the
 * Email and Mailbox properties and the Email/query filter a request naming it gets (`kiteMailSurface`, B5). No module
 * methods: their routes, not JMAP, are what an app calls.
 */
export function appModulesSurface(enabled: Iterable<ModuleId>, scopes: readonly string[]): JmapModuleSurface {
	const on = new Set(enabled);
	const modules = APP_MODULE_READ_SCOPES.filter(([id, scope]) => on.has(id) && scopes.includes(scope)).map(
		([id]) => id,
	);
	return { ...NO_JMAP_MODULES, capabilities: { [KITE_APP_CAPABILITY]: { modules, mail: kiteMailSurface() } } };
}

/** Whether an app grant holds any scope `appModulesSurface` looks at, so module state is read only when it matters. */
export function appScopesReachModules(scopes: readonly string[]): boolean {
	return APP_MODULE_READ_SCOPES.some(([, scope]) => scopes.includes(scope));
}

/**
 * The JMAP capabilities and methods the enabled modules declare, merged for one request.
 * `call` is how a method reaches its module (`invokeCapability` with the key's context).
 */
export function jmapModuleSurface(
	all: readonly ModuleCapabilities[],
	enabled: Iterable<ModuleId>,
	call: JmapModuleSurface["call"],
): JmapModuleSurface {
	const on = [...enabled];
	const capabilities: Record<string, JsonValue> = {};
	for (const { descriptor } of selectCapabilities(all, "jmap_capability", on)) {
		const urn = descriptor.jmap?.urn;
		if (urn && !Object.hasOwn(capabilities, urn)) capabilities[urn] = descriptor.jmap?.capability ?? {};
	}
	const methods: JmapModuleSurface["methods"] = {};
	for (const { moduleId, descriptor } of selectCapabilities(all, "jmap_method", on)) {
		const method = descriptor.jmap?.method;
		if (method && !Object.hasOwn(methods, method)) methods[method] = { moduleId, name: descriptor.name };
	}
	return { capabilities, methods, call };
}

/** A module method's result as a JMAP method response: its output, or a method error that reveals no handler detail. */
export function moduleMethodResult(result: CapabilityResult): Record<string, unknown> | JmapMethodError {
	if (result.ok) {
		const output = result.output;
		return output !== null && typeof output === "object" && !Array.isArray(output) ? output : { value: output };
	}
	switch (result.error.code) {
		case "module_disabled":
		case "unknown_capability":
			return { type: "unknownMethod" };
		case "forbidden":
			return { type: "forbidden" };
		case "invalid_input":
			return { type: "invalidArguments", description: result.error.message };
		default:
			return { type: "serverFail" };
	}
}

/** Whether a session offers urn:kite:app (an app token's) and, given `using`, whether a request names it. */
export function kiteAppRequested(modules: JmapModuleSurface | undefined, using?: readonly string[]): boolean {
	const offered = Object.hasOwn(modules?.capabilities ?? {}, KITE_APP_CAPABILITY);
	return offered && (!using || using.includes(KITE_APP_CAPABILITY));
}
