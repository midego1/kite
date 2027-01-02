import type { CfEmailRoutingRule } from "@/lib/cloudflare-api.types";
import { getEmailWorkerName, goesElsewhere } from "@/lib/cloudflare-api-utils";
import type {
	AddedDomainRouting,
	CatchAllConflict,
	CatchAllReplacement,
	RoutingActionView,
	RoutingRuleView,
	RulesElsewhere,
} from "./catch-all-types";

/** More rules than this are only counted. */
const RULES_SHOWN = 20;

export function routingActions(rule: CfEmailRoutingRule): RoutingActionView[] {
	return (rule.actions ?? []).map(({ type, value }) => ({ type, value: value ?? [] }));
}

/**
 * Whether an action hands its mail to this Kite's Worker. A Worker with a name of an earlier release does not count:
 * on a domain that is new here it can be another install that is still running.
 */
function toKite({ type, value }: RoutingActionView): boolean {
	return type === "worker" && value.length > 0 && value.every((to) => to === getEmailWorkerName());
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

/**
 * The rules that get mail for addresses on `hostname` before the catch-all, without giving it to one of `workers`
 * (null: any Worker is Kite's). Those for the addresses in `first` are named first.
 */
export function rulesBeforeKite(
	rules: CfEmailRoutingRule[],
	hostname: string,
	workers: readonly string[] | null = [getEmailWorkerName()],
	first: readonly string[] = [],
): RulesElsewhere {
	const found: RoutingRuleView[] = rules.flatMap((rule) => {
		if (!goesElsewhere(rule, workers)) return [];
		const address = rule.matchers?.find((matcher) => matcher.type === "literal")?.value;
		if (!address?.toLowerCase().endsWith(`@${hostname}`)) return [];
		return [{ address, actions: routingActions(rule) }];
	});
	const own = (rule: RoutingRuleView) => Number(first.includes(rule.address.toLowerCase()));
	found.sort((a, b) => own(b) - own(a));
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

/** One line for each address with a rule of its own. */
export function ruleLines({ rules, moreRules }: RulesElsewhere): string[] {
	return [
		...rules.map((rule) => `${rule.address}: ${routingActionText(rule.actions)}`),
		...(moreRules > 0 ? [`and ${moreRules} more`] : []),
	];
}

/** What is said before an add that turns Email Routing on, when old rules start working again with it. */
export const WAKING_RULES_INTRO =
	"Email Routing is off for this domain now. Adding it turns Email Routing on, and then these old rules send mail elsewhere again. Kite does not get that mail. Remove a rule in Cloudflare first if it should not work again:";

const SAVE_AGAIN = "open the mailbox under Mailboxes and choose Save changes";

/** What a person has to know after a domain was added, one paragraph each: addresses whose mail Kite does not get. */
export function addedDomainNotes({ unroutedAddresses, rulesElsewhere }: AddedDomainRouting): string[] {
	const notes: string[] = [];
	if (unroutedAddresses?.length)
		notes.push(
			`The domain was added, but Cloudflare did not accept the rule for these addresses, so they get no mail yet: ${unroutedAddresses.join(", ")}. To try again, open each of these mailboxes under Mailboxes and choose Save changes.`,
		);
	if (rulesElsewhere?.rules.length)
		notes.push(
			`The domain was added. In Cloudflare these addresses have a rule of their own, which stays, so Kite does not get their mail:\n${ruleLines(rulesElsewhere).join("\n")}\nTo change that, remove the rule in Cloudflare. If the address belongs to a mailbox, then ${SAVE_AGAIN}.`,
		);
	if (rulesElsewhere === null)
		notes.push(
			"The domain was added, but Kite could not read its rules in Cloudflare Email Routing. Look there whether a rule sends the mail of an address elsewhere.",
		);
	return notes;
}

/** Said after setting receiving up again or saving a mailbox, when addresses were left to a rule that stays. */
export function keptRulesNote(addresses: readonly string[] | undefined): string | null {
	if (!addresses?.length) return null;
	return `In Cloudflare a rule sends the mail of these addresses elsewhere. It stays, so Kite does not get that mail: ${addresses.join(", ")}. To change that, remove the rule in Cloudflare, then ${SAVE_AGAIN}.`;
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
		rules: ruleLines(conflict),
	};
}
