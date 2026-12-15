"use client";

import { Info, ShieldAlert } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import {
	GlassBone,
	GlassButton,
	GlassCard,
	GlassEmptyState,
	GlassIcon,
	GlassIconButton,
	GlassKey,
	GlassListRow,
	GlassNotice,
	GlassSearchField,
	GlassSegmented,
	GlassSheet,
	GlassSwatch,
	GlassTag,
	GlassToolbar,
} from "@/components/glass/kit";
import { SkyBackdrop } from "@/components/glass/sky-backdrop";

/** Holds the glass design (and the chosen theme) on <html> while this page is open, whatever the app puts there. */
function useGlassPage(dark: boolean) {
	useEffect(() => {
		const root = document.documentElement;
		const wasDark = root.classList.contains("dark");
		const apply = () => {
			for (const name of ["data-design", "data-inbox"])
				if (root.getAttribute(name) !== "glass") root.setAttribute(name, "glass");
			if (root.classList.contains("dark") !== dark) root.classList.toggle("dark", dark);
		};
		apply();
		const observer = new MutationObserver(apply);
		observer.observe(root, { attributes: true, attributeFilter: ["data-design", "data-inbox", "class"] });
		return () => {
			observer.disconnect();
			root.removeAttribute("data-design");
			root.removeAttribute("data-inbox");
			root.classList.toggle("dark", wasDark);
		};
	}, [dark]);
}

function Part({ name, children }: { name: string; children: ReactNode }) {
	return (
		<section className="mb-6" data-kit-part={name}>
			<h2 className="mb-2 text-sm font-bold text-glass-ink-2">{name}</h2>
			<div className="flex flex-wrap items-center gap-2">{children}</div>
		</section>
	);
}

export function GlassKitPreview() {
	const [dark, setDark] = useState(false);
	const [query, setQuery] = useState("");
	const [view, setView] = useState<"list" | "lanes">("list");
	const [open, setOpen] = useState(0);
	useGlassPage(dark);

	return (
		<div className="h-dvh overflow-y-auto p-glass-gap text-glass-ink">
			<SkyBackdrop />
			<GlassSheet depth="near" as="section" className="relative mx-auto max-w-3xl rounded-glass-pane">
				<GlassToolbar divided>
					<h1 className="flex-1 ps-2 text-lg font-bold">Glass kit</h1>
					<GlassSegmented
						label="Theme"
						value={dark ? "dark" : "light"}
						options={[
							{ value: "light", label: "Light" },
							{ value: "dark", label: "Dark" },
						]}
						onChange={(theme) => setDark(theme === "dark")}
					/>
				</GlassToolbar>
				<div className="p-4">
					<Part name="GlassButton">
						<GlassButton variant="primary">Primary</GlassButton>
						<GlassButton>Default</GlassButton>
						<GlassButton variant="quiet">Quiet</GlassButton>
						<GlassButton disabled>Disabled</GlassButton>
					</Part>
					<Part name="GlassIconButton">
						<GlassIconButton label="Refresh">
							<GlassIcon name="refresh" />
						</GlassIconButton>
						<GlassIconButton label="Write" variant="primary">
							<GlassIcon name="pen" />
						</GlassIconButton>
					</Part>
					<Part name="GlassIcon">
						{(["inbox", "star", "clock", "send", "draft", "archive", "spam", "trash"] as const).map((name) => (
							<GlassIcon key={name} name={name} />
						))}
						{(["search", "menu", "list", "lanes", "reply", "forward", "clip", "alert"] as const).map((name) => (
							<GlassIcon key={name} name={name} />
						))}
						{(["close", "back", "up", "down", "refresh", "pen", "unread", "keys", "check"] as const).map((name) => (
							<GlassIcon key={name} name={name} />
						))}
					</Part>
					<Part name="GlassKey">
						<GlassKey>/</GlassKey>
						<GlassKey>Enter</GlassKey>
					</Part>
					<Part name="GlassSearchField">
						<GlassSearchField
							className="w-full"
							value={query}
							placeholder="Search"
							clearLabel="Clear search"
							shortcutKey="/"
							onChange={(event) => setQuery(event.target.value)}
							onClear={() => setQuery("")}
						/>
					</Part>
					<Part name="GlassSegmented">
						<GlassSegmented
							label="View"
							value={view}
							options={[
								{ value: "list", label: "List", icon: "list" },
								{ value: "lanes", label: "Side by side", icon: "lanes" },
							]}
							onChange={setView}
						/>
					</Part>
					<Part name="GlassSwatch and GlassTag">
						<GlassSwatch color="#b45309" />
						<GlassTag color="#0f766e" prefix="Mailbox:">
							support@example.test
						</GlassTag>
					</Part>
					<Part name="GlassListRow">
						<div className="w-full">
							{["A row that is open", "A row", "A ticked row"].map((title, index) => (
								<GlassListRow
									key={title}
									lead={<GlassSwatch color="#7c3aed" />}
									title={title}
									text="The second line, which is cut off when it does not fit the width of the row"
									meta="09:42"
									aside={<GlassTag color="#b45309">hello</GlassTag>}
									open={open === index}
									selected={index === 2}
									onClick={() => setOpen(index)}
									trailing={
										<GlassIconButton label="Star">
											<GlassIcon name="star" />
										</GlassIconButton>
									}
								/>
							))}
						</div>
					</Part>
					<Part name="GlassNotice">
						<div className="w-full">
							<GlassNotice icon={Info} term="Mailing list." actions={<GlassButton>Unsubscribe</GlassButton>}>
								A neutral notice with one sentence.
							</GlassNotice>
							<GlassNotice tone="caution" icon={ShieldAlert} term="Unverified sender.">
								A caution notice.
							</GlassNotice>
							<GlassNotice tone="warn" icon={ShieldAlert} term="This looks like phishing.">
								A warning notice.
							</GlassNotice>
						</div>
					</Part>
					<Part name="GlassCard">
						<GlassCard>
							<h2>A floating card</h2>
							<p>
								A short hint with a key: <GlassKey>J</GlassKey>
							</p>
						</GlassCard>
					</Part>
					<Part name="GlassEmptyState">
						<GlassEmptyState title="Nothing here" actions={<GlassButton>Do something</GlassButton>}>
							One sentence that says why, and what to do.
						</GlassEmptyState>
					</Part>
					<Part name="GlassBone">
						<div className="grid w-full gap-2" aria-hidden="true">
							<GlassBone className="w-3/5" />
							<GlassBone className="w-4/5" />
						</div>
					</Part>
					<Part name="GlassSheet depths">
						{(["far", "middle", "near", "clear", "float"] as const).map((depth) => (
							<GlassSheet key={depth} depth={depth} className="relative h-20 w-32 rounded-glass-pane p-2 text-sm">
								<span className={depth === "far" ? "text-white" : undefined}>{depth}</span>
							</GlassSheet>
						))}
					</Part>
				</div>
			</GlassSheet>
		</div>
	);
}
