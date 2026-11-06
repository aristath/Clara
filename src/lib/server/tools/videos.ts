import { builtinToolDefinition } from "./native-registry.ts"
import { executeToolPlaybook } from "./playbooks"
import type { BuiltinTool } from "./types"

export const videoTools: BuiltinTool[] = [
	{
		name: "generate_video",
		get definition() {
			return builtinToolDefinition("generate_video")
		},
		execute: (args, ctx) => executeToolPlaybook("generate-clara-video", args, ctx),
	},
]
