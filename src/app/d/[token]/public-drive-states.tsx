"use client";

import { useState, type FormEvent, type ReactNode } from "react";
import { Lock } from "lucide-react";
import { useBranding } from "@/components/branding-provider";
import { PublicGlassPage } from "@/components/glass/public-glass-page";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

/** The page frame: the install's name and icon, nothing about the owner or any account. */
export function PublicDriveFrame({ children, wide = false }: { children: ReactNode; wide?: boolean }) {
	const branding = useBranding();
	return (
		<PublicGlassPage className="flex flex-col gap-glass-gap p-glass-gap" column={wide ? 1024 : undefined}>
			<header
				data-glass-sheet="middle"
				className={`mx-auto flex h-14 w-full shrink-0 items-center gap-2 px-4 ${wide ? "max-w-5xl" : "max-w-md"}`}
			>
				{/* eslint-disable-next-line @next/next/no-img-element -- the branding icon route is same-origin and tiny */}
				<img src={branding.iconUrl} alt="" width={28} height={28} className="size-7 rounded-md" />
				<span className="truncate text-base font-bold">{branding.appName}</span>
			</header>
			<main
				data-glass-sheet="near"
				className={`mx-auto flex w-full flex-col p-4 md:p-6 ${wide ? "max-w-5xl" : "max-w-md"}`}
			>
				{children}
			</main>
		</PublicGlassPage>
	);
}

function Notice({ title, text }: { title: string; text: string }) {
	return (
		<PublicDriveFrame>
			<div className="p-4 text-center">
				<h1 className="text-lg font-bold tracking-tight">{title}</h1>
				<p className="mt-1.5 text-sm text-glass-ink-2">{text}</p>
			</div>
		</PublicDriveFrame>
	);
}

export function PublicDriveExpired() {
	return <Notice title="This link has expired" text="Ask the person who shared it with you for a new link." />;
}

export function PublicDriveMissing() {
	return <Notice title="This link is not available" text="It may have been removed or turned off." />;
}

export function PublicDriveError({ message }: { message: string }) {
	return <Notice title="Something went wrong" text={message} />;
}

/** Asks for the link password; the server sets an unlock cookie for this link on success. */
export function PublicDrivePassword({ token, onUnlocked }: { token: string; onUnlocked: () => void }) {
	const [password, setPassword] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	async function submit(event: FormEvent) {
		event.preventDefault();
		if (!password) return;
		setBusy(true);
		setError(null);
		try {
			const response = await fetch(`/api/public/drive/${encodeURIComponent(token)}/unlock`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ password }),
			});
			if (response.ok) return onUnlocked();
			if (response.status === 401) setError("That password is not right.");
			else if (response.status === 429) setError("Too many attempts. Try again in a minute.");
			else setError("This link is not available.");
		} catch {
			setError("Could not reach the server.");
		} finally {
			setBusy(false);
		}
	}

	return (
		<PublicDriveFrame>
			<form onSubmit={(event) => void submit(event)} className="space-y-4 p-2">
				<div className="flex items-center gap-2">
					<Lock size={18} className="shrink-0 text-glass-ink-2" />
					<h1 className="text-lg font-bold tracking-tight">This link needs a password</h1>
				</div>
				<label className="block space-y-1 text-sm">
					<span className="font-medium">Password</span>
					<Input
						type="password"
						autoComplete="off"
						value={password}
						onChange={(event) => setPassword(event.target.value)}
						autoFocus
					/>
				</label>
				{error && (
					<p role="alert" className="text-sm text-glass-warn">
						{error}
					</p>
				)}
				<Button type="submit" disabled={busy || !password} className="glass-btn w-full" data-variant="primary">
					{busy ? "Checking…" : "Open"}
				</Button>
			</form>
		</PublicDriveFrame>
	);
}
