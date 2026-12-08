// Keeps a canvas painted with the pixel sky. The canvas holds one pixel per cell and CSS scales it up, with each cell a
// whole number of device pixels so the squares stay sharp. It redraws at most `PIXEL_FPS` times a second, only when a
// cell would change, and not at all while the tab is hidden or the canvas is off screen.

import { buildPixelSky, paintPixelSky, PIXEL_CELL, PIXEL_FPS, pixelSkyPose, pixelSkyPoseKey } from "./pixel-sky-utils";
import type { PixelSkyColors, PixelSkyLayout, PixelSkyScene, Rgba } from "./pixel-sky-types";

/** A still sky is drawn this far into the drift, where the clouds and the tail sit well. */
const STILL_SECONDS = 7;

export function mountPixelSky(canvas: HTMLCanvasElement, layout: PixelSkyLayout) {
	const host = canvas.parentElement;
	const context = canvas.getContext("2d");
	const probe = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
	if (!host || !context || !probe) return null;

	let scene: PixelSkyScene | null = null;
	let image: ImageData | null = null;
	let colors: PixelSkyColors | null = null;
	let seconds = STILL_SECONDS;
	let drawn = "";
	let wanted = false;
	let visible = true;
	let timer: number | undefined;
	let ticked = 0;

	/** Any CSS colour as the four bytes the buffer takes. */
	const rgba = (color: string): Rgba => {
		probe.clearRect(0, 0, 1, 1);
		probe.fillStyle = "transparent";
		probe.fillStyle = color;
		probe.fillRect(0, 0, 1, 1);
		const [r, g, b, a] = probe.getImageData(0, 0, 1, 1).data;
		return [r!, g!, b!, a!];
	};
	const readColors = () => {
		const style = getComputedStyle(canvas);
		const token = (name: string) => style.getPropertyValue(name).trim();
		colors = {
			cloud: rgba(token("--cloud")),
			cloudSoft: rgba(token("--cloud-soft")),
			line: rgba(`rgb(255 255 255 / ${token("--kite-line") || 0.7})`),
		};
	};

	const draw = () => {
		if (!scene || !image || !colors) return;
		const pose = pixelSkyPose(scene, seconds);
		const key = pixelSkyPoseKey(pose);
		if (key === drawn) return;
		drawn = key;
		paintPixelSky(scene, pose, colors, image.data);
		context.putImageData(image, 0, 0);
	};

	const resize = () => {
		const { clientWidth: width, clientHeight: height } = host;
		if (!width || !height) return;
		const ratio = window.devicePixelRatio || 1;
		const cell = Math.max(1, Math.round(PIXEL_CELL * ratio)) / ratio;
		const cols = Math.ceil(width / cell);
		const rows = Math.ceil(height / cell);
		canvas.style.width = `${cols * cell}px`;
		canvas.style.height = `${rows * cell}px`;
		if (scene?.cols === cols && scene.rows === rows) return;
		canvas.width = cols;
		canvas.height = rows;
		scene = buildPixelSky({ cols, rows, cell, layout });
		image = context.createImageData(cols, rows);
		drawn = "";
		draw();
	};

	const tick = () => {
		const now = performance.now();
		// A late timer must not make the clouds jump.
		seconds += Math.min(now - ticked, 250) / 1000;
		ticked = now;
		draw();
		timer = window.setTimeout(tick, 1000 / PIXEL_FPS);
	};
	const schedule = () => {
		const run = wanted && visible && document.visibilityState !== "hidden";
		if (run && timer === undefined) {
			ticked = performance.now();
			timer = window.setTimeout(tick, 1000 / PIXEL_FPS);
		} else if (!run && timer !== undefined) {
			window.clearTimeout(timer);
			timer = undefined;
		}
	};

	readColors();
	resize();

	const sizes = new ResizeObserver(resize);
	sizes.observe(host);
	// Moving to a screen of another density changes no size, only what a device pixel is.
	let density: MediaQueryList;
	const onDensity = () => {
		resize();
		watchDensity();
	};
	const watchDensity = () => {
		density = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
		density.addEventListener("change", onDensity, { once: true });
	};
	watchDensity();
	const onScreen = new IntersectionObserver((entries) => {
		visible = entries.at(-1)?.isIntersecting ?? true;
		schedule();
	});
	onScreen.observe(host);
	// The theme is a class on <html>.
	const theme = new MutationObserver(() => {
		readColors();
		drawn = "";
		draw();
	});
	theme.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-inbox"] });
	document.addEventListener("visibilitychange", schedule);

	return {
		animate(on: boolean) {
			wanted = on;
			schedule();
		},
		destroy() {
			wanted = false;
			schedule();
			sizes.disconnect();
			density.removeEventListener("change", onDensity);
			onScreen.disconnect();
			theme.disconnect();
			document.removeEventListener("visibilitychange", schedule);
		},
	};
}
