import { useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { showLastingProblem } from "@/components/lasting-problem-toast";
import { addedDomainNotes } from "@/lib/domains/catch-all-utils";
import { addDomain } from "./api";
import type { DomainPreflight, ReceivingProvider, SendingProvider } from "./types";
import { checkDomain } from "./utils";

/** The dialog's form, which takes the focus back after the question about the MX records. */
export const ADD_DOMAIN_FORM_ID = "add-domain-form";

/**
 * The state of the Add domain dialog. It lives in the page and not in the dialog, so an add that is under way keeps
 * going and keeps its result when the dialog is closed. `openFor` opens it for a domain from the Cloudflare list, with
 * the name filled in and checked; nothing is added until the person confirms there.
 */
export function useAddDomain(onAdded: () => void) {
	const [open, setOpenState] = useState(false);
	/** Whether the dialog is open now: an add under way still sees the state of the moment it was started. */
	const isOpen = useRef(false);
	// Leaving the page closes it too; what the add answers after that still has to be seen.
	useEffect(() => () => void (isOpen.current = false), []);
	const setOpen = (next: boolean) => {
		isOpen.current = next;
		setOpenState(next);
	};
	const [hostname, setHostname] = useState("");
	const [check, setCheck] = useState<DomainPreflight | null>(null);
	const [checking, setChecking] = useState(false);
	const [checkError, setCheckError] = useState<string | null>(null);
	const [sendingProvider, setSendingProvider] = useState<SendingProvider>("cloudflare");
	const [receivingProvider, setReceivingProvider] = useState<ReceivingProvider>("cloudflare");
	const [skipDns, setSkipDns] = useState(false);
	const checkRevision = useRef(0);
	/** The row's button that opened the dialog, which gets the focus back when it is closed without adding. */
	const opener = useRef<HTMLElement | null>(null);
	const normalized = hostname.toLowerCase().trim();

	const create = useMutation({
		mutationFn: async () => {
			const keepFocus = () => document.getElementById(ADD_DOMAIN_FORM_ID)?.focus();
			if (skipDns) return addDomain({ hostname: normalized, skipDns: true }, keepFocus);
			let checked = check;
			if (checked?.hostname !== normalized) {
				const result = await checkDomain(normalized);
				if (!result.ok || !result.domain) throw new Error(result.error ?? "Domain check failed");
				checked = result.domain;
				setCheck(result.domain);
			}
			return addDomain(
				{ hostname: checked.hostname, enableRouting: true, sendingProvider, receivingProvider },
				keepFocus,
			);
		},
		onSuccess: (added) => {
			if (!added) return;
			opener.current = null;
			reset("");
			setOpen(false);
			onAdded();
			for (const note of addedDomainNotes(added)) showLastingProblem(note, { warning: true });
		},
		onError: (error) => {
			// The dialog was closed while the add ran, so nobody would see it there. It may name MX records to put back.
			if (!isOpen.current) showLastingProblem(`${normalized} was not added. ${error.message}`);
		},
	});

	function stopCheck() {
		checkRevision.current += 1;
		setChecking(false);
		setCheckError(null);
	}

	function reset(name: string) {
		stopCheck();
		setHostname(name);
		setCheck(null);
		setSkipDns(false);
		setSendingProvider("cloudflare");
		setReceivingProvider("cloudflare");
	}

	async function inspect(name: string) {
		const revision = ++checkRevision.current;
		setChecking(true);
		setCheckError(null);
		const result = await checkDomain(name).catch(() => ({ ok: false, domain: undefined, error: undefined }));
		if (revision !== checkRevision.current) return;
		setChecking(false);
		setCheck(result.ok && result.domain ? result.domain : null);
		if (!result.ok || !result.domain) setCheckError(result.error ?? "Domain check failed");
	}

	return {
		open,
		hostname,
		check,
		checking,
		checkError,
		sendingProvider,
		setSendingProvider,
		receivingProvider,
		setReceivingProvider,
		skipDns,
		pending: create.isPending,
		error: create.error,
		/** The person was asked about the MX records and said no. */
		declined: create.data === false,
		submit: () => create.mutate(),
		setOpen: (next: boolean) => {
			setOpen(next);
			// A name that came from the list is not left behind for the next "New domain".
			if (!next && opener.current && !create.isPending) {
				reset("");
				create.reset();
			}
		},
		/** Gives the focus back to the row it was opened from; false leaves it to the dialog's own button. */
		returnFocus: (): boolean => {
			const from = opener.current;
			opener.current = null;
			if (!from?.isConnected) return false;
			from.focus();
			return true;
		},
		openFor: (name: string, from: HTMLElement) => {
			setOpen(true);
			if (create.isPending) return;
			opener.current = from;
			create.reset();
			reset(name);
			void inspect(name.toLowerCase());
		},
		changeHostname: (name: string) => {
			setHostname(name);
			if (check?.hostname !== name.toLowerCase().trim()) setCheck(null);
		},
		checkHostname: () => {
			if (skipDns || normalized.length < 3 || check?.hostname === normalized) return;
			void inspect(normalized);
		},
		changeSkipDns: (skip: boolean) => {
			stopCheck();
			setSkipDns(skip);
			create.reset();
		},
	};
}

export type AddDomainState = ReturnType<typeof useAddDomain>;
