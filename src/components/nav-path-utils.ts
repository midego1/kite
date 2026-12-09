/** Whether the page on screen is `href` or one of its subpages. */
export function isActiveNavPath(pathname: string, href: string): boolean {
	return pathname === href || pathname.startsWith(`${href}/`);
}
