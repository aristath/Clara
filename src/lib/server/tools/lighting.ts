import { lightingController } from "../lighting/engine"
import { builtinToolDefinition } from "./native-registry.ts"
import { optionalBooleanArg, optionalFiniteNumberArg, requiredStringArg, type BuiltinTool } from "./types"

export const lightingTools: BuiltinTool[] = [
	{
		name: "control_lighting",
		get definition() {
			return builtinToolDefinition("control_lighting")
		},
		execute: async (args, ctx) => {
			ctx?.signal?.throwIfAborted()
			const { state, kind, controls } = await lightingController.control(args, ctx?.signal)
			if (kind === "animation" && controls)
				return {
					ok: true,
					text: `${controls.type} started at ${controls.rate} ${controls.type === "heartbeat" ? "heartbeats" : controls.type === "breathe" ? "breaths" : "cycles"} per minute.`,
					data: state,
				}
			if (kind === "set") return { ok: true, text: "Lighting colors accepted.", data: state }
			if (kind === "status") return { ok: state.connected === true, text: JSON.stringify(state), data: state }
			return {
				ok: true,
				text: kind === "off" ? "Case lighting is off." : "Lighting playback stopped; holding the last frame.",
				data: state,
			}
		},
	},
	{
		name: "led_status",
		get definition() {
			return builtinToolDefinition("led_status")
		},
		execute: async () => {
			const status = await lightingController.status()
			return { ok: status.connected, text: JSON.stringify(status), data: status }
		},
	},
	{
		name: "led_set",
		get definition() {
			return builtinToolDefinition("led_set")
		},
		execute: async (args, ctx) => {
			const state = await lightingController.set(args, ctx?.signal)
			return {
				ok: true,
				text: "LED colors accepted; any transition runs independently. Use led_status for playback state.",
				data: state,
			}
		},
	},
	{
		name: "led_animations",
		get definition() {
			return builtinToolDefinition("led_animations")
		},
		execute: async (args) => {
			if (args.name !== undefined) {
				const animations = [await lightingController.get(requiredStringArg(args.name, "name"))]
				return { ok: true, text: JSON.stringify(animations), data: { animations } }
			}
			const listed = await lightingController.list()
			const animations = listed.animations.map(({ steps, ...animation }) => ({
				...animation,
				step_count: steps.length,
				cycle_ms: steps.reduce((sum, step) => sum + step.fade_ms + step.hold_ms, 0),
			}))
			return {
				ok: true,
				text: JSON.stringify(animations),
				data: { animations, ...(listed.diagnostics.length ? { diagnostics: listed.diagnostics } : {}) },
			}
		},
	},
	{
		name: "led_animation_save",
		get definition() {
			return builtinToolDefinition("led_animation_save")
		},
		execute: async (args, ctx) => {
			ctx?.signal?.throwIfAborted()
			const animation = await lightingController.save(args, ctx?.signal)
			return {
				ok: true,
				text: `Saved LED animation ${animation.name}; playback has not changed.`,
				data: { animation },
			}
		},
	},
	{
		name: "led_animation_play",
		get definition() {
			return builtinToolDefinition("led_animation_play")
		},
		execute: async (args, ctx) => {
			const state = await lightingController.playNamed(
				{
					...(args.name === undefined ? {} : { name: requiredStringArg(args.name, "name") }),
					...(args.steps === undefined ? {} : { steps: args.steps }),
					...(args.repeat === undefined ? {} : { repeat: optionalFiniteNumberArg(args.repeat, "repeat") }),
				},
				ctx?.signal,
			)
			return {
				ok: true,
				text: "LED animation started and runs independently until completed, stopped, replaced, or Clara restarts.",
				data: state,
			}
		},
	},
	{
		name: "led_stop",
		get definition() {
			return builtinToolDefinition("led_stop")
		},
		execute: async (args, ctx) => {
			ctx?.signal?.throwIfAborted()
			const off = optionalBooleanArg(args.off, "off") ?? false
			const state = off
				? await lightingController.set({ color: "000000" }, ctx?.signal)
				: await lightingController.stop()
			return {
				ok: true,
				text: off
					? "LED playback stopped and LEDs turned off."
					: "LED playback stopped; the last colors remain displayed.",
				data: state,
			}
		},
	},
]
