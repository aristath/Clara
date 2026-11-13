/** The terminal splits the page; otherwise the browser owns chat scrolling. */
export function chatScrollViewport() {
	if (document.documentElement.dataset.terminalOpen === "true") {
		const page = document.getElementById("clara-page")
		if (page) return page
	}
	return document.scrollingElement ?? document.documentElement
}
export function isChatViewportNearBottom(viewport, threshold = 48) {
	return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= threshold
}
