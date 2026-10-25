import { useEffect, type RefObject } from "react"
import { useQueryClient } from "@tanstack/react-query"
import type { LocalChatMessage } from "@clara/shared"
import { clara } from "@/client"
import { queryKeys } from "@/query-keys"

/** A completed reply is seen only when its end is visible in the focused, unobstructed chat. */
export function useReadReceipts(
	sessionId: string | null,
	messages: LocalChatMessage[],
	viewport: RefObject<HTMLDivElement | null>,
	disabled: boolean,
	visibleCount: number,
) {
	const queryClient = useQueryClient()
	useEffect(() => {
		const root = viewport.current
		if (!sessionId || !root || disabled || !messages.some((message) => message.read_token)) return
		const expected = new Map(
			messages.filter((message) => message.read_token).map((message) => [message.id, message.read_token]),
		)
		const markers = [...root.querySelectorAll<HTMLElement>("[data-read-token]")].filter(
			(marker) => expected.get(Number(marker.dataset.readMessageId)) === marker.dataset.readToken,
		)
		if (!markers.length || typeof IntersectionObserver === "undefined") return
		const visible = new Set<HTMLElement>()
		const handled = new Set<string>()
		const controller = new AbortController()
		let sending = false
		let retry: ReturnType<typeof setTimeout> | undefined
		const attempt = () => {
			if (
				controller.signal.aborted ||
				sending ||
				retry !== undefined ||
				document.visibilityState !== "visible" ||
				!document.hasFocus() ||
				document.querySelector('[role="dialog"][aria-modal="true"]')
			)
				return
			const bounds = root.getBoundingClientRect()
			const receipts = [...visible]
				.filter((marker) => {
					const box = marker.getBoundingClientRect()
					return (
						box.bottom > bounds.top &&
						box.bottom <= bounds.bottom &&
						box.bottom <= window.innerHeight &&
						!handled.has(`${marker.dataset.readMessageId}:${marker.dataset.readToken}`)
					)
				})
				.map((marker) => ({ id: Number(marker.dataset.readMessageId), token: marker.dataset.readToken! }))
			if (!receipts.length) return
			sending = true
			void clara.sessions
				.markRead(sessionId, receipts, controller.signal)
				.then(() => {
					if (controller.signal.aborted) return
					for (const receipt of receipts) handled.add(`${receipt.id}:${receipt.token}`)
					// Authoritative refreshes also handle a stale receipt rejected for a newer version.
					void queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all })
					void queryClient.invalidateQueries({ queryKey: queryKeys.sessions.messages(sessionId) })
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
					if (entry.isIntersecting && entry.intersectionRatio >= 1) visible.add(entry.target as HTMLElement)
					else visible.delete(entry.target as HTMLElement)
				}
				attempt()
			},
			{ root, threshold: 1 },
		)
		for (const marker of markers) observer.observe(marker)
		// Closing a drawer or modal reveals the reply without necessarily causing a scroll/focus event.
		const overlays = new MutationObserver(attempt)
		overlays.observe(document.body, { childList: true, subtree: true })
		window.addEventListener("focus", attempt)
		window.addEventListener("online", attempt)
		document.addEventListener("visibilitychange", attempt)
		root.addEventListener("scroll", attempt, { passive: true })
		return () => {
			controller.abort()
			observer.disconnect()
			overlays.disconnect()
			clearTimeout(retry)
			window.removeEventListener("focus", attempt)
			window.removeEventListener("online", attempt)
			document.removeEventListener("visibilitychange", attempt)
			root.removeEventListener("scroll", attempt)
		}
	}, [sessionId, messages, viewport, disabled, queryClient, visibleCount])
}
