import { describe, expect, it } from "vitest"
import { monogatariScript, parseManifest } from "./manifest"

const scene = { id: "one", type: "picture", asset_id: "photo", advance: "manual" }
const manifest = { schema: "clara.comic-strip", version: 1, id: "story", title: "Afternoon", scenes: [scene] }
describe("comic playback manifest", () => {
	it("compiles only playback fields into Monogatari actions, keeping captions as text", () => {
		const parsed = parseManifest({
			...manifest,
			scenes: [{ ...scene, caption: "<script>alert(1)</script>" }],
			recipe: { script: "untrusted" },
			Function: { Apply: "untrusted" },
		})
		expect(parsed.scenes[0].caption).toBe("<script>alert(1)</script>")
		expect(parsed).not.toHaveProperty("recipe")
		expect(monogatariScript(parsed)).toEqual({ Start: [{ ClaraScene: 0 }, { ClaraScene: 1 }] })
	})
	it.each([
		{ ...manifest, version: 2 },
		{ ...manifest, scenes: [] },
		{ ...manifest, scenes: Array.from({ length: 33 }, () => scene) },
		{ ...manifest, scenes: [scene, scene] },
		{ ...manifest, scenes: [{ ...scene, asset_id: "https://example.com/evil" }] },
		{ ...manifest, scenes: [{ ...scene, asset_id: "../../private" }] },
		{ ...manifest, scenes: [{ ...scene, narration_asset_id: {} }] },
		{ ...manifest, scenes: [{ ...scene, caption: {} }] },
		{ ...manifest, scenes: [{ ...scene, include_audio: "false" }] },
		{ ...manifest, scenes: [{ ...scene, advance: "duration" }] },
		{ ...manifest, scenes: [{ ...scene, advance: ["manual"] }] },
		{ ...manifest, scenes: [{ ...scene, advance: "media_end" }] },
		{ ...manifest, scenes: [{ ...scene, duration_seconds: -1 }] },
		{ ...manifest, scenes: [{ ...scene, duration_seconds: Infinity }] },
	])("rejects invalid playback data %#", (input) => {
		expect(() => parseManifest(input)).toThrow()
	})
	it("accepts mixed scenes, narration, and explicit silence", () => {
		expect(
			parseManifest({
				...manifest,
				scenes: [
					scene,
					{
						id: "two",
						type: "animation",
						asset_id: "video",
						advance: "media_end",
						narration_asset_id: "voice",
						include_audio: false,
						duration_seconds: 3,
					},
				],
			}).scenes[1],
		).toMatchObject({ include_audio: false, narration_asset_id: "voice", duration_seconds: 3 })
	})
})
