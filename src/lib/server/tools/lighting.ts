import { llmString } from "../llm/strings"
import { lightingController } from "../lighting/engine"
import LIGHTING_TYPES from "../../../../packages/lighting/types.json"
import { optionalBooleanArg, optionalFiniteNumberArg, requiredStringArg, type BuiltinTool } from "./types"

const stepSchema = {
	type: "array",
	minItems: 1,
	maxItems: 4096,
	items: {
		type: "object",
		additionalProperties: false,
		properties: {
			colors: {
				type: "array",
				items: { type: "string" },
				minItems: 1,
				maxItems: 24,
				description: llmString("lighting.step.colors"),
			},
			fade_ms: {
				type: "number",
				minimum: 0,
				description: llmString("lighting.step.fade_ms"),
			},
			hold_ms: {
				type: "number",
				minimum: 0,
				description: llmString("lighting.step.hold_ms"),
			},
			easing: {
				type: "string",
				enum: ["linear", "smooth", "ease-in", "ease-out"],
				description: llmString("lighting.step.easing"),
			},
		},
		required: ["colors"],
	},
}

export const lightingTools: BuiltinTool[] = [
	{
		name: "control_lighting",
		definition: {
			type: "function",
			function: {
				name: "control_lighting",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						animation: {
							type: "object",
							description: "",
							additionalProperties: false,
							required: ["type"],
							properties: {
								type: {
									type: "string",
									enum: [...LIGHTING_TYPES],
									description: llmString("lighting.control.type"),
								},
								colors: {
									type: "array",
									minItems: 1,
									maxItems: 24,
									items: { type: "string" },
									description: llmString("lighting.control.colors"),
								},
								rate: {
									type: "number",
									exclusiveMinimum: 0,
									description: llmString("lighting.control.rate"),
								},
								repeat: {
									type: "integer",
									minimum: 0,
									description: llmString("lighting.control.repeat"),
								},
							},
						},
						color: { type: "string", description: "" },
						colors: {
							type: "array",
							minItems: 1,
							maxItems: 24,
							items: { type: "string" },
							description: "",
						},
						target: { type: "string", enum: ["all", "top", "bottom"], description: "" },
						transition_ms: { type: "number", minimum: 0, description: "" },
						easing: { type: "string", enum: ["linear", "smooth", "ease-in", "ease-out"], description: "" },
						action: { type: "string", enum: ["status", "stop", "off"], description: "" },
					},
				},
			},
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
		definition: {
			type: "function",
			function: {
				name: "led_status",
				description: "",
				parameters: { type: "object", properties: {}, additionalProperties: false },
			},
		},
		execute: async () => {
			const status = await lightingController.status()
			return { ok: status.connected, text: JSON.stringify(status), data: status }
		},
	},
	{
		name: "led_set",
		definition: {
			type: "function",
			function: {
				name: "led_set",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						color: { type: "string", description: "" },
						colors: {
							type: "array",
							items: { type: "string" },
							minItems: 1,
							maxItems: 24,
							description: "",
						},
						target: { type: "string", enum: ["all", "top", "bottom"], description: "" },
						transition_ms: { type: "number", minimum: 0, description: "" },
						easing: { type: "string", enum: ["linear", "smooth", "ease-in", "ease-out"], description: "" },
					},
				},
			},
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
		definition: {
			type: "function",
			function: {
				name: "led_animations",
				description: "",
				parameters: {
					type: "object",
					properties: { name: { type: "string", description: "" } },
					additionalProperties: false,
				},
			},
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
		definition: {
			type: "function",
			function: {
				name: "led_animation_save",
				description: "",
				parameters: {
					type: "object",
					properties: {
						name: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,63}$", description: "" },
						description: { type: "string", description: "" },
						steps: { ...stepSchema, description: "" },
						repeat: { type: "integer", minimum: 0, description: "" },
					},
					required: ["name", "description", "steps"],
					additionalProperties: false,
				},
			},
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
		definition: {
			type: "function",
			function: {
				name: "led_animation_play",
				description: "",
				parameters: {
					type: "object",
					properties: {
						name: { type: "string", description: "" },
						steps: { ...stepSchema, description: "" },
						repeat: { type: "integer", minimum: 0, description: "" },
					},
					additionalProperties: false,
				},
			},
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
		definition: {
			type: "function",
			function: {
				name: "led_stop",
				description: "",
				parameters: {
					type: "object",
					properties: { off: { type: "boolean", description: "" } },
					additionalProperties: false,
				},
			},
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
