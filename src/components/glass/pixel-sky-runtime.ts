// Keeps a canvas painted with the pixel sky. The canvas holds one pixel per cell and CSS scales it up, with each cell a
// whole number of device pixels so the squares stay sharp. Its timer sleeps until the drift takes its next position, it
// redraws only when a cell would change, and not at all while the tab is hidden or the canvas is off screen.

import {
	attributesChanged,
	buildPixelSky,
	paintPixelSky,
	PIXEL_CELL,
	pixelSkyPose,
	pixelSkyPoseKey,
} from "./pixel-sky-utils";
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
	let due = 0;
	let queued = 0;
	let cell = PIXEL_CELL;
	let railWidth: number | undefined;
	let column: number | undefined;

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

	const build = (cols: number, rows: number) => {
		scene = buildPixelSky({ cols, rows, cell, layout, railWidth, column, previous: scene });
		drawn = "";
		draw();
	};

	const resize = () => {
		const { clientWidth: width, clientHeight: height } = host;
		if (!width || !height) return;
		const ratio = window.devicePixelRatio || 1;
		cell = Math.max(1, Math.round(PIXEL_CELL * ratio)) / ratio;
		const cols = Math.ceil(width / cell);
		const rows = Math.ceil(height / cell);
		canvas.style.width = `${cols * cell}px`;
		canvas.style.height = `${rows * cell}px`;
		if (scene?.cols === cols && scene.rows === rows) return;
		canvas.width = cols;
		canvas.height = rows;
		image = context.createImageData(cols, rows);
		build(cols, rows);
	};
	// A window or a rail being dragged reports many sizes; one rebuild per frame is all that can be seen.
	const queueResize = () => {
		queued ||= window.requestAnimationFrame(() => {
			queued = 0;
			resize();
		});
	};

	/** Until the drift's next position, and a few milliseconds past it so the step has surely come. */
	const wait = () => {
		const steps = scene?.steps ?? 1;
		return ((Math.floor(seconds * steps) + 1) / steps - seconds) * 1000 + 4;
	};
	const sleep = () => {
		ticked = performance.now();
		due = wait();
		timer = window.setTimeout(tick, due);
	};
	const tick = () => {
		// A late timer must not make the clouds jump.
		seconds += Math.min(performance.now() - ticked, due + 250) / 1000;
		draw();
		sleep();
	};
	const schedule = () => {
		const run = wanted && visible && document.visibilityState !== "hidden";
		if (run && timer === undefined) sleep();
		else if (!run && timer !== undefined) {
			window.clearTimeout(timer);
			timer = undefined;
		}
	};

	readColors();
	resize();

	const sizes = new ResizeObserver(queueResize);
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
	const theme = new MutationObserver((records) => {
		// An attribute written with the value it had is reported too (every navigation does that), and changes no
		// colour: reading the colours then would make the browser restyle the page in the middle of opening a message.
		if (!attributesChanged(records, (name) => document.documentElement.getAttribute(name))) return;
		readColors();
		drawn = "";
		draw();
	});
	theme.observe(document.documentElement, {
		attributes: true,
		attributeFilter: ["class", "data-design"],
		attributeOldValue: true,
	});
	document.addEventListener("visibilitychange", schedule);

	return {
		/** The rail's width changed: the clouds give way to it. */
		setRail(width: number | undefined) {
			if (width === railWidth) return;
			railWidth = width;
			if (scene) build(scene.cols, scene.rows);
		},
		/** The column the kite is placed by changed. */
		setColumn(width: number | undefined) {
			if (width === column) return;
			column = width;
			if (scene) build(scene.cols, scene.rows);
		},
		animate(on: boolean) {
			wanted = on;
			schedule();
		},
		destroy() {
			wanted = false;
			schedule();
			sizes.disconnect();
			window.cancelAnimationFrame(queued);
			density.removeEventListener("change", onDensity);
			onScreen.disconnect();
			theme.disconnect();
			document.removeEventListener("visibilitychange", schedule);
		},
	};
}
