/** The terminal splits the page; otherwise the browser owns chat scrolling. */
export function chatScrollViewport(): HTMLElement {
	if (document.documentElement.dataset.terminalOpen === "true") {
		const page = document.getElementById("clara-page")
		if (page) return page
	}
	return (document.scrollingElement as HTMLElement | null) ?? document.documentElement
}

export function isChatViewportNearBottom(
	viewport: Pick<HTMLElement, "scrollHeight" | "scrollTop" | "clientHeight">,
	threshold = 48,
): boolean {
	return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= threshold
}
