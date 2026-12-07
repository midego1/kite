// Colour arithmetic for contrast tests over design tokens: parses the CSS forms the tokens use (hex, `rgb()`,
// `oklch()`), composites translucent layers the way a browser does (in gamma-encoded sRGB) and gives WCAG ratios.

const clamp = (value) => Math.min(1, Math.max(0, value));
const encode = (v) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
const decode = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);

/** OKLCH to gamma-encoded sRGB (Björn Ottosson's matrices), clipped to the gamut. */
function oklchToRgb(l, c, h) {
	const a = c * Math.cos((h * Math.PI) / 180);
	const b = c * Math.sin((h * Math.PI) / 180);
	const lms = [
		l + 0.3963377774 * a + 0.2158037573 * b,
		l - 0.1055613458 * a - 0.0638541728 * b,
		l - 0.0894841775 * a - 1.291485548 * b,
	].map((v) => v ** 3);
	return [
		4.0767416621 * lms[0] - 3.3077115913 * lms[1] + 0.2309699292 * lms[2],
		-1.2684380046 * lms[0] + 2.6097574011 * lms[1] - 0.3413193965 * lms[2],
		-0.0041960863 * lms[0] - 0.7034186147 * lms[1] + 1.707614701 * lms[2],
	].map((v) => clamp(encode(clamp(v))));
}

/** `{ rgb: [r, g, b], alpha }` with channels from 0 to 1. */
export function parseColor(source) {
	const text = source.trim();
	const hex = text.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
	if (hex) {
		const digits = hex[1].length === 3 ? [...hex[1]].map((d) => d + d).join("") : hex[1];
		return { rgb: [0, 2, 4].map((i) => Number.parseInt(digits.slice(i, i + 2), 16) / 255), alpha: 1 };
	}
	const call = text.match(/^(rgb|oklch)\(\s*([^/)]+?)\s*(?:\/\s*([\d.]+))?\s*\)$/);
	if (!call) throw new Error(`Not a colour the tokens use: ${source}`);
	const parts = call[2].split(/\s+/).map(Number);
	if (parts.length !== 3 || parts.some(Number.isNaN)) throw new Error(`Cannot read: ${source}`);
	const rgb = call[1] === "rgb" ? parts.map((v) => v / 255) : oklchToRgb(...parts);
	return { rgb, alpha: call[3] === undefined ? 1 : Number(call[3]) };
}

/** `top` laid over an opaque `bottom`. */
export function over(top, bottom) {
	return { rgb: top.rgb.map((v, i) => v * top.alpha + bottom.rgb[i] * (1 - top.alpha)), alpha: 1 };
}

/** The CSS `saturate()` filter, which the sheets apply to what lies behind them. */
export function saturate(color, amount) {
	const [r, g, b] = color.rgb;
	const s = amount;
	return {
		rgb: [
			(0.213 + 0.787 * s) * r + (0.715 - 0.715 * s) * g + (0.072 - 0.072 * s) * b,
			(0.213 - 0.213 * s) * r + (0.715 + 0.285 * s) * g + (0.072 - 0.072 * s) * b,
			(0.213 - 0.213 * s) * r + (0.715 - 0.715 * s) * g + (0.072 + 0.928 * s) * b,
		].map(clamp),
		alpha: color.alpha,
	};
}

const luminance = ({ rgb }) => 0.2126 * decode(rgb[0]) + 0.7152 * decode(rgb[1]) + 0.0722 * decode(rgb[2]);

/** WCAG contrast of an opaque or translucent `ink` on an opaque `paper`. */
export function contrast(ink, paper) {
	const [lighter, darker] = [luminance(over(ink, paper)), luminance(paper)].sort((a, b) => b - a);
	return (lighter + 0.05) / (darker + 0.05);
}
