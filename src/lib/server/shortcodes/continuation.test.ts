import { expect, it } from "vitest"
import { actionNeedsResult, continueAfterResult } from "./continuation"

it("returns requested work and memory outcomes without adding model choices", () => {
	for (const target of ["memory_create", "generate_image", "edit_image", "generate_video", undefined])
		expect(continueAfterResult("completed", actionNeedsResult(target))).toBe(true)
})
it("keeps successful expression quiet, while returning failures and uncertainty", () => {
	for (const target of ["presence_write", "inner_thought_start", "play_sfx", "generate_speech"]) {
		expect(continueAfterResult("completed", actionNeedsResult(target))).toBe(false)
		expect(continueAfterResult("failed", actionNeedsResult(target))).toBe(true)
		expect(continueAfterResult("unknown", actionNeedsResult(target))).toBe(true)
	}
	for (const status of ["pending", "cancelled"] as const) expect(continueAfterResult(status, true)).toBe(false)
})
