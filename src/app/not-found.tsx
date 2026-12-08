import Link from "next/link";
import { PublicGlassPage } from "@/components/glass/public-glass-page";

export default function NotFound() {
	return (
		<PublicGlassPage className="flex items-center justify-center p-4">
			<main data-glass-sheet="near" className="w-full max-w-sm p-8 text-center">
				<p className="text-sm font-bold text-glass-indigo">404</p>
				<h1 className="mt-2 text-xl font-bold tracking-tight">Page not found</h1>
				<p className="mt-1.5 text-sm text-glass-ink-2">This page does not exist, or it is not available to you.</p>
				<Link href="/inbox" className="glass-btn mt-6" data-variant="primary">
					Go to inbox
				</Link>
			</main>
		</PublicGlassPage>
	);
}
