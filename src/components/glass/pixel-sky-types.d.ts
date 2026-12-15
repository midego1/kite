export type PixelKiteColors = {
	/** Upper left, upper right, lower left, lower right. */
	panels: readonly [string, string, string, string];
	shade: readonly [string, string, string, string];
	spar: string;
	outline: string;
};

export type PixelSprite = {
	width: number;
	height: number;
	/** Row by row; null is empty. */
	cells: (string | null)[];
	bridle: readonly [number, number];
	tip: readonly [number, number];
};

export type Rgba = readonly [number, number, number, number];

/** The colours that follow the theme (`--cloud`, `--cloud-soft` and `--kite-line` in glass.css). */
export type PixelSkyColors = {
	cloud: Rgba;
	cloudSoft: Rgba;
	line: Rgba;
};

/**
 * `sky` is the full-screen sky behind the app's sheets: the kite towards the end edge on a string from the corner, and
 * no cloud behind the rail. `page` is the sky around a centred column (the sign-in pages): the kite flies beside the
 * column, or below it where there is no room beside. `scene` is a small window onto the sky with the kite in its middle.
 */
export type PixelSkyLayout = "sky" | "page" | "scene";

export type PixelCloudBand = {
	/** The middle of the band, as a share of the height. */
	center: number;
	top: number;
	/** Where the band started at the height its tile was made for. */
	tileTop: number;
	rows: number;
	/** Cells the band drifts per second. */
	speed: number;
	/** The density tile, `period` cells wide, 0 to 255. */
	density: Uint8Array;
};

export type PixelSkyScene = {
	cols: number;
	rows: number;
	period: number;
	/** The height the cloud tile was made for. */
	tileRows: number;
	bands: PixelCloudBand[];
	/** No cloud before this column, and all of it from `clearTo` on. */
	clearFrom: number;
	clearTo: number;
	/** False where there is no place for the kite: no kite, string or tail is drawn. */
	flies: boolean;
	kite: PixelSprite;
	/** The kite's top left cell at rest. */
	kiteX: number;
	kiteY: number;
	/** The end of the string. */
	handX: number;
	handY: number;
	tail: number;
	/** Positions taken per second. */
	steps: number;
};

export type PixelSkyPose = {
	offsets: number[];
	bobX: number;
	bobY: number;
	/** The step of the tail's wave. */
	wave: number;
};
