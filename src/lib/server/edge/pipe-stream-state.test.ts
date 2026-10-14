import { describe, expect, it } from "vitest"
import { assistantMessageIdAfterRelayEvent, assistantMessageIdAtEventCursor } from "./pipe-server"

describe("pipe chat stream relay state", () => {
	it("reanchors chunks after steering to the replacement assistant row", () => {
		expect(
			assistantMessageIdAfterRelayEvent(41, 99, {
				type: "steer",
				deliveredIds: [70],
				assistantMessageId: 88,
			}),
		).toBe(88)
		expect(
			assistantMessageIdAfterRelayEvent(88, 88, {
				type: "text",
				text: "continued",
			}),
		).toBe(88)
	})

	it("restores the assistant row when a cursor skips its reanchor event", () => {
		expect(
			assistantMessageIdAtEventCursor(
				41,
				99,
				[
					{ type: "text", text: "before" },
					{ type: "steer", deliveredIds: [70], assistantMessageId: 88 },
					{ type: "text", text: "after steer" },
					{ type: "steer", deliveredIds: [70], assistantMessageId: 99 },
					{ type: "text", text: "after steer" },
				],
				3,
			),
		).toBe(99)
	})
})
