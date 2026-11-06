import { attention, displayStatus, setDisplay } from "../display/client"
import { builtinToolDefinition } from "./native-registry.ts"
import type { BuiltinTool } from "./types"
export const displayTools: BuiltinTool[] = [
	{
		name: "display_status",
		get definition() {
			return builtinToolDefinition("display_status")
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
		get definition() {
			return builtinToolDefinition("display_set")
		},
		execute: async (args, ctx) => ({
			ok: true,
			text: "Phone display updated.",
			data: { ...(await setDisplay(args, ctx?.signal)) },
		}),
	},
	{
		name: "display_attention",
		get definition() {
			return builtinToolDefinition("display_attention")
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
