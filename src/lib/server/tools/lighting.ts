import { llmString } from "../llm/strings"
import { animationLibrary } from "../lighting/library"
import { lightingController } from "../lighting/controller"
import { controlledAnimation, LIGHTING_TYPES } from "../lighting/parameterized"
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
			if (
				Object.keys(args).some(
					(key) =>
						!["animation", "color", "colors", "target", "transition_ms", "easing", "action"].includes(key),
				)
			)
				throw new Error("Unknown lighting option")
			const writes = [args.animation, args.color, args.colors].filter((value) => value !== undefined).length
			if (writes > 1 || (args.action !== undefined && writes))
				throw new Error("Supply one of animation, color, colors, or action")
			if (args.animation !== undefined) {
				if (args.transition_ms !== undefined || args.easing !== undefined)
					throw new Error(
						"transition_ms and easing apply to direct colors; animation timing uses animation.rate",
					)
				const { animation, controls } = controlledAnimation(args.animation)
				const state = await lightingController.play(animation, ctx?.signal, { target: args.target, controls })
				return {
					ok: true,
					text: `${controls.type} started at ${controls.rate} ${controls.type === "heartbeat" ? "heartbeats" : controls.type === "breathe" ? "breaths" : "cycles"} per minute.`,
					data: state,
				}
			}
			if (writes) {
				const state = await lightingController.set(args, ctx?.signal)
				return { ok: true, text: "Lighting colors accepted.", data: state }
			}
			if (args.target !== undefined || args.transition_ms !== undefined || args.easing !== undefined)
				throw new Error("target, transition_ms and easing require a color or animation")
			if (args.action === undefined || args.action === "status") {
				const state = await lightingController.status()
				return { ok: state.connected, text: JSON.stringify(state), data: state }
			}
			if (args.action !== "off" && args.action !== "stop") throw new Error("action must be status, stop, or off")
			const state =
				args.action === "off"
					? await lightingController.set({ color: "000000" }, ctx?.signal)
					: await lightingController.stop()
			return {
				ok: true,
				text:
					args.action === "off"
						? "Case lighting is off."
						: "Lighting playback stopped; holding the last frame.",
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
		execute: (args) => {
			const animations =
				args.name === undefined
					? animationLibrary.list().map(({ steps, ...animation }) => ({
							...animation,
							step_count: steps.length,
							cycle_ms: steps.reduce((sum, step) => sum + step.fade_ms + step.hold_ms, 0),
						}))
					: [animationLibrary.get(requiredStringArg(args.name, "name"))]
			return { ok: true, text: JSON.stringify(animations), data: { animations } }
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
		execute: (args, ctx) => {
			ctx?.signal?.throwIfAborted()
			const animation = animationLibrary.save(args)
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
			if ((args.name === undefined) === (args.steps === undefined))
				throw new Error("Supply exactly one of name or steps")
			const animation =
				args.name === undefined
					? { name: "custom", description: "Unsaved LED animation", steps: args.steps, repeat: 1 }
					: animationLibrary.get(requiredStringArg(args.name, "name"))
			const repeat = optionalFiniteNumberArg(args.repeat, "repeat")
			const state = await lightingController.play(
				{ ...animation, ...(repeat === undefined ? {} : { repeat }) },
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
