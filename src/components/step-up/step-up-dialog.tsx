"use client";

import * as DialogPrimitive from "@radix-ui/react-dialog";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { passkeysSupported } from "@/lib/auth/passkey-client-utils";
import { settleStepUp, type PendingStepUp } from "@/lib/auth/step-up-client";
import type { StepUpMethod } from "@/lib/auth/step-up-utils";
import { firstMethod, proveWithCode, proveWithPasskey, proveWithPassword } from "./step-up-dialog-utils";

const SWITCH_LABELS: Record<StepUpMethod, string> = {
	password: "Use your password instead",
	totp: "Use an authenticator code instead",
	passkey: "Use a passkey instead",
};

/** Lazy-loaded by `StepUpDialogHost` the first time a change needs a proof. */
export default function StepUpDialog({ pending }: { pending: PendingStepUp }) {
	const { challenge } = pending;
	const [canUsePasskey] = useState(passkeysSupported);
	const offered = challenge.methods.filter((method) => method !== "passkey" || canUsePasskey);
	const [chosen, setMethod] = useState<StepUpMethod | null>(null);
	// A second-factor request can narrow the dialog while it is open, dropping a way it offered before.
	const method = chosen && offered.includes(chosen) ? chosen : firstMethod(challenge, canUsePasskey);
	const [value, setValue] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const inputId = useId();

	function choose(next: StepUpMethod) {
		setMethod(next);
		setValue("");
		setError(null);
	}

	async function submit(event: React.FormEvent) {
		event.preventDefault();
		if (!method || busy) return;
		setBusy(true);
		setError(null);
		try {
			if (method === "passkey") {
				if (!(await proveWithPasskey())) return;
			} else if (method === "totp") await proveWithCode(value);
			else await proveWithPassword(value);
			settleStepUp(pending.id, true);
		} catch (err) {
			setError(err instanceof Error ? err.message : "Could not confirm it is you");
		} finally {
			setBusy(false);
		}
	}

	return (
		<DialogPrimitive.Root
			open
			onOpenChange={(open) => {
				if (!open) settleStepUp(pending.id, false);
			}}
		>
			<DialogPrimitive.Portal>
				<DialogPrimitive.Overlay className="dialog-overlay fixed inset-0 z-[120] bg-black/35" />
				<DialogPrimitive.Content
					data-step-up-dialog
					className="dialog-content ui-dialog fixed left-1/2 top-1/2 z-[120] max-h-[calc(100vh-4rem)] w-[min(400px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl border border-neutral-200 bg-white p-6 shadow-lg"
				>
					<form onSubmit={submit} className="space-y-4">
						<div className="space-y-1.5">
							<DialogPrimitive.Title className="ui-dialog-title text-lg font-semibold tracking-tight text-neutral-900">
								Confirm it&apos;s you
							</DialogPrimitive.Title>
							<DialogPrimitive.Description className="text-sm text-neutral-600">
								{challenge.secondFactor
									? "Your account uses two-step sign-in, so confirm with your authenticator app or a passkey."
									: "This change needs a fresh check. You will not be asked again for 10 minutes."}
							</DialogPrimitive.Description>
						</div>
						{method === "password" || method === "totp" ? (
							<div className="space-y-1.5">
								<label htmlFor={inputId} className="text-sm font-medium text-neutral-800">
									{method === "password" ? "Password" : "Code from your authenticator app"}
								</label>
								<Input
									key={method}
									id={inputId}
									type={method === "password" ? "password" : "text"}
									autoComplete={method === "password" ? "current-password" : "one-time-code"}
									inputMode={method === "totp" ? "numeric" : undefined}
									autoFocus
									required
									value={value}
									onChange={(event) => setValue(event.target.value)}
								/>
							</div>
						) : method === "passkey" ? (
							<p className="text-sm text-neutral-600">
								Use a passkey saved on this device, your phone or a security key.
							</p>
						) : (
							<p className="text-sm text-neutral-600">
								This browser cannot use your passkeys. Open this page in a browser that has one.
							</p>
						)}
						{error && (
							<p role="alert" className="text-sm text-red-600">
								{error}
							</p>
						)}
						{offered.length > 1 && (
							<div className="flex flex-col items-start gap-1">
								{offered
									.filter((other) => other !== method)
									.map((other) => (
										<button
											key={other}
											type="button"
											className="text-xs font-medium text-blue-600 hover:underline [@media(pointer:coarse)]:min-h-11"
											onClick={() => choose(other)}
										>
											{SWITCH_LABELS[other]}
										</button>
									))}
							</div>
						)}
						<div className="flex justify-end gap-2">
							<Button type="button" variant="outline" onClick={() => settleStepUp(pending.id, false)}>
								Cancel
							</Button>
							<Button type="submit" disabled={!method || busy}>
								{busy ? "Checking..." : method === "passkey" ? "Use a passkey" : "Confirm"}
							</Button>
						</div>
					</form>
				</DialogPrimitive.Content>
			</DialogPrimitive.Portal>
		</DialogPrimitive.Root>
	);
}
