import { MailPlus } from "lucide-react";
import { AuthShell } from "@/components/auth/auth-shell";
import { AddedDomainNotice } from "@/components/domain-conflict-notices";
import { Button } from "@/components/ui/button";

/** Setup worked, and something about the domain has to be read before the sign-in page takes over. */
export function RegisterDone({ notes, next }: { notes: string[]; next: string }) {
	return (
		<AuthShell icon={MailPlus} title="Your account is ready">
			<div className="space-y-5">
				<AddedDomainNotice notes={notes} />
				<Button
					type="button"
					autoFocus
					className="h-10 w-full [@media(pointer:coarse)]:h-11"
					onClick={() => window.location.assign(next)}
				>
					Continue to sign in
				</Button>
			</div>
		</AuthShell>
	);
}
