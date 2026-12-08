import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "@playwright/test";
import sharp from "sharp";

const here = path.dirname(fileURLToPath(import.meta.url));
const output = path.resolve(here, "../../docs/assets/social-preview.png");
// The same card as a smaller file, served by the app for link previews of the home page (home-metadata-utils.ts).
const served = path.resolve(here, "../../public/social-preview.jpg");

await mkdir(path.dirname(output), { recursive: true });
const browser = await chromium.launch();
try {
	const page = await browser.newPage({ viewport: { width: 1280, height: 640 } });
	await page.goto(pathToFileURL(path.join(here, "social-preview.html")).href);
	// The card must be set in Fira Sans, not a fallback: load the weights it uses and check they arrived.
	await page.evaluate(() => Promise.all(["400", "500", "700"].map((weight) => document.fonts.load(`${weight} 36px "Fira Sans"`))));
	await page.evaluate(() => document.fonts.ready);
	const loaded = await page.evaluate(() => document.fonts.check('700 100px "Fira Sans"'));
	if (!loaded) throw new Error("Fira Sans did not load; the social preview would use a fallback font");
	await page.screenshot({ path: output, type: "png" });
} finally {
	await browser.close();
}
await sharp(output).jpeg({ quality: 86, mozjpeg: true }).toFile(served);
for (const file of [output, served]) console.log(`Wrote ${path.relative(process.cwd(), file)}`);
