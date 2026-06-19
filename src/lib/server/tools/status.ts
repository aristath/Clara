import { setClaraStatus } from "../status/store"
import { llmString } from "../llm/strings"
import { requiredStringArg, type BuiltinTool } from "./types"

export const statusTools: BuiltinTool[] = [
	{
		name: "set_status",
		definition: {
			type: "function",
			function: {
				name: "set_status",
				description: "",
				parameters: {
					type: "object",
					properties: {
						text: { type: "string", description: "" },
					},
					required: ["text"],
				},
			},
		},
		execute: ({ text }) => {
			const status = setClaraStatus(requiredStringArg(text, "text"))
			return {
				ok: true,
				text: llmString("tool_results.status.set", { status: status.text }),
				data: { status },
			}
		},
	},
]
