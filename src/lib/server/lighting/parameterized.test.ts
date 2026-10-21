import { expect, it } from "vitest"
import { animationFrame, expandColors } from "./animations"
import { controlledAnimation, LIGHTING_TYPES } from "./parameterized"

it("accepts the exact requested heartbeat shape with 90 complete beats per minute", () => {
	const { animation, controls } = controlledAnimation({ type: "heartbeat", colors: ["#000000", "#aaaaaa"], rate: 90 })
	expect(controls).toEqual({ type: "heartbeat", colors: ["000000", "aaaaaa"], rate: 90 })
	const cycleMs = animation.steps.reduce((sum, step) => sum + step.fade_ms + step.hold_ms, 0)
	expect(cycleMs).toBeCloseTo(60_000 / 90, 8)
	expect(animation.repeat).toBe(0)
	expect(animation.steps[0].colors).toEqual(expandColors(["aaaaaa"]))
	expect(animation.steps[1].colors).toEqual(expandColors(["000000"]))
	expect(animation.steps[2].colors).toEqual(expandColors(["6f6f6f"]))
	expect(animation.steps[3].colors).toEqual(expandColors(["000000"]))
	const firstPeak = animation.steps[0].fade_ms
	const secondPeak = animation.steps.slice(0, 3).reduce((sum, step) => sum + step.fade_ms, 0)
	expect(animationFrame(animation, expandColors(["000000"]), firstPeak).colors[0]).toBe("aaaaaa")
	expect(animationFrame(animation, expandColors(["000000"]), secondPeak).colors[0]).toBe("6f6f6f")
	// Two pulses belong to one heartbeat, rather than doubling the requested BPM.
	expect(animationFrame(animation, expandColors(["000000"]), cycleMs / 2).cycle).toBe(1)
	expect(animationFrame(animation, expandColors(["000000"]), cycleMs + 1).cycle).toBe(2)
})

it("keeps BPM on an absolute timeline even after delayed frames and many cycles", () => {
	const { animation } = controlledAnimation({ type: "heartbeat", rate: 90 })
	const initial = expandColors(["000000"])
	expect(animationFrame(animation, initial, 60_000 + 1).cycle).toBe(91)
	expect(animationFrame(animation, initial, 3_600_000 + 1).cycle).toBe(5401)
	const oneBeat = { ...animation, repeat: 1 }
	expect(animationFrame(oneBeat, initial, 667)).toMatchObject({ done: true, cycle: 1 })
})

it("applies palette and rate controls to every supported effect without changing templates", () => {
	for (const type of LIGHTING_TYPES) {
		const { animation } = controlledAnimation({ type, colors: ["#000000", "#00ff00"], rate: 12 })
		expect(animation.steps.reduce((sum, step) => sum + step.fade_ms + step.hold_ms, 0)).toBeCloseTo(5000)
		for (const step of animation.steps) for (const color of step.colors) expect(color).toMatch(/^00[0-9a-f]{2}00$/)
	}
	expect(controlledAnimation({ type: "heartbeat" }).controls.colors).toEqual(["100207", "c02050"])
	expect(controlledAnimation({ type: "breathe", colors: ["ffffff"] }).controls.colors).toEqual(["000000", "ffffff"])
	expect(controlledAnimation({ type: "sunrise" }).animation.repeat).toBe(1)
})

it("rejects bad rates, palettes and removed effects before interrupting existing playback", () => {
	for (const input of [
		{ type: "heartbeat", rate: 0 },
		{ type: "heartbeat", rate: -1 },
		{ type: "heartbeat", rate: Infinity },
		{ type: "heartbeat", rate: "90" },
		{ type: "heartbeat", colors: [] },
		{ type: "heartbeat", colors: ["000000", "ffffff", "888888"] },
		{ type: "heartbeat", colors: ["invalid"] },
		{ type: "heartbeat", repeat: -1 },
		{ type: "comet" },
		{ type: "heartbeat", frequency: 2 },
	])
		expect(() => controlledAnimation(input)).toThrow()
})
