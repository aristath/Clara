import { availableSounds } from "../integrations/sound-library"
import { playSoundSequence } from "../integrations/sound-renderer"
import { requiredStringArg, type BuiltinTool } from "./types"

export const soundTools: BuiltinTool[] = [
	{
		name: "sound_catalog",
		definition: {
			type: "function",
			function: {
				name: "sound_catalog",
				description: "",
				parameters: { type: "object", properties: {}, additionalProperties: false },
			},
		},
		execute: async () => ({
			ok: true,
			text: "Available vocal sounds and presets. Use their names in <sfx>sound-name pause-500ms another-sound</sfx>. Use oneOf(name-a,name-b) to choose one recording or preset at random for a step; use commas without spaces. All alternatives must be available.",
			data: await availableSounds(),
		}),
	},
	{
		name: "play_sfx",
		definition: {
			type: "function",
			function: {
				name: "play_sfx",
				description: "",
				parameters: {
					type: "object",
					properties: { sequence: { type: "string", minLength: 1, description: "" } },
					required: ["sequence"],
					additionalProperties: false,
				},
			},
		},
		execute: async (args, ctx) => {
			const result = await playSoundSequence(requiredStringArg(args.sequence, "sequence"), ctx?.signal)
			return { ok: true, text: "Sound performance finished on Clara's selected audio output.", data: result }
		},
	},
]
