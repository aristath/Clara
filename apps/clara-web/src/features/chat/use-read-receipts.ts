import { observeReadReceipts } from "./read-receipts"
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
		if (!sessionId || !root || disabled) return
		return observeReadReceipts(sessionId, messages, root, clara.sessions.markRead, () => {
			void queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all })
			void queryClient.invalidateQueries({ queryKey: queryKeys.sessions.messages(sessionId) })
		})
	}, [sessionId, messages, viewport, disabled, queryClient, visibleCount])
}
