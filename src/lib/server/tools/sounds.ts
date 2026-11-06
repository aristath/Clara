import { waitForResponseSoundLoop } from "../integrations/breathing"
import { availableSounds } from "../integrations/sound-library"
import { playSoundSequence, stopSoundPlayback } from "../integrations/sound-renderer"
import { builtinToolDefinition } from "./native-registry.ts"
import { optionalStringArg, requiredStringArg, type BuiltinTool } from "./types"

export const soundTools: BuiltinTool[] = [
	{
		name: "sound_catalog",
		get definition() {
			return builtinToolDefinition("sound_catalog")
		},
		execute: async () => ({
			ok: true,
			text: 'Available vocal sounds and presets. Pass exact names to play_sfx in sequence, for example "sound-name pause-500ms another-sound". Use oneOf(name-a,name-b) to choose one recording or preset at random for a step; use commas without spaces. Direct calls and their alternatives must use available names; saved presets may contain private components. A preset with loop:true starts temporary breathing playback when called alone, for 30s by default. Set duration, for example "20s", to override. A loop result confirms startup; a one-shot result confirms finished playback. Expiry fades back to saved default breathing; speech, a one-shot, a replacement loop or stop_sfx ends the temporary state sooner.',
			data: await availableSounds(),
		}),
	},
	{
		name: "play_sfx",
		get definition() {
			return builtinToolDefinition("play_sfx")
		},
		execute: async (args, ctx) => {
			const sequence = requiredStringArg(args.sequence, "sequence")
			const duration = optionalStringArg(args.duration, "duration")
			await waitForResponseSoundLoop(ctx?.messageId, ctx?.signal)
			const result = await playSoundSequence(sequence, ctx?.signal, {
				duration,
				messageId: ctx?.messageId,
			})
			return {
				ok: true,
				text: result.looping
					? `Looping ${result.name} for ${result.durationSeconds}s unless replaced sooner; then the saved default breathing resumes.`
					: "Sound performance finished on Clara's selected audio output.",
				data: result,
			}
		},
	},
	{
		name: "stop_sfx",
		get definition() {
			return builtinToolDefinition("stop_sfx")
		},
		execute: async () => {
			await stopSoundPlayback()
			return {
				ok: true,
				text: "Stopped the current sound performance or temporary loop; the saved default breathing resumes.",
			}
		},
	},
]
