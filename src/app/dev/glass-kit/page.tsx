import { notFound } from "next/navigation";

/**
 * Every part of the glass kit in light and dark, for development. The import is inside the branch a production build
 * removes, so neither the preview nor its chunk ships; there the address answers 404.
 */
export default async function GlassKitPage() {
	if (process.env.NODE_ENV !== "production") {
		const { GlassKitPreview } = await import("./preview");
		return <GlassKitPreview />;
	}
	notFound();
}
