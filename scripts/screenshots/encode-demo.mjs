import { spawnSync } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

// Turns the frames `npm run demo:record` captured (test-results/demo-light and -dark, see screencast.ts) into the
// README's tour: tour.mp4 (the whole light recording, H.264) and tour-preview-light.webp / -dark.webp (animated,
// made of the moments the script marked with `clip()`), all in docs/assets/readme. Needs ffmpeg 5 or newer with
// libx264 and libwebp; FFMPEG_PATH points at another binary, for example the one of the ffmpeg-static package.
const OUT_DIR = "docs/assets/readme";
const FFMPEG = process.env.FFMPEG_PATH ?? "ffmpeg";
const PREVIEW_WIDTH = Number(process.env.DEMO_PREVIEW_WIDTH ?? 1100);
const PREVIEW_FPS = Number(process.env.DEMO_PREVIEW_FPS ?? 12);
const PREVIEW_QUALITY = Number(process.env.DEMO_PREVIEW_QUALITY ?? 72);
const MAX_PREVIEW_BYTES = 5 * 1024 * 1024;
const MAX_MP4_BYTES = 10 * 1024 * 1024;
/** The last frame stays on screen this long before the film ends. */
const HOLD_END_SECONDS = 1.2;

/** Writes the recording's concat list, and returns it with the moments to keep, in seconds of film. */
function readRecording(theme) {
	const dir = `test-results/demo-${theme}`;
	const { frames, cuts, marks = [], clips = [], endedAt } = JSON.parse(readFileSync(path.join(dir, "manifest.json"), "utf8"));
	if (!frames.length) throw new Error(`No frames were recorded in ${dir}; run \`npm run demo:record\`.`);

	/** How much of [from, to) is on camera, with the cut stretches taken out. */
	const onCamera = (from, to) => {
		let seconds = Math.max(0, to - from);
		for (const cut of cuts) seconds -= Math.max(0, Math.min(to, cut.to) - Math.max(from, cut.from));
		return seconds;
	};

	// The concat demuxer plays each frame for its duration: until the next frame was painted, minus any cut.
	const lines = ["ffconcat version 1.0"];
	let total = 0;
	frames.forEach((frame, index) => {
		const until = index + 1 < frames.length ? frames[index + 1].at : endedAt;
		let duration = onCamera(frame.at, until);
		if (index === frames.length - 1) duration += HOLD_END_SECONDS;
		if (duration < 0.001) return;
		total += duration;
		lines.push(`file '${frame.file}'`, `duration ${duration.toFixed(4)}`);
	});
	// The demuxer ignores the last entry's duration unless the file is listed once more.
	lines.push(lines.at(-2));
	const list = path.join(dir, "frames.ffconcat");
	writeFileSync(list, `${lines.join("\n")}\n`);

	console.log(`${theme}: ${frames.length} frames, ${total.toFixed(1)} s on camera`);
	for (const { label, at } of marks) console.log(`  ${onCamera(frames[0].at, at).toFixed(1).padStart(5)} s  ${label}`);
	const moments = clips.map(({ from, to }) => [onCamera(frames[0].at, from), onCamera(frames[0].at, to)]);
	return { list, moments };
}

function ffmpeg(list, args) {
	const result = spawnSync(FFMPEG, ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list, ...args], {
		stdio: "inherit",
	});
	if (result.status !== 0) {
		console.error("ffmpeg failed; is it installed (or FFMPEG_PATH set)?");
		process.exit(1);
	}
}

function report(file, limit) {
	const bytes = statSync(file).size;
	console.log(`${file}: ${(bytes / 1024 / 1024).toFixed(2)} MB`);
	if (bytes > limit) {
		console.error(`${file} is over ${limit / 1024 / 1024} MB; shorten the recording or lower the preview settings.`);
		process.exit(1);
	}
}

for (const theme of ["light", "dark"]) {
	const { list, moments } = readRecording(theme);

	if (theme === "light") {
		const mp4 = `${OUT_DIR}/tour.mp4`;
		ffmpeg(list, [
			...["-vf", "fps=30,format=yuv420p"],
			...["-c:v", "libx264", "-preset", "slow", "-crf", "21", "-tune", "animation"],
			...["-movflags", "+faststart", "-an", mp4],
		]);
		report(mp4, MAX_MP4_BYTES);
	}

	const keep = moments.map(([from, to]) => `between(t,${from.toFixed(3)},${to.toFixed(3)})`).join("+");
	const preview = `${OUT_DIR}/tour-preview-${theme}.webp`;
	ffmpeg(list, [
		"-vf",
		`fps=${PREVIEW_FPS},select='${keep}',setpts=N/${PREVIEW_FPS}/TB,scale=${PREVIEW_WIDTH}:-2:flags=lanczos`,
		...["-c:v", "libwebp_anim", "-lossless", "0", "-quality", String(PREVIEW_QUALITY), "-compression_level", "4"],
		...["-loop", "0", "-an", preview],
	]);
	report(preview, MAX_PREVIEW_BYTES);
}
