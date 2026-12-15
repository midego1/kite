import { msg } from "@/lib/i18n/translator";
import type { ClientModuleData } from "../module-types";

const KEYWORDS = ["drive", "files", "folders", "documents", "upload", "storage", "share"];

/** The slice of the Drive manifest that client code reads, so client bundles never carry the rest of it. */
export const driveClientData: ClientModuleData = {
	id: "drive",
	name: "Drive",
	nav: [
		{
			id: "drive.mailbox-selector",
			label: msg("Drive"),
			href: "/drive",
			icon: "HardDrive",
			placement: "mailbox-selector",
			order: 30,
			pinned: true,
		},
		{
			id: "drive.files",
			label: msg("Drive"),
			href: "/drive",
			icon: "HardDrive",
			placement: "sidebar",
			keywords: KEYWORDS,
			order: 30,
		},
		{
			id: "drive.settings",
			label: msg("Drive"),
			href: "/drive/settings",
			icon: "HardDrive",
			placement: "admin-nav",
			group: "Modules",
			keywords: ["drive", "files", "storage", "quota", "links", "trash", "retention"],
			order: 30,
		},
	],
	attachmentSlots: [
		{ id: "drive.save-attachment", slot: "attachment-menu", order: 30, label: msg("Save to Drive"), icon: "HardDrive" },
	],
	commands: [
		{
			id: "drive.open",
			moduleId: "drive",
			label: "Open Drive",
			description: "Show your files and folders",
			keywords: KEYWORDS,
			group: "Drive",
			target: { type: "route", href: "/drive" },
			effect: "navigate",
			shortcut: "g f",
		},
	],
};
