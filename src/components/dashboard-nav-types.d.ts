export type CustomFolder = {
	id: string;
	name: string;
	color: string;
	/** Whether someone picked the colour; the collapsed rail shows only a picked colour. */
	colorIsCustom?: boolean;
};

export type DashboardNavSectionProps = {
	/** The glass design's rail. */
	glass: boolean;
	/** The collapsed icon rail. */
	minimal: boolean;
	accountViews: ReturnType<typeof import("./use-account-views").useAccountViews>;
};
