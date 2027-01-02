import { useRef } from "react";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import type { Domain } from "./types";

type Props = {
	item: Domain;
	busy: boolean;
	describedBy?: string;
	onChange: (enabled: boolean, returnFocus: () => void) => void;
};

/** Switches one domain on or off. It stays focusable while it works, so the keyboard keeps its place. */
export function DomainSwitch({ item, busy, describedBy, onChange }: Props) {
	const ref = useRef<HTMLButtonElement>(null);
	return (
		<Switch
			ref={ref}
			checked={!item.disabledAt}
			onCheckedChange={(enabled) => onChange(enabled, () => ref.current?.focus())}
			aria-label={`Send and receive mail for ${item.hostname}`}
			aria-describedby={describedBy}
			aria-busy={busy}
			className={cn("absolute end-16 top-[1.375rem]", busy && "opacity-60")}
		/>
	);
}
