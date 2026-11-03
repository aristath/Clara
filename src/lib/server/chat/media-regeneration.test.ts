import { expect, it } from "vitest"
import { canRegenerateMedia, mediaRegenerationInput } from "./media-regeneration"
import type { MediaProvenance } from "./media-records"

const image = (): MediaProvenance => ({
	tool: "generate_image",
	prompt: "Identity.\n\nOlive tree. Style.",
	parameters: {
		model_id: "krea",
		model: "checkpoint",
		prompt: "Olive tree",
		width: 544,
		height: 736,
		steps: 8,
		guidance: 1,
		seed: 42,
		sampler: "euler",
		scheduler: "simple",
		identities: [{ subject: "Clara", description: "Saved identity" }],
		style: { id: "anime", strength: 0.7 },
		explicit: true,
	},
})
it("replays saved image inputs with a random seed without mutating the original", () => {
	const p = image(),
		before = structuredClone(p)
	expect(mediaRegenerationInput("image/png", p)).toMatchObject({
		name: "generate_image",
		args: {
			model: "krea",
			prompt: "Olive tree",
			seed: -1,
			width: 544,
			height: 736,
			steps: 8,
			style: "anime",
			style_strength: 0.7,
			identities: [{ subject: "Clara", description: "Saved identity" }],
			explicit: true,
		},
	})
	expect(p).toEqual(before)
})
it("keeps image edits' instruction and source instead of editing the output itself", () => {
	const p = image()
	p.tool = "edit_image"
	p.parameters!.instruction = "Make the sky blue"
	p.parameters!.input_path = "/original.png"
	expect(mediaRegenerationInput("image/png", p)).toMatchObject({
		name: "edit_image",
		args: { instruction: "Make the sky blue", input_path: "/original.png" },
	})
})
it("cannot regenerate an edit without its saved source", () => {
	const p = image()
	p.tool = "edit_image"
	p.parameters!.instruction = "Make the sky blue"
	expect(canRegenerateMedia("image/png", p)).toBe(false)
})
it("does not adopt today's style or anatomy defaults for an unstyled image", () => {
	const p = image()
	p.parameters!.style = null
	delete p.parameters!.explicit
	expect(mediaRegenerationInput("image/png", p).args).toMatchObject({ style: "none", explicit: false })
})
const video = (): MediaProvenance => ({
	tool: "generate_clara_animation",
	parameters: {
		model: "wan-remix",
		prompt: "Saved identity\n\nWaving",
		width: 544,
		height: 736,
		steps: 8,
		guidance: 1,
		seed: 123,
		duration_seconds: 49 / 16,
		frames: 49,
		fps: 16,
		start_frame: "start",
		end_frame: "end",
		references: [{}, {}],
		provenance: { identities: [{ subject: "Clara", description: "Saved identity" }] },
		shift_high: 8,
		switch_step: 4,
		tiled_vae: true,
	},
})
it("preserves exact video timing and frames without inserting identity twice", () => {
	expect(mediaRegenerationInput("video/mp4", video())).toMatchObject({
		name: "generate_video",
		args: {
			model: "wan-remix",
			prompt: "Saved identity\n\nWaving",
			identities: [],
			seed: -1,
			frames: 49,
			fps: 16,
			start_frame: "start",
			end_frame: "end",
			shift_high: 8,
			switch_step: 4,
			tiled_vae: true,
		},
	})
})
it("preserves MiniMax's ordered image, video and audio references", () => {
	const p = video()
	Object.assign(p.parameters!, {
		model: "minimax-h3",
		reference_images: ["image"],
		reference_videos: ["video"],
		reference_audios: ["audio"],
		references: [{}, {}, {}],
		include_audio: true,
	})
	delete p.parameters!.start_frame
	delete p.parameters!.end_frame
	expect(mediaRegenerationInput("video/mp4", p).args).toMatchObject({
		reference_images: ["image"],
		reference_videos: ["video"],
		reference_audios: ["audio"],
		include_audio: true,
	})
})
it("refuses missing inputs, unsupported models, thumbnails and uploads", () => {
	expect(canRegenerateMedia("image/png", null)).toBe(false)
	expect(canRegenerateMedia("image/png", video())).toBe(false)
	const p = video()
	delete p.parameters!.start_frame
	expect(() => mediaRegenerationInput("video/mp4", p)).toThrow("starting frame")
	const m = video()
	m.parameters!.model = "minimax-h3"
	delete m.parameters!.start_frame
	delete m.parameters!.end_frame
	expect(() => mediaRegenerationInput("video/mp4", m)).toThrow("reference inputs")
	const q = image()
	q.parameters!.model_id = "removed"
	expect(() => mediaRegenerationInput("image/png", q)).toThrow("model")
	delete q.parameters!.model_id
	q.parameters!.model = "krea"
	delete q.parameters!.width
	expect(canRegenerateMedia("image/png", q)).toBe(false)
})

it("requires the saved model ID instead of guessing from a checkpoint filename", () => {
	const p = image()
	delete p.parameters!.model_id
	p.parameters!.model = "qwen-image-2.1-UC-int8_convrot.safetensors"
	p.parameters!.style = null
	expect(canRegenerateMedia("image/png", p)).toBe(false)
})

it.each([
	{ adapters: [] },
	{ adapters: [{ id: "backshots", filename: "krea2_backshots_v1.safetensors", strength: 0.4 }] },
])("preserves exact saved adapter settings: %j", ({ adapters }) => {
	const p = image()
	p.parameters!.adapters = adapters
	expect(mediaRegenerationInput("image/png", p).args).toMatchObject({
		adapters: adapters.map((a) => a.id),
		adapter_settings: adapters,
	})
})
