export function isChatViewportNearBottom(
	viewport: Pick<HTMLElement, "scrollHeight" | "scrollTop" | "clientHeight">,
	threshold = 48,
): boolean {
	return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= threshold
}
