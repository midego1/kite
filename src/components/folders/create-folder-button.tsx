"use client";

import { useState, type FormEvent } from "react";
import { Plus } from "lucide-react";
import { FolderMailboxField } from "@/components/all-mailboxes-folders";
import type { CustomFolder } from "@/components/dashboard-nav-types";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { FolderTarget } from "@/components/use-all-mailboxes-nav";
import { authFetch } from "@/lib/auth/client";
import { DEFAULT_FOLDER_COLOR, FOLDER_COLOR_OPTIONS } from "@/lib/folders/colors";
import type { FolderColor } from "@/lib/folders/types";
import { useT } from "@/lib/i18n/use-t";
import { ABOVE_SHEET } from "./folder-dialogs";

/** The "+" beside "Folders", and the dialog it opens. */
export function CreateFolderButton({
	target,
	onCreated,
}: {
	target: FolderTarget;
	onCreated: (folder: CustomFolder) => void;
}) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const [name, setName] = useState("");
	const [color, setColor] = useState<FolderColor>(DEFAULT_FOLDER_COLOR);
	// Only a swatch the person clicked is sent: the server stores a folder without a colour as "not picked".
	const [colorPicked, setColorPicked] = useState(false);
	const [adding, setAdding] = useState(false);

	// A swatch clicked and then abandoned is not a pick for the next folder.
	function resetColor() {
		setColor(DEFAULT_FOLDER_COLOR);
		setColorPicked(false);
	}

	async function createFolder(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (!target.mailboxId || !name.trim()) return;

		setAdding(true);
		try {
			const response = await authFetch("/api/folders", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ mailboxId: target.mailboxId, name, ...(colorPicked ? { color } : {}) }),
			});
			if (!response.ok) return;
			onCreated((await response.json()) as CustomFolder);
			setName("");
			resetColor();
			setOpen(false);
		} finally {
			setAdding(false);
		}
	}

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				setOpen(next);
				if (!next) resetColor();
			}}
		>
			<DialogTrigger asChild>
				<button
					type="button"
					className="flex h-7 w-7 items-center justify-center rounded-lg text-neutral-500 hover:bg-blue-50 hover:text-blue-700"
					aria-label={t("Create folder")}
				>
					<Plus className="h-4 w-4" />
				</button>
			</DialogTrigger>
			<DialogContent overlayClassName={ABOVE_SHEET} className={ABOVE_SHEET}>
				<DialogHeader>
					<DialogTitle>{t("Create folder")}</DialogTitle>
					<DialogDescription>{target.description}</DialogDescription>
				</DialogHeader>
				<form onSubmit={createFolder} className="space-y-4">
					<FolderMailboxField target={target} />
					<div className="space-y-2">
						<Label htmlFor="folderName">{t("Folder name")}</Label>
						<Input
							id="folderName"
							value={name}
							onChange={(event) => setName(event.target.value)}
							placeholder={t("Receipts")}
							autoFocus
						/>
					</div>
					<div className="space-y-2">
						<Label>{t("Color")}</Label>
						<div className="flex flex-wrap gap-2" role="radiogroup" aria-label={t("Folder color")}>
							{FOLDER_COLOR_OPTIONS.map((option) => (
								<button
									key={option.value}
									type="button"
									role="radio"
									aria-checked={color === option.value}
									aria-label={option.label}
									title={option.label}
									onClick={() => {
										setColor(option.value);
										setColorPicked(true);
									}}
									className={`h-8 w-8 rounded-full border-2 transition-transform hover:scale-110 ${
										color === option.value
											? "border-neutral-900 ring-2 ring-neutral-300 ring-offset-2"
											: "border-transparent"
									}`}
									style={{ backgroundColor: option.value }}
								/>
							))}
						</div>
					</div>
					<Button type="submit" disabled={adding || !name.trim()}>
						{adding ? t("Creating...") : t("Create folder")}
					</Button>
				</form>
			</DialogContent>
		</Dialog>
	);
}
