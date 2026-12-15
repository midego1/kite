import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "@playwright/test";
import { build } from "esbuild";
import sharp from "sharp";

const here = path.dirname(fileURLToPath(import.meta.url));
const output = path.resolve(here, "../../docs/assets/social-preview.png");
// The same card as a smaller file, served by the app for link previews of the home page (home-metadata-utils.ts).
const served = path.resolve(here, "../../public/social-preview.jpg");

// The app's own pixel sky, bundled for the card's page.
const sky = await build({
	stdin: {
		contents: `
			export { buildPixelSky, paintPixelSky, pixelSkyPose, PIXEL_CELL } from "./pixel-sky-utils";
			export { pixelKite } from "./pixel-kite-utils";
		`,
		resolveDir: path.resolve(here, "../../src/components/glass"),
		loader: "ts",
	},
	bundle: true,
	format: "iife",
	globalName: "pixelSky",
	write: false,
});

/** Paints the clouds and the kite, the kite small enough to fly whole in the room above the inbox picture. */
function paintSky() {
	const { buildPixelSky, paintPixelSky, pixelSkyPose, pixelKite, PIXEL_CELL } = window.pixelSky;
	const canvas = document.getElementById("sky");
	const { width: cols, height: rows } = canvas;
	const scene = buildPixelSky({ cols, rows, cell: PIXEL_CELL, layout: "page" });
	const kite = pixelKite(17);
	Object.assign(scene, { kite, kiteX: 212, kiteY: 3, tail: 13 });
	const context = canvas.getContext("2d");
	const image = context.createImageData(cols, rows);
	// The light theme's --cloud, --cloud-soft and --kite-line (src/app/glass.css).
	const colors = { cloud: [255, 255, 255, 209], cloudSoft: [255, 255, 255, 87], line: [255, 255, 255, 191] };
	paintPixelSky(scene, pixelSkyPose(scene, 7), colors, image.data);
	context.putImageData(image, 0, 0);
}

await mkdir(path.dirname(output), { recursive: true });
const browser = await chromium.launch();
try {
	const page = await browser.newPage({ viewport: { width: 1280, height: 640 } });
	await page.goto(pathToFileURL(path.join(here, "social-preview.html")).href);
	await page.addScriptTag({ content: sky.outputFiles[0].text });
	await page.evaluate(paintSky);
	// The card must be set in Fira Sans, not a fallback: load the weights it uses and check they arrived.
	await page.evaluate(() => Promise.all(["400", "500", "700"].map((weight) => document.fonts.load(`${weight} 36px "Fira Sans"`))));
	await page.evaluate(() => document.fonts.ready);
	const loaded = await page.evaluate(() => document.fonts.check('700 100px "Fira Sans"'));
	if (!loaded) throw new Error("Fira Sans did not load; the social preview would use a fallback font");
	await page.screenshot({ path: output, type: "png" });
} finally {
	await browser.close();
}
await sharp(output).jpeg({ quality: 82, mozjpeg: true }).toFile(served);
for (const file of [output, served]) console.log(`Wrote ${path.relative(process.cwd(), file)}`);
