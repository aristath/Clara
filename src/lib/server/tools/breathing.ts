import { listBreathingPresets } from "../integrations/breathing-presets"
import { currentBreathingStatus, setBreathing, endBreathing } from "../integrations/breathing"
import { optionalFiniteNumberArg, requiredStringArg, type BuiltinTool } from "./types"

export const breathingTools: BuiltinTool[] = [
	{
		name: "start_breathing",
		definition: {
			type: "function",
			function: {
				name: "start_breathing",
				description: "",
				parameters: {
					type: "object",
					properties: {
						description: { type: "string", minLength: 1, maxLength: 500, description: "" },
						cycles: { type: "integer", minimum: 1, maximum: 4, description: "" },
						volume: { type: "number", minimum: 0, maximum: 1, description: "" },
					},
					required: ["description"],
					additionalProperties: false,
				},
			},
		},
		execute: async (args, ctx) => {
			ctx?.signal?.throwIfAborted()
			const cycles = optionalFiniteNumberArg(args.cycles, "cycles") ?? 3
			const volume = optionalFiniteNumberArg(args.volume, "volume") ?? 1
			if (!Number.isFinite(volume) || volume < 0 || volume > 1) throw new Error("volume must be between 0 and 1")
			const result = await setBreathing(
				requiredStringArg(args.description, "description"),
				cycles,
				volume,
				ctx?.signal,
				{ jobId: ctx?.parentJobId, sessionId: ctx?.sessionId },
			)
			if (!result.playing) {
				return {
					ok: false,
					text: `Breathing preset ${result.preset.filename} is saved, but playback failed: ${result.playbackError}. Retry start_breathing with the same description; the preset will be reused.`,
					data: { ...result.preset, cached: result.cached, playing: false },
				}
			}
			return {
				ok: true,
				text: `Looping ${result.preset.filename} on Clara's selected audio output for two minutes, then returning to the configured default. ${result.cached ? "Reused the saved preset." : "Generated and saved a new preset."} No inference continues during playback.`,
				data: { ...result.preset, cached: result.cached, ...currentBreathingStatus() },
			}
		},
	},
	{
		name: "stop_breathing",
		definition: {
			type: "function",
			function: {
				name: "stop_breathing",
				description: "",
				parameters: { type: "object", properties: {}, additionalProperties: false },
			},
		},
		execute: async () => {
			await endBreathing(true)
			return {
				ok: true,
				text: "Breathing paused for two minutes, then returning to the configured default. Saved presets are retained.",
			}
		},
	},
	{
		name: "breathing_presets",
		definition: {
			type: "function",
			function: {
				name: "breathing_presets",
				description: "",
				parameters: { type: "object", properties: {}, additionalProperties: false },
			},
		},
		execute: async () =>
			JSON.stringify({ presets: await listBreathingPresets(), status: currentBreathingStatus() }),
	},
]
