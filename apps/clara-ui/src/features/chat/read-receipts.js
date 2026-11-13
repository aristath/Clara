export function observeReadReceipts(
	sessionId,
	messages,
	root,
	markRead,
	onRead,
	isObscured = () => false,
	bottomCover,
) {
	if (!messages.some((message) => message.read_token)) return
	const expected = new Map(
		messages.filter((message) => message.read_token).map((message) => [message.id, message.read_token]),
	)
	const markers = [...root.querySelectorAll("[data-read-token]")].filter(
		(marker) => expected.get(Number(marker.dataset.readMessageId)) === marker.dataset.readToken,
	)
	if (!markers.length || typeof IntersectionObserver === "undefined") return
	const visible = new Set()
	const handled = new Set()
	const controller = new AbortController()
	let sending = false
	let retry
	const attempt = () => {
		if (
			controller.signal.aborted ||
			sending ||
			retry !== undefined ||
			document.visibilityState !== "visible" ||
			!document.hasFocus() ||
			document.querySelector('[role="dialog"][aria-modal="true"]') ||
			isObscured()
		)
			return
		const bounds = root.getBoundingClientRect()
		const visibleBottom = Math.min(
			window.innerHeight,
			bottomCover?.getBoundingClientRect().top ?? window.innerHeight,
		)
		const receipts = [...visible]
			.filter((marker) => {
				const box = marker.getBoundingClientRect()
				return (
					box.bottom > bounds.top &&
					box.bottom <= bounds.bottom &&
					box.bottom <= visibleBottom &&
					!handled.has(`${marker.dataset.readMessageId}:${marker.dataset.readToken}`)
				)
			})
			.map((marker) => ({ id: Number(marker.dataset.readMessageId), token: marker.dataset.readToken }))
		if (!receipts.length) return
		sending = true
		void markRead(sessionId, receipts, controller.signal)
			.then(() => {
				if (controller.signal.aborted) return
				for (const receipt of receipts) handled.add(`${receipt.id}:${receipt.token}`)
				onRead()
			})
			.catch(() => {
				if (!controller.signal.aborted)
					retry = setTimeout(() => {
						retry = undefined
						attempt()
					}, 1500)
			})
			.finally(() => {
				sending = false
				if (!controller.signal.aborted) attempt()
			})
	}
	const observer = new IntersectionObserver(
		(entries) => {
			for (const entry of entries) {
				if (entry.isIntersecting && entry.intersectionRatio >= 1) visible.add(entry.target)
				else visible.delete(entry.target)
			}
			attempt()
		},
		{ root: null, threshold: 1 },
	)
	for (const marker of markers) observer.observe(marker)
	// Closing a drawer or modal reveals the reply without necessarily causing a scroll/focus event.
	const overlays = new MutationObserver(attempt)
	overlays.observe(document.body, { childList: true, subtree: true })
	window.addEventListener("focus", attempt)
	window.addEventListener("online", attempt)
	document.addEventListener("visibilitychange", attempt)
	document.addEventListener("scroll", attempt, true)
	window.addEventListener("resize", attempt)
	const coverResize = typeof ResizeObserver !== "undefined" && bottomCover ? new ResizeObserver(attempt) : undefined
	if (bottomCover) coverResize?.observe(bottomCover)
	return () => {
		controller.abort()
		observer.disconnect()
		overlays.disconnect()
		clearTimeout(retry)
		window.removeEventListener("focus", attempt)
		window.removeEventListener("online", attempt)
		document.removeEventListener("visibilitychange", attempt)
		document.removeEventListener("scroll", attempt, true)
		window.removeEventListener("resize", attempt)
		coverResize?.disconnect()
	}
}
