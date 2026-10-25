import { attention, displayStatus, setDisplay, DISPLAY_EXPRESSIONS } from "../display/client"
import type { BuiltinTool } from "./types"
const property = (type: string) => ({ type, description: "" })
export const displayTools: BuiltinTool[] = [
	{
		name: "display_status",
		definition: {
			type: "function",
			function: {
				name: "display_status",
				description: "",
				parameters: { type: "object", properties: {}, additionalProperties: false },
			},
		},
		execute: async (_args, ctx) => {
			const status = await displayStatus(ctx?.signal)
			return {
				ok: status.online,
				text: status.online ? "Phone display status." : `Phone display offline: ${status.error}`,
				data: { ...status },
			}
		},
	},
	{
		name: "display_set",
		definition: {
			type: "function",
			function: {
				name: "display_set",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						mode: { type: "string", enum: ["face", "media", "text", "rest", "gallery"], description: "" },
						expression: { type: "string", enum: [...DISPLAY_EXPRESSIONS], description: "" },
						text: property("string"),
						asset_id: property("string"),
						brightness: { type: "number", minimum: 0, maximum: 1, description: "" },
						loop: property("boolean"),
					},
				},
			},
		},
		execute: async (args, ctx) => ({
			ok: true,
			text: "Phone display updated.",
			data: { ...(await setDisplay(args, ctx?.signal)) },
		}),
	},
	{
		name: "display_attention",
		definition: {
			type: "function",
			function: {
				name: "display_attention",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						message: property("string"),
						light: property("boolean"),
						vibrate: property("boolean"),
						sound: property("boolean"),
						speak: property("boolean"),
						instructions: property("string"),
						chat_id: property("string"),
					},
				},
			},
		},
		execute: async (args, ctx) => {
			const status = await attention(args, ctx?.signal)
			return {
				ok: true,
				text:
					status.mode === "rest"
						? "Attention saved for later; the phone is quiet and resting. Read display_status for acknowledgement."
						: status.availability === "quiet"
							? "Attention shown quietly; speech and cues were suppressed. Read display_status for acknowledgement."
							: "Attention shown on the phone. This does not mean it was noticed; read display_status for acknowledgement.",
				data: { ...status },
			}
		},
	},
]
