import { beforeEach, expect, it } from "vitest"
import { FileChatStore, chatStore, onChatMessageFinalized } from "../chat/file-store"
import { resetTestChatFiles } from "../chat/file-test-support"
import { listChatSessions, getChatSession } from "../chat/sessions"
import { displayText, textContent } from "$lib/types/chat"
import { postUserNotification, loadRecentNotifications, SYSTEM_NOTIFICATIONS_SESSION_ID } from "./system-channel"

beforeEach(() => resetTestChatFiles(chatStore()))

it("posts a visible ordinary web conversation without a phone delivery queue", () => {
	const result = postUserNotification({ message: "A note from Clara", now: 1000 })
	const session = getChatSession(SYSTEM_NOTIFICATIONS_SESSION_ID)
	expect(session).toMatchObject({ name: "Notifications", archived_at: null })
	expect(listChatSessions(false).map((row) => row.id)).toContain(SYSTEM_NOTIFICATIONS_SESSION_ID)
	const messages = chatStore().messages(SYSTEM_NOTIFICATIONS_SESSION_ID)
	expect(messages).toHaveLength(1)
	expect(messages[0]).toMatchObject({ id: result.messageId, role: "assistant", state: "final", created_at: 1000 })
	expect(displayText(messages[0].content)).toBe("A note from Clara")
})
it("keeps idempotency and history together across a cold file-store reopen", () => {
	const first = postUserNotification({ message: "Review the calendar", dedupeKey: "automation:one", now: 1000 })
	const cold = new FileChatStore(chatStore().directory)
	const replay = postUserNotification(
		{ message: "Review the calendar", dedupeKey: "automation:one", now: 2000 },
		cold,
	)
	expect(replay).toEqual(first)
	expect(cold.messages(SYSTEM_NOTIFICATIONS_SESSION_ID)).toHaveLength(1)
	expect(() =>
		postUserNotification({ message: "Conflicting text", dedupeKey: "automation:one", now: 2000 }, cold),
	).toThrow("idempotency conflict")
})
it("retains the latest five assistant notifications and excludes user replies", () => {
	for (let index = 0; index < 7; index++) postUserNotification({ message: `Note ${index}`, now: 1000 + index })
	chatStore().update(SYSTEM_NOTIFICATIONS_SESSION_ID, (chat) => {
		chat.messages.push({
			id: chatStore().nextMessageId(),
			session_id: SYSTEM_NOTIFICATIONS_SESSION_ID,
			role: "user",
			content: textContent("My reply"),
			created_at: 2000,
			state: "final",
			finalized_at: 2000,
		})
	})
	expect(loadRecentNotifications().map((item) => item.text)).toEqual([
		"Note 2",
		"Note 3",
		"Note 4",
		"Note 5",
		"Note 6",
	])
})
it("recreates a deleted Notifications conversation through the normal Core file model", () => {
	postUserNotification({ message: "First", now: 1000 })
	chatStore().delete(SYSTEM_NOTIFICATIONS_SESSION_ID)
	postUserNotification({ message: "Second", now: 2000 })
	expect(loadRecentNotifications()).toEqual([{ text: "Second", createdAt: 2000 }])
})
it("does not mix another profile's notification history", () => {
	postUserNotification({ message: "User 1's note", now: 1000 })
	const other = chatStore("other-profile")
	postUserNotification({ message: "Other note", now: 1000 }, other)
	expect(loadRecentNotifications().map((item) => item.text)).toEqual(["User 1's note"])
	expect(loadRecentNotifications(other).map((item) => item.text)).toEqual(["Other note"])
})

it("publishes finalized-message subscriptions once for a new notice and not for an ordinary duplicate", () => {
	const files = chatStore(),
		events: string[] = []
	const stop = onChatMessageFinalized((store, id) => {
		if (store === files) events.push(id)
	})
	try {
		const input = { message: "One notice", dedupeKey: "subscription-check", now: 1000 }
		postUserNotification(input, files)
		postUserNotification(input, files)
		expect(events).toEqual([SYSTEM_NOTIFICATIONS_SESSION_ID])
	} finally {
		stop()
	}
})
