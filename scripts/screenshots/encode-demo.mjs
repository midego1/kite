import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import sharp from "sharp";

// Turns recorded frames (test-results/<recording>, see screencast.ts) into the README's films, all in
// docs/assets/readme. `encode-demo.mjs tour` writes tour.mp4 (H.264) from `npm run demo:record`; `encode-demo.mjs clips`
// writes, from `npm run demo:clips`, an animated clip-<name>-<theme>.webp and its last frame as
// clip-<name>-<theme>-still.webp for readers who ask for less motion. The clips are animated WebP because a README on
// GitHub plays an image from the repository but no video file from it. Needs ffmpeg 5 or newer with libx264 and
// libwebp; FFMPEG_PATH points at another binary, for example the one of the ffmpeg-static package.
const OUT_DIR = "docs/assets/readme";
const FFMPEG = process.env.FFMPEG_PATH ?? "ffmpeg";
const CLIP_FPS = Number(process.env.DEMO_CLIP_FPS ?? 20);
const CLIP_WIDTH = Number(process.env.DEMO_CLIP_WIDTH ?? 1600);
const CLIP_QUALITY = Number(process.env.DEMO_CLIP_QUALITY ?? 78);
const MAX_CLIP_BYTES = 3 * 1024 * 1024;
const MAX_MP4_BYTES = 10 * 1024 * 1024;
/** The last frame stays on screen this long before the film ends, however long the recording waited there. */
const HOLD_END_SECONDS = 2;

/** A pixel this much lighter or darker (of 255) counts as changed, and this share of the picture may be. */
const PIXEL_CHANGE = 40;
const MAX_CHANGED = 0.0004;

async function changedShare(a, b) {
	const [first, second] = await Promise.all([a, b].map((file) => sharp(file).greyscale().raw().toBuffer()));
	let changed = 0;
	for (let i = 0; i < first.length; i++) if (Math.abs(first[i] - second[i]) > PIXEL_CHANGE) changed++;
	return changed / first.length;
}

/**
 * Refuses a recording that shows something half loaded. While the director holds a shot (an email or a preview that
 * just opened) nothing may change, so an empty reader, a late body or a font that is replaced shows up as a change.
 */
async function checkStills(name, dir, frames, stills) {
	for (const { label, from, to } of stills) {
		const before = frames.findLastIndex(({ at }) => at <= from);
		const held = frames.slice(Math.max(0, before)).filter(({ at }) => at < to);
		const last = path.join(dir, held.at(-1).file);
		for (const { file, at } of held.slice(0, -1)) {
			const changed = await changedShare(path.join(dir, file), last);
			if (changed <= MAX_CHANGED) continue;
			const when = Math.max(0, at - from).toFixed(2);
			console.error(
				`${name}: "${label}" still changed ${when} s after it opened (${(changed * 100).toFixed(2)}%, ${file}).`,
			);
			process.exit(1);
		}
	}
	console.log(`${name}: ${stills.length} opened emails and previews are complete from their first frame`);
}

/** Writes the recording's concat list and returns it with the last frame, printing the film's timeline. */
async function readRecording(name) {
	const dir = `test-results/${name}`;
	const recorded = JSON.parse(readFileSync(path.join(dir, "manifest.json"), "utf8"));
	const { cuts, marks = [], stills = [], endedAt } = recorded;
	const frames = recorded.frames.filter(({ at }) => at < endedAt);
	if (!frames.length) throw new Error(`No frames were recorded in ${dir}; record them first.`);

	await checkStills(name, dir, frames, stills);

	/** How long [from, to) lasts in the film: cut stretches are left out, slowed ones play at their real pace. */
	const onCamera = (from, to) => {
		let seconds = Math.max(0, to - from);
		for (const cut of cuts) {
			const overlap = Math.max(0, Math.min(to, cut.to) - Math.max(from, cut.from));
			seconds -= cut.speed ? overlap * (1 - 1 / cut.speed) : overlap;
		}
		return seconds;
	};

	// The concat demuxer plays each frame for its duration: until the next frame was painted, minus any cut.
	const shown = [];
	frames.forEach((frame, index) => {
		const until = index + 1 < frames.length ? frames[index + 1].at : endedAt;
		const duration = onCamera(frame.at, until);
		if (duration >= 0.001) shown.push({ file: frame.file, duration });
	});
	shown.at(-1).duration = HOLD_END_SECONDS;
	const lines = shown.map(({ file, duration }) => `file '${file}'\nduration ${duration.toFixed(4)}`);
	// The demuxer ignores the last entry's duration unless the file is listed once more; -t then ends the film on time.
	const last = shown.at(-1).file;
	const list = path.join(dir, "frames.ffconcat");
	writeFileSync(list, `ffconcat version 1.0\n${lines.join("\n")}\nfile '${last}'\n`);

	const total = shown.reduce((sum, { duration }) => sum + duration, 0);
	console.log(`${name}: ${frames.length} frames, ${total.toFixed(1)} s on camera`);
	for (const { label, at } of marks) console.log(`  ${onCamera(frames[0].at, at).toFixed(1).padStart(5)} s  ${label}`);
	return { list, last: path.join(dir, last), total: total.toFixed(3) };
}

function ffmpeg(args) {
	const result = spawnSync(FFMPEG, ["-y", "-loglevel", "error", ...args], { stdio: "inherit" });
	if (result.status !== 0) {
		console.error("ffmpeg failed; is it installed (or FFMPEG_PATH set)?");
		process.exit(1);
	}
}

function report(file, limit) {
	const bytes = statSync(file).size;
	console.log(`${file}: ${(bytes / 1024 / 1024).toFixed(2)} MB`);
	if (bytes > limit) {
		console.error(`${file} is over ${limit / 1024 / 1024} MB; shorten the recording or lower the quality.`);
		process.exit(1);
	}
}

async function encodeTour() {
	const { list, total } = await readRecording("demo-tour");
	const mp4 = `${OUT_DIR}/tour.mp4`;
	ffmpeg([
		...["-f", "concat", "-safe", "0", "-i", list, "-t", total, "-vf", "fps=30,scale=out_range=tv,format=yuv420p"],
		...["-c:v", "libx264", "-preset", "slow", "-crf", "21", "-tune", "animation"],
		...["-map_metadata", "-1", "-movflags", "+faststart", "-an", mp4],
	]);
	report(mp4, MAX_MP4_BYTES);
}

/** Every recorded clip, or only the named ones: `encode-demo.mjs clips clip-tabs-dark`. */
async function encodeClips(only) {
	const recordings = readdirSync("test-results").filter(
		(name) =>
			name.startsWith("clip-") &&
			existsSync(`test-results/${name}/manifest.json`) &&
			(!only.length || only.includes(name)),
	);
	if (!recordings.length) throw new Error("No clips were recorded; run `npm run demo:clips`.");
	const scale = `scale=${CLIP_WIDTH}:-2:flags=lanczos`;
	for (const name of recordings) {
		const { list, last, total } = await readRecording(name);
		const webp = ["-quality", String(CLIP_QUALITY), "-compression_level", "6", "-map_metadata", "-1"];
		const clip = `${OUT_DIR}/${name}.webp`;
		ffmpeg([
			...["-f", "concat", "-safe", "0", "-i", list, "-t", total, "-vf", `fps=${CLIP_FPS},${scale}`],
			...["-c:v", "libwebp_anim", "-lossless", "0", ...webp, "-loop", "0", "-an", clip],
		]);
		report(clip, MAX_CLIP_BYTES);
		const still = `${OUT_DIR}/${name}-still.webp`;
		ffmpeg(["-i", last, "-vf", scale, "-c:v", "libwebp", ...webp, "-frames:v", "1", still]);
		report(still, MAX_CLIP_BYTES);
	}
}

const targets = { tour: encodeTour, clips: encodeClips };
const target = targets[process.argv[2]];
if (!target) {
	console.error("Usage: node scripts/screenshots/encode-demo.mjs <tour|clips> [clip-<name>-<theme> ...]");
	process.exit(1);
}
await target(process.argv.slice(3));
