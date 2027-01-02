import type { CfEmailRoutingRule } from "@/lib/cloudflare-api.types";
import { getEmailWorkerName, LEGACY_EMAIL_WORKER_NAMES } from "@/lib/cloudflare-api-utils";
import type { CatchAllConflict, CatchAllReplacement, RoutingActionView, RoutingRuleView } from "./catch-all-types";

/** More rules than this are only counted. */
const RULES_SHOWN = 20;

export function routingActions(rule: CfEmailRoutingRule): RoutingActionView[] {
	return (rule.actions ?? []).map(({ type, value }) => ({ type, value: value ?? [] }));
}

/** Whether an action hands its mail to this Kite's Worker, under its name now or an earlier one. */
function toKite({ type, value }: RoutingActionView): boolean {
	const names = [getEmailWorkerName(), ...LEGACY_EMAIL_WORKER_NAMES];
	return type === "worker" && value.length > 0 && value.every((to) => names.includes(to));
}

/** Whether a catch-all sends mail somewhere that replacing it would end. Dropped mail goes nowhere already. */
export function catchAllInUse(rule: CfEmailRoutingRule | null): rule is CfEmailRoutingRule {
	return rule?.enabled === true && routingActions(rule).some((action) => action.type !== "drop" && !toKite(action));
}

const actionKeys = (actions: RoutingActionView[]) =>
	actions.map(({ type, value }) => JSON.stringify([type, ...[...value].sort()])).sort();

/** Whether the catch-all may be replaced: a list of actions counts only while it is exactly what the rule does. */
export function mayReplaceCatchAll(rule: CfEmailRoutingRule, replacement: CatchAllReplacement | undefined): boolean {
	if (typeof replacement === "boolean" || !replacement) return replacement === true;
	const now = actionKeys(routingActions(rule));
	const seen = actionKeys(replacement);
	return now.length === seen.length && now.every((key, index) => key === seen[index]);
}

/** The rules that get mail for addresses on `hostname` before the catch-all, without giving it to Kite. */
export function rulesBeforeKite(
	rules: CfEmailRoutingRule[],
	hostname: string,
): Pick<CatchAllConflict, "rules" | "moreRules"> {
	const found: RoutingRuleView[] = rules.flatMap((rule) => {
		if (!rule.enabled || routingActions(rule).every(toKite)) return [];
		const address = rule.matchers?.find((matcher) => matcher.type === "literal")?.value;
		if (!address?.toLowerCase().endsWith(`@${hostname}`)) return [];
		return [{ address, actions: routingActions(rule) }];
	});
	return { rules: found.slice(0, RULES_SHOWN), moreRules: Math.max(0, found.length - RULES_SHOWN) };
}

/** What a rule does, in words, with addresses and Worker names exactly as Cloudflare gives them. */
export function routingActionText(actions: RoutingActionView[]): string {
	if (actions.length === 0) return "Nothing";
	return actions
		.map(({ type, value }) => {
			if (type === "drop") return "Drop the mail";
			if (type === "forward") return `Forward to ${value.join(", ")}`;
			if (type === "worker") return `Send to the Worker ${value.join(", ")}`;
			return [type, ...value].join(" ");
		})
		.join("; ");
}

/** The question about a catch-all, in the parts both the dialog and the setup pages show. */
export function catchAllQuestion(conflict: CatchAllConflict) {
	return {
		now: `Cloudflare Email Routing has a catch-all for ${conflict.zone}. It gets the mail for every address without a rule of its own, and now does this:`,
		action: routingActionText(conflict.catchAll),
		then: "A domain has only one catch-all. If you continue, Kite gets that mail instead.",
		rulesIntro:
			conflict.rules.length > 0
				? "These addresses have a rule of their own. It stays, so Kite does not get their mail:"
				: null,
		rules: [
			...conflict.rules.map((rule) => `${rule.address}: ${routingActionText(rule.actions)}`),
			...(conflict.moreRules > 0 ? [`and ${conflict.moreRules} more`] : []),
		],
	};
}
