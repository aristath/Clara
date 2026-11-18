import { describe, expect, it } from "vitest"
import { textContent, type LocalChatMessage } from "../../browser/index.js"
import {
	hasMessageBody,
	isMessageStreaming,
	mergeStreamContent,
	mergeTranscript,
	messageFromRow,
	steerSplitRows,
} from "./message-utils.js"

function user(id: number, text: string): LocalChatMessage {
	return { id, role: "user", content: textContent(text) }
}
function assistant(id: number, text: string, clientKey?: string): LocalChatMessage {
	return { id, role: "assistant", content: textContent(text), ...(clientKey ? { clientKey } : {}) }
}

describe("hasMessageBody", () => {
	it("counts text and images", () => {
		expect(hasMessageBody(assistant(1, "hi"))).toBe(true)
		expect(hasMessageBody(assistant(1, "   "))).toBe(false)
		expect(
			hasMessageBody({
				id: 1,
				role: "user",
				content: {
					version: 2,
					parts: [{ type: "image", assetId: "a", mimeType: "image/png", filename: "a.png" }],
				},
			}),
		).toBe(true)
	})

	it("counts tool parts, so client and server row-keep predicates agree", () => {
		const toolOnly: LocalChatMessage = {
			id: 1,
			role: "assistant",
			content: {
				version: 2,
				parts: [{ type: "tool_call", id: "t1", name: "read", args: "{}" }],
			},
		}
		expect(hasMessageBody(toolOnly)).toBe(true)
	})
})

describe("transcript reconciliation", () => {
	it("identifies the actual active reply even when a user instruction follows it", () => {
		expect(isMessageStreaming(assistant(2, "thinking"), 2)).toBe(true)
		expect(isMessageStreaming(assistant(1, "old reply"), 2)).toBe(false)
		expect(isMessageStreaming(user(3, "steer"), 2)).toBe(false)
		expect(isMessageStreaming(assistant(2, "old reply"), null)).toBe(false)
	})
	it("loads earlier history without dropping a reply that appeared during the request", () => {
		const live = assistant(2, "live reasoning")
		const next = mergeTranscript([live], [user(1, "request")], [], new Set([2]))
		expect(next.map((row) => row.id)).toEqual([1, 2])
		expect(next[1].content).toEqual(live.content)
	})
	it("preserves text that advanced after a snapshot started and applies older-row results", () => {
		const baseline = [assistant(1, "before"), assistant(2, "partial")]
		const current = [baseline[0], assistant(2, "partial continued")]
		const next = mergeTranscript(current, [assistant(1, "before plus background result"), baseline[1]], baseline)
		expect(next.map((row) => row.content)).toEqual([
			textContent("before plus background result"),
			textContent("partial continued"),
		])
	})
	it("binds receipts without deduplicating unrelated messages containing identical text", () => {
		const optimistic = { ...user(2, "again"), id: undefined, clientKey: "receipt" }
		const saved = messageFromRow({
			...user(3, "again"),
			id: 3,
			request_id: "receipt",
			session_id: "a",
			created_at: 1,
		})
		const next = mergeTranscript([user(1, "again"), optimistic], [user(1, "again"), saved], [])
		expect(next.map((row) => row.id)).toEqual([1, 3])
		expect(next[1].clientKey).toBe("receipt")
	})
	it("accepts explicit deletions and edits in completed history", () => {
		const baseline = [user(1, "old"), assistant(2, "reply")]
		expect(mergeTranscript(baseline, [user(1, "edited")], baseline)).toEqual([user(1, "edited")])
	})
	it("does not shorten a displayed reply while replay catches up", () => {
		expect(mergeStreamContent(textContent("full reply"), textContent("full"))).toEqual(textContent("full reply"))
		expect(mergeStreamContent(textContent("full"), textContent("full reply"))).toEqual(textContent("full reply"))
	})
	it("does not resurrect failed text from history fetched before an explicit rollback", () => {
		const old = assistant(1, "Failed provisional text")
		const retry = { ...assistant(1, ""), streamRevision: 1 }
		expect(mergeTranscript([retry], [old], [old])[0]).toMatchObject(retry)
		const recovered = { ...assistant(1, "Recovered"), streamRevision: 1 }
		expect(mergeTranscript([recovered], [old], [old])[0]).toMatchObject(recovered)
	})
})

describe("steerSplitRows", () => {
	it("inserts the fresh row after the delivered steer row, not at the old row's index", () => {
		const messages = [user(1, "do the thing"), assistant(2, "pre-steer text", "assistant-seed"), user(9, "steer")]
		const next = steerSplitRows(messages, {
			previousAssistantId: 2,
			previousClientKey: "assistant-seed",
			newAssistantId: 3,
			deliveredIds: [9],
		})
		expect(next.map((message) => message.id)).toEqual([1, 2, 9, 3])
	})

	it("deletes an empty pre-split row and still appends after the steer row", () => {
		const messages = [user(1, "do the thing"), assistant(2, "", "assistant-seed"), user(9, "steer")]
		const next = steerSplitRows(messages, {
			previousAssistantId: 2,
			previousClientKey: "assistant-seed",
			newAssistantId: 3,
			deliveredIds: [9],
		})
		expect(next.map((message) => message.id)).toEqual([1, 9, 3])
	})

	it("inserts after the LAST delivered row when one drain delivers several steers", () => {
		const messages = [
			user(1, "do the thing"),
			assistant(2, "pre-steer text", "assistant-seed"),
			user(9, "steer one"),
			user(10, "steer two"),
		]
		const next = steerSplitRows(messages, {
			previousAssistantId: 2,
			previousClientKey: "assistant-seed",
			newAssistantId: 3,
			deliveredIds: [9, 10],
		})
		expect(next.map((message) => message.id)).toEqual([1, 2, 9, 10, 3])
	})

	it("leaves a still-queued (undelivered) steer row after the fresh row", () => {
		const messages = [
			user(1, "do the thing"),
			assistant(2, "pre-steer text", "assistant-seed"),
			user(9, "delivered steer"),
			user(10, "queued steer"),
		]
		const next = steerSplitRows(messages, {
			previousAssistantId: 2,
			previousClientKey: "assistant-seed",
			newAssistantId: 3,
			deliveredIds: [9],
		})
		expect(next.map((message) => message.id)).toEqual([1, 2, 9, 3, 10])
	})

	it("falls back to appending when no delivered row is present (reconnect replay edge)", () => {
		const messages = [user(1, "do the thing"), assistant(2, "pre-steer text", "assistant-seed")]
		const next = steerSplitRows(messages, {
			previousAssistantId: 2,
			previousClientKey: "assistant-seed",
			newAssistantId: 3,
			deliveredIds: [9],
		})
		expect(next.map((message) => message.id)).toEqual([1, 2, 3])
	})

	it("is idempotent when the fresh row already exists", () => {
		const messages = [
			user(1, "do the thing"),
			assistant(2, "pre", "assistant-seed"),
			user(9, "steer"),
			assistant(3, ""),
		]
		const next = steerSplitRows(messages, {
			previousAssistantId: 2,
			previousClientKey: "assistant-seed",
			newAssistantId: 3,
			deliveredIds: [9],
		})
		expect(next.map((message) => message.id)).toEqual([1, 2, 9, 3])
	})
})
