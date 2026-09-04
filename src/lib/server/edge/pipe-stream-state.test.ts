import { describe, expect, it } from "vitest"
import { assistantMessageIdAfterRelayEvent } from "./pipe-server"

describe("pipe chat stream relay state", () => {
	it("reanchors chunks after compaction to the replacement assistant row", () => {
		expect(
			assistantMessageIdAfterRelayEvent(41, 99, {
				type: "compaction_committed",
				payload: "replacement",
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
})
