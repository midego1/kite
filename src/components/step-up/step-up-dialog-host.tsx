"use client";

import { lazy, Suspense, useEffect, useState } from "react";
import { subscribeToStepUp, type PendingStepUp } from "@/lib/auth/step-up-client";

const StepUpDialog = lazy(() => import("./step-up-dialog"));

/**
 * The one "Confirm it's you" dialog every sensitive change goes through (see `src/lib/auth/step-up-client.ts`). Its
 * body is a separate chunk, loaded only when a change first asks for a proof.
 */
export function StepUpDialogHost() {
	const [pending, setPending] = useState<PendingStepUp | null>(null);
	useEffect(() => subscribeToStepUp(setPending), []);
	if (!pending) return null;
	return (
		<Suspense fallback={null}>
			<StepUpDialog key={pending.id} pending={pending} />
		</Suspense>
	);
}
