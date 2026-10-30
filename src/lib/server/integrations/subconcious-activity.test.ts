import { expect, it } from "vitest"
import { trackSubconciousInference, subconciousActive } from "./subconcious-activity"
it("tracks overlapping work without a second admission queue and releases each once", () => {
	const first = trackSubconciousInference()
	const second = trackSubconciousInference()
	expect(subconciousActive()).toBe(true)
	first()
	first()
	expect(subconciousActive()).toBe(true)
	second()
	expect(subconciousActive()).toBe(false)
})
