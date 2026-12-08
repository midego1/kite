"use client";

import { useEffect, useRef } from "react";
import { mountPixelSky } from "./pixel-sky-runtime";
import type { PixelSkyLayout } from "./pixel-sky-types";

/**
 * The pixel clouds and kite over whatever gradient lies behind. It fills its positioned parent without taking part in
 * layout, takes no pointer events and says nothing to assistive technology. `animate` false draws one still frame.
 * `railWidth` is the app's rail as it is on screen, which no cloud lies behind; `column` places the kite: beside a
 * `page` layout's centred content, or in a column of that width at the end edge of `sky`.
 */
export function PixelSkyCanvas({
	animate,
	layout,
	railWidth,
	column,
}: {
	animate: boolean;
	layout: PixelSkyLayout;
	railWidth?: number;
	column?: number;
}) {
	const canvas = useRef<HTMLCanvasElement>(null);
	const sky = useRef<ReturnType<typeof mountPixelSky>>(null);

	useEffect(() => {
		sky.current = canvas.current ? mountPixelSky(canvas.current, layout) : null;
		return () => sky.current?.destroy();
	}, [layout]);

	useEffect(() => {
		sky.current?.setRail(railWidth);
	}, [railWidth, layout]);

	useEffect(() => {
		sky.current?.setColumn(column);
	}, [column, layout]);

	useEffect(() => {
		sky.current?.animate(animate);
	}, [animate, layout]);

	return <canvas ref={canvas} className="pixel-sky" aria-hidden="true" />;
}
