import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { expect, it } from "vitest"
import { runNativeHelper } from "./javascript-test-helper"

// Preparation assertions retained from video-render.test.ts at 67874fb5.
// Provider effects/publication are exercised by native media_video tests and
// the assembled identity-seeds/execution-media-recovery fixtures.
function compose(inputs: Record<string, unknown>) {
	const cwd = mkdtempSync(join(tmpdir(), "video-workflow-"))
	try {
		const call = (operation: string, values: Record<string, unknown>): Record<string, unknown> =>
			JSON.parse(
				runNativeHelper("video", resolve("data/playbooks/generate-clara-video"), cwd, {
					...process.env,
					OPERATION: operation,
					...Object.fromEntries(
						Object.entries(values).map(([key, value]) => [
							key,
							typeof value === "string" ? value : JSON.stringify(value),
						]),
					),
				}),
			) as Record<string, unknown>
		return call("compose", { REQUEST: call("prepare", inputs) })
	} finally {
		rmSync(cwd, { recursive: true, force: true })
	}
}

it("preserves the supplied scene, MiniMax defaults and frozen recipe provenance", () => {
	const input = compose({ model: "minimax-h3", prompt: "Smiling, she waves beneath an olive tree.", seed: 42 })
	expect(input).toMatchObject({
		width: 576,
		height: 320,
		duration_seconds: 4,
		steps: 5,
		seed: 42,
		include_audio: true,
		provenance: { video_recipe_sha256: expect.any(String) as unknown },
	})
	expect(input.prompt).toBe("Smiling, she waves beneath an olive tree.")
	expect(input.reference).toBeUndefined()
	expect(input.prompt).not.toContain("open book")
})

it("supports generic text-only clips without appearance or style injection", () => {
	const input = compose({
		model: "minimax-h3",
		prompt: "A paper boat drifts across a puddle.",
		width: 608,
		height: 1024,
		duration_seconds: 1,
	})
	expect(input).toMatchObject({
		model: "minimax-h3",
		prompt: "A paper boat drifts across a puddle.",
		width: 608,
		height: 1024,
		duration_seconds: 1,
		include_audio: true,
	})
	expect(input.reference).toBeUndefined()
})

it("allows larger canvases, fifteen seconds and custom sampling", () => {
	const options = {
		width: 1344,
		height: 768,
		duration_seconds: 15,
		steps: 40,
		guidance: 3,
		negative_prompt: "flicker",
		reference_image_size: "max",
	}
	expect(compose({ model: "minimax-h3", prompt: "scene", ...options })).toMatchObject(options)
})

it("keeps ordered references without injecting text identity", () => {
	const refs = Array.from({ length: 9 }, (_, i) => `/owned/reference-${i}.webp`)
	const input = compose({
		model: "minimax-h3",
		prompt: "Clara beside another character from <Picture 2>",
		reference_images: refs,
	})
	expect(input.reference_images).toEqual(refs)
	expect(input.prompt).toBe("Clara beside another character from <Picture 2>")
	expect(input.provenance).not.toHaveProperty("identities")
})

it("preserves a WAN starting image without automatic text identity", () => {
	const frame = resolve("data/video/clara-reference.webp")
	expect(compose({ prompt: "Clara walks beside her dog.", start_frame: frame })).toMatchObject({
		prompt: "Clara walks beside her dog.",
		start_frame: frame,
		provenance: { video_recipe_sha256: expect.any(String) as unknown },
	})
})

it.each([
	{ reference_images: Array(10).fill("/missing.png") },
	{ reference_videos: Array(4).fill("/missing.mp4") },
	{ reference_audios: Array(4).fill("/missing.wav") },
	{
		reference_images: Array(9).fill("/missing.png"),
		reference_videos: Array(3).fill("/missing.mp4"),
		reference_audios: ["/missing.wav"],
	},
	{ duration_seconds: 0 },
	{ duration_seconds: 1.1 },
	{ width: 1000 },
	{ steps: 0 },
	{ seed: -2 },
	{ width: 16416 },
	{ prompt: "" },
	{ include_audio: "sometimes" },
])("rejects invalid MiniMax inputs before source loading or submission: %j", (options) => {
	expect(() => compose({ model: "minimax-h3", prompt: "scene", ...options })).toThrow()
})

it("allows an explicitly silent MiniMax clip", () => {
	expect(
		compose({ model: "minimax-h3", prompt: "Clara watches a butterfly.", include_audio: false }).include_audio,
	).toBe(false)
})

it("rejects an unknown model before preparing a starting image", () => {
	expect(() => compose({ model: "missing", prompt: "Waving" })).toThrow("Unknown video model")
})

it("preserves both WAN endpoints and all two-expert sampling controls", () => {
	const frame = resolve("data/video/clara-reference.webp")
	const options = {
		start_frame: frame,
		end_frame: frame,
		frames: 17,
		fps: 12,
		steps: 7,
		switch_step: 3,
		guidance_high: 2,
		guidance_low: 1.5,
		shift_high: 7,
		shift_low: 6,
		sampler_high: "heun",
		sampler_low: "euler",
		scheduler_high: "normal",
		scheduler_low: "simple",
		tiled_vae: true,
		tile_size: 384,
		tile_overlap: 32,
		temporal_size: 24,
		temporal_overlap: 4,
	}
	const input = compose({ prompt: "She waves", seed: -1, ...options })
	expect(input).toMatchObject({
		...options,
		model: "wan-remix",
		prompt: "She waves",
		duration_seconds: 17 / 12,
		include_audio: false,
	})
	expect(input.seed).toBeGreaterThanOrEqual(0)
	expect(input.negative_prompt).toBeUndefined()
	expect(input.provenance).toMatchObject({ requested_seed: -1, video_recipe_sha256: expect.any(String) as unknown })
})

it("rounds WAN duration onto its frame grid", () => {
	expect(compose({ prompt: "A boat", start_frame: "/owned/frame.png", duration_seconds: 2 })).toMatchObject({
		frames: 33,
		fps: 16,
		duration_seconds: 33 / 16,
	})
})

it("accepts a one-frame WAN preview at native sixteen-pixel dimensions", () => {
	expect(
		compose({ prompt: "A boat", start_frame: "/owned/frame.png", frames: 1, width: 560, height: 752 }),
	).toMatchObject({ frames: 1, width: 560, height: 752, duration_seconds: 1 / 16 })
})

it.each([{ frames: 48 }, { switch_step: 8 }, { include_audio: true }, { tile_overlap: 256 }, { temporal_overlap: 32 }])(
	"rejects invalid WAN controls before source loading: %j",
	(options) => {
		expect(() => compose({ prompt: "scene", start_frame: "/missing.png", ...options })).toThrow()
	},
)
