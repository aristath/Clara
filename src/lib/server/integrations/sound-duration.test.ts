import { expect, it } from "vitest"
import { soundLoopDuration } from "./sound-duration"
it("defaults to thirty seconds and accepts finite second/millisecond overrides", () => {
	expect(soundLoopDuration()).toBe(30_000)
	expect(soundLoopDuration("20s")).toBe(20_000)
	expect(soundLoopDuration(" 1.5s ")).toBe(1500)
	expect(soundLoopDuration("500ms")).toBe(500)
})
it.each([null, 20, "", "0s", "-1s", "Infinitys", "forever", "20", "0.1ms", "999999999999s"])(
	"rejects invalid or overflowing duration %s",
	(value) => {
		expect(() => soundLoopDuration(value)).toThrow("Duration")
	},
)
