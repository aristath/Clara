import { describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AnimationLibrary } from "./library"
import { BUILTIN_ANIMATIONS, expandColors, interpolate, parseAnimation } from "./animations"

describe("LED animation authoring", () => {
	it("maps abbreviated frames to the physically verified top/bottom positions", () => {
		expect(expandColors(["#FF0000", "0000FF"])).toEqual([
			...Array<string>(12).fill("ff0000"),
			...Array<string>(12).fill("0000ff"),
		])
		expect(expandColors(["001122"])).toEqual(Array(24).fill("001122"))
		for (const colors of [[], ["ff0000", "000000", "0000ff"], ["zzzzzz"], [12]])
			expect(() => expandColors(colors)).toThrow()
	})
	it("interpolates every RGB channel with exact endpoints and the selected easing", () => {
		const from = expandColors(["000000"]),
			to = expandColors(["ffffff"])
		expect(interpolate(from, to, 0, "smooth")).toEqual(from)
		expect(interpolate(from, to, 1, "smooth")).toEqual(to)
		expect(interpolate(from, to, 0.5, "linear")[0]).toBe("808080")
		expect(interpolate(from, to, 0.5, "ease-in")[0]).toBe("404040")
		expect(interpolate(from, to, 0.5, "ease-out")[0]).toBe("bfbfbf")
	})
	it("rejects invalid or busy-looping programs before touching hardware", () => {
		const base = { name: "test", description: "test", steps: [{ colors: ["000000"] }] }
		for (const patch of [
			{ name: "../escape" },
			{ repeat: -1 },
			{ repeat: 0.5 },
			{ repeat: 0 },
			{ steps: [] },
			{ steps: [{ colors: ["000000"], fade_ms: Infinity }] },
			{ steps: [{ colors: ["000000"], easing: "bounce" }] },
		])
			expect(() => parseAnimation({ ...base, ...patch })).toThrow()
		expect(parseAnimation(base).repeat).toBe(1)
		for (const preset of BUILTIN_ANIMATIONS) expect(parseAnimation(preset).steps.length).toBeGreaterThan(0)
	})
	it("saves and reloads authored loops across library instances without starting playback", () => {
		const dir = mkdtempSync(join(tmpdir(), "clara-led-"))
		try {
			const first = new AnimationLibrary(dir)
			first.save({
				name: "my-loop",
				description: "My colors",
				repeat: 0,
				steps: [{ colors: ["123456", "abcdef"], fade_ms: 100, hold_ms: 50 }],
			})
			const saved = new AnimationLibrary(dir).get("my-loop")
			expect(saved.repeat).toBe(0)
			expect(saved.steps[0].colors.slice(12)).toEqual(Array<string>(12).fill("abcdef"))
			first.save({ ...saved, description: "Updated" })
			expect(first.get("my-loop").description).toBe("Updated")
			expect(first.get("rainbow").steps.length).toBe(24)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
