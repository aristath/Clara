import { describe, expect, it } from "vitest"
import { textContent, type LocalChatMessage } from "@clara/shared"
import { hasMessageBody, steerSplitRows } from "./message-utils"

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
