import type OpenAI from "openai"
import { readFolderPlaybookFile } from "../playbooks/folder-files"
import { executeToolPlaybook } from "./playbooks"
import type { BuiltinTool } from "./types"

export const videoTools: BuiltinTool[] = [
	{
		name: "generate_video",
		get definition() {
			const definitions = JSON.parse(
				readFolderPlaybookFile("generate-clara-video", "tools.json").content,
			) as Record<string, OpenAI.Chat.ChatCompletionTool>
			const definition = definitions.generate_video
			if (definition?.type !== "function" || definition.function.name !== "generate_video")
				throw new Error("Video playbook has no generate_video tool definition")
			return definition
		},
		execute: (args, ctx) => executeToolPlaybook("generate-clara-video", args, ctx),
	},
]
