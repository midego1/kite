"use client";

import { useState } from "react";
import { ChevronLeft, Wrench } from "lucide-react";
import type { AgentActionProposal, AgentEmailReference, AgentMessage, AgentTurnProps } from "./types";
import { agentActionProposal, agentToolLabel, draftFromToolContent, parseAgentToolContent } from "./utils";
import { agentToolLinks } from "./tool-links-utils";
import { approveActionLabel, approvedActionText, canUndoAction, undoneActionText } from "./chat-action-utils";
import { undoApprovedAgentAction } from "./client-actions";
import { AgentEmailLink } from "./email-link";
import { RecordRefLink } from "@/components/modules/record-ref-link";
import type { ModuleProposalCard } from "@/components/modules/client-registry-types";
import { useModuleProposalCard } from "./use-proposal-card";
import { proposalCardBlock, type ProposalCardStatus } from "./proposal-card-utils";
import type { AssistantDetailPreference } from "@/components/appearance-preferences";

function emailReferences(value: Record<string, unknown>): AgentEmailReference[] {
	if (Array.isArray(value.emails))
		return value.emails.filter(
			(item): item is AgentEmailReference => !!item && typeof item === "object" && typeof item.id === "string",
		);
	if (typeof value.id === "string" && typeof value.subject === "string") return [value as AgentEmailReference];
	return [];
}

const HIDDEN_RESULT_FIELDS = new Set([
	"emails",
	"text",
	"attachments",
	"result",
	"id",
	"subject",
	"from",
	"snippet",
	"url",
	"reviewUrl",
	"action",
	"status",
]);

function AgentToolResult({ result, detail }: { result: Record<string, unknown>; detail: AssistantDetailPreference }) {
	const emails = detail !== "minimal" ? emailReferences(result) : [];
	const full = detail === "full";
	return (
		<>
			{emails.length > 0 && (
				<ul className="space-y-1.5">
					{emails.map((email) => (
						<li key={email.id} className="break-words">
							<AgentEmailLink email={email} className="font-medium text-blue-700 hover:underline" />
							{email.from && (
								<span className="text-neutral-500">
									{" "}
									· <bdi>{email.from}</bdi>
								</span>
							)}
							{email.snippet && (
								<p dir="auto" className="line-clamp-2 text-neutral-500">
									{email.snippet}
								</p>
							)}
						</li>
					))}
				</ul>
			)}
			{emails.length > 0 && typeof result.omittedEmails === "number" && result.omittedEmails > 0 && (
				<p className="text-neutral-500">And {result.omittedEmails} more not kept in the chat history.</p>
			)}
			{full &&
				Object.entries(result)
					.filter(([key, value]) => !HIDDEN_RESULT_FIELDS.has(key) && value !== null && typeof value !== "object")
					.map(([key, value]) => (
						<p key={key} className="break-words">
							<span className="text-neutral-500">{key.replace(/([A-Z])/g, " $1")}: </span>
							{String(value)}
						</p>
					))}
			{full && typeof result.text === "string" && (
				<p className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words">{result.text}</p>
			)}
			{detail !== "minimal" && Array.isArray(result.attachments) && result.attachments.length > 0 && (
				<p>
					Attachments:{" "}
					{result.attachments.map((file: { filename?: string }) => file.filename || "attachment").join(", ")}
				</p>
			)}
		</>
	);
}

export function AgentToolActivity({
	item,
	forceOpen,
	detail = "emails",
}: {
	item: AgentMessage;
	forceOpen: boolean;
	detail?: AssistantDetailPreference;
}) {
	const [open, setOpen] = useState(forceOpen);
	const [prevForceOpen, setPrevForceOpen] = useState(forceOpen);
	if (forceOpen !== prevForceOpen) {
		setPrevForceOpen(forceOpen);
		setOpen(forceOpen);
	}
	const display = agentToolLabel(item.toolName, item.toolState, item.content);
	const result = parseAgentToolContent(item.content);
	return (
		<details
			className="group/tool text-xs text-neutral-600"
			open={forceOpen || open}
			onToggle={(event) => {
				if (!forceOpen) setOpen(event.currentTarget.open);
			}}
		>
			<summary className="flex w-full max-w-full cursor-pointer list-none items-center gap-1.5 text-sm text-neutral-500 [&::-webkit-details-marker]:hidden">
				<Wrench size={13} className="shrink-0 text-neutral-400" aria-hidden="true" />
				<span className="truncate flex-1 min-w-0">{display.label}</span>
				<ChevronLeft
					size={13}
					className="shrink-0 text-neutral-400 transition-transform group-open/tool:-rotate-90 rtl:-scale-x-100 rtl:group-open/tool:rotate-90"
					aria-hidden="true"
				/>
			</summary>
			<div className="mt-1.5 space-y-2 ps-[18px] text-neutral-600">
				<p>{display.description}</p>
				{result && <AgentToolResult result={result} detail={detail} />}
				{!result && item.content && <p className="whitespace-pre-wrap break-words">{item.content}</p>}
			</div>
		</details>
	);
}

function ProposalEmails({ proposal }: { proposal: AgentActionProposal }) {
	if (!proposal.emails?.length) return null;
	return (
		<ul className="space-y-1">
			{proposal.emails.map((email) => (
				<li key={email.id}>
					<AgentEmailLink email={email} className="text-blue-700 hover:underline" />
				</li>
			))}
		</ul>
	);
}

/** What a module tool proposal would touch, in the words of the module's preview. */
function ProposalItems({ proposal }: { proposal: AgentActionProposal }) {
	if (!proposal.items?.length) return null;
	return (
		<ul className="space-y-1" data-agent-proposal-items="">
			{proposal.items.map((item, index) => (
				<li key={index} className="break-words">
					<span className="font-medium text-neutral-800">{item.label}</span>
					{item.detail && <p className="text-neutral-500">{item.detail}</p>}
				</li>
			))}
		</ul>
	);
}

/** An approved action: what it did, and Undo while its undo window is open. The result is kept per card. */
function ApprovedAction({
	item,
	proposal,
	card,
}: {
	item: AgentMessage;
	proposal: AgentActionProposal;
	card: ModuleProposalCard | null;
}) {
	const [state, setState] = useState<"idle" | "undoing" | "undone">(proposal.status === "undone" ? "undone" : "idle");
	const [undone, setUndone] = useState<string>(() => undoneActionText(proposal));
	const [error, setError] = useState<string | null>(null);
	if (state === "undone")
		return (
			<p className="text-neutral-500" data-agent-action-state="undone">
				{undone}
			</p>
		);
	async function undo() {
		if (!item.recordId) return;
		setState("undoing");
		setError(null);
		try {
			const result = (await undoApprovedAgentAction(item.recordId)) as Partial<AgentActionProposal>;
			setUndone(undoneActionText({ action: proposal.action, undo: result.undo }));
			setState("undone");
			window.dispatchEvent(new Event("kite:messages-changed"));
			window.dispatchEvent(new Event("kite:folders-changed"));
		} catch (cause) {
			setState("idle");
			setError(cause instanceof Error ? cause.message : "Could not undo action");
		}
	}
	return (
		<div className="flex flex-wrap items-center justify-end gap-3" data-agent-action-state="approved">
			<span className="me-auto text-neutral-600">
				{card ? card.approvedText(proposal.input ?? {}, proposal.result) : approvedActionText(proposal)}
			</span>
			{error && (
				<span role="alert" className="text-red-600">
					{error}
				</span>
			)}
			{canUndoAction(proposal, new Date()) && (
				<button
					type="button"
					className="ui-btn ui-btn-outline rounded-lg border border-neutral-300 px-3 py-2 font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-50"
					disabled={!item.recordId || state === "undoing"}
					onClick={() => void undo()}
				>
					{state === "undoing" ? "Undoing…" : "Undo"}
				</button>
			)}
		</div>
	);
}

/**
 * The approve button's text and why it is unavailable: blocked while the module's own card loads or failed to load,
 * then as the module's card says, or core's label for a proposal without one.
 */
function approveState(
	proposal: AgentActionProposal,
	card: ModuleProposalCard | null,
	status: ProposalCardStatus,
	edits: Record<string, unknown>,
): { label: string; blocked: string | null } {
	const waiting = proposalCardBlock(status);
	if (waiting) return { label: approveActionLabel(proposal), blocked: waiting };
	return card ? card.approve({ ...proposal.input, ...edits }) : { label: approveActionLabel(proposal), blocked: null };
}

export function AgentPendingActions({
	item,
	onApproveAction,
	approvingId,
}: Pick<AgentTurnProps, "onApproveAction" | "approvingId"> & { item: AgentMessage }) {
	const proposal = agentActionProposal(item.content);
	const { card, status } = useModuleProposalCard(proposal?.moduleId, proposal?.action ?? "");
	const [edits, setEdits] = useState<Record<string, unknown>>({});
	if (!proposal || proposal.status === "processing" || draftFromToolContent(item.content)) return null;
	if (proposal.status !== "pending_approval")
		return (
			<div className="space-y-2 text-xs">
				<ApprovedAction item={item} proposal={proposal} card={card} />
			</div>
		);
	const approving = approvingId === item.id;
	const approve = approveState(proposal, card, status, edits);
	return (
		<div className="space-y-2 text-xs">
			<ProposalEmails proposal={proposal} />
			{card ? (
				<card.Body
					input={proposal.input ?? {}}
					details={proposal.details ?? {}}
					edits={edits}
					onEditsChange={setEdits}
					disabled={approving}
				/>
			) : (
				<ProposalItems proposal={proposal} />
			)}
			<div className="flex flex-wrap items-center justify-end gap-3">
				{approve.blocked && <span className="me-auto text-neutral-500">{approve.blocked}</span>}
				<button
					type="button"
					className="ui-btn ui-btn-primary rounded-lg bg-blue-600 px-3 py-2 font-medium text-white disabled:opacity-50"
					disabled={!item.recordId || approving || !!approve.blocked}
					onClick={() => onApproveAction(item, card && Object.keys(edits).length > 0 ? edits : undefined)}
				>
					{approving ? "Approving…" : approve.label}
				</button>
			</div>
		</div>
	);
}

/** Pages and records a tool named, drawn outside the collapsed work details so the user can click them. */
export function AgentToolLinks({ item }: { item: AgentMessage }) {
	const links = agentToolLinks(item);
	if (links.length === 0) return null;
	return (
		<ul className="space-y-1 text-sm">
			{links.map((link, index) => (
				<li key={`${index}:${link.href ?? link.label}`} className="break-words">
					<RecordRefLink
						target={link}
						className="font-medium text-blue-700 hover:underline"
						textClassName="text-neutral-600"
						data-agent-tool-link=""
					/>
				</li>
			))}
		</ul>
	);
}
